import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface RecordedRequest {
    method: string;
    path: string;
    headers: IncomingHttpHeaders;
}

export type ToolOutcome = { data: Record<string, unknown> } | { error: string };
export type ToolHandler = (args: Record<string, unknown>) => ToolOutcome;

interface IssuedCode {
    clientId: string;
    redirectUri: string;
    challenge: string;
    resource: string;
    scope: string;
}

/** The scope each tool needs, as the real server enforces it (docs/mcp-spec.md 4.3). */
export const TOOL_SCOPES: Record<string, string> = {
    list_events: 'events:read',
    get_upload_target: 'events:read',
    get_event_links: 'events:read',
    get_event_problems: 'intake:read',
    list_image_folders: 'events:read',
    get_upload_settings: 'events:read',
    estimate_upload_cost: 'events:read',
    get_photo_sales_settings: 'events:read',
    add_image_folder: 'events:write',
    add_monitored_folder: 'events:write',
    update_upload_settings: 'events:write',
    update_photo_sales_settings: 'events:write',
    get_results_import_status: 'events:read',
    preview_results_url: 'events:read',
    import_results: 'events:write',
    get_watermark_info: 'events:read',
    get_intake_status: 'intake:read',
    get_ftp_sublogin: 'ftp:sublogin',
    rotate_ftp_sublogin: 'ftp:sublogin',
};

const ALL_SCOPES = ['account:read', 'events:read', 'events:write', 'ftp:sublogin', 'intake:read', 'analytics:read', 'photos:read', 'tags:write'];
const PROTECTED_RESOURCE_PATH = '/.well-known/oauth-protected-resource/mcp';
const AUTHORIZATION_SERVER_PATH = '/.well-known/oauth-authorization-server';
const REGISTRATION_PATH = '/Oauth/registration/';
const AUTHORIZE_PATH = '/Oauth/authorize/';
const TOKEN_PATH = '/Oauth/token/';
const MCP_PATH = '/mcp';
const LOOPBACK = '127.0.0.1';
const JSON_TYPE = { 'Content-Type': 'application/json' };

function base64url(buffer: Buffer): string {
    return buffer.toString('base64url');
}

function token(): string {
    return base64url(randomBytes(32));
}

/**
 * The remote EventPhotos IO server as the companion sees it, following the contracts of docs/mcp-spec.md: RFC 9728
 * protected resource metadata, RFC 8414 metadata, RFC 7591 registration (loopback redirects match ignoring the port),
 * authorization code with PKCE S256 and an audience-bound `resource`, rotating refresh tokens, and a stateless JSON-only
 * MCP endpoint that answers 401 with `WWW-Authenticate: Bearer resource_metadata=...`.
 */
export class FakeRemoteServer {
    readonly requests: RecordedRequest[] = [];
    readonly toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    readonly registrations: Array<Record<string, unknown>> = [];
    readonly authorizations: URLSearchParams[] = [];
    readonly tokenRequests: URLSearchParams[] = [];
    readonly tools = new Map<string, ToolHandler>();
    failRefresh = false;
    failRegistration = false;
    readonly reusedRefreshTokens: string[] = [];
    readonly scopeRefusals: string[] = [];
    upgradeRequired: string | null = null;
    upgradeStatus = 400;
    protectedResourcePath = PROTECTED_RESOURCE_PATH;

    private server: Server | null = null;
    private readonly clients = new Map<string, string[]>();
    private readonly codes = new Map<string, IssuedCode>();
    private readonly accessTokens = new Map<string, Set<string>>();
    private readonly refreshTokens = new Map<string, string>();
    private readonly spentRefreshTokens = new Set<string>();

    get origin(): string {
        return `http://${LOOPBACK}:${(this.server?.address() as AddressInfo).port}`;
    }

    get mcpUrl(): URL {
        return new URL(this.origin + MCP_PATH);
    }

    async start(): Promise<void> {
        this.server = createServer((request, response) => {
            void this.route(request, response).catch(() => {
                response.writeHead(500).end();
            });
        });
        await new Promise<void>((resolve) => this.server?.listen(0, LOOPBACK, resolve));
    }

    async close(): Promise<void> {
        this.server?.closeAllConnections();
        await new Promise<void>((resolve) => (this.server === null ? resolve() : this.server.close(() => resolve())));
    }

