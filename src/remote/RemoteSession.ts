import { auth, extractWWWAuthenticateParams } from '@modelcontextprotocol/sdk/client/auth.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { OAuthError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { type CallToolResult, McpError } from '@modelcontextprotocol/sdk/types.js';
import type { CompanionOAuthProvider } from '../auth/CompanionOAuthProvider.js';
import type { CredentialStore } from '../auth/CredentialStore.js';
import { KeychainUnavailableError } from '../auth/Keychain.js';
import { SignInFailedError } from '../auth/LoopbackReceiver.js';
import { RefreshLockTimeoutError } from '../auth/RefreshLock.js';
import { SignInRequiredError, type TokenRefresher } from '../auth/TokenRefresher.js';
import { REQUESTED_SCOPES } from '../config.js';
import { cleanText, MESSAGE_MAX } from '../untrusted.js';
import { SERVER_NAME, VERSION } from '../version.js';
import { companionFetch } from './companionFetch.js';
import type { RemoteTool } from './RemoteTool.js';

export const SIGN_IN_WAIT_MS = 45 * 1000;

const AUTHORIZED = 'AUTHORIZED';
const REDIRECT = 'REDIRECT';
const JSON_START = '{';
const UNAUTHORIZED_STATUS = 401;
const MCP_ERROR_PREFIX = /^MCP error -?\d+: /;
const CHALLENGE_REQUEST: RequestInit = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'ping' }),
};

/** A refusal or failure reported by EventPhotos IO, worded for the user. */
export class RemoteRefusalError extends Error {}

export class SignInPendingError extends Error {
    constructor(readonly url: string) {
        super('Finish signing in to EventPhotos IO in the browser window that just opened, then ask again. '
            + `If no window opened, open this address: ${url}`);
    }
}

export interface RemoteCaller {
    callTool(name: RemoteTool, args: Record<string, unknown>): Promise<CallToolResult>;
}

interface SignIn {
    done: Promise<void>;
    url: string;
}

interface ServerErrorBody {
    error?: { message?: unknown } | unknown;
    error_description?: unknown;
    message?: unknown;
}

/** The message EventPhotos IO put in an error body (JSON-RPC error, OAuth error, or plain message), if any. */
function serverMessage(text: string): string | null {
    const start = text.indexOf(JSON_START);
    if (start === -1) {
        return null;
    }
    try {
        const body = JSON.parse(text.slice(start)) as ServerErrorBody;
        const error = body.error as { message?: unknown } | undefined;
        const candidates = [error?.message, body.error_description, body.message, body.error];
        const message = candidates.find((candidate): candidate is string => typeof candidate === 'string' && candidate !== '');
        return message === undefined ? null : cleanText(message, MESSAGE_MAX);
    } catch {
        return null;
    }
}

/**
 * The companion's MCP client connection to the remote EventPhotos IO server (Streamable HTTP). It signs in on first
 * use (the SDK's auth() drives discovery, registration, PKCE and token exchange through CompanionOAuthProvider),
 * renews the token on 401 through TokenRefresher, and signs in again in the browser when the renewal fails.
 */
export class RemoteSession implements RemoteCaller {
    private client: Client | null = null;
    private connecting: Promise<Client> | null = null;
    private starting: Promise<void> | null = null;
    private signIn: SignIn | null = null;

    constructor(
        private readonly serverUrl: URL,
        private readonly provider: CompanionOAuthProvider,
        private readonly credentials: CredentialStore,
        private readonly refresher: TokenRefresher,
        private readonly fetchFn: FetchLike = companionFetch(),
        private readonly signInWaitMs: number = SIGN_IN_WAIT_MS,
    ) {}

    async callTool(name: RemoteTool, args: Record<string, unknown>): Promise<CallToolResult> {
        await this.credentials.ensureAvailable();
        await this.awaitSignIn();
        if (await this.credentials.tokens() === undefined) {
            this.starting ??= this.startSignIn().finally(() => {
                this.starting = null;
            });
            await this.starting;
            await this.awaitSignIn();
        }
        const client = await this.connected();
        try {
            return await client.callTool({ name, arguments: args }) as CallToolResult;
        } catch (error) {
            if (!(error instanceof SignInRequiredError)) {
                throw this.surfaced(error);
            }
        }
        this.beginSignIn();
        await this.awaitSignIn();
        try {
            return await client.callTool({ name, arguments: args }) as CallToolResult;
        } catch (error) {
            throw this.surfaced(error);
        }
    }

    async close(): Promise<void> {
        const client = this.client;
        this.client = null;
        await client?.close();
    }

    private connected(): Promise<Client> {
        if (this.client !== null) {
            return Promise.resolve(this.client);
        }
        this.connecting ??= this.connect().finally(() => {
            this.connecting = null;
        });
        return this.connecting;
    }

