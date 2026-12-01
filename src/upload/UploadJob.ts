import { type BigIntStats, constants } from 'node:fs';
import { type FileHandle, lstat, open } from 'node:fs/promises';
import type { ConnectionOptions } from 'node:tls';
import { type LeftOutFiles, leftOutFilesSummary, noFilesLeftOut } from '../leftOut.js';
import type { Logger } from '../Logger.js';
import { hasAcceptedSignature, readSignature, type SizeLimits, SizeVerdict, sizeVerdict } from '../scan/IntakeRules.js';
import { cleanText, MESSAGE_MAX, untrusted } from '../untrusted.js';
import type { FtpAccess } from './FtpCredentials.js';
import { FtpFailure, FtpsConnection, FtpUploadError } from './FtpsConnection.js';
import { ftpDirectory } from './remotePath.js';
import type { ManifestEntry, UploadManifest } from './UploadManifest.js';
import { type PlannedFile, type PlannedFolder, planTotals, remoteRelativePath, targetDirectory, type UploadPlan } from './UploadPlan.js';

export enum JobStatus {
    RUNNING = 'running',
    COMPLETED = 'completed',
    COMPLETED_WITH_ERRORS = 'completed_with_errors',
    STOPPED = 'stopped',
}

export interface UploadJobOptions {
    connections: number;
    retriesPerFile: number;
    maxConsecutiveFailures: number;
    tlsOptions: ConnectionOptions;
}

export const DEFAULT_UPLOAD_OPTIONS: UploadJobOptions = {
    connections: 4,
    retriesPerFile: 2,
    maxConsecutiveFailures: 10,
    tlsOptions: {},
};

export interface FileError {
    untrusted: { file: string };
    message: string;
}

export interface JobProgress {
    status: JobStatus;
    files: { total: number; uploaded: number; already_uploaded: number; failed: number; remaining: number };
    bytes: { total: number; uploaded: number };
    rate_bytes_per_second: number;
    eta_seconds: number | null;
    connections: number;
    started_at: string;
    finished_at: string | null;
    stop_reason: string | null;
    errors: FileError[];
    errors_not_listed: number;
    left_out: Record<string, unknown>;
}

/** What a run needs besides the plan. renewAccess gives a newer FTP password after the server refused one. */
export interface UploadJobDependencies {
    access: FtpAccess;
    renewAccess: (refused: FtpAccess) => Promise<FtpAccess>;
    manifest: UploadManifest;
    limits: SizeLimits | null;
    logger: Logger;
    redact: (text: string) => string;
}

interface WorkItem {
    folder: PlannedFolder;
    file: PlannedFile;
}

interface WorkerState {
    connection: FtpsConnection | null;
    loginAccess: FtpAccess | null;
    directory: string | null;
    inFlightBytes: number;
}

interface RateSample {
    at: number;
    bytes: number;
}

enum TransferOutcome {
    UPLOADED,
    ALREADY_THERE,
    NAME_TAKEN,
}

const NAME_TAKEN_MESSAGE = 'A different file with this name is already in the event\'s FTP folder. It was not overwritten.';
const REFUSED_AFTER_ROTATION_MESSAGE = 'The FTP server refused this app\'s FTP login, even with a new password from '
    + 'EventPhotos IO, so the upload stopped. The login may be locked because the connection is paused, or it was removed. '
    + 'Check Connected apps and the FTP page in the EventPhotos IO dashboard.';
const ROTATION_FAILED_MESSAGE = 'The FTP server refused this app\'s FTP login and EventPhotos IO could not give it a new '
    + 'password, so the upload stopped:';
const MAX_LISTED_ERRORS = 50;
const RATE_WINDOW_MS = 10_000;
const MILLISECONDS = 1000;
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

class LocalFileChangedError extends Error {
    constructor() {
        super('The file changed, moved or became a link after the plan was made. Plan again to include it.');
    }
}

class ContentMismatchError extends Error {}

function isPlannedFile(stats: BigIntStats, file: PlannedFile): boolean {
    return String(stats.ino) === file.ino && String(stats.dev) === file.dev && Number(stats.size) === file.size
        && Number(stats.mtimeMs) === file.mtimeMs;
}

