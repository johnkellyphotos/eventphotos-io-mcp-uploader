import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { type CallToolResult, ElicitRequestSchema, type ElicitRequest } from '@modelcontextprotocol/sdk/types.js';
import type { BrowserOpener } from '../../src/auth/browser.js';
import { KeychainUnavailableError, type SecretStore } from '../../src/auth/Keychain.js';
import { type Companion, createCompanion } from '../../src/companion.js';
import { Logger } from '../../src/Logger.js';
import { PathPolicy } from '../../src/scan/PathPolicy.js';
import { DEFAULT_UPLOAD_OPTIONS, type UploadJobOptions } from '../../src/upload/UploadJob.js';
import { testCertificate } from './certificate.js';
import { FakeFtpsServer, type FakeFtpsOptions } from './FakeFtpsServer.js';
import { FakeRemoteServer } from './FakeRemoteServer.js';

export const DRAFT_EVENT_ID = 7;
export const LIVE_EVENT_ID = 8;
export const UNKNOWN_EVENT_ID = 9;
const NO_SUCH_EVENT = 'No event with that id on this account.';
export const FTP_USERNAME = 'owner-mcp-1';
const JPEG_START = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
const EXIF_DATE = '2026:05:02 09:41:00\0';

/** A TIFF block whose Exif IFD holds DateTimeOriginal, as a camera writes it, in either byte order. */
export function exifTiff(date: string = EXIF_DATE, little = true): Buffer {
    const dateBytes = Buffer.from(date, 'latin1');
    const tiff = Buffer.alloc(8 + 2 + 12 + 4 + 2 + 12 + 4 + dateBytes.length);
    const u16 = (value: number, at: number) => (little ? tiff.writeUInt16LE(value, at) : tiff.writeUInt16BE(value, at));
    const u32 = (value: number, at: number) => (little ? tiff.writeUInt32LE(value, at) : tiff.writeUInt32BE(value, at));
    tiff.write(little ? 'II' : 'MM', 0, 'latin1');
    u16(42, 2);
    u32(8, 4);
    u16(1, 8);
    u16(0x8769, 10);
    u16(4, 12);
    u32(1, 14);
    u32(26, 18);
    u32(0, 22);
    u16(1, 26);
    u16(0x9003, 28);
    u16(2, 30);
    u32(dateBytes.length, 32);
    u32(44, 36);
    u32(0, 40);
    dateBytes.copy(tiff, 44);
    return tiff;
}

/** A JPEG SOI followed by an APP1 Exif segment carrying exifTiff(). */
export function exifJpegStart(date: string = EXIF_DATE): Buffer {
    const payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), exifTiff(date)]);
    const length = Buffer.alloc(2);
    length.writeUInt16BE(payload.length + 2);
    return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), length, payload]);
}

export class MemorySecrets implements SecretStore {
    readonly values = new Map<string, string>();

    async get(account: string): Promise<string | null> {
        return this.values.get(account) ?? null;
    }

    async set(account: string, value: string): Promise<void> {
        this.values.set(account, value);
    }

    async delete(account: string): Promise<void> {
        this.values.delete(account);
    }
}

export class NoKeychain implements SecretStore {
    attempts = 0;

    async get(): Promise<string | null> {
        this.attempts++;
        throw new KeychainUnavailableError();
    }

    async set(): Promise<void> {
        this.attempts++;
        throw new KeychainUnavailableError();
    }

    async delete(): Promise<void> {
        this.attempts++;
        throw new KeychainUnavailableError();
    }
}

function visit(url: string): Promise<string | undefined> {
    return new Promise((resolve, reject) => {
        get(url, { agent: false }, (response) => {
            response.resume();
            response.on('end', () => resolve(response.headers.location));
        }).on('error', reject);
    });
}

/** Plays the user's browser: follows the authorization redirect back to the companion's loopback listener. */
export const testBrowser: BrowserOpener = async (url) => {
    const location = await visit(url);
    if (location !== undefined) {
        await visit(location);
    }
};

