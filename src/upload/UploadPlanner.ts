import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { type ImageFolders, type UploadCost, UploadCostSchema, UploadEditSettingsSchema, type UploadTarget, UploadTargetSchema } from '../remote/contracts.js';
import { callForData } from '../remote/remoteData.js';
import type { RemoteCaller } from '../remote/RemoteSession.js';
import { RemoteArgument, RemoteTool } from '../remote/RemoteTool.js';
import { fileHasCaptureDate } from '../scan/CaptureDate.js';
import { DEFAULT_SCAN_LIMITS, type FolderImages, type FolderScanner, FolderTooLargeError } from '../scan/FolderScanner.js';
import { type SizeLimits, SizeVerdict, sizeVerdict } from '../scan/IntakeRules.js';
import { PathRefusedError } from '../scan/PathPolicy.js';
import { cleanText, hasInvisibleCharacters, PATH_MAX } from '../untrusted.js';
import {
    exactMatch, type FolderSuggestion, folderNameProblem, type NamedFolder, normalizedName, proposedFolderName, suggestFolders, tidyFolderName,
} from './folderNames.js';
import { liveMonitor, listImageFolders, namedFolders } from './ImageFolders.js';
import { relativeEventFolder, UnusableRemotePathError } from './remotePath.js';
import type { UploadManifest } from './UploadManifest.js';
import {
    BlockerCode, type FolderMapping, type FolderTarget, type PlanBlocker, type PlannedFile, type PlannedFolder, planTotals, remoteRelativePath,
    type UploadPlan,
} from './UploadPlan.js';

export const MAX_MAPPINGS = 50;
export const MAX_PLAN_FILES = DEFAULT_SCAN_LIMITS.maxFiles;

const NAME_JOINER = '_';
const FOLDER_FALLBACK = 'folder';
const EXISTING_KEY = 'id:';
const NEW_KEY = 'new:';
const CAPTURE_DATE_READS_AT_ONCE = 16;
const FTP_NOT_READY = 'The account\'s FTP access is not ready yet. Check the FTP page in the EventPhotos IO dashboard.';

type LocalFolder = { folder: string } & FolderImages;

export enum MatchedBy {
    ID = 'image_folder_id',
    NAME = 'name',
    NEW = 'new_folder_name',
}

export enum PlanOutcomeKind {
    NEEDS_DECISION = 'needs_decision',
    PLAN = 'plan',
}

/** A local folder whose name matches no image folder: the user chooses an existing folder or a new name. */
export interface FolderDecision {
    localFolder: string;
    photos: number;
    wantedName: string;
    suggestions: FolderSuggestion[];
    proposedNewName: string;
}

export interface ResolvedMapping {
    localFolder: string;
    folderId: number | null;
    name: string;
    matchedBy: MatchedBy;
}

export type PlanOutcome =
    | { kind: PlanOutcomeKind.NEEDS_DECISION; eventId: number; event: Record<string, unknown> | undefined; decisions: FolderDecision[]; resolved: ResolvedMapping[]; imageFolders: ImageFolders }
    | { kind: PlanOutcomeKind.PLAN; plan: UploadPlan };

/** get_upload_target's file size limits; without them the size check is skipped. */
export function sizeLimitsOf(target: UploadTarget): SizeLimits | null {
    return target.limits === undefined ? null : { minFileKb: target.limits.min_file_kb, maxFileMb: target.limits.max_file_mb };
}

export class PlanRefusedError extends Error {
    constructor(readonly problems: string[]) {
        super(problems.join(' '));
    }
}

