import { ensureSessionBusAddress } from '../src/auth/Keychain.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { get } from 'node:http';
import { describe, it } from 'node:test';
import { LoopbackReceiver, SignInFailedError } from '../src/auth/LoopbackReceiver.js';
import { CompanionHeader, ConfigurationError, DEFAULT_MCP_URL, EnvVar, remoteMcpUrl } from '../src/config.js';
import { companionFetch } from '../src/remote/companionFetch.js';
import { cleanText } from '../src/untrusted.js';
import { appDataDir } from '../src/upload/appDataDir.js';
import { ftpDirectory, relativeEventFolder, UnusableRemotePathError } from '../src/upload/remotePath.js';
import { USER_AGENT, VERSION } from '../src/version.js';
import { Logger } from '../src/Logger.js';
import { bufferHasCaptureDate } from '../src/scan/CaptureDate.js';
import { exifJpegStart, exifTiff } from './support/harness.js';

describe('configuration', () => {
    it('uses the production server unless EVENTPHOTOS_MCP_URL is set', () => {
        assert.equal(remoteMcpUrl({}).href, DEFAULT_MCP_URL);
        assert.equal(remoteMcpUrl({ [EnvVar.MCP_URL]: 'http://mcp-connector.dev.localhost:8123/mcp' }).href, 'http://mcp-connector.dev.localhost:8123/mcp');
        assert.equal(remoteMcpUrl({ [EnvVar.MCP_URL]: 'http://127.0.0.1:8123/mcp' }).host, '127.0.0.1:8123');
    });

    it('refuses plain http except for a local development host, and URLs with credentials', () => {
        assert.throws(() => remoteMcpUrl({ [EnvVar.MCP_URL]: 'http://www.event-photos.io/mcp' }), ConfigurationError);
        assert.throws(() => remoteMcpUrl({ [EnvVar.MCP_URL]: 'https://user:pass@www.event-photos.io/mcp' }), ConfigurationError);
        assert.throws(() => remoteMcpUrl({ [EnvVar.MCP_URL]: 'not a url' }), ConfigurationError);
    });
});

describe('version headers', () => {
    it('adds User-Agent and X-EventPhotos-Companion-Version to every request, keeping other headers', async () => {
        let seen: Headers | undefined;
        const fetchFn = companionFetch(async (_url, init) => {
            seen = new Headers(init?.headers);
            return new Response(null, { status: 204 });
        });
        await fetchFn('https://www.event-photos.io/mcp', { headers: { Authorization: 'Bearer x', 'User-Agent': 'other' } });
        assert.equal(seen?.get(CompanionHeader.USER_AGENT), USER_AGENT);
        assert.equal(seen?.get(CompanionHeader.VERSION), VERSION);
        assert.equal(seen?.get('authorization'), 'Bearer x');
    });
});

describe('remote FTP paths', () => {
    it('turns the FTP manager path into a path under the events root', () => {
        assert.equal(relativeEventFolder('Home/race/finish'), 'race/finish');
        assert.equal(relativeEventFolder('/Home/race/'), 'race');
        assert.equal(relativeEventFolder('Home'), '');
        assert.equal(ftpDirectory('/', 'race/finish'), '/race/finish');
        assert.equal(ftpDirectory('/home/owner', 'race'), '/home/owner/race');
        assert.equal(ftpDirectory('events', ''), '/events');
    });

    it('refuses paths that climb out, use backslashes or hide control characters', () => {
        for (const bad of ['Home/../etc', 'Home/race/..', 'Home\\race', 'Home/ra\u0000ce', 'Home/./race']) {
            assert.throws(() => relativeEventFolder(bad), UnusableRemotePathError, bad);
        }
        assert.throws(() => ftpDirectory('/../root', 'race'), UnusableRemotePathError);
    });
});

describe('untrusted text', () => {
    it('strips control and invisible characters and caps by character, not code unit', () => {
        assert.equal(cleanText('a\u0007b\u202Ec\u200Bd\nе'), 'abcdе');
        assert.equal(cleanText('📷📷📷', 2), '📷📷');
    });
});

describe('app data folder', () => {
    it('follows each OS convention', () => {
        assert.equal(appDataDir('darwin', {}, '/Users/me'), path.join('/Users/me', 'Library', 'Application Support', 'EventPhotos IO Uploader'));
        assert.equal(appDataDir('linux', {}, '/home/me'), path.join('/home/me', '.local', 'share', 'eventphotos-mcp-uploader'));
        assert.equal(appDataDir('linux', { XDG_DATA_HOME: '/data' }, '/home/me'), path.join('/data', 'eventphotos-mcp-uploader'));
        assert.equal(appDataDir('win32', { APPDATA: 'C:\\Users\\me\\AppData\\Roaming' }, 'C:\\Users\\me'), path.join('C:\\Users\\me\\AppData\\Roaming', 'EventPhotos IO Uploader'));
    });
});

describe('logger', () => {
    it('redacts secrets it was told about', () => {
        const lines: string[] = [];
        const logger = new Logger((line) => lines.push(line));
        logger.forget('hunter2');
        logger.warn('login with hunter2 failed');
        assert.equal(lines[0], '[eventphotos-mcp-uploader] warn: login with [redacted] failed');
    });
});