    private async connect(): Promise<Client> {
        for (let attempt = 0; ; attempt++) {
            const client = new Client({ name: SERVER_NAME, version: VERSION }, { capabilities: {} });
            const transport = new StreamableHTTPClientTransport(this.serverUrl, { fetch: this.refresher.authorizedFetch() });
            try {
                await client.connect(transport);
                this.client = client;
                return client;
            } catch (error) {
                if (!(error instanceof SignInRequiredError) || attempt > 0) {
                    throw this.surfaced(error);
                }
            }
            this.beginSignIn();
            await this.awaitSignIn();
        }
    }

    /**
     * First sign-in: an unauthenticated request reads the server's 401 challenge (WWW-Authenticate resource_metadata),
     * then the SDK discovers, registers and sends the browser to authorize, asking only for the companion's scopes.
     */
    private async startSignIn(): Promise<void> {
        try {
            await this.provider.prepareSignIn();
            const resourceMetadataUrl = await this.challengedResourceMetadata();
            const result = await auth(this.provider, { serverUrl: this.serverUrl, resourceMetadataUrl, scope: REQUESTED_SCOPES, fetchFn: this.fetchFn });
            if (result === REDIRECT) {
                this.beginSignIn();
            }
        } catch (error) {
            await this.provider.abandonSignIn();
            throw this.surfaced(error);
        }
    }

    private async challengedResourceMetadata(): Promise<URL | undefined> {
        try {
            const response = await this.fetchFn(this.serverUrl, CHALLENGE_REQUEST);
            await response.body?.cancel();
            return response.status === UNAUTHORIZED_STATUS ? extractWWWAuthenticateParams(response).resourceMetadataUrl : undefined;
        } catch {
            return undefined;
        }
    }

    /** Takes the browser sign-in the SDK just started and exchanges its code for tokens when it comes back. */
    private beginSignIn(): void {
        const pending = this.provider.takePendingSignIn();
        if (pending === null) {
            throw new RemoteRefusalError('EventPhotos IO did not accept the saved sign-in and no new sign-in could be started. Try again.');
        }
        const done = pending.code
            .then((authorizationCode) => auth(this.provider, { serverUrl: this.serverUrl, authorizationCode, fetchFn: this.fetchFn }))
            .then((result) => {
                if (result !== AUTHORIZED) {
                    throw new RemoteRefusalError('EventPhotos IO did not complete the sign-in. Try again.');
                }
            });
        const signIn: SignIn = { done, url: pending.url };
        this.signIn = signIn;
        done.then(
            () => this.endSignIn(signIn),
            () => this.endSignIn(signIn),
        );
    }

    private endSignIn(signIn: SignIn): void {
        if (this.signIn === signIn) {
            this.signIn = null;
        }
    }

    private async awaitSignIn(): Promise<void> {
        const signIn = this.signIn;
        if (signIn === null) {
            return;
        }
        let timer: NodeJS.Timeout | undefined;
        const stillWaiting = new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(true), this.signInWaitMs);
        });
        try {
            const waiting = await Promise.race([signIn.done.then(() => false), stillWaiting]);
            if (waiting) {
                throw new SignInPendingError(signIn.url);
            }
        } catch (error) {
            throw this.surfaced(error);
        } finally {
            clearTimeout(timer);
        }
    }

    private surfaced(error: unknown): Error {
        if (error instanceof SignInPendingError || error instanceof RemoteRefusalError || error instanceof KeychainUnavailableError
            || error instanceof SignInFailedError || error instanceof RefreshLockTimeoutError) {
            return error;
        }
        if (error instanceof StreamableHTTPError) {
            return new RemoteRefusalError(serverMessage(error.message) ?? `EventPhotos IO refused the request (HTTP ${error.code}).`);
        }
        if (error instanceof OAuthError) {
            return new RemoteRefusalError(`Signing in to EventPhotos IO failed: ${cleanText(error.message, MESSAGE_MAX)}`);
        }
        if (error instanceof McpError) {
            return new RemoteRefusalError(cleanText(error.message.replace(MCP_ERROR_PREFIX, ''), MESSAGE_MAX));
        }
        if (error instanceof SignInRequiredError) {
            return new RemoteRefusalError('EventPhotos IO did not accept the sign-in. Try again.');
        }
        if (error instanceof TypeError) {
            return new RemoteRefusalError(`Could not reach EventPhotos IO at ${this.serverUrl.origin}. Check the internet connection and try again.`);
        }
        const detail = error instanceof Error ? error.message : String(error);
        return new RemoteRefusalError(`The request to EventPhotos IO failed: ${cleanText(detail, MESSAGE_MAX)}`);
    }
}
