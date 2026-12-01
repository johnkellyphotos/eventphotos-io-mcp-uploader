import { randomBytes } from 'node:crypto';
import { link, mkdir, open, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';

export const REFRESH_LOCK_STALE_MS = 60_000;

const WAIT_MS = REFRESH_LOCK_STALE_MS + 10_000;
const POLL_MS = 100;
const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;
const CREATE_EXCLUSIVE = 'wx';
const ALREADY_EXISTS = 'EEXIST';
const STALE_SUFFIX = '.stale-';
const SUFFIX_BYTES = 6;

export class RefreshLockTimeoutError extends Error {
    constructor() {
        super('Another EventPhotos IO upload companion has been renewing the shared sign-in or FTP password for over a minute. Try again shortly.');
    }
}

function errorCode(error: unknown): string | undefined {
    return error instanceof Error && 'code' in error ? String((error as NodeJS.ErrnoException).code) : undefined;
}

/**
 * A lock file shared by every companion process of this user, so only one of them renews a shared credential at a time
 * (a refresh token is single use; a rotated FTP password replaces the old one). Created with O_EXCL; a lock older than
 * REFRESH_LOCK_STALE_MS is left by a process that died and is broken.
 */
export class RefreshLock {
    constructor(
        private readonly file: string,
        private readonly staleMs: number = REFRESH_LOCK_STALE_MS,
        private readonly waitMs: number = WAIT_MS,
    ) {}

    async hold<T>(body: () => Promise<T>): Promise<T> {
        await this.acquire();
        try {
            return await body();
        } finally {
            await rm(this.file, { force: true });
        }
    }

    private async acquire(): Promise<void> {
        await mkdir(path.dirname(this.file), { recursive: true, mode: DIRECTORY_MODE });
        const deadline = Date.now() + this.waitMs;
        for (;;) {
            try {
                const handle = await open(this.file, CREATE_EXCLUSIVE, FILE_MODE);
                await handle.writeFile(String(process.pid));
                await handle.close();
                return;
            } catch (error) {
                if (errorCode(error) !== ALREADY_EXISTS) {
                    throw error;
                }
            }
            await this.breakIfStale();
            if (Date.now() > deadline) {
                throw new RefreshLockTimeoutError();
            }
            await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        }
    }

    /** Moves a stale lock aside atomically; if it turns out a fresh lock was moved instead, puts it back. */
    private async breakIfStale(): Promise<void> {
        const seen = await stat(this.file).catch(() => null);
        if (seen === null || Date.now() - seen.mtimeMs <= this.staleMs) {
            return;
        }
        const aside = `${this.file}${STALE_SUFFIX}${randomBytes(SUFFIX_BYTES).toString('hex')}`;
        try {
            await rename(this.file, aside);
        } catch {
            return;
        }
        const moved = await stat(aside).catch(() => null);
        if (moved !== null && moved.ino !== seen.ino) {
            await link(aside, this.file).catch(() => undefined);
        }
        await rm(aside, { force: true });
    }
}
