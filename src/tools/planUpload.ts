import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { cleanText, MESSAGE_MAX, NAME_MAX, PATH_MAX, UNTRUSTED, UNTRUSTED_NOTE, untrusted } from '../untrusted.js';
import { NAME_RULE } from '../upload/folderNames.js';
import { DEFAULT_UPLOAD_OPTIONS } from '../upload/UploadJob.js';
import { type FolderMapping, type PlannedFolder, planTargets, planTotals, type UploadPlan } from '../upload/UploadPlan.js';
import { type FolderDecision, MAX_MAPPINGS, type PlanOutcome, PlanOutcomeKind } from '../upload/UploadPlanner.js';
import { leftOutFilesSummary, mergeLeftOut, notAcceptedSummary } from '../leftOut.js';
import { type CompanionContext, LocalTool } from './CompanionContext.js';
import { guarded, success } from './results.js';

export const ASSUMED_BYTES_PER_SECOND = 4 * 1024 * 1024;
const ESTIMATE_NOTE = 'Assumes about 4 MB per second of upload speed; the real time depends on the internet connection.';
const NEXT_STEP = 'Show this plan to the user: the folders, photo counts, the image folders and monitored FTP folders it will '
    + 'create, and the credits it costs. Call upload_photos with this plan_id only after they say yes.';
const BLOCKED_STEP = 'Do not call upload_photos yet. Tell the user each blocker and its fix. Change nothing (no '
    + 'update_upload_settings call) until the user agrees to that change. Then call plan_upload again.';
const DECISION_STEP = 'Nothing was planned or created yet. For each folder in needs_decision, ask the user: use one of the '
    + 'suggested image folders (or another from image_folders), or create a new image folder (proposed_new_name or a '
    + 'name they choose, following name_rule). Never create a folder the user did not agree to. Then call plan_upload '
    + 'again with every mapping resolved: image_folder_id for an existing folder, new_folder_name for a new one.';

function sum(folders: PlannedFolder[], count: (folder: PlannedFolder) => number): number {
    return folders.reduce((total, folder) => total + count(folder), 0);
}

/** Everything in the planned folders that will not be uploaded, and why. */
function leftOut(plan: UploadPlan, folders: PlannedFolder[]): Record<string, unknown> {
    return {
        not_accepted_photos: notAcceptedSummary(...folders.map((folder) => folder.notAcceptedPhotos)),
        ...leftOutFilesSummary(mergeLeftOut(folders.map((folder) => folder.leftOut)), plan.limits),
        unreadable_names: sum(folders, (folder) => folder.skippedUnreadableNames),
        hidden_or_system: sum(folders, (folder) => folder.hiddenOrSystem),
        symlinks: sum(folders, (folder) => folder.symlinks),
        other_files: sum(folders, (folder) => folder.otherFiles),
    };
}

export function createdSummary(plan: UploadPlan): Record<string, unknown> {
    return {
        image_folders: plan.created.imageFolders.map((folder) => ({ folder_id: folder.folderId, ...untrusted({ name: folder.name }) })),
        monitors: plan.created.monitors.map((monitor) => ({
            monitor_id: monitor.monitorId,
            folder_id: monitor.folderId,
            ...untrusted({ folder_path: monitor.folderPath }, PATH_MAX),
        })),
    };
}

function costSummary(plan: UploadPlan): Record<string, unknown> | null {
    if (plan.cost === null) {
        return null;
    }
    return {
        photo_count: plan.cost.photo_count,
        credits_per_photo: plan.cost.credits_per_photo,
        total_credits: plan.cost.total_credits,
        balance: plan.cost.balance,
        shortfall: plan.cost.shortfall,
        keep_original: plan.cost.keep_original,
        ...untrusted({ edit_preset: plan.cost.edit_preset }),
    };
}

export function planSummary(plan: UploadPlan): Record<string, unknown> {
    const totals = planTotals(plan);
    const targets = planTargets(plan);
    return {
        status: PlanOutcomeKind.PLAN,
        plan_id: plan.id,
        event_id: plan.eventId,
        event: plan.event ?? null,
        will_create: {
            [UNTRUSTED]: {
                image_folders: targets.filter((target) => target.createFolder).map((target) => cleanText(target.name)),
                monitors: targets.filter((target) => target.createMonitor).map((target) => cleanText(target.name)),
            },
        },
        folders: plan.folders.map((folder) => {
            const pending = folder.files.filter((file) => !file.alreadyUploaded);
            return {
                ...untrusted({ local_folder: folder.localFolder, image_folder: folder.target.name, remote_folder: folder.target.remoteDisplayPath }, PATH_MAX),
                image_folder_id: folder.target.folderId,
                creates_image_folder: folder.target.createFolder,
                creates_monitor: folder.target.createMonitor,
                photos: folder.files.length,
                bytes: folder.files.reduce((sum, file) => sum + file.size, 0),
                already_uploaded: folder.files.length - pending.length,
                to_upload: pending.length,
                bytes_to_upload: pending.reduce((sum, file) => sum + file.size, 0),
                renamed_to_avoid_clashes: folder.renamed,
                left_out: leftOut(plan, [folder]),
            };
        }),
        left_out: leftOut(plan, plan.folders),
        limits: plan.limits === null ? null : { min_file_kb: plan.limits.minFileKb, max_file_mb: plan.limits.maxFileMb },
        totals: {
            photos: totals.files,
            bytes: totals.bytes,
            already_uploaded: totals.alreadyUploaded,
            to_upload: totals.toUpload,
            bytes_to_upload: totals.bytesToUpload,
        },
        credits: costSummary(plan),
        upload_settings: plan.cost === null ? null : {
            accept_uploads: plan.cost.accept_uploads,
            max_photos: plan.cost.max_photos,
            photos_over_max: plan.cost.photos_over_max,
        },
        blockers: plan.blockers,
        warnings: (plan.cost?.warnings ?? []).map((warning) => cleanText(warning, MESSAGE_MAX)),
        estimated_seconds: Math.ceil(totals.bytesToUpload / ASSUMED_BYTES_PER_SECOND),
        estimate_note: ESTIMATE_NOTE,
        connections: DEFAULT_UPLOAD_OPTIONS.connections,
        next_step: plan.blockers.length > 0 ? BLOCKED_STEP : NEXT_STEP,
    };
}