export async function temporaryDirectory(prefix: string): Promise<string> {
    return realpath(await mkdtemp(path.join(os.tmpdir(), `epio-${prefix}-`)));
}

export async function writePhoto(folder: string, name: string, bytes = 2048, mtime?: Date, exif = true): Promise<string> {
    await mkdir(folder, { recursive: true });
    const file = path.join(folder, name);
    const start = exif ? exifJpegStart() : JPEG_START;
    await writeFile(file, Buffer.concat([start, randomBytes(Math.max(0, bytes - start.length))]));
    if (mtime !== undefined) {
        await utimes(file, mtime, mtime);
    }
    return file;
}

/** Every file under a folder, recursively, with its content. */
export async function filesUnder(folder: string): Promise<Array<{ path: string; content: Buffer }>> {
    const found: Array<{ path: string; content: Buffer }> = [];
    for (const entry of await readdir(folder, { withFileTypes: true })) {
        const full = path.join(folder, entry.name);
        if (entry.isDirectory()) {
            found.push(...await filesUnder(full));
        } else if (entry.isFile()) {
            found.push({ path: full, content: await readFile(full) });
        }
    }
    return found;
}

export function data(result: CallToolResult): Record<string, unknown> {
    if (result.isError === true) {
        throw new Error(`Tool error: ${JSON.stringify(result.content)}`);
    }
    return result.structuredContent as Record<string, unknown>;
}

export function errorText(result: CallToolResult): string {
    if (result.isError !== true) {
        throw new Error(`Expected a tool error, got ${JSON.stringify(result.structuredContent)}`);
    }
    return result.content.map((part) => (part.type === 'text' ? part.text : '')).join(' ');
}

export enum ElicitationMode {
    ACCEPT = 'accept',
    DECLINE = 'decline',
    CANCEL = 'cancel',
    UNREADABLE = 'unreadable',
    UNSUPPORTED = 'unsupported',
}

export interface HarnessOptions {
    elicitation?: ElicitationMode;
    ftp?: Partial<FakeFtpsOptions>;
    secrets?: SecretStore;
    trustCertificate?: boolean;
    imageFolders?: FakeImageFolder[];
    limits?: UploadLimits;
    certificateHost?: string;
    importedFileTypes?: string[];
}

export interface FakeMonitor {
    monitor_id: number;
    folder_path: string;
    expires_at: string;
}

export interface FakeImageFolder {
    folder_id: number;
    name: string;
    photo_count: number;
    monitors: FakeMonitor[];
}

/** The one saved edit preset the fake server's account has. */
export const EDIT_PRESET_ID = 7;

/** The event as the fake EventPhotos IO server holds it; tests change it to set up each case. */
export interface RemoteEventState {
    folders: FakeImageFolder[];
    settings: { accept_uploads: boolean; max_photos: number; [key: string]: unknown };
    maxPhotosPlan: number;
    creditsPerPhoto: number;
    balance: number;
    warnings: string[];
}

export interface UploadLimits {
    min_file_kb: number;
    max_file_mb: number;
}

export interface Harness {
    remote: FakeRemoteServer;
    ftp: FakeFtpsServer;
    client: Client;
    companion: Companion;
    logs: string[];
    results: CallToolResult[];
    elicitations: ElicitRequest['params'][];
    secrets: SecretStore;
    ftpPassword: string;
    home: string;
    photos: string;
    dataDirectory: string;
    uploadOptions: UploadJobOptions;
    state: RemoteEventState;
    call(name: string, args: Record<string, unknown>): Promise<CallToolResult>;
    setLimits(limits: UploadLimits | undefined): void;
    waitForUpload(planId: string): Promise<Record<string, unknown>>;
    close(): Promise<void>;
}

const FUTURE = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();

