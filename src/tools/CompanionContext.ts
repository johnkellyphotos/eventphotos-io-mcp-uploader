import type { Logger } from '../Logger.js';
import type { RemoteCaller } from '../remote/RemoteSession.js';
import type { FolderScanner } from '../scan/FolderScanner.js';
import type { UploadService } from '../upload/UploadService.js';

export enum LocalTool {
    SCAN_FOLDER = 'scan_folder',
    PLAN_UPLOAD = 'plan_upload',
    UPLOAD_PHOTOS = 'upload_photos',
    UPLOAD_PROGRESS = 'upload_progress',
}

/**
 * What the tools need. ensureReady() throws KeychainUnavailableError when there is no OS keychain (tools that talk to
 * EventPhotos IO call it first; the local scan and progress tools do not); redact() removes
 * every FTP password this process has held from a text.
 */
export interface CompanionContext {
    scanner: FolderScanner;
    uploads: UploadService;
    remote: RemoteCaller;
    ensureReady: () => Promise<void>;
    logger: Logger;
    redact: (text: string) => string;
}
