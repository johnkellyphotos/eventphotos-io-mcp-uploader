export const KEYCHAIN_SERVICE = 'eventphotos-mcp-uploader';

export const KEYCHAIN_UNAVAILABLE_MESSAGE =
    'No OS keychain is available, so the tools of the EventPhotos IO upload companion that talk to EventPhotos IO '
    + '(plan_upload, upload_photos, list_events, get_intake_status, get_event_links) will not run until a keychain is '
    + 'available. It keeps its EventPhotos IO sign-in only in the operating system keychain (macOS Keychain, Windows Credential Manager, or a Secret Service '
    + 'keyring such as GNOME Keyring or KWallet on Linux) and never in a file. Install or unlock a keyring, then try again.';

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
        this.entryFactory ??= import('@napi-rs/keyring').then(({ AsyncEntry }) => (account: string) =>
            new AsyncEntry(KEYCHAIN_SERVICE, account, { linux: { store: LINUX_STORE } }));
        return this.entryFactory;
    }
}