    expireAccessTokens(): void {
        this.accessTokens.clear();
    }

    refreshGrants(): URLSearchParams[] {
        return this.tokenRequests.filter((request) => request.get('grant_type') === 'refresh_token');
    }

    codeGrants(): URLSearchParams[] {
        return this.tokenRequests.filter((request) => request.get('grant_type') === 'authorization_code');
    }

    private async route(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const url = new URL(request.url ?? '/', this.origin);
        this.requests.push({ method: request.method ?? '', path: url.pathname, headers: request.headers });
        const body = await readBody(request);

        if (request.method === 'GET' && url.pathname === this.protectedResourcePath) {
            return json(response, 200, {
                resource: this.mcpUrl.href,
                authorization_servers: [this.origin],
                scopes_supported: ALL_SCOPES,
                bearer_methods_supported: ['header'],
            });
        }
        if (request.method === 'GET' && url.pathname === AUTHORIZATION_SERVER_PATH) {
            return json(response, 200, {
                issuer: this.origin,
                authorization_endpoint: this.origin + AUTHORIZE_PATH,
                token_endpoint: this.origin + TOKEN_PATH,
                registration_endpoint: this.origin + REGISTRATION_PATH,
                scopes_supported: ALL_SCOPES,
                response_types_supported: ['code'],
                grant_types_supported: ['authorization_code', 'refresh_token'],
                code_challenge_methods_supported: ['S256'],
                token_endpoint_auth_methods_supported: ['none'],
                authorization_response_iss_parameter_supported: true,
            });
        }
        if (request.method === 'POST' && url.pathname === REGISTRATION_PATH) {
            return this.register(response, body);
        }
        if (request.method === 'GET' && url.pathname === AUTHORIZE_PATH) {
            return this.authorize(response, url.searchParams);
        }
        if (request.method === 'POST' && url.pathname === TOKEN_PATH) {
            return this.token(response, new URLSearchParams(body));
        }
        if (url.pathname === MCP_PATH) {
            return this.mcp(request, response, body);
        }
        response.writeHead(404).end();
    }

