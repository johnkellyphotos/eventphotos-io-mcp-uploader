import { existsSync } from 'node:fs';

export const KEYCHAIN_SERVICE = 'eventphotos-mcp-uploader';

export const KEYCHAIN_UNAVAILABLE_MESSAGE =
    'No OS keychain is available, so the tools of the EventPhotos IO upload companion that talk to EventPhotos IO '
    + '(plan_upload, upload_photos, list_events, get_intake_status, get_event_links) will not run until a keychain is '
    + 'available. It keeps its EventPhotos IO sign-in only in the operating system keychain (macOS Keychain, Windows Credential Manager, or a Secret Service '
    + 'keyring such as GNOME Keyring or KWallet on Linux) and never in a file. Install or unlock a keyring, then try again. On Linux, '
    + 'if the keyring is unlocked but still not found, the app that started the companion has no session bus: start it from a '
    + 'desktop session (or set DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/<uid>/bus in its environment).';

export class KeychainUnavailableError extends Error {
    constructor() {
        super(KEYCHAIN_UNAVAILABLE_MESSAGE);
    }
}

/** Secrets kept in the OS keychain under KEYCHAIN_SERVICE. Every failure to reach the keychain is a KeychainUnavailableError. */
export interface SecretStore {
    get(account: string): Promise<string | null>;
    set(account: string, value: string): Promise<void>;
    delete(account: string): Promise<void>;
}

const LINUX_STORE = 'secret-service';
const SESSION_BUS_VARIABLE = 'DBUS_SESSION_BUS_ADDRESS';
const LINUX = 'linux';

/**
 * Apps launched from a desktop menu or a service sometimes start without the session bus address, and the Secret Service
 * cannot be reached without it. When the standard per-user bus socket exists, use it.
 */
export function ensureSessionBusAddress(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform, exists: (path: string) => boolean = existsSync, uid: number | undefined = process.getuid?.()): string | undefined {
    if (platform !== LINUX || env[SESSION_BUS_VARIABLE] || uid === undefined) {
        return env[SESSION_BUS_VARIABLE];
    }
    const socket = `/run/user/${uid}/bus`;
    if (exists(socket)) {
        env[SESSION_BUS_VARIABLE] = `unix:path=${socket}`;
    }
    return env[SESSION_BUS_VARIABLE];
}

interface KeyringEntry {
    getPassword(): Promise<string | null>;
    setPassword(password: string): Promise<void>;
    deletePassword(): Promise<boolean>;
}

type EntryFactory = (account: string) => KeyringEntry;

/** The OS keychain through @napi-rs/keyring; on Linux pinned to the Secret Service so nothing lands in a file. */
export class OsKeychain implements SecretStore {
    private entryFactory: Promise<EntryFactory> | null = null;

    async get(account: string): Promise<string | null> {
        return this.attempt(async (entry) => entry(account).getPassword());
    }

    async set(account: string, value: string): Promise<void> {
        await this.attempt(async (entry) => entry(account).setPassword(value));
    }

    async delete(account: string): Promise<void> {
        await this.attempt(async (entry) => entry(account).deletePassword());
    }

    private async attempt<T>(action: (entry: EntryFactory) => Promise<T>): Promise<T> {
        try {
            return await action(await this.factory());
        } catch {
            throw new KeychainUnavailableError();
        }
    }

    private factory(): Promise<EntryFactory> {
        ensureSessionBusAddress();
        this.entryFactory ??= import('@napi-rs/keyring').then(({ AsyncEntry }) => (account: string) =>
            new AsyncEntry(KEYCHAIN_SERVICE, account, { linux: { store: LINUX_STORE } }));
        return this.entryFactory;
    }
}