/** What stops the upload from importing every photo, each with the exact fix. Nothing here changes a setting. */
export function blockersOf(target: UploadTarget, cost: UploadCost | null): PlanBlocker[] {
    const blockers: PlanBlocker[] = [];
    if (!target.ftp.ready) {
        const page = target.ftp_manager_url === undefined ? 'the FTP page of the EventPhotos IO dashboard' : `the FTP page (${target.ftp_manager_url})`;
        blockers.push({
            code: BlockerCode.FTP_NOT_READY,
            message: target.ftp.summary ?? FTP_NOT_READY,
            fix: `The account owner finishes FTP setup on ${page}; this app cannot do it. Then call plan_upload again.`,
        });
    }
    if ((cost?.accept_uploads ?? target.upload_settings?.accept_uploads) === false) {
        blockers.push({
            code: BlockerCode.UPLOADS_OFF,
            message: '"Accept image uploads" is off for this event, so uploaded photos would not be imported.',
            fix: 'Ask the user whether to turn on "Accept image uploads" for this event. Only after they agree, call '
                + 'update_upload_settings with event_id and accept_uploads=true, then call plan_upload again.',
        });
    }
    if (cost !== null && cost.photos_over_max > 0) {
        const needed = cost.max_photos + cost.photos_over_max;
        blockers.push({
            code: BlockerCode.OVER_MAX_PHOTOS,
            message: `This upload would take the event ${cost.photos_over_max} photos past its limit of ${cost.max_photos} photos; the extra photos would not be imported.`,
            fix: `Ask the user whether to raise the event's photo limit. Only after they agree, call update_upload_settings with event_id and `
                + `max_photos=${needed} or more (get_upload_settings shows the plan's highest limit in limits.max_photos_plan), then call `
                + 'plan_upload again. Or plan fewer photos.',
        });
    }
    if (cost !== null && cost.shortfall > 0) {
        blockers.push({
            code: BlockerCode.CREDIT_SHORTFALL,
            message: `This upload needs ${cost.total_credits} credits (${cost.credits_per_photo} per photo) and the account has ${cost.balance}: ${cost.shortfall} short.`,
            fix: 'Tell the user. They can buy credits in the EventPhotos IO dashboard or plan fewer photos. Only if they agree, '
                + 'lower the credits per photo with update_upload_settings (get_upload_settings shows the cost of each setting). '
                + 'Then call plan_upload again.',
        });
    }
    return blockers;
}

/**
 * Builds the dry-run plan plan_upload returns and upload_photos runs: each local folder (the photos the FTP intake
 * accepts directly inside it, not its subfolders) to an image folder of the event. A local folder whose name matches no
 * image folder (ignoring case, spaces and punctuation) is returned as a decision for the user instead. Image folders
 * and monitored FTP folders that do not exist yet are listed to create; nothing is created here. File names that would
 * collide in one image folder are renamed, never overwritten.
 */
export class UploadPlanner {
    constructor(
        private readonly scanner: FolderScanner,
        private readonly remote: RemoteCaller,
        private readonly manifest: () => Promise<UploadManifest>,
        private readonly now: () => Date = () => new Date(),
    ) {}

    async plan(eventId: number, mappings: FolderMapping[]): Promise<PlanOutcome> {
        if (mappings.length === 0 || mappings.length > MAX_MAPPINGS) {
            throw new PlanRefusedError([`Map from 1 to ${MAX_MAPPINGS} folders in one plan.`]);
        }
        const target = await this.fetchTarget(eventId);
        this.scanner.types.update(target.imported_file_types);
        const local = await this.readLocalFolders(mappings);
        const imageFolders = await listImageFolders(this.remote, eventId);
        const named = namedFolders(imageFolders);

        const problems: string[] = [];
        const decisions: FolderDecision[] = [];
        const resolved: ResolvedMapping[] = [];
        for (const [index, mapping] of mappings.entries()) {
            const images = local[index];
            if (images === undefined) {
                continue;
            }
            const outcome = this.resolve(mapping, images, named, problems);
            if (outcome === null) {
                continue;
            }
            if ('matchedBy' in outcome) {
                resolved.push(outcome);
            } else {
                decisions.push(outcome);
            }
        }
        if (problems.length > 0) {
            throw new PlanRefusedError(problems);
        }
        if (decisions.length > 0) {
            return { kind: PlanOutcomeKind.NEEDS_DECISION, eventId, event: target.event, decisions, resolved, imageFolders };
        }
        return { kind: PlanOutcomeKind.PLAN, plan: await this.buildPlan(eventId, target, local, resolved, imageFolders) };
    }

    /** get_upload_target and the credit estimate again, for the blockers as they are now. */
    async currentBlockers(plan: UploadPlan): Promise<{ target: UploadTarget; blockers: PlanBlocker[] }> {
        const target = await this.fetchTarget(plan.eventId);
        const cost = await this.estimate(plan.eventId, planTotals(plan).toUpload);
        return { target, blockers: blockersOf(target, cost) };
    }

    /** The file types the intake imports, from get_upload_target; on any failure the current list stays. */
    async learnFileTypes(eventId: number): Promise<void> {
        try {
            this.scanner.types.update((await this.fetchTarget(eventId)).imported_file_types);
        } catch {
            return;
        }
    }

    private fetchTarget(eventId: number): Promise<UploadTarget> {
        return callForData(this.remote, RemoteTool.GET_UPLOAD_TARGET, { [RemoteArgument.EVENT_ID]: eventId }, UploadTargetSchema);
    }