/**
 * One run of an approved plan: up to `connections` parallel FTPS connections take files from a shared queue. Files the
 * manifest records as done are skipped; a remote file of the same name and size counts as done; a different remote
 * file of the same name is never overwritten unless the manifest shows this companion started it. A refused FTP login
 * gets one new password (rotate_ftp_sublogin); a second refusal, storage refusals and TLS problems stop the whole run.
 */
export class UploadJob {
    private readonly items: WorkItem[];
    private readonly workers: WorkerState[] = [];
    private readonly errors: FileError[] = [];
    private readonly leftOut: LeftOutFiles = noFilesLeftOut();
    private readonly samples: RateSample[] = [];
    private readonly startedAt = new Date();
    private readonly totalBytes: number;
    private next = 0;
    private uploaded = 0;
    private alreadyUploaded = 0;
    private failed = 0;
    private bytesDone = 0;
    private consecutiveFailures = 0;
    private errorsNotListed = 0;
    private stopReason: string | null = null;
    private finishedAt: Date | null = null;
    private connectionsUsed = 0;
    private access: FtpAccess;
    private renewal: Promise<void> | null = null;
    private renewalSettled = false;
    private readonly manifest: UploadManifest;
    private readonly limits: SizeLimits | null;
    private readonly logger: Logger;
    private readonly redact: (text: string) => string;

    constructor(
        readonly plan: UploadPlan,
        private readonly dependencies: UploadJobDependencies,
        private readonly options: UploadJobOptions = DEFAULT_UPLOAD_OPTIONS,
    ) {
        this.access = dependencies.access;
        this.manifest = dependencies.manifest;
        this.limits = dependencies.limits;
        this.logger = dependencies.logger;
        this.redact = dependencies.redact;
        this.items = plan.folders.flatMap((folder) => folder.files.map((file) => ({ folder, file })));
        this.totalBytes = planTotals(plan).bytes;
    }

    get finished(): boolean {
        return this.finishedAt !== null;
    }

    /** Runs to the end; never rejects. */
    async run(): Promise<void> {
        const workerCount = Math.max(1, Math.min(this.options.connections, this.items.length));
        this.logger.info(`Upload started: ${this.items.length} photos over ${workerCount} FTPS connections.`);
        try {
            await Promise.all(Array.from({ length: workerCount }, () => this.work()));
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            this.stopReason ??= `The upload stopped unexpectedly: ${cleanText(this.redact(detail), MESSAGE_MAX)}`;
        } finally {
            this.finishedAt = new Date();
            this.logger.info(`Upload ${this.status()}: ${this.uploaded} uploaded, ${this.alreadyUploaded} already uploaded, ${this.failed} failed.`);
        }
    }

    progress(): JobProgress {
        const uploadedBytes = this.bytesDone + this.workers.reduce((sum, worker) => sum + worker.inFlightBytes, 0);
        const rate = this.finished ? 0 : this.rate(uploadedBytes);
        const leftOut = this.leftOut.contentMismatches.length + this.leftOut.noCaptureDate.length + this.leftOut.tooSmall.length + this.leftOut.tooLarge.length;
        const remainingFiles = this.items.length - this.uploaded - this.alreadyUploaded - this.failed - leftOut;
        const remainingBytes = Math.max(0, this.totalBytes - uploadedBytes);
        return {
            status: this.status(),
            files: {
                total: this.items.length,
                uploaded: this.uploaded,
                already_uploaded: this.alreadyUploaded,
                failed: this.failed,
                remaining: Math.max(0, remainingFiles),
            },
            bytes: { total: this.totalBytes, uploaded: uploadedBytes },
            rate_bytes_per_second: Math.round(rate),
            eta_seconds: this.finished || rate <= 0 ? null : Math.ceil(remainingBytes / rate),
            connections: this.connectionsUsed,
            started_at: this.startedAt.toISOString(),
            finished_at: this.finishedAt?.toISOString() ?? null,
            stop_reason: this.stopReason,
            errors: [...this.errors],
            errors_not_listed: this.errorsNotListed,
            left_out: leftOutFilesSummary(this.leftOut, this.limits),
        };
    }

