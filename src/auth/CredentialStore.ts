import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { SecretStore } from './Keychain.js';

enum CredentialKind {
    TOKENS = 'tokens',
    CLIENT = 'client',
}

const ACCOUNT_SEPARATOR = '#';

/**
 * The OAuth tokens and the dynamically registered client for one EventPhotos IO server, kept in the OS keychain and
 * cached in memory. Nothing here is ever written to a file.
 */
export class CredentialStore {
    private cachedTokens: OAuthTokens | null | undefined;
    private cachedClient: OAuthClientInformationMixed | null | undefined;

    constructor(
        private readonly secrets: SecretStore,
        private readonly serverUrl: URL,
    ) {}

    /** Reads the keychain once, so a missing keychain is reported before any work starts. */
    async ensureAvailable(): Promise<void> {
        await this.tokens();
    }

    async tokens(): Promise<OAuthTokens | undefined> {
        if (this.cachedTokens === undefined) {
            this.cachedTokens = await this.read<OAuthTokens>(CredentialKind.TOKENS);
        }
        return this.cachedTokens ?? undefined;
    }

    /** Reads tokens and client again from the keychain: another companion process may have refreshed or signed in. */
    async reload(): Promise<OAuthTokens | undefined> {
        this.cachedTokens = await this.read<OAuthTokens>(CredentialKind.TOKENS);
        this.cachedClient = await this.read<OAuthClientInformationMixed>(CredentialKind.CLIENT);
        return this.cachedTokens ?? undefined;
    }

    async saveTokens(tokens: OAuthTokens): Promise<void> {
        await this.secrets.set(this.account(CredentialKind.TOKENS), JSON.stringify(tokens));
        this.cachedTokens = tokens;
    }

    async clearTokens(): Promise<void> {
        this.cachedTokens = null;
        await this.secrets.delete(this.account(CredentialKind.TOKENS));
    }

    async client(): Promise<OAuthClientInformationMixed | undefined> {
        if (this.cachedClient === undefined) {
            this.cachedClient = await this.read<OAuthClientInformationMixed>(CredentialKind.CLIENT);
        }
        return this.cachedClient ?? undefined;
    }

    async saveClient(client: OAuthClientInformationMixed): Promise<void> {
        await this.secrets.set(this.account(CredentialKind.CLIENT), JSON.stringify(client));
        this.cachedClient = client;
    }

    async clearClient(): Promise<void> {
        this.cachedClient = null;
        await this.secrets.delete(this.account(CredentialKind.CLIENT));
    }

    private async read<T>(kind: CredentialKind): Promise<T | null> {
        const stored = await this.secrets.get(this.account(kind));
        if (stored === null) {
            return null;
        }
        try {
            return JSON.parse(stored) as T;
        } catch {
            return null;
        }
    }

    private account(kind: CredentialKind): string {
        return `${this.serverUrl.href}${ACCOUNT_SEPARATOR}${kind}`;
    }
}
