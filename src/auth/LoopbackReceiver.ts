import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { cleanText, MESSAGE_MAX } from '../untrusted.js';

const LOOPBACK_HOST = '127.0.0.1';
const CALLBACK_PATH = '/callback';
const GET = 'GET';

enum CallbackParameter {
    CODE = 'code',
    STATE = 'state',
    ISSUER = 'iss',
    ERROR = 'error',
    ERROR_DESCRIPTION = 'error_description',
}

enum HttpStatus {
    OK = 200,
    BAD_REQUEST = 400,
    NOT_FOUND = 404,
}

const PAGE_HEADERS = {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'",
    'Referrer-Policy': 'no-referrer',
    Connection: 'close',
};

const SIGNED_IN_PAGE = '<!doctype html><meta charset="utf-8"><title>EventPhotos IO</title>'
    + '<p>Signed in to EventPhotos IO. You can close this tab and go back to your AI app.</p>';
const FAILED_PAGE = '<!doctype html><meta charset="utf-8"><title>EventPhotos IO</title>'
    + '<p>Sign-in to EventPhotos IO did not finish. Go back to your AI app and try again.</p>';

export class SignInFailedError extends Error {}

/** What the callback must carry: this sign-in's state and, when the server sends one, its issuer (RFC 9207). */
export interface ExpectedCallback {
    state: string;
    issuer: string | null;
    issuerRequired: boolean;
}

interface PendingSignIn {
    expected: ExpectedCallback;
    resolve: (code: string) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
}

async function closeServer(server: Server | null): Promise<void> {
    if (server === null) {
        return;
    }
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
}

function sameSecret(expected: string, given: string | null): boolean {
    if (given === null) {
        return false;
    }
    const a = Buffer.from(expected);
    const b = Buffer.from(given);
    return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The loopback redirect target of the OAuth flow (RFC 8252): http://127.0.0.1:<random port>/callback, listening only
 * while a sign-in is pending. A callback is accepted only with the state this sign-in sent and the expected issuer
 * (RFC 9207), which is required when the server's metadata says it sends one.
 */
export class LoopbackReceiver {
    private server: Server | null = null;
    private port: number | null = null;
    private pending: PendingSignIn | null = null;

    async start(): Promise<void> {
        if (this.server !== null) {
            return;
        }
        const server = createServer((request, response) => this.handle(request, response));
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(0, LOOPBACK_HOST, () => {
                server.off('error', reject);
                resolve();
            });
        });
        this.server = server;
        this.port = (server.address() as AddressInfo).port;
    }

    redirectUrl(): string {
        const port = this.port === null ? '' : `:${this.port}`;
        return `http://${LOOPBACK_HOST}${port}${CALLBACK_PATH}`;
    }

    /** Resolves with the authorization code once the browser comes back with it. */
    waitForCode(expected: ExpectedCallback, timeoutMs: number): Promise<string> {
        const previous = this.pending;
        this.clearPending();
        previous?.reject(new SignInFailedError('A newer sign-in replaced this one.'));
        return new Promise<string>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.clearPending();
                void this.close();
                reject(new SignInFailedError('Sign-in to EventPhotos IO timed out.'));
            }, timeoutMs);
            timer.unref();
            this.pending = { expected, resolve, reject, timer };
        });
    }

    async close(): Promise<void> {
        await closeServer(this.detach());
    }

    /** Forgets the listening server at once, so a new sign-in starts a fresh one while this one shuts down. */
    private detach(): Server | null {
        const server = this.server;
        this.server = null;
        this.port = null;
        return server;
    }

    private handle(request: IncomingMessage, response: ServerResponse): void {
        const url = new URL(request.url ?? '/', `http://${LOOPBACK_HOST}`);
        const pending = this.pending;
        if (request.method !== GET || url.pathname !== CALLBACK_PATH || pending === null) {
            response.writeHead(HttpStatus.NOT_FOUND, PAGE_HEADERS).end();
            return;
        }
        const parameters = url.searchParams;
        if (!sameSecret(pending.expected.state, parameters.get(CallbackParameter.STATE))) {
            response.writeHead(HttpStatus.BAD_REQUEST, PAGE_HEADERS).end(FAILED_PAGE);
            return;
        }
        this.clearPending();
        const outcome = this.outcome(parameters, pending.expected);
        const page = outcome instanceof Error ? FAILED_PAGE : SIGNED_IN_PAGE;
        const status = outcome instanceof Error ? HttpStatus.BAD_REQUEST : HttpStatus.OK;
        const server = this.detach();
        response.writeHead(status, PAGE_HEADERS).end(page, () => void closeServer(server));
        if (outcome instanceof Error) {
            pending.reject(outcome);
        } else {
            pending.resolve(outcome);
        }
    }

    private outcome(parameters: URLSearchParams, expected: ExpectedCallback): string | SignInFailedError {
        const issuer = parameters.get(CallbackParameter.ISSUER);
        if (expected.issuer !== null && (issuer === null ? expected.issuerRequired : issuer !== expected.issuer)) {
            return new SignInFailedError('The sign-in came back from an unexpected server.');
        }
        const error = parameters.get(CallbackParameter.ERROR);
        const code = parameters.get(CallbackParameter.CODE);
        if (error !== null || code === null || code === '') {
            const reason = parameters.get(CallbackParameter.ERROR_DESCRIPTION) ?? error ?? 'no authorization code';
            return new SignInFailedError(`Sign-in to EventPhotos IO was not completed: ${cleanText(reason, MESSAGE_MAX)}`);
        }
        return code;
    }

    private clearPending(): void {
        if (this.pending !== null) {
            clearTimeout(this.pending.timer);
            this.pending = null;
        }
    }
}