export function defaultImageFolders(): FakeImageFolder[] {
    return [
        { folder_id: 3, name: 'Finish', photo_count: 0, monitors: [{ monitor_id: 31, folder_path: 'Home/race/finish', expires_at: FUTURE }] },
        { folder_id: 4, name: 'Start', photo_count: 0, monitors: [{ monitor_id: 41, folder_path: 'Home/race/start', expires_at: FUTURE }] },
    ];
}

function folderKey(name: string): string {
    return name.trim().toLocaleLowerCase();
}

function liveMonitors(folder: FakeImageFolder): FakeMonitor[] {
    return folder.monitors.filter((monitor) => Date.parse(monitor.expires_at) > Date.now());
}

/** list_image_folders, add_image_folder, add_monitored_folder, the upload settings tools and estimate_upload_cost. */
function serveImageFolders(remote: FakeRemoteServer, ftp: FakeFtpsServer, state: RemoteEventState): void {
    const unknownEvent = (args: Record<string, unknown>) => (args.event_id === UNKNOWN_EVENT_ID ? { error: NO_SUCH_EVENT } : null);
    let nextId = 100;
    remote.tools.set('list_image_folders', (args) => unknownEvent(args) ?? { data: {
        event_id: args.event_id,
        folders: state.folders.map((folder, index) => ({
            folder_id: folder.folder_id,
            sort_order: index,
            photo_count: folder.photo_count,
            monitored: folder.monitors.map((monitor) => ({ monitor_id: monitor.monitor_id, expires_at: monitor.expires_at, untrusted: { folder_path: monitor.folder_path } })),
            untrusted: { name: folder.name },
        })),
    } });
    remote.tools.set('add_image_folder', (args) => {
        const name = String(args.name ?? '').trim();
        if (Buffer.byteLength(name) < 2 || Buffer.byteLength(name) > 64) {
            return { error: 'An image folder name is 2 to 64 bytes long.' };
        }
        if (state.folders.some((folder) => folderKey(folder.name) === folderKey(name))) {
            return { error: 'The event already has an image folder with that name.' };
        }
        const folder: FakeImageFolder = { folder_id: nextId++, name, photo_count: 0, monitors: [] };
        state.folders.push(folder);
        return { data: { folder_id: folder.folder_id, untrusted: { name } } };
    });
    remote.tools.set('add_monitored_folder', (args) => {
        const folder = state.folders.find((candidate) => candidate.folder_id === args.folder_id);
        if (folder === undefined) {
            return { error: 'No such image folder.' };
        }
        const existing = liveMonitors(folder)[0];
        const monitor = existing ?? { monitor_id: nextId++, folder_path: `Home/race/${folder.name.toLocaleLowerCase().replace(/[^a-z0-9]+/g, '-')}`, expires_at: FUTURE };
        if (existing === undefined) {
            folder.monitors.push(monitor);
            ftp.directories.add(monitor.folder_path.slice('Home'.length));
        }
        return { data: { monitor_id: monitor.monitor_id, folder_id: folder.folder_id, expires_at: monitor.expires_at, created: existing === undefined, untrusted: { folder_path: monitor.folder_path } } };
    });
    remote.tools.set('get_upload_settings', (args) => unknownEvent(args) ?? { data: {
        ...state.settings,
        limits: { max_photos_plan: state.maxPhotosPlan },
        credits_per_photo: { base: state.creditsPerPhoto },
        credits_per_photo_at_these_settings: state.creditsPerPhoto,
        edit_preset_id: state.settings.edit_preset_id ?? null,
        edit_preset_options: [{ preset_id: EDIT_PRESET_ID, untrusted: { name: 'Bright finish' }, summary: 'Edited' }],
        keep_original: state.settings.keep_original ?? false,
    } });
    remote.tools.set('update_upload_settings', (args) => {
        const { event_id: _eventId, ...changes } = args;
        Object.assign(state.settings, changes);
        return { data: { ...state.settings } };
    });
    remote.tools.set('estimate_upload_cost', (args) => {
        const count = Number(args.photo_count);
        const total = count * state.creditsPerPhoto;
        const existing = state.folders.reduce((sum, folder) => sum + folder.photo_count, 0);
        return { data: {
            photo_count: count,
            credits_per_photo: state.creditsPerPhoto,
            total_credits: total,
            balance: state.balance,
            shortfall: Math.max(0, total - state.balance),
            accept_uploads: state.settings.accept_uploads,
            max_photos: state.settings.max_photos,
            photos_over_max: Math.max(0, existing + count - state.settings.max_photos),
            warnings: state.warnings,
        } };
    });
}