function decisionSummary(decision: FolderDecision): Record<string, unknown> {
    return {
        ...untrusted({ local_folder: decision.localFolder, wanted_name: decision.wantedName, proposed_new_name: decision.proposedNewName }, PATH_MAX),
        photos: decision.photos,
        suggestions: decision.suggestions.map((suggestion) => ({ folder_id: suggestion.folderId, ...untrusted({ name: suggestion.name }), score: suggestion.score })),
        name_rule: NAME_RULE,
    };
}

export function outcomeSummary(outcome: PlanOutcome): Record<string, unknown> {
    if (outcome.kind === PlanOutcomeKind.PLAN) {
        return planSummary(outcome.plan);
    }
    return {
        status: PlanOutcomeKind.NEEDS_DECISION,
        event_id: outcome.eventId,
        event: outcome.event ?? null,
        needs_decision: outcome.decisions.map(decisionSummary),
        matched: outcome.resolved.map((mapping) => ({
            ...untrusted({ local_folder: mapping.localFolder, image_folder: mapping.name }, PATH_MAX),
            image_folder_id: mapping.folderId,
            matched_by: mapping.matchedBy,
        })),
        image_folders: outcome.imageFolders.folders.map((folder) => ({
            folder_id: folder.folder_id,
            ...untrusted({ name: folder.untrusted.name }),
            photo_count: folder.photo_count,
            monitored: folder.monitored.length > 0,
        })),
        next_step: DECISION_STEP,
    };
}

const mappingSchema = z.object({
    folder: z.string().min(1).max(PATH_MAX).describe('Full path of a local folder, as scan_folder returned it in untrusted.path.'),
    image_folder_id: z.number().int().min(1).optional()
        .describe('An existing image folder of the event (folder_id from image_folders or suggestions) that the user chose.'),
    image_folder_name: z.string().min(1).max(NAME_MAX).optional()
        .describe('The name of an existing image folder to match (ignoring case, spaces and punctuation). Left out, the local folder\'s own name is matched.'),
    new_folder_name: z.string().min(1).max(NAME_MAX).optional()
        .describe(`A new image folder to create on upload, only after the user agreed to it. ${NAME_RULE}`),
});

export function registerPlanUpload(server: McpServer, context: CompanionContext): void {
    server.registerTool(LocalTool.PLAN_UPLOAD, {
        title: 'Plan a photo upload',
        description: 'A dry run, required before any upload; nothing is created or uploaded. It maps each local folder (the '
            + 'JPEG and TIFF photos directly inside it, not its subfolders; map subfolders separately) to an image folder of the '
            + 'event (draft or live). Two steps. First call it with just the folders: a folder whose name matches an image folder (ignoring '
            + 'case, spaces and punctuation) is mapped to it; for the others it returns status "needs_decision" with similar '
            + 'existing folders and a proposed new name. Ask the user, for each, whether to use one of the similar folders or '
            + 'create a new one, and never create one they did not agree to. Then call it again with each mapping resolved '
            + '(image_folder_id or new_folder_name). That returns the plan: the image folders and monitored FTP folders it will '
            + 'create, photo counts, sizes, photos already uploaded, photos left out and why (left_out: formats the intake does not accept, '
            + 'contents that are not a JPEG or TIFF, no EXIF capture date, outside the size limits; the intake would reject these, so they '
            + 'are never sent), the credit cost and balance, '
            + 'blockers (uploads turned off, too many photos for the event\'s limit, not enough credits, FTP not ready) each with '
            + 'its fix, an estimated time and a plan_id. Show the user the folders, counts, credits and blockers and get an '
            + 'explicit yes before upload_photos. Never change upload settings (update_upload_settings) without the user\'s '
            + `agreement. ${UNTRUSTED_NOTE}`,
        inputSchema: {
            event_id: z.number().int().min(1).describe('The event\'s id, from list_events.'),
            mappings: z.array(mappingSchema).min(1).max(MAX_MAPPINGS).describe('Which local folder goes to which image folder.'),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async ({ event_id, mappings }) => guarded(context, LocalTool.PLAN_UPLOAD, async () => {
        await context.ensureReady();
        const folderMappings: FolderMapping[] = mappings.map((mapping) => ({
            folder: mapping.folder,
            ...(mapping.image_folder_id === undefined ? {} : { imageFolderId: mapping.image_folder_id }),
            ...(mapping.image_folder_name === undefined ? {} : { imageFolderName: mapping.image_folder_name }),
            ...(mapping.new_folder_name === undefined ? {} : { newFolderName: mapping.new_folder_name }),
        }));
        return success(outcomeSummary(await context.uploads.plan(event_id, folderMappings)));
    }));
}