    private async estimate(eventId: number, photoCount: number): Promise<UploadCost | null> {
        if (photoCount === 0) {
            return null;
        }
        const cost = await callForData(this.remote, RemoteTool.ESTIMATE_UPLOAD_COST, {
            [RemoteArgument.EVENT_ID]: eventId,
            [RemoteArgument.PHOTO_COUNT]: photoCount,
        }, UploadCostSchema);
        const settings = await callForData(this.remote, RemoteTool.GET_UPLOAD_SETTINGS, { [RemoteArgument.EVENT_ID]: eventId }, UploadEditSettingsSchema);
        const preset = settings.edit_preset_options.find((option) => option.preset_id === settings.edit_preset_id);
        return { ...cost, edit_preset: preset?.untrusted.name ?? null, keep_original: preset !== undefined && settings.keep_original };
    }

    private resolve(mapping: FolderMapping, local: LocalFolder, named: NamedFolder[], problems: string[]): ResolvedMapping | FolderDecision | null {
        const shown = cleanText(mapping.folder, PATH_MAX);
        const given = [mapping.imageFolderId, mapping.imageFolderName, mapping.newFolderName].filter((value) => value !== undefined);
        if (given.length > 1) {
            problems.push(`${shown}: give only one of image_folder_id, image_folder_name or new_folder_name.`);
            return null;
        }
        if (mapping.imageFolderId !== undefined) {
            const folder = named.find((candidate) => candidate.folderId === mapping.imageFolderId);
            if (folder === undefined) {
                problems.push(`${shown}: the event has no image folder with image_folder_id ${mapping.imageFolderId}. list_image_folders lists them.`);
                return null;
            }
            return { localFolder: local.folder, folderId: folder.folderId, name: folder.name, matchedBy: MatchedBy.ID };
        }
        if (mapping.newFolderName !== undefined) {
            const problem = folderNameProblem(mapping.newFolderName, named);
            if (problem !== null) {
                problems.push(`${shown}: ${problem}`);
                return null;
            }
            return { localFolder: local.folder, folderId: null, name: tidyFolderName(mapping.newFolderName), matchedBy: MatchedBy.NEW };
        }
        const wanted = mapping.imageFolderName ?? path.basename(local.folder);
        const match = exactMatch(wanted, named);
        if (match !== undefined) {
            return { localFolder: local.folder, folderId: match.folderId, name: match.name, matchedBy: MatchedBy.NAME };
        }
        return {
            localFolder: local.folder,
            photos: local.images.length,
            wantedName: wanted,
            suggestions: suggestFolders(wanted, named),
            proposedNewName: proposedFolderName(wanted),
        };
    }

    private async buildPlan(eventId: number, target: UploadTarget, local: Array<LocalFolder | undefined>, resolved: ResolvedMapping[], imageFolders: ImageFolders): Promise<UploadPlan> {
        const limits = sizeLimitsOf(target);
        const manifest = await this.manifest();
        const now = this.now().getTime();
        const problems: string[] = [];
        const targets = new Map<string, FolderTarget>();
        const takenNames = new Map<FolderTarget, Set<string>>();
        const folders: PlannedFolder[] = [];
        for (const mapping of resolved) {
            const images = local.find((folder) => folder?.folder === mapping.localFolder);
            const key = mapping.folderId === null ? NEW_KEY + normalizedName(mapping.name) : EXISTING_KEY + mapping.folderId;
            let folderTarget = targets.get(key);
            if (folderTarget === undefined) {
                folderTarget = this.targetFor(mapping, key, imageFolders, now, problems);
                targets.set(key, folderTarget);
            }
            if (images === undefined) {
                continue;
            }
            const taken = takenNames.get(folderTarget) ?? new Set<string>();
            takenNames.set(folderTarget, taken);
            folders.push(await leaveOutWithoutCaptureDate(this.plannedFolder(eventId, images, folderTarget, taken, manifest, limits)));
        }
        if (problems.length > 0) {
            throw new PlanRefusedError(problems);
        }

        const plan: UploadPlan = {
            id: randomUUID(), eventId, event: target.event, createdAt: this.now(), folders, limits, cost: null, blockers: [],
            created: { imageFolders: [], monitors: [] },
        };
        plan.cost = await this.estimate(eventId, planTotals(plan).toUpload);
        plan.blockers = blockersOf(target, plan.cost);
        return plan;
    }

    private targetFor(mapping: ResolvedMapping, key: string, imageFolders: ImageFolders, now: number, problems: string[]): FolderTarget {
        const folderTarget: FolderTarget = {
            key, name: mapping.name, folderId: mapping.folderId, createFolder: mapping.folderId === null, createMonitor: true,
            remoteDisplayPath: null, remoteRelativeDir: null,
        };
        const folder = imageFolders.folders.find((candidate) => candidate.folder_id === mapping.folderId);
        const monitor = folder === undefined ? null : liveMonitor(folder, now);
        if (monitor === null) {
            return folderTarget;
        }
        try {
            folderTarget.remoteRelativeDir = relativeEventFolder(monitor.untrusted.folder_path);
            folderTarget.remoteDisplayPath = monitor.untrusted.folder_path;
            folderTarget.createMonitor = false;
        } catch (error) {
            problems.push((error as UnusableRemotePathError).message);
        }
        return folderTarget;
    }