    private status(): JobStatus {
        if (!this.finished) {
            return JobStatus.RUNNING;
        }
        if (this.stopReason !== null) {
            return JobStatus.STOPPED;
        }
        return this.failed > 0 ? JobStatus.COMPLETED_WITH_ERRORS : JobStatus.COMPLETED;
    }

    private async work(): Promise<void> {
        const state: WorkerState = { connection: null, loginAccess: null, directory: null, inFlightBytes: 0 };
        this.workers.push(state);
        try {
            for (let item = this.take(); item !== null; item = this.take()) {
                await this.process(item, state);
            }
        } finally {
            state.connection?.close();
            state.inFlightBytes = 0;
        }
    }

    private take(): WorkItem | null {
        if (this.stopReason !== null || this.next >= this.items.length) {
            return null;
        }
        return this.items[this.next++] ?? null;
    }

    private async process(item: WorkItem, state: WorkerState): Promise<void> {
        const entry: ManifestEntry = {
            event_id: this.plan.eventId,
            path: remoteRelativePath(item.folder, item.file),
            size: item.file.size,
            mtime_ms: item.file.mtimeMs,
        };
        if (this.manifest.isDone(entry)) {
            this.alreadyUploaded++;
            return;
        }
        const size = sizeVerdict(item.file.size, this.limits);
        if (size !== SizeVerdict.WITHIN_LIMITS) {
            (size === SizeVerdict.TOO_SMALL ? this.leftOut.tooSmall : this.leftOut.tooLarge).push(item.file.localName);
            return;
        }
        for (let attempt = 0; ; attempt++) {
            try {
                const outcome = await this.transfer(item, entry, state);
                if (outcome === TransferOutcome.NAME_TAKEN) {
                    this.fileFailed(item, NAME_TAKEN_MESSAGE);
                    return;
                }
                if (outcome === TransferOutcome.UPLOADED) {
                    this.bytesDone += item.file.size;
                    this.uploaded++;
                } else {
                    this.alreadyUploaded++;
                }
                this.consecutiveFailures = 0;
                this.sample();
                return;
            } catch (error) {
                state.inFlightBytes = 0;
                if (error instanceof ContentMismatchError) {
                    this.leftOut.contentMismatches.push(item.file.localName);
                    return;
                }
                if (error instanceof LocalFileChangedError) {
                    this.fileFailed(item, error.message);
                    return;
                }
                const failure = error instanceof FtpUploadError ? error : new FtpUploadError(FtpFailure.NETWORK);
                if (failure.failure === FtpFailure.LOGIN_REFUSED) {
                    if (await this.loginRenewed(state.loginAccess)) {
                        this.dropConnection(state);
                        continue;
                    }
                    return;
                }
                if (failure.isFatal) {
                    this.stop(failure);
                    return;
                }
                if (failure.failure === FtpFailure.FILE_REFUSED || attempt >= this.options.retriesPerFile) {
                    this.fileFailed(item, this.describe(failure));
                    return;
                }
                this.dropConnection(state);
            }
        }
    }

    private dropConnection(state: WorkerState): void {
        state.connection?.close();
        state.connection = null;
        state.directory = null;
    }

    /**
     * After the FTP server refused a login: true when the run now holds a newer password to retry with (rotated once,
     * shared by every connection); false when the run has stopped because the rotated password was refused too.
     */
    private async loginRenewed(refused: FtpAccess | null): Promise<boolean> {
        if (refused === null || refused !== this.access) {
            return true;
        }
        if (this.renewalSettled) {
            this.stopWith(REFUSED_AFTER_ROTATION_MESSAGE);
            return false;
        }
        this.renewal ??= this.dependencies.renewAccess(refused)
            .then((access) => {
                this.access = access;
            })
            .finally(() => {
                this.renewalSettled = true;
            });
        try {
            await this.renewal;
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            this.stopWith(`${ROTATION_FAILED_MESSAGE} ${detail}`);
            return false;
        }
        return this.access !== refused;
    }

