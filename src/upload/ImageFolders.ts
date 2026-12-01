import { AddedImageFolderSchema, AddedMonitorSchema, type FolderMonitor, type ImageFolder, type ImageFolders, ImageFoldersSchema } from '../remote/contracts.js';
import { callForData } from '../remote/remoteData.js';
import { RemoteRefusalError, type RemoteCaller } from '../remote/RemoteSession.js';
import { RemoteArgument, RemoteTool } from '../remote/RemoteTool.js';
import { exactMatch, type NamedFolder } from './folderNames.js';
import { relativeEventFolder } from './remotePath.js';
import { planTargets, type UploadPlan } from './UploadPlan.js';

const CHANGED_MESSAGE = 'The event\'s image folders or monitored FTP folders changed or expired since this plan was made. Call plan_upload again.';

export function listImageFolders(remote: RemoteCaller, eventId: number): Promise<ImageFolders> {
    return callForData(remote, RemoteTool.LIST_IMAGE_FOLDERS, { [RemoteArgument.EVENT_ID]: eventId }, ImageFoldersSchema);
}

export function namedFolders(folders: ImageFolders): NamedFolder[] {
    return folders.folders.map((folder) => ({ folderId: folder.folder_id, name: folder.untrusted.name }));
}

/** The folder's monitored FTP folder that has not expired, first by path, or null. */
export function liveMonitor(folder: ImageFolder, now: number): FolderMonitor | null {
    const live = folder.monitored.filter((monitor) => !monitor.expires_at || Date.parse(monitor.expires_at) > now);
    return [...live].sort((a, b) => a.untrusted.folder_path.localeCompare(b.untrusted.folder_path))[0] ?? null;
}

/**
 * Creates the image folders and monitored FTP folders the plan lists in will_create, recording each id in plan.created.
 * A rerun after a partial failure reuses what was made: a folder of the same name, a monitor the target already has.
 */
export async function createMissing(remote: RemoteCaller, plan: UploadPlan): Promise<void> {
    let current: ImageFolders | null = null;
    for (const target of planTargets(plan)) {
        if (target.folderId === null) {
            current ??= await listImageFolders(remote, plan.eventId);
            const existing = exactMatch(target.name, namedFolders(current));
            if (existing === undefined) {
                const added = await callForData(remote, RemoteTool.ADD_IMAGE_FOLDER, {
                    [RemoteArgument.EVENT_ID]: plan.eventId,
                    [RemoteArgument.NAME]: target.name,
                }, AddedImageFolderSchema);
                target.folderId = added.folder_id;
                plan.created.imageFolders.push({ folderId: added.folder_id, name: added.untrusted.name });
            } else {
                target.folderId = existing.folderId;
            }
        }
        if (target.remoteRelativeDir === null) {
            const monitor = await callForData(remote, RemoteTool.ADD_MONITORED_FOLDER, {
                [RemoteArgument.EVENT_ID]: plan.eventId,
                [RemoteArgument.FOLDER_ID]: target.folderId,
            }, AddedMonitorSchema);
            target.remoteRelativeDir = relativeEventFolder(monitor.untrusted.folder_path);
            target.remoteDisplayPath = monitor.untrusted.folder_path;
            if (monitor.created !== false) {
                plan.created.monitors.push({ monitorId: monitor.monitor_id, folderId: target.folderId, folderPath: monitor.untrusted.folder_path });
            }
        }
    }
}

/** Every target's image folder still exists and still has its live monitored FTP folder. */
export async function checkTargetsLive(remote: RemoteCaller, plan: UploadPlan, now: number): Promise<void> {
    const folders = await listImageFolders(remote, plan.eventId);
    for (const target of planTargets(plan)) {
        const folder = folders.folders.find((candidate) => candidate.folder_id === target.folderId);
        const live = folder === undefined ? [] : folder.monitored.filter((monitor) => !monitor.expires_at || Date.parse(monitor.expires_at) > now);
        const directories = live.flatMap((monitor) => {
            try {
                return [relativeEventFolder(monitor.untrusted.folder_path)];
            } catch {
                return [];
            }
        });
        if (target.remoteRelativeDir === null || !directories.includes(target.remoteRelativeDir)) {
            throw new RemoteRefusalError(CHANGED_MESSAGE);
        }
    }
}
