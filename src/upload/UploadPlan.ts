import type { LeftOutFiles } from '../leftOut.js';
import type { UploadCost } from '../remote/contracts.js';
import type { NotAcceptedPhotoExtension } from '../scan/ImageType.js';
import type { SizeLimits } from '../scan/IntakeRules.js';

/** A local folder and, when known, its image folder: an existing one by id or name, or a new one to create. */
export interface FolderMapping {
    folder: string;
    imageFolderId?: number;
    imageFolderName?: string;
    newFolderName?: string;
}

/**
 * Where a planned folder goes. Folders mapped to the same image folder share one target, so creating its image folder
 * or monitored FTP folder in upload_photos fills in every one of them.
 */
export interface FolderTarget {
    key: string;
    name: string;
    folderId: number | null;
    createFolder: boolean;
    createMonitor: boolean;
    remoteDisplayPath: string | null;
    remoteRelativeDir: string | null;
}

export enum BlockerCode {
    FTP_NOT_READY = 'ftp_not_ready',
    UPLOADS_OFF = 'accept_uploads_off',
    OVER_MAX_PHOTOS = 'over_max_photos',
    CREDIT_SHORTFALL = 'credit_shortfall',
}

export interface PlanBlocker {
    code: BlockerCode;
    message: string;
    fix: string;
}

export interface CreatedItems {
    imageFolders: Array<{ folderId: number; name: string }>;
    monitors: Array<{ monitorId: number; folderId: number; folderPath: string }>;
}

export interface PlannedFile {
    localPath: string;
    localName: string;
    remoteName: string;
    size: number;
    mtimeMs: number;
    ino: string;
    dev: string;
    alreadyUploaded: boolean;
}

export interface PlannedFolder {
    localFolder: string;
    target: FolderTarget;
    files: PlannedFile[];
    renamed: number;
    skippedUnreadableNames: number;
    hiddenOrSystem: number;
    symlinks: number;
    otherFiles: number;
    notAcceptedPhotos: Map<NotAcceptedPhotoExtension, number>;
    leftOut: LeftOutFiles;
}

export interface UploadPlan {
    id: string;
    eventId: number;
    event: Record<string, unknown> | undefined;
    createdAt: Date;
    folders: PlannedFolder[];
    limits: SizeLimits | null;
    cost: UploadCost | null;
    blockers: PlanBlocker[];
    created: CreatedItems;
}

/** Each distinct target of a plan once. */
export function planTargets(plan: UploadPlan): FolderTarget[] {
    return [...new Set(plan.folders.map((folder) => folder.target))];
}

export interface PlanTotals {
    files: number;
    bytes: number;
    alreadyUploaded: number;
    toUpload: number;
    bytesToUpload: number;
}

export function planTotals(plan: UploadPlan): PlanTotals {
    const totals: PlanTotals = { files: 0, bytes: 0, alreadyUploaded: 0, toUpload: 0, bytesToUpload: 0 };
    for (const folder of plan.folders) {
        for (const file of folder.files) {
            totals.files++;
            totals.bytes += file.size;
            if (file.alreadyUploaded) {
                totals.alreadyUploaded++;
            } else {
                totals.toUpload++;
                totals.bytesToUpload += file.size;
            }
        }
    }
    return totals;
}

/** The remote path of a planned file relative to the FTP events root, as recorded in the manifest. */
export function remoteRelativePath(folder: PlannedFolder, file: PlannedFile): string {
    const directory = targetDirectory(folder.target);
    return directory === '' ? file.remoteName : `${directory}/${file.remoteName}`;
}

/** The target's FTP folder relative to the events root; it is known once its monitored FTP folder exists. */
export function targetDirectory(target: FolderTarget): string {
    if (target.remoteRelativeDir === null) {
        throw new Error('The monitored FTP folder for this image folder has not been created yet.');
    }
    return target.remoteRelativeDir;
}