describe('loopback receiver', () => {
    const ISSUER = 'https://issuer.example';

    function statusOf(url: string): Promise<number | 'closed'> {
        return new Promise((resolve) => {
            get(url, { agent: false }, (response) => {
                response.resume();
                resolve(response.statusCode ?? 0);
            }).on('error', () => resolve('closed'));
        });
    }

    it('ignores callbacks with the wrong state and accepts the right one', async () => {
        const receiver = new LoopbackReceiver();
        await receiver.start();
        const callback = receiver.redirectUrl();
        assert.match(callback, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
        const code = receiver.waitForCode({ state: 'expected-state', issuer: ISSUER, issuerRequired: true }, 5000);
        assert.equal(await statusOf(`${callback}?code=abc&state=forged&iss=${encodeURIComponent(ISSUER)}`), 400);
        assert.equal(await statusOf(callback.replace('/callback', '/other')), 404);
        assert.equal(await statusOf(`${callback}?code=abc&state=expected-state&iss=${encodeURIComponent(ISSUER)}`), 200);
        assert.equal(await code, 'abc');
        await receiver.close();
    });

    it('stops listening after the first good callback, so a second one cannot be delivered', async () => {
        const receiver = new LoopbackReceiver();
        await receiver.start();
        const callback = receiver.redirectUrl();
        const code = receiver.waitForCode({ state: 's', issuer: null, issuerRequired: false }, 5000);
        assert.equal(await statusOf(`${callback}?code=first&state=s`), 200);
        assert.equal(await code, 'first');
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal(await statusOf(`${callback}?code=second&state=s`), 'closed');
        assert.equal(receiver.redirectUrl(), 'http://127.0.0.1/callback');
    });

    it('times out and stops listening', async () => {
        const receiver = new LoopbackReceiver();
        await receiver.start();
        const callback = receiver.redirectUrl();
        await assert.rejects(receiver.waitForCode({ state: 's', issuer: null, issuerRequired: false }, 50), /timed out/);
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal(await statusOf(`${callback}?code=late&state=s`), 'closed');
    });

    it('rejects a callback from another issuer, without an issuer when one is required, or with an error', async () => {
        const receiver = new LoopbackReceiver();
        await receiver.start();
        const fromElsewhere = assert.rejects(receiver.waitForCode({ state: 's1', issuer: ISSUER, issuerRequired: false }, 5000), SignInFailedError);
        await statusOf(`${receiver.redirectUrl()}?code=abc&state=s1&iss=https%3A%2F%2Fevil.example`);
        await fromElsewhere;

        await receiver.start();
        const withoutIssuer = assert.rejects(receiver.waitForCode({ state: 's2', issuer: ISSUER, issuerRequired: true }, 5000), /unexpected server/);
        await statusOf(`${receiver.redirectUrl()}?code=abc&state=s2`);
        await withoutIssuer;

        await receiver.start();
        const notRequired = receiver.waitForCode({ state: 's3', issuer: ISSUER, issuerRequired: false }, 5000);
        await statusOf(`${receiver.redirectUrl()}?code=ok&state=s3`);
        assert.equal(await notRequired, 'ok');

        await receiver.start();
        const denied = assert.rejects(receiver.waitForCode({ state: 's4', issuer: null, issuerRequired: false }, 5000), /The user said no$/);
        await statusOf(`${receiver.redirectUrl()}?error=access_denied&error_description=${encodeURIComponent('The user said no\u0007')}&state=s4`);
        await denied;
        await receiver.close();
    });
});


describe('ensureSessionBusAddress', () => {
    it('fills in the per-user bus on Linux when it is missing and the socket exists', () => {
        const env: NodeJS.ProcessEnv = {};
        assert.equal(ensureSessionBusAddress(env, 'linux', (path) => path === '/run/user/1000/bus', 1000), 'unix:path=/run/user/1000/bus');
        assert.equal(env.DBUS_SESSION_BUS_ADDRESS, 'unix:path=/run/user/1000/bus');
    });
    it('keeps an existing address and does nothing off Linux or without the socket', () => {
        const env: NodeJS.ProcessEnv = { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/custom' };
        assert.equal(ensureSessionBusAddress(env, 'linux', () => true, 1000), 'unix:path=/custom');
        assert.equal(ensureSessionBusAddress({}, 'darwin', () => true, 501), undefined);
        assert.equal(ensureSessionBusAddress({}, 'linux', () => false, 1000), undefined);
    });
});

describe('capture date', () => {
    it('finds DateTimeOriginal in a JPEG Exif segment, also behind a JFIF segment', async () => {
        assert.equal(await bufferHasCaptureDate(exifJpegStart()), true);
        const jfif = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.alloc(14), exifJpegStart().subarray(2)]);
        assert.equal(await bufferHasCaptureDate(jfif), true);
    });

    it('treats a blank date, a JPEG without Exif and a non-image as having no capture date', async () => {
        assert.equal(await bufferHasCaptureDate(exifJpegStart('    \0')), false);
        assert.equal(await bufferHasCaptureDate(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 1, 2, 3])), false);
        assert.equal(await bufferHasCaptureDate(Buffer.from('not a photo')), false);
        assert.equal(await bufferHasCaptureDate(Buffer.alloc(0)), false);
    });

    it('reads DateTime from a TIFF header directly', async () => {
        const tiff = exifJpegStart().subarray(4 + 2 + 6);
        assert.equal(await bufferHasCaptureDate(tiff), true);
        assert.equal(await bufferHasCaptureDate(exifTiff(undefined, false)), true);
        const truncated = tiff.subarray(0, 30);
        assert.equal(await bufferHasCaptureDate(truncated), false);
    });
});
