import { auth, extractWWWAuthenticateParams } from '@modelcontextprotocol/sdk/client/auth.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { CompanionOAuthProvider } from './CompanionOAuthProvider.js';
import type { CredentialStore } from './CredentialStore.js';
import type { RefreshLock } from './RefreshLock.js';

export enum RefreshOutcome {
    REFRESHED = 'refreshed',
    SIGN_IN_STARTED = 'sign_in_started',
}

/** The saved sign-in could not be renewed; a browser sign-in has been started. */
export class SignInRequiredError extends Error {}

const AUTHORIZED = 'AUTHORIZED';
const UNAUTHORIZED_STATUS = 401;
const AUTHORIZATION = 'Authorization';
const BEARER = 'Bearer ';

function withBearer(init: RequestInit | undefined, accessToken: string | undefined): RequestInit {
    const headers = new Headers(init?.headers);
    if (accessToken === undefined) {
        headers.delete(AUTHORIZATION);
    } else {
        headers.set(AUTHORIZATION, BEARER + accessToken);
    }
    return { ...init, headers };
}

/**
 * Renews the access token after a 401, safely when several companions (Claude Desktop, Claude Code, ...) share one
 * keychain sign-in: one renewal at a time in this process, one at a time across processes (RefreshLock), and the
 * keychain is read again first, so tokens another process already renewed are used instead of presenting a refresh
 * token that has been spent (which would revoke the whole sign-in).
 */
export class TokenRefresher {
    private inFlight: Promise<RefreshOutcome> | null = null;

    constructor(
        private readonly serverUrl: URL,
        private readonly provider: CompanionOAuthProvider,
        private readonly store: CredentialStore,
        private readonly lock: RefreshLock,
        private readonly fetchFn: FetchLike,
    ) {}

    /** The fetch the MCP transport uses: the stored bearer token on every request; after a 401, one renewal and one retry. */
    authorizedFetch(): FetchLike {
        return async (url, init) => {
            const used = (await this.store.tokens())?.access_token;
            const response = await this.fetchFn(url, withBearer(init, used));
            if (response.status !== UNAUTHORIZED_STATUS) {
                return response;
            }
            const { resourceMetadataUrl } = extractWWWAuthenticateParams(response);
            await response.body?.cancel();
            if (await this.refresh(used, resourceMetadataUrl) === RefreshOutcome.SIGN_IN_STARTED) {
                throw new SignInRequiredError();
            }
            return this.fetchFn(url, withBearer(init, (await this.store.tokens())?.access_token));
        };
    }

    refresh(failedAccessToken: string | undefined, resourceMetadataUrl?: URL): Promise<RefreshOutcome> {
        if (this.inFlight !== null) {
            return this.inFlight;
        }
        const refresh = this.refreshOnce(failedAccessToken, resourceMetadataUrl).finally(() => {
            this.inFlight = null;
        });
        this.inFlight = refresh;
        return refresh;
    }

    private async refreshOnce(failedAccessToken: string | undefined, resourceMetadataUrl: URL | undefined): Promise<RefreshOutcome> {
        if (await this.renewedElsewhere(failedAccessToken)) {
            return RefreshOutcome.REFRESHED;
        }
        return this.lock.hold(async () => {
            if (await this.renewedElsewhere(failedAccessToken)) {
                return RefreshOutcome.REFRESHED;
            }
            const result = await auth(this.provider, { serverUrl: this.serverUrl, resourceMetadataUrl, fetchFn: this.fetchFn });
            return result === AUTHORIZED ? RefreshOutcome.REFRESHED : RefreshOutcome.SIGN_IN_STARTED;
        });
    }

    private async renewedElsewhere(failedAccessToken: string | undefined): Promise<boolean> {
        const stored = await this.store.reload();
        return stored?.access_token !== undefined && stored.access_token !== failedAccessToken;
    }
}
