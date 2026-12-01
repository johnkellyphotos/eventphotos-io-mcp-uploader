import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { BrowserOpener } from './auth/browser.js';
import { CompanionOAuthProvider, SIGN_IN_TIMEOUT_MS } from './auth/CompanionOAuthProvider.js';
import { CredentialStore } from './auth/CredentialStore.js';
import type { SecretStore } from './auth/Keychain.js';
import { LoopbackReceiver } from './auth/LoopbackReceiver.js';
import { RefreshLock } from './auth/RefreshLock.js';
import { TokenRefresher } from './auth/TokenRefresher.js';
import { serverKey } from './config.js';
import type { Logger } from './Logger.js';
import { companionFetch } from './remote/companionFetch.js';
import { RemoteSession, SIGN_IN_WAIT_MS } from './remote/RemoteSession.js';
import { DEFAULT_SCAN_LIMITS, FolderScanner, type ScanLimits } from './scan/FolderScanner.js';
import type { PathPolicy } from './scan/PathPolicy.js';
import type { CompanionContext } from './tools/CompanionContext.js';
import { registerPassthroughTools } from './tools/passthrough.js';
import { registerPlanUpload } from './tools/planUpload.js';
import { registerScanFolder } from './tools/scanFolder.js';
import { registerUploadPhotos, registerUploadProgress } from './tools/uploadPhotos.js';
import { UNTRUSTED_NOTE } from './untrusted.js';
import { FtpCredentials } from './upload/FtpCredentials.js';
import { DEFAULT_UPLOAD_OPTIONS, type UploadJobOptions } from './upload/UploadJob.js';
import { UploadManifest } from './upload/UploadManifest.js';
import { UploadPlanner } from './upload/UploadPlanner.js';
import { UploadService } from './upload/UploadService.js';
import { SERVER_NAME, SERVER_TITLE, VERSION } from './version.js';

export const INSTRUCTIONS = 'The EventPhotos IO upload companion uploads photos from this computer to the user\'s EventPhotos IO '
    + 'events, draft or live. To upload: find the event (list_events), scan_folder the user\'s photo folder with its event_id, call '
    + 'plan_upload with the folders, and for any folder it cannot match to an image folder ask the user whether to use a '
    + 'similar existing folder or create a new one, then call plan_upload again with every folder resolved. Show the plan '
    + '(folders, counts, folders it creates, credits, blockers) and get the user\'s explicit yes, then upload_photos and '
    + 'follow it with upload_progress. Never change upload settings without the user\'s agreement. Nothing is ever deleted. '
    + UNTRUSTED_NOTE;

const LOCK_DIRECTORY = 'locks';
const REFRESH_LOCK_SUFFIX = '.refresh.lock';
const FTP_LOCK_SUFFIX = '.ftp.lock';

export interface CompanionOptions {
    serverUrl: URL;
    secrets: SecretStore;
    dataDirectory: string;
    policy: PathPolicy;
    logger: Logger;
    openBrowser: BrowserOpener;
    fetchFn?: FetchLike;
    uploadOptions?: UploadJobOptions;
    scanLimits?: ScanLimits;
    signInWaitMs?: number;
    signInTimeoutMs?: number;
}

export interface Companion {
    server: McpServer;
    context: CompanionContext;
    close(): Promise<void>;
}

export function createCompanionServer(context: CompanionContext): McpServer {
    const server = new McpServer({ name: SERVER_NAME, title: SERVER_TITLE, version: VERSION }, { instructions: INSTRUCTIONS });
    registerScanFolder(server, context);
    registerPlanUpload(server, context);
    registerUploadPhotos(server, context);
    registerUploadProgress(server, context);
    registerPassthroughTools(server, context);
    return server;
}

export function createCompanion(options: CompanionOptions): Companion {
    const credentials = new CredentialStore(options.secrets, options.serverUrl);
    const receiver = new LoopbackReceiver();
    const provider = new CompanionOAuthProvider(credentials, receiver, options.openBrowser, options.logger, options.signInTimeoutMs ?? SIGN_IN_TIMEOUT_MS);
    const fetchFn = options.fetchFn ?? companionFetch();
    const locks = path.join(options.dataDirectory, LOCK_DIRECTORY, serverKey(options.serverUrl));
    const lock = new RefreshLock(locks + REFRESH_LOCK_SUFFIX);
    const refresher = new TokenRefresher(options.serverUrl, provider, credentials, lock, fetchFn);
    const remote = new RemoteSession(options.serverUrl, provider, credentials, refresher, fetchFn, options.signInWaitMs ?? SIGN_IN_WAIT_MS);

    let manifest: Promise<UploadManifest> | null = null;
    const openManifest = () => {
        manifest ??= UploadManifest.open(options.dataDirectory, options.serverUrl);
        manifest.catch(() => {
            manifest = null;
        });
        return manifest;
    };

    const scanner = new FolderScanner(options.policy, options.scanLimits ?? DEFAULT_SCAN_LIMITS);
    const planner = new UploadPlanner(scanner, remote, openManifest);
    const ftp = new FtpCredentials(remote, options.logger, options.secrets, options.serverUrl, new RefreshLock(locks + FTP_LOCK_SUFFIX));
    const uploads = new UploadService(planner, remote, ftp, openManifest, options.logger, options.uploadOptions ?? DEFAULT_UPLOAD_OPTIONS);
    const context: CompanionContext = {
        scanner,
        uploads,
        remote,
        ensureReady: () => credentials.ensureAvailable(),
        logger: options.logger,
        redact: (text) => ftp.redact(text),
    };
    const server = createCompanionServer(context);

    return {
        server,
        context,
        async close() {
            await receiver.close();
            await remote.close();
            await server.close();
        },
    };
}