export async function startHarness(options: HarnessOptions = {}): Promise<Harness> {
    const certificate = await testCertificate(options.certificateHost);
    const ftpPassword = `ftp-secret-${randomBytes(12).toString('hex')}`;
    const ftp = new FakeFtpsServer({
        certificate,
        username: FTP_USERNAME,
        password: ftpPassword,
        directories: ['/race', '/race/finish', '/race/start'],
        storeDelayMs: 30,
        ...options.ftp,
    });
    await ftp.start();

    const remote = new FakeRemoteServer();
    await remote.start();
    let subloginCreated = false;
    let limits = options.limits;
    const state: RemoteEventState = {
        folders: options.imageFolders ?? defaultImageFolders(),
        settings: { accept_uploads: true, max_photos: 10_000 },
        maxPhotosPlan: 50_000,
        creditsPerPhoto: 1,
        balance: 100_000,
        warnings: [],
    };
    serveImageFolders(remote, ftp, state);
    remote.tools.set('get_upload_target', (args) => {
        if (args.event_id === UNKNOWN_EVENT_ID) {
            return { error: NO_SUCH_EVENT };
        }
        const live = args.event_id === LIVE_EVENT_ID;
        return { data: {
            event: { event_id: args.event_id, status: live ? 'Live' : 'Draft', is_draft: !live, untrusted: { event_name: 'City Race 2026' } },
            ftp: { ready: true, state: 'ready', summary: 'FTP is ready.', host: 'localhost', port: ftp.port, use_tls: true },
            monitored_folders: state.folders.flatMap((folder) => folder.monitors.map((monitor) => ({
                category_id: folder.folder_id,
                expires_at: monitor.expires_at,
                deletes_originals: false,
                untrusted: { folder_path: monitor.folder_path, category: folder.name },
            }))),
            categories: state.folders.map((folder) => ({ category_id: folder.folder_id, untrusted: { name: folder.name } })),
            image_folders: state.folders.map((folder) => ({ folder_id: folder.folder_id, untrusted: { name: folder.name } })),
            upload_settings: { accept_uploads: state.settings.accept_uploads, max_photos: state.settings.max_photos },
            ftp_manager_url: `${remote.origin}/Dashboard/ftp-manager/`,
            ...(limits === undefined ? {} : { limits }),
            ...(options.importedFileTypes === undefined ? {} : { imported_file_types: options.importedFileTypes }),
        } };
    });
    const sublogin = (password: string | null, created: boolean) => ({ data: {
        host: 'localhost', port: ftp.port, tls: 'explicit', username: FTP_USERNAME, password, events_root: '/', sublogin_id: 11, created,
    } });
    remote.tools.set('get_ftp_sublogin', () => {
        const first = !subloginCreated;
        subloginCreated = true;
        return sublogin(first ? ftpPassword : null, first);
    });
    remote.tools.set('rotate_ftp_sublogin', () => sublogin(ftpPassword, false));
    remote.tools.set('get_intake_status', (args) => ({ data: { event: { event_id: args.event_id }, received: 0, blocked: [], intake_page: `${remote.origin}/Dashboard/event/${String(args.event_id)}/#intake` } }));
    remote.tools.set('get_event_links', (args) => ({ data: { event: { event_id: args.event_id }, dashboard: `${remote.origin}/Dashboard/event/${String(args.event_id)}/` } }));
    remote.tools.set('list_events', () => ({ data: { total: 1, offset: 0, events: [{ event_id: DRAFT_EVENT_ID, status: 'Draft', untrusted: { event_name: 'City Race 2026' } }] } }));

    const home = await temporaryDirectory('home');
    const photos = await temporaryDirectory('photos');
    const dataDirectory = await temporaryDirectory('data');
    const logs: string[] = [];
    const secrets = options.secrets ?? new MemorySecrets();
    const uploadOptions: UploadJobOptions = { ...DEFAULT_UPLOAD_OPTIONS, tlsOptions: options.trustCertificate === false ? {} : { ca: certificate.cert } };
    const companion = createCompanion({
        serverUrl: remote.mcpUrl,
        secrets,
        dataDirectory,
        policy: PathPolicy.forThisMachine(process.env, home),
        logger: new Logger((line) => logs.push(line)),
        openBrowser: testBrowser,
        uploadOptions,
        signInWaitMs: 10_000,
    });

    const elicitation = options.elicitation ?? ElicitationMode.UNSUPPORTED;
    const client = new Client({ name: 'test-app', version: '1.0.0' }, { capabilities: elicitation === ElicitationMode.UNSUPPORTED ? {} : { elicitation: {} } });
    const elicitations: ElicitRequest['params'][] = [];
    if (elicitation !== ElicitationMode.UNSUPPORTED) {
        client.setRequestHandler(ElicitRequestSchema, async (request) => {
            elicitations.push(request.params);
            switch (elicitation) {
                case ElicitationMode.ACCEPT: return { action: 'accept', content: { start_upload: true } };
                case ElicitationMode.CANCEL: return { action: 'cancel' };
                case ElicitationMode.UNREADABLE: return { action: 'accept', content: { start_upload: 'true' } };
                default: return { action: 'decline' };
            }
        });
    }
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await companion.server.connect(serverTransport);
    await client.connect(clientTransport);

    const results: CallToolResult[] = [];
    const call = async (name: string, args: Record<string, unknown>) => {
        const result = await client.callTool({ name, arguments: args }) as CallToolResult;
        results.push(result);
        return result;
    };

    return {
        remote, ftp, client, companion, logs, results, elicitations, secrets, ftpPassword, home, photos, dataDirectory, uploadOptions, state, call,
        setLimits(next: UploadLimits | undefined) {
            limits = next;
        },
        waitForUpload: (planId: string) => waitForUpload(call, planId),
        async close() {
            await client.close();
            await companion.close();
            await remote.close();
            await ftp.close();
            for (const folder of [home, photos, dataDirectory]) {
                await rm(folder, { recursive: true, force: true });
            }
        },
    };
}

