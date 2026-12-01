import assert from 'node:assert/strict';
import { mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { CompanionOAuthProvider } from '../src/auth/CompanionOAuthProvider.js';
import { CredentialStore } from '../src/auth/CredentialStore.js';
import { KEYCHAIN_UNAVAILABLE_MESSAGE } from '../src/auth/Keychain.js';
import { LoopbackReceiver } from '../src/auth/LoopbackReceiver.js';
import { RefreshLock } from '../src/auth/RefreshLock.js';
import { RefreshOutcome, TokenRefresher } from '../src/auth/TokenRefresher.js';
import { Logger } from '../src/Logger.js';
import { USER_AGENT, VERSION } from '../src/version.js';
import {
    data, DRAFT_EVENT_ID, errorText, exists, filesUnder, type Harness, type HarnessOptions, MemorySecrets, NoKeychain, startCompanionSharing,
    startHarness, temporaryDirectory, writePhoto,
} from './support/harness.js';

const COMPANION_SCOPES = 'events:read events:write intake:read ftp:sublogin';
const LOOPBACK_CALLBACK = /^http:\/\/127\.0\.0\.1:\d+\/callback$/;

let harness: Harness | null = null;

async function open(options: HarnessOptions = {}): Promise<Harness> {
    harness = await startHarness(options);
    return harness;
}

afterEach(async () => {
    await harness?.close();
    harness = null;
});

describe('sign-in (OAuth 2.1 against the remote server)', () => {
    it('discovers, registers a loopback redirect, uses PKCE S256 and resource, and asks only for the companion scopes', async () => {
        const target = await open();
        const events = data(await target.call('list_events', {}));
        assert.equal(events.total, 1);

        const paths = target.remote.requests.map((request) => `${request.method} ${request.path}`);
        assert.ok(paths.includes('GET /.well-known/oauth-protected-resource/mcp'));
        assert.ok(paths.includes('GET /.well-known/oauth-authorization-server'));

        assert.equal(target.remote.registrations.length, 1);
        const registration = target.remote.registrations[0] as { redirect_uris: string[]; token_endpoint_auth_method: string; scope: string; grant_types: string[] };
        assert.equal(registration.redirect_uris.length, 1);
        assert.match(registration.redirect_uris[0] ?? '', LOOPBACK_CALLBACK);
        assert.equal(registration.token_endpoint_auth_method, 'none');
        assert.equal(registration.scope, COMPANION_SCOPES);
        assert.deepEqual(registration.grant_types, ['authorization_code', 'refresh_token']);

        const authorization = target.remote.authorizations[0];
        assert.ok(authorization !== undefined);
        assert.equal(authorization.get('code_challenge_method'), 'S256');
        assert.equal(authorization.get('scope'), COMPANION_SCOPES);
        assert.equal(authorization.get('resource'), target.remote.mcpUrl.href);
        assert.match(authorization.get('redirect_uri') ?? '', LOOPBACK_CALLBACK);
        assert.ok((authorization.get('state') ?? '').length >= 32);

        const exchange = target.remote.codeGrants()[0];
        assert.ok(exchange !== undefined);
        assert.equal(exchange.get('resource'), target.remote.mcpUrl.href);
        assert.ok((exchange.get('code_verifier') ?? '').length >= 43);
        assert.equal(exchange.get('redirect_uri'), authorization.get('redirect_uri'));
    });

    it('keeps tokens in the OS keychain and nowhere on disk', async () => {
        const secrets = new MemorySecrets();
        const target = await open({ secrets });
        await target.call('list_events', {});
        const stored = [...secrets.values.entries()];
        assert.deepEqual(stored.map(([account]) => account).sort(), [`${target.remote.mcpUrl.href}#client`, `${target.remote.mcpUrl.href}#tokens`]);
        const tokens = JSON.parse(secrets.values.get(`${target.remote.mcpUrl.href}#tokens`) ?? '{}') as { access_token: string; refresh_token: string };
        for (const file of await filesUnder(target.dataDirectory)) {
            assert.ok(!file.content.includes(tokens.access_token) && !file.content.includes(tokens.refresh_token));
        }
        assert.ok(target.logs.every((line) => !line.includes(tokens.access_token) && !line.includes(tokens.refresh_token)));
    });

    it('honours WWW-Authenticate resource_metadata for discovery', async () => {
        const target = await open();
        target.remote.protectedResourcePath = '/metadata/for-mcp';
        await target.call('list_events', {});
        const paths = target.remote.requests.map((request) => request.path);
        assert.ok(paths.includes('/metadata/for-mcp'));
        assert.equal(target.remote.authorizations.length, 1);
    });

    it('refreshes on 401 and retries the call, without a new browser sign-in', async () => {
        const target = await open();
        await target.call('list_events', {});
        target.remote.expireAccessTokens();
        const links = data(await target.call('get_event_links', { event_id: DRAFT_EVENT_ID }));
        assert.ok(String(links.dashboard).endsWith(`/Dashboard/event/${DRAFT_EVENT_ID}/`));
        const refresh = target.remote.refreshGrants();
        assert.equal(refresh.length, 1);
        assert.equal(refresh[0]?.get('resource'), target.remote.mcpUrl.href);
        assert.equal(target.remote.authorizations.length, 1);
    });

    it('signs in again in the browser when the refresh fails', async () => {
        const target = await open();
        await target.call('list_events', {});
        target.remote.failRefresh = true;
        target.remote.expireAccessTokens();
        const status = data(await target.call('get_intake_status', { event_id: DRAFT_EVENT_ID }));
        assert.deepEqual(status.blocked, []);
        assert.equal(target.remote.refreshGrants().length, 1);
        assert.equal(target.remote.authorizations.length, 2);
        assert.equal(target.remote.authorizations[1]?.get('scope'), COMPANION_SCOPES);
        assert.equal(target.remote.registrations.length, 1);
    });

    it('sends User-Agent and X-EventPhotos-Companion-Version on every remote request (the browser makes the authorize request)', async () => {
        const target = await open();
        await target.call('list_events', {});
        target.remote.expireAccessTokens();
        await target.call('list_events', {});
        const fromCompanion = target.remote.requests.filter((request) => request.path !== '/Oauth/authorize/');
        assert.ok(fromCompanion.length >= 8);
        for (const request of fromCompanion) {
            assert.equal(request.headers['user-agent'], USER_AGENT, `${request.method} ${request.path}`);
            assert.equal(request.headers['x-eventphotos-companion-version'], VERSION, `${request.method} ${request.path}`);
        }
        assert.equal(USER_AGENT, `eventphotos-mcp-uploader/${VERSION}`);
        assert.equal(VERSION, '1.0.3');
    });

    it('surfaces the server\'s upgrade message when it refuses this companion version', async () => {
        const target = await open();
        const upgrade = 'This upload companion is too old. Update to @eventphotos-io/mcp-uploader 1.2 or later.';
        target.remote.upgradeRequired = upgrade;
        assert.equal(errorText(await target.call('list_events', {})), upgrade);
        assert.equal(errorText(await target.call('get_intake_status', { event_id: DRAFT_EVENT_ID })), upgrade);
        target.remote.upgradeStatus = 200;
        assert.equal(errorText(await target.call('list_events', {})), upgrade);
    });

    it('stops listening on the loopback port when a sign-in cannot be started', async () => {
        const target = await open();
        target.remote.failRegistration = true;
        assert.match(errorText(await target.call('list_events', {})), /New AI app connections are paused/);
        const redirect = (target.remote.registrations[0] as { redirect_uris: string[] }).redirect_uris[0] ?? '';
        assert.match(redirect, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
        const reachable = await new Promise<boolean>((resolve) => {
            get(redirect, { agent: false }, (response) => {
                response.resume();
                resolve(true);
            }).on('error', () => resolve(false));
        });
        assert.equal(reachable, false);
    });

    it('passes remote tool errors through unchanged', async () => {
        const target = await open();
        target.remote.tools.set('get_event_links', () => ({ error: 'No event with that id belongs to this account.' }));
        const result = await target.call('get_event_links', { event_id: 99 });
        assert.equal(errorText(result), 'No event with that id belongs to this account.');
    });

    it('passes the race results tools through with their arguments', async () => {
        const target = await open();
        for (const tool of ['get_results_import_status', 'preview_results_url', 'import_results']) {
            target.remote.tools.set(tool, (args) => ({ data: { tool, args } }));
        }
        const url = 'https://runsignup.com/Race/Results/12345';
        const calls: Array<[string, Record<string, unknown>]> = [
            ['get_results_import_status', { event_id: DRAFT_EVENT_ID }],
            ['preview_results_url', { event_id: DRAFT_EVENT_ID, url }],
            ['import_results', { event_id: DRAFT_EVENT_ID, url, result_set_ids: [201, 202], mode: 'replace', confirmed: true }],
        ];
        for (const [tool, args] of calls) {
            assert.deepEqual(data(await target.call(tool, args)), { tool, args });
        }
        assert.deepEqual(target.remote.toolCalls.map((call) => call.name), calls.map(([tool]) => tool));
        assert.match(errorText(await target.call('import_results', { event_id: DRAFT_EVENT_ID, url, result_set_ids: [201], mode: 'merge', confirmed: true })), /mode/i);
    });
});

describe('without an OS keychain', () => {
    it('refuses the tools that talk to EventPhotos IO with a clear message, still scans, contacts nobody and writes nothing', async () => {
        const keychain = new NoKeychain();
        const target = await open({ secrets: keychain });
        for (const [tool, args] of [
            ['list_events', {}],
            ['get_intake_status', { event_id: DRAFT_EVENT_ID }],
            ['get_event_links', { event_id: DRAFT_EVENT_ID }],
            ['plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder: target.photos }] }],
            ['upload_photos', { plan_id: '3f1d2a4e-8b7c-4d6e-9f00-112233445566', confirmed: true }],
        ] as const) {
            assert.equal(errorText(await target.call(tool, args)), KEYCHAIN_UNAVAILABLE_MESSAGE, tool);
        }
        assert.match(KEYCHAIN_UNAVAILABLE_MESSAGE, /will not run until a keychain is available/);
        await writePhoto(target.photos, 'local.jpg');
        assert.equal((data(await target.call('scan_folder', { path: target.photos, event_id: DRAFT_EVENT_ID })).totals as { images: number }).images, 1);
        assert.match(errorText(await target.call('upload_progress', { plan_id: '3f1d2a4e-8b7c-4d6e-9f00-112233445566' })), /plan_upload first/);
        assert.ok(keychain.attempts >= 5);
        assert.deepEqual(target.remote.requests, []);
        assert.deepEqual(await filesUnder(target.dataDirectory), []);
    });
});

describe('one sign-in shared by several companions', () => {
    let second: Harness | null = null;

    afterEach(async () => {
        await second?.close();
        second = null;
    });

    it('renews once when two calls in one process get a 401 together', async () => {
        const target = await open();
        await target.call('list_events', {});
        target.remote.expireAccessTokens();
        const results = await Promise.all([
            target.call('list_events', {}),
            target.call('get_event_links', { event_id: DRAFT_EVENT_ID }),
            target.call('get_intake_status', { event_id: DRAFT_EVENT_ID }),
        ]);
        assert.ok(results.every((result) => result.isError !== true));
        assert.equal(target.remote.refreshGrants().length, 1);
        assert.deepEqual(target.remote.reusedRefreshTokens, []);
        assert.equal(target.remote.authorizations.length, 1);
    });

    it('two companions sharing one keychain renew once each time and never present a spent refresh token', async () => {
        const first = await open();
        await first.call('list_events', {});
        second = await startCompanionSharing(first);
        assert.equal(data(await second.call('list_events', {})).total, 1);
        assert.equal(first.remote.authorizations.length, 1);

        first.remote.expireAccessTokens();
        await first.call('list_events', {});
        assert.equal(data(await second.call('list_events', {})).total, 1);
        assert.equal(first.remote.refreshGrants().length, 1);

        first.remote.expireAccessTokens();
        const together = await Promise.all([first.call('list_events', {}), second.call('list_events', {})]);
        assert.ok(together.every((result) => result.isError !== true));
        assert.equal(first.remote.refreshGrants().length, 2);
        assert.deepEqual(first.remote.reusedRefreshTokens, []);
        assert.equal(first.remote.authorizations.length, 1);
        assert.ok(first.secrets instanceof MemorySecrets && first.secrets.values.has(`${first.remote.mcpUrl.href}#tokens`));
    });
});

describe('token refresher', () => {
    it('coalesces renewals running at the same time in one process into one', async () => {
        const secrets = new MemorySecrets();
        const server = new URL('https://www.event-photos.io/mcp');
        const store = new CredentialStore(secrets, server);
        await store.saveTokens({ access_token: 'a1', token_type: 'Bearer', refresh_token: 'r1' });
        const provider = new CompanionOAuthProvider(store, new LoopbackReceiver(), async () => undefined, new Logger(() => undefined));
        let holds = 0;
        const lock = {
            async hold<T>(body: () => Promise<T>): Promise<T> {
                holds++;
                await secrets.set(`${server.href}#tokens`, JSON.stringify({ access_token: `a${holds + 1}`, token_type: 'Bearer', refresh_token: 'r' }));
                return body();
            },
        } as unknown as RefreshLock;
        const refresher = new TokenRefresher(server, provider, store, lock, fetch);

        const outcomes = await Promise.all([refresher.refresh('a1'), refresher.refresh('a1'), refresher.refresh('a1')]);
        assert.deepEqual(outcomes, [RefreshOutcome.REFRESHED, RefreshOutcome.REFRESHED, RefreshOutcome.REFRESHED]);
        assert.equal(holds, 1);
        assert.equal((await store.tokens())?.access_token, 'a2');
        assert.equal(await refresher.refresh('a1'), RefreshOutcome.REFRESHED);
        assert.equal(holds, 1);
    });
});

describe('refused refresh', () => {
    it('deletes the stored tokens only when they are still the refused ones', async () => {
        const secrets = new MemorySecrets();
        const server = new URL('https://www.event-photos.io/mcp');
        const account = `${server.href}#tokens`;
        const store = new CredentialStore(secrets, server);
        const provider = new CompanionOAuthProvider(store, new LoopbackReceiver(), async () => undefined, new Logger(() => undefined));

        await store.saveTokens({ access_token: 'a1', token_type: 'Bearer', refresh_token: 'r1' });
        await secrets.set(account, JSON.stringify({ access_token: 'a2', token_type: 'Bearer', refresh_token: 'r2' }));
        await provider.invalidateCredentials('tokens');
        assert.equal(JSON.parse(secrets.values.get(account) ?? '{}').refresh_token, 'r2');
        assert.equal((await store.tokens())?.access_token, 'a2');

        await provider.invalidateCredentials('tokens');
        assert.equal(secrets.values.has(account), false);
        assert.equal(await store.tokens(), undefined);
    });
});

describe('refresh lock', () => {
    it('lets one holder in at a time and breaks a lock left by a process that died', async () => {
        const folder = await temporaryDirectory('lock');
        try {
            const file = path.join(folder, 'locks', 'server.refresh.lock');
            const lock = new RefreshLock(file, 200, 5000);
            const order: string[] = [];
            let release: () => void = () => undefined;
            const held = lock.hold(() => new Promise<void>((resolve) => {
                order.push('first in');
                release = () => {
                    order.push('first out');
                    resolve();
                };
            }));
            await new Promise((resolve) => setTimeout(resolve, 20));
            const waiting = lock.hold(async () => {
                order.push('second in');
            });
            await new Promise((resolve) => setTimeout(resolve, 120));
            release();
            await Promise.all([held, waiting]);
            assert.deepEqual(order, ['first in', 'first out', 'second in']);

            await mkdir(path.dirname(file), { recursive: true });
            await writeFile(file, '99999');
            const old = new Date(Date.now() - 10_000);
            await utimes(file, old, old);
            assert.equal(await lock.hold(async () => 'acquired'), 'acquired');
            assert.equal(await exists(file), false);
        } finally {
            await rm(folder, { recursive: true, force: true });
        }
    });
});
