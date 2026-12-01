import { appendFile, chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { serverKey } from '../config.js';

export enum ManifestState {
    STARTED = 'started',
    DONE = 'done',
}

export interface ManifestEntry {
    event_id: number;
    path: string;
    size: number;
    mtime_ms: number;
}

interface ManifestLine extends ManifestEntry {
    state: ManifestState;
    at: string;
}

const MANIFEST_DIRECTORY = 'manifests';
const MANIFEST_EXTENSION = '.jsonl';
const COMPACTING_SUFFIX = '.compacting';
const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;
const LINE_BREAK = '\n';
const COMPACT_WHEN_LINES_PER_ENTRY = 2;

function keyOf(entry: ManifestEntry): string {
    return JSON.stringify([entry.event_id, entry.path, entry.size, entry.mtime_ms]);
}

function isManifestLine(value: unknown): value is ManifestLine {
    const line = value as ManifestLine;
    return typeof line === 'object' && line !== null && Number.isInteger(line.event_id) && typeof line.path === 'string'
        && Number.isInteger(line.size) && Number.isInteger(line.mtime_ms)
        && (line.state === ManifestState.STARTED || line.state === ManifestState.DONE);
}

/**
 * The resume record: one JSON object per line, under the OS app-data folder, one file per EventPhotos IO server.
 * A file is identified by event, remote path (relative to the events root), size and modification time; a rerun skips
 * files recorded as done. "started" marks a transfer that may have left a partial file on the server, the only remote
 * file the companion will overwrite. Holds no passwords or tokens.
 */
export class UploadManifest {
    private readonly states = new Map<string, ManifestState>();
    private writes: Promise<void> = Promise.resolve();

    private constructor(private readonly file: string) {}

    static async open(dataDirectory: string, serverUrl: URL): Promise<UploadManifest> {
        const directory = path.join(dataDirectory, MANIFEST_DIRECTORY);
        await mkdir(directory, { recursive: true, mode: DIRECTORY_MODE });
        await chmod(directory, DIRECTORY_MODE);
        const manifest = new UploadManifest(path.join(directory, serverKey(serverUrl) + MANIFEST_EXTENSION));
        await manifest.load();
        return manifest;
    }

    isDone(entry: ManifestEntry): boolean {
        return this.states.get(keyOf(entry)) === ManifestState.DONE;
    }

    wasStarted(entry: ManifestEntry): boolean {
        return this.states.get(keyOf(entry)) === ManifestState.STARTED;
    }

    markStarted(entry: ManifestEntry): Promise<void> {
        return this.record(entry, ManifestState.STARTED);
    }

    markDone(entry: ManifestEntry): Promise<void> {
        return this.record(entry, ManifestState.DONE);
    }

    private record(entry: ManifestEntry, state: ManifestState): Promise<void> {
        this.states.set(keyOf(entry), state);
        const line: ManifestLine = { event_id: entry.event_id, path: entry.path, size: entry.size, mtime_ms: entry.mtime_ms, state, at: new Date().toISOString() };
        const write = this.writes.then(() => appendFile(this.file, JSON.stringify(line) + LINE_BREAK, { mode: FILE_MODE }));
        this.writes = write.catch(() => undefined);
        return write;
    }

    private async load(): Promise<void> {
        let text: string;
        try {
            text = await readFile(this.file, 'utf8');
        } catch {
            return;
        }
        await chmod(this.file, FILE_MODE).catch(() => undefined);
        const lines = text.split(LINE_BREAK).filter((line) => line !== '');
        const entries = new Map<string, ManifestLine>();
        for (const raw of lines) {
            try {
                const parsed: unknown = JSON.parse(raw);
                if (isManifestLine(parsed)) {
                    entries.set(keyOf(parsed), parsed);
                    this.states.set(keyOf(parsed), parsed.state);
                }
            } catch {
                continue;
            }
        }
        if (lines.length > COMPACT_WHEN_LINES_PER_ENTRY * Math.max(entries.size, 1)) {
            const compacted = [...entries.values()].map((line) => JSON.stringify(line) + LINE_BREAK).join('');
            const temporary = this.file + COMPACTING_SUFFIX;
            await writeFile(temporary, compacted, { mode: FILE_MODE });
            await rename(temporary, this.file);
        }
    }
}