    private register(response: ServerResponse, body: string): void {
        const metadata = JSON.parse(body) as Record<string, unknown>;
        this.registrations.push(metadata);
        if (this.failRegistration) {
            return json(response, 503, { error: 'temporarily_unavailable', error_description: 'New AI app connections are paused.' });
        }
        const redirects = metadata.redirect_uris as string[];
        if (!Array.isArray(redirects) || !redirects.every((uri) => new URL(uri).protocol === 'http:' && new URL(uri).hostname === LOOPBACK)) {
            return json(response, 400, { error: 'invalid_redirect_uri' });
        }
        const clientId = token();
        this.clients.set(clientId, redirects);
        json(response, 201, { client_id: clientId, client_id_issued_at: 1, redirect_uris: redirects, token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] });
    }

    private authorize(response: ServerResponse, query: URLSearchParams): void {
        this.authorizations.push(query);
        const clientId = query.get('client_id') ?? '';
        const redirectUri = query.get('redirect_uri') ?? '';
        const registered = this.clients.get(clientId) ?? [];
        const withoutPort = (uri: string) => {
            const parsed = new URL(uri);
            return `${parsed.protocol}//${parsed.hostname}${parsed.pathname}`;
        };
        if (!registered.some((uri) => withoutPort(uri) === withoutPort(redirectUri))
            || query.get('response_type') !== 'code' || query.get('code_challenge_method') !== 'S256'
            || !query.get('state') || !query.get('code_challenge') || query.get('resource') !== this.mcpUrl.href) {
            response.writeHead(400).end('bad authorize request');
            return;
        }
        const code = token();
        this.codes.set(code, { clientId, redirectUri, challenge: query.get('code_challenge') ?? '', resource: query.get('resource') ?? '', scope: query.get('scope') ?? '' });
        const location = new URL(redirectUri);
        location.searchParams.set('code', code);
        location.searchParams.set('state', query.get('state') ?? '');
        location.searchParams.set('iss', this.origin);
        response.writeHead(302, { Location: location.href }).end();
    }

    private token(response: ServerResponse, form: URLSearchParams): void {
        this.tokenRequests.push(form);
        if (form.get('resource') !== this.mcpUrl.href) {
            return json(response, 400, { error: 'invalid_target' });
        }
        if (form.get('grant_type') === 'authorization_code') {
            const issued = this.codes.get(form.get('code') ?? '');
            this.codes.delete(form.get('code') ?? '');
            const verifier = form.get('code_verifier') ?? '';
            const challenge = base64url(createHash('sha256').update(verifier).digest());
            if (issued === undefined || issued.clientId !== form.get('client_id') || issued.redirectUri !== form.get('redirect_uri') || issued.challenge !== challenge) {
                return json(response, 400, { error: 'invalid_grant', error_description: 'The authorization code is invalid.' });
            }
            return this.issueTokens(response, issued.scope);
        }
        if (form.get('grant_type') === 'refresh_token') {
            const refresh = form.get('refresh_token') ?? '';
            if (this.spentRefreshTokens.has(refresh)) {
                this.reusedRefreshTokens.push(refresh);
            }
            const granted = this.refreshTokens.get(refresh);
            if (this.failRefresh || granted === undefined) {
                return json(response, 400, { error: 'invalid_grant', error_description: 'The refresh token is invalid, expired or already used.' });
            }
            this.refreshTokens.delete(refresh);
            this.spentRefreshTokens.add(refresh);
            return this.issueTokens(response, granted);
        }
        json(response, 400, { error: 'unsupported_grant_type' });
    }

    private issueTokens(response: ServerResponse, scope: string): void {
        const access = token();
        const refresh = token();
        this.accessTokens.set(access, new Set(scope.split(' ').filter((part) => part !== '')));
        this.refreshTokens.set(refresh, scope);
        json(response, 200, { access_token: access, token_type: 'Bearer', expires_in: 3600, refresh_token: refresh, scope });
    }

    private mcp(request: IncomingMessage, response: ServerResponse, body: string): void {
        if (request.method !== 'POST') {
            response.writeHead(405, { Allow: 'POST' }).end();
            return;
        }
        const bearer = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1];
        if (bearer === undefined || !this.accessTokens.has(bearer)) {
            response.writeHead(401, {
                ...JSON_TYPE,
                'WWW-Authenticate': `Bearer resource_metadata="${this.origin}${this.protectedResourcePath}"`,
            }).end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'The access token is missing, expired or revoked.' } }));
            return;
        }
        const message = JSON.parse(body) as { id?: number | string; method: string; params?: Record<string, unknown> };
        if (this.upgradeRequired !== null) {
            return json(response, this.upgradeStatus, { jsonrpc: '2.0', id: message.id ?? null, error: { code: -32600, message: this.upgradeRequired } });
        }
        if (message.id === undefined) {
            response.writeHead(202).end();
            return;
        }
        switch (message.method) {
            case 'initialize':
                return json(response, 200, { jsonrpc: '2.0', id: message.id, result: {
                    protocolVersion: message.params?.protocolVersion,
                    capabilities: { tools: { listChanged: false } },
                    serverInfo: { name: 'eventphotos-io', version: '1.0.0' },
                } });
            case 'tools/call':
                return json(response, 200, { jsonrpc: '2.0', id: message.id, result: this.callTool(message.params ?? {}, this.accessTokens.get(bearer) ?? new Set()) });
            default:
                return json(response, 200, { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found.' } });
        }
    }

    private callTool(params: Record<string, unknown>, scopes: Set<string>): Record<string, unknown> {
        const name = String(params.name);
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        this.toolCalls.push({ name, args });
        const needed = TOOL_SCOPES[name];
        if (needed === undefined || !scopes.has(needed)) {
            this.scopeRefusals.push(name);
            return { content: [{ type: 'text', text: `This app was not given the ${needed ?? 'required'} permission.` }], isError: true };
        }
        const handler = this.tools.get(name);
        if (handler === undefined) {
            return { content: [{ type: 'text', text: 'Unknown tool.' }], isError: true };
        }
        const outcome = handler(args);
        if ('error' in outcome) {
            return { content: [{ type: 'text', text: outcome.error }], isError: true };
        }
        return { content: [{ type: 'text', text: JSON.stringify(outcome.data) }], structuredContent: outcome.data, isError: false };
    }
}

function json(response: ServerResponse, status: number, body: unknown): void {
    response.writeHead(status, JSON_TYPE).end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
        chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString('utf8');
}