    private async readLocalFolders(mappings: FolderMapping[]): Promise<Array<LocalFolder | undefined>> {
        const problems: string[] = [];
        const seen = new Set<string>();
        const found: Array<LocalFolder | undefined> = [];
        let remaining = MAX_PLAN_FILES;
        for (const mapping of mappings) {
            const shown = cleanText(mapping.folder, PATH_MAX);
            try {
                const images = await this.scanner.imagesIn(mapping.folder, remaining);
                if (seen.has(images.folder)) {
                    problems.push(`${shown} is mapped more than once.`);
                }
                seen.add(images.folder);
                remaining -= images.images.length;
                found.push(images);
            } catch (error) {
                if (error instanceof PathRefusedError || error instanceof FolderTooLargeError) {
                    problems.push(`${shown}: ${error.message}`);
                    found.push(undefined);
                    continue;
                }
                throw error;
            }
        }
        if (problems.length > 0) {
            throw new PlanRefusedError(problems);
        }
        return found;
    }

    private plannedFolder(
        eventId: number,
        local: LocalFolder,
        target: FolderTarget,
        taken: Set<string>,
        manifest: UploadManifest,
        limits: SizeLimits | null,
    ): PlannedFolder {
        const localFolder = local.folder;
        const planned: PlannedFolder = {
            localFolder,
            target,
            files: [],
            renamed: 0,
            skippedUnreadableNames: 0,
            hiddenOrSystem: local.hiddenOrSystem,
            symlinks: local.symlinks,
            otherFiles: local.otherFiles,
            notAcceptedPhotos: local.notAcceptedPhotos,
            leftOut: { contentMismatches: local.contentMismatches, noCaptureDate: [], tooSmall: [], tooLarge: [] },
        };
        for (const image of local.images) {
            if (hasInvisibleCharacters(image.name)) {
                planned.skippedUnreadableNames++;
                continue;
            }
            const size = sizeVerdict(image.size, limits);
            if (size !== SizeVerdict.WITHIN_LIMITS) {
                (size === SizeVerdict.TOO_SMALL ? planned.leftOut.tooSmall : planned.leftOut.tooLarge).push(image.name);
                continue;
            }
            const remoteName = this.uniqueName(image.name, cleanText(path.basename(localFolder)) || FOLDER_FALLBACK, taken);
            if (remoteName !== image.name) {
                planned.renamed++;
            }
            const file: PlannedFile = {
                localPath: image.path,
                localName: image.name,
                remoteName,
                size: image.size,
                mtimeMs: image.mtimeMs,
                ino: image.ino,
                dev: image.dev,
                alreadyUploaded: false,
            };
            file.alreadyUploaded = target.remoteRelativeDir !== null
                && manifest.isDone({ event_id: eventId, path: remoteRelativePath(planned, file), size: file.size, mtime_ms: file.mtimeMs });
            planned.files.push(file);
        }
        return planned;
    }

    private uniqueName(name: string, folderName: string, taken: Set<string>): string {
        const key = (candidate: string) => candidate.toLocaleLowerCase();
        let candidate = name;
        if (taken.has(key(candidate))) {
            candidate = `${folderName}${NAME_JOINER}${name}`;
        }
        const extension = path.extname(name);
        const stem = candidate.slice(0, candidate.length - extension.length);
        for (let counter = 2; taken.has(key(candidate)); counter++) {
            candidate = `${stem}${NAME_JOINER}${counter}${extension}`;
        }
        taken.add(key(candidate));
        return candidate;
    }
}

/** The intake's EXIF test, made here so a photo with no capture date is left out of the plan instead of landing in .rejected. */
async function leaveOutWithoutCaptureDate(planned: PlannedFolder): Promise<PlannedFolder> {
    const kept: PlannedFile[] = [];
    for (let start = 0; start < planned.files.length; start += CAPTURE_DATE_READS_AT_ONCE) {
        const batch = planned.files.slice(start, start + CAPTURE_DATE_READS_AT_ONCE);
        const dated = await Promise.all(batch.map((file) => (file.alreadyUploaded ? true : fileHasCaptureDate(file.localPath))));
        batch.forEach((file, index) => {
            if (dated[index] === true) {
                kept.push(file);
            } else {
                planned.leftOut.noCaptureDate.push(file.localName);
            }
        });
    }
    planned.files = kept;
    return planned;
}