    private async transfer(item: WorkItem, entry: ManifestEntry, state: WorkerState): Promise<TransferOutcome> {
        const handle = await this.openUnchanged(item.file);
        try {
            const connection = await this.connection(state);
            const directory = ftpDirectory(this.access.eventsRoot, targetDirectory(item.folder.target));
            if (state.directory !== directory) {
                await connection.changeDirectory(directory);
                state.directory = directory;
            }

            const existing = await connection.remoteSize(item.file.remoteName);
            if (existing === item.file.size) {
                await this.manifest.markDone(entry);
                return TransferOutcome.ALREADY_THERE;
            }
            if (existing !== null && !this.manifest.wasStarted(entry)) {
                return TransferOutcome.NAME_TAKEN;
            }

            await this.manifest.markStarted(entry);
            const planned = handle.createReadStream({ start: 0, end: item.file.size - 1, autoClose: false });
            await connection.store(planned, item.file.remoteName, (bytes) => {
                state.inFlightBytes = bytes;
                this.sample();
            });
        } finally {
            await handle.close().catch(() => undefined);
        }
        await this.manifest.markDone(entry);
        state.inFlightBytes = 0;
        return TransferOutcome.UPLOADED;
    }

    private async connection(state: WorkerState): Promise<FtpsConnection> {
        if (state.connection === null || state.connection.closed) {
            state.loginAccess = this.access;
            state.connection = await FtpsConnection.open(this.access.endpoint, this.options.tlsOptions);
            state.directory = null;
            this.connectionsUsed = Math.max(this.connectionsUsed, this.workers.filter((worker) => worker.connection !== null).length);
        }
        return state.connection;
    }

    /**
     * Opens the local file read-only, refusing it if it is no longer the regular file the plan measured (same file
     * identity, size and modification time), or if its first bytes are not JPEG or TIFF (the intake removes such files,
     * and repeated removals turn the FTP login off). Only the planned number of bytes is ever read from it.
     */
    private async openUnchanged(file: PlannedFile): Promise<FileHandle> {
        const before = await lstat(file.localPath, { bigint: true }).catch(() => null);
        if (before === null || !before.isFile() || !isPlannedFile(before, file)) {
            throw new LocalFileChangedError();
        }
        const handle = await open(file.localPath, constants.O_RDONLY | NO_FOLLOW).catch(() => null);
        if (handle === null) {
            throw new LocalFileChangedError();
        }
        if (!isPlannedFile(await handle.stat({ bigint: true }), file)) {
            await handle.close();
            throw new LocalFileChangedError();
        }
        if (!hasAcceptedSignature(await readSignature(handle))) {
            await handle.close();
            throw new ContentMismatchError();
        }
        return handle;
    }

    private fileFailed(item: WorkItem, message: string): void {
        this.failed++;
        this.consecutiveFailures++;
        if (this.errors.length < MAX_LISTED_ERRORS) {
            this.errors.push({ ...untrusted({ file: item.file.localName }), message: cleanText(this.redact(message), MESSAGE_MAX) });
        } else {
            this.errorsNotListed++;
        }
        if (this.consecutiveFailures >= this.options.maxConsecutiveFailures && this.stopReason === null) {
            this.stopReason = `${this.consecutiveFailures} photos in a row could not be uploaded, so the upload stopped. The last problem: ${cleanText(this.redact(message), MESSAGE_MAX)}`;
        }
    }

    private stop(failure: FtpUploadError): void {
        this.stopWith(this.describe(failure));
    }

    private stopWith(reason: string): void {
        if (this.stopReason === null) {
            this.stopReason = cleanText(this.redact(reason), MESSAGE_MAX);
            this.logger.warn('Upload stopped.');
        }
    }

    private describe(failure: FtpUploadError): string {
        return failure.detail === null ? failure.message : `${failure.message} (FTP server: ${failure.detail})`;
    }

    private sample(): void {
        const now = Date.now();
        const bytes = this.bytesDone + this.workers.reduce((sum, worker) => sum + worker.inFlightBytes, 0);
        this.samples.push({ at: now, bytes });
        while (this.samples.length > 2 && (this.samples[0]?.at ?? now) < now - RATE_WINDOW_MS) {
            this.samples.shift();
        }
    }

    private rate(currentBytes: number): number {
        const oldest = this.samples[0];
        if (oldest === undefined) {
            return 0;
        }
        const elapsed = (Date.now() - oldest.at) / MILLISECONDS;
        return elapsed <= 0 ? 0 : Math.max(0, currentBytes - oldest.bytes) / elapsed;
    }
}