async function waitForUpload(call: Harness['call'], planId: string): Promise<Record<string, unknown>> {
    const deadline = Date.now() + 30_000;
    for (;;) {
        const progress = data(await call('upload_progress', { plan_id: planId })).progress as Record<string, unknown>;
        if (progress.status !== 'running' || Date.now() > deadline) {
            return progress;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
}

/** A second companion process for the same user: same keychain, same app-data folder, same server. */
export async function startCompanionSharing(original: Harness): Promise<Harness> {
    const companion = createCompanion({
        serverUrl: original.remote.mcpUrl,
        secrets: original.secrets,
        dataDirectory: original.dataDirectory,
        policy: PathPolicy.forThisMachine(process.env, original.home),
        logger: new Logger(() => undefined),
        openBrowser: testBrowser,
        uploadOptions: original.uploadOptions,
        signInWaitMs: 10_000,
    });
    const client = new Client({ name: 'second-app', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await companion.server.connect(serverTransport);
    await client.connect(clientTransport);
    const call: Harness['call'] = async (name, args) => client.callTool({ name, arguments: args }) as Promise<CallToolResult>;
    return {
        ...original,
        client,
        companion,
        call,
        waitForUpload: (planId: string) => waitForUpload(call, planId),
        close: async () => {
            await client.close();
            await companion.close();
        },
    };
}

export async function exists(target: string): Promise<boolean> {
    return stat(target).then(() => true, () => false);
}
