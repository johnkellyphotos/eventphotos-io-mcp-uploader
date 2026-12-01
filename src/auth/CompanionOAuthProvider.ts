import { randomBytes } from 'node:crypto';
import type { OAuthClientProvider, OAuthDiscoveryState } from '@modelcontextprotocol/sdk/client/auth.js';
import type {
    AuthorizationServerMetadata, OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { REQUESTED_SCOPES } from '../config.js';
import type { Logger } from '../Logger.js';
import { PACKAGE_NAME, SERVER_TITLE, VERSION } from '../version.js';
import type { BrowserOpener } from './browser.js';
import type { CredentialStore } from './CredentialStore.js';
import type { LoopbackReceiver } from './LoopbackReceiver.js';

export const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000;

const STATE_BYTES = 32;
const STATE_ENCODING = 'base64url';

enum AuthorizationParameter {
    REDIRECT_URI = 'redirect_uri',
    SCOPE = 'scope',
    STATE = 'state',
}

enum GrantType {
    AUTHORIZATION_CODE = 'authorization_code',
    REFRESH_TOKEN = 'refresh_token',
}

const RESPONSE_TYPE_CODE = 'code';
const PUBLIC_CLIENT_AUTH = 'none';

/** RFC 9207 metadata, kept by the SDK's loose metadata schema but not in its type. */
interface IssuerParameterSupport {
    authorization_response_iss_parameter_supported?: boolean;
}

type InvalidationScope = 'all' | 'client' | 'tokens' | 'verifier' | 'discovery';

export interface PendingSignIn {
    code: Promise<string>;
    url: string;
}

/**
 * The OAuth 2.1 client side for the MCP SDK's auth(): dynamic registration with a loopback redirect, PKCE S256 (done
 * by the SDK), the `resource` indicator (from the protected resource metadata), tokens and client registration kept in
 * the OS keychain, the PKCE verifier and discovery state kept in memory. It always asks only for the companion's
 * scopes, whatever scopes the server advertises.
 */
export class CompanionOAuthProvider implements OAuthClientProvider {
    private verifier: string | null = null;
    private discovery: OAuthDiscoveryState | undefined;
    private authorizationRedirect: string | null = null;
    private pending: PendingSignIn | null = null;

    constructor(
        private readonly store: CredentialStore,
        private readonly receiver: LoopbackReceiver,
        private readonly openBrowser: BrowserOpener,
        private readonly logger: Logger,
        private readonly signInTimeoutMs: number = SIGN_IN_TIMEOUT_MS,
    ) {}

    get redirectUrl(): string {
        return this.authorizationRedirect ?? this.receiver.redirectUrl();
    }

    get clientMetadata(): OAuthClientMetadata {
        return {
            client_name: SERVER_TITLE,
            redirect_uris: [this.redirectUrl],
            grant_types: [GrantType.AUTHORIZATION_CODE, GrantType.REFRESH_TOKEN],
            response_types: [RESPONSE_TYPE_CODE],
            token_endpoint_auth_method: PUBLIC_CLIENT_AUTH,
            scope: REQUESTED_SCOPES,
            software_id: PACKAGE_NAME,
            software_version: VERSION,
        };
    }

    state(): string {
        return randomBytes(STATE_BYTES).toString(STATE_ENCODING);
    }

    clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
        return this.store.client();
    }

    saveClientInformation(clientInformation: OAuthClientInformationMixed): Promise<void> {
        return this.store.saveClient(clientInformation);
    }

    tokens(): Promise<OAuthTokens | undefined> {
        return this.store.tokens();
    }

    saveTokens(tokens: OAuthTokens): Promise<void> {
        return this.store.saveTokens(tokens);
    }

    /** Starts the loopback listener before registration, so the registered redirect carries its port. */
    async prepareSignIn(): Promise<void> {
        this.authorizationRedirect = null;
        await this.receiver.start();
    }

    async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
        await this.receiver.start();
        this.authorizationRedirect = this.receiver.redirectUrl();
        const parameters = authorizationUrl.searchParams;
        parameters.set(AuthorizationParameter.REDIRECT_URI, this.authorizationRedirect);
        parameters.set(AuthorizationParameter.SCOPE, REQUESTED_SCOPES);
        const state = parameters.get(AuthorizationParameter.STATE) ?? this.state();
        parameters.set(AuthorizationParameter.STATE, state);

        const metadata = this.discovery?.authorizationServerMetadata as (AuthorizationServerMetadata & IssuerParameterSupport) | undefined;
        const code = this.receiver.waitForCode({
            state,
            issuer: metadata?.issuer ?? null,
            issuerRequired: metadata?.authorization_response_iss_parameter_supported === true,
        }, this.signInTimeoutMs);
        code.catch(() => undefined);
        this.pending = { code, url: authorizationUrl.href };
        this.logger.info('Opening the browser to sign in to EventPhotos IO.');
        await this.openBrowser(authorizationUrl.href);
    }

    /** After a sign-in could not be started: nothing is left listening on the loopback port. */
    async abandonSignIn(): Promise<void> {
        this.pending = null;
        this.verifier = null;
        await this.receiver.close();
    }

    /** The sign-in the browser was sent to, once; null when none was started. */
    takePendingSignIn(): PendingSignIn | null {
        const pending = this.pending;
        this.pending = null;
        return pending;
    }

    saveCodeVerifier(codeVerifier: string): void {
        this.verifier = codeVerifier;
    }

    codeVerifier(): string {
        if (this.verifier === null) {
            throw new Error('No EventPhotos IO sign-in is in progress.');
        }
        return this.verifier;
    }

    saveDiscoveryState(state: OAuthDiscoveryState): void {
        this.discovery = state;
    }

    discoveryState(): OAuthDiscoveryState | undefined {
        return this.discovery;
    }

    /**
     * 'tokens' after a refused refresh: the keychain is read again first, and the tokens are deleted only if they are
     * still the ones that were refused. Newer tokens saved by another companion process are kept and used.
     */
    async invalidateCredentials(scope: InvalidationScope): Promise<void> {
        const all = scope === 'all';
        if (all) {
            await this.store.clearTokens();
        } else if (scope === 'tokens') {
            const refused = await this.store.tokens();
            const stored = await this.store.reload();
            if (stored === undefined || stored.refresh_token === refused?.refresh_token) {
                await this.store.clearTokens();
            }
        }
        if (all || scope === 'client') {
            await this.store.clearClient();
        }
        if (all || scope === 'verifier') {
            this.verifier = null;
        }
        if (all || scope === 'discovery') {
            this.discovery = undefined;
        }
    }
}
