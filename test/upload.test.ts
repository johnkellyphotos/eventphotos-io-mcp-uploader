import assert from 'node:assert/strict';
import { readFile, rename, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
    data, DRAFT_EVENT_ID, ElicitationMode, errorText, exists, filesUnder, type Harness, type HarnessOptions, startCompanionSharing,
    startHarness, UNKNOWN_EVENT_ID, writePhoto,
} from './support/harness.js';

interface Progress {
    status: string;
    files: { total: number; uploaded: number; already_uploaded: number; failed: number; remaining: number };
    bytes: { total: number; uploaded: number };
    connections: number;
    stop_reason: string | null;
    errors: Array<{ untrusted: { file: string }; message: string }>;
}

let harness: Harness | null = null;

async function open(options: HarnessOptions = {}): Promise<Harness> {
    harness = await startHarness(options);
    return harness;
}

async function photos(target: Harness, folder: string, count: number, bytes = 4096): Promise<string> {
    const location = path.join(target.photos, folder);
    for (let index = 0; index < count; index++) {
        await writePhoto(location, `IMG_${String(index).padStart(4, '0')}.jpg`, bytes + index);
    }
    return location;
}

async function plan(target: Harness, folder: string, imageFolder = 'Finish'): Promise<string> {
    const planned = data(await target.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder, image_folder_name: imageFolder }] }));
    return String(planned.plan_id);
}

async function upload(target: Harness, planId: string): Promise<Progress> {
    const started = data(await target.call('upload_photos', { plan_id: planId, confirmed: true }));
    assert.equal(started.upload, 'started');
    return await target.waitForUpload(planId) as unknown as Progress;
}

afterEach(async () => {
    await harness?.close();
    harness = null;
});

describe('upload_photos', () => {
    it('uploads every photo over FTPS with 4 parallel connections, byte for byte', async () => {
        const target = await open();
        const folder = await photos(target, 'Finish', 12);
        const progress = await upload(target, await plan(target, folder));

        assert.equal(progress.status, 'completed');
        assert.equal(progress.files.uploaded, 12);
        assert.equal(progress.files.failed, 0);
        assert.equal(target.ftp.logins, 4);
        assert.equal(target.ftp.maxConcurrentLogins, 4);
        assert.equal(progress.bytes.uploaded, progress.bytes.total);
        for (let index = 0; index < 12; index++) {
            const name = `IMG_${String(index).padStart(4, '0')}.jpg`;
            assert.deepEqual(target.ftp.files.get(`/race/finish/${name}`), await readFile(path.join(folder, name)));
        }
        assert.ok(target.ftp.protections.every((protection) => protection === 'P'));
        assert.deepEqual(target.remote.toolCalls.map((call) => call.name), [
            'get_upload_target', 'list_image_folders', 'estimate_upload_cost', 'get_upload_settings',
            'get_upload_target', 'estimate_upload_cost', 'get_upload_settings',
            'get_upload_target', 'estimate_upload_cost', 'get_upload_settings', 'list_image_folders', 'get_intake_status', 'get_ftp_sublogin',
        ]);
    });

    it('refuses plaintext FTP: sends no user name or password when the server will not do TLS', async () => {
        const target = await open({ ftp: { certificate: null } });
        const folder = await photos(target, 'Finish', 3);
        const progress = await upload(target, await plan(target, folder));

        assert.equal(progress.status, 'stopped');
        assert.match(progress.stop_reason ?? '', /explicit TLS/);
        assert.deepEqual(target.ftp.credentialsBeforeTls, []);
        assert.equal(target.ftp.files.size, 0);
    });

    it('refuses an FTP login offered without explicit TLS', async () => {
        const target = await open();
        target.remote.tools.set('get_ftp_sublogin', () => ({ data: {
            host: 'localhost', port: target.ftp.port, tls: 'none', username: 'owner-mcp-1', password: 'x', events_root: '/', sublogin_id: 11, created: true,
        } }));
        const folder = await photos(target, 'Finish', 1);
        const result = await target.call('upload_photos', { plan_id: await plan(target, folder), confirmed: true });
        assert.match(errorText(result), /only uploads over FTPS \(explicit TLS\)/);
        assert.equal(target.ftp.logins, 0);
    });

    it('verifies the FTP server certificate', async () => {
        const target = await open({ trustCertificate: false });
        const folder = await photos(target, 'Finish', 2);
        const progress = await upload(target, await plan(target, folder));

        assert.equal(progress.status, 'stopped');
        assert.match(progress.stop_reason ?? '', /certificate could not be verified/);
        assert.equal(target.ftp.logins, 0);
    });

    it('uploads JPEG and TIFF only: PNG, HEIC and RAW files are never sent, and the user is told why', async () => {
        const target = await open({ elicitation: ElicitationMode.ACCEPT });
        const folder = path.join(target.photos, 'Mixed');
        await writePhoto(folder, 'a.jpg');
        await writePhoto(folder, 'b.TIF');
        for (const name of ['c.png', 'd.heic', 'e.CR3', 'f.NEF', 'g.dng', 'h.webp']) {
            await writePhoto(folder, name);
        }
        const progress = await upload(target, await plan(target, folder));

        assert.equal(progress.status, 'completed');
        assert.equal(progress.files.total, 2);
        assert.deepEqual([...target.ftp.files.keys()].sort(), ['/race/finish/a.jpg', '/race/finish/b.TIF']);
        assert.match(target.elicitations[0]?.message ?? '', /6 photos are left out \(PNG, HEIC, CR3, NEF, DNG, WEBP\): not accepted by intake, export as JPEG\./);
    });

    it('never uploads a file whose contents stopped matching its name after the plan, and leaves it out', async () => {
        const target = await open();
        const folder = await photos(target, 'Finish', 3);
        const swapped = path.join(folder, 'IMG_0001.jpg');
        const wholeSecond = new Date('2026-11-01T10:00:00Z');
        await utimes(swapped, wholeSecond, wholeSecond);
        const planId = await plan(target, folder);
        const disguised = Buffer.alloc((await stat(swapped)).size, 0x41);
        disguised.write('PK\u0003\u0004', 0, 'latin1');
        await writeFile(swapped, disguised);
        await utimes(swapped, wholeSecond, wholeSecond);

        const progress = await upload(target, planId) as Progress & { left_out: { content_mismatch: { photos: number; untrusted: { files: string[] } } } };
        assert.deepEqual(progress.errors, []);
        assert.equal(progress.status, 'completed');
        assert.equal(progress.files.uploaded, 2);
        assert.equal(progress.files.failed, 0);
        assert.equal(progress.files.remaining, 0);
        assert.deepEqual(progress.left_out.content_mismatch.untrusted.files, ['IMG_0001.jpg']);
        assert.ok(!target.ftp.files.has('/race/finish/IMG_0001.jpg'));
    });

    it('applies the size limits current at upload time, and shows every left-out count in the confirmation', async () => {
        const target = await open({ elicitation: ElicitationMode.ACCEPT, limits: { min_file_kb: 2, max_file_mb: 1 } });
        const folder = path.join(target.photos, 'Sizes');
        await writePhoto(folder, 'ok-1.jpg', 3000);
        await writePhoto(folder, 'ok-2.jpg', 3000);
        await writePhoto(folder, 'tiny.jpg', 500);
        await writePhoto(folder, 'huge.jpg', 1024 * 1024 + 10);
        await writePhoto(folder, 'raw.CR3', 3000);
        await writeFile(path.join(folder, 'fake.jpg'), Buffer.from('this is not a photo at all, just text'));
        const planId = await plan(target, folder);
        target.setLimits({ min_file_kb: 3, max_file_mb: 1 });

        const progress = await upload(target, planId) as Progress & { left_out: Record<string, { photos: number; reason: string; untrusted: { files: string[] } }> };
        assert.equal(progress.status, 'completed');
        assert.equal(progress.files.total, 2);
        assert.equal(progress.files.uploaded, 0);
        assert.equal(progress.left_out.too_small?.photos, 2);
        assert.equal(progress.left_out.too_small?.reason, 'smaller than the intake minimum of 3 KB');
        assert.equal(target.ftp.files.size, 0);

        const message = target.elicitations[0]?.message ?? '';
        assert.match(message, /^Upload 2 photos /);
        assert.match(message, /1 photo is left out \(CR3\): not accepted by intake, export as JPEG\./);
        assert.match(message, /1 photo is left out: file contents do not match its name\./);
        assert.match(message, /1 photo is left out: smaller than the intake minimum of 2 KB\./);
        assert.match(message, /1 photo is left out: larger than the intake maximum of 1 MB\./);
    });

    it('gets a new FTP password once when the FTP server refuses the login, then uploads', async () => {
        const target = await open();
        const folder = await photos(target, 'Finish', 6);
        target.remote.tools.set('get_ftp_sublogin', () => ({ data: {
            host: 'localhost', port: target.ftp.port, tls: 'explicit', username: 'owner-mcp-1', password: 'stale-password', events_root: '/', sublogin_id: 11, created: true,
        } }));
        const progress = await upload(target, await plan(target, folder));

        assert.equal(progress.status, 'completed');
        assert.equal(progress.files.uploaded, 6);
        assert.deepEqual(target.remote.toolCalls.filter((call) => call.name.endsWith('ftp_sublogin')).map((call) => call.name), ['get_ftp_sublogin', 'rotate_ftp_sublogin']);
        assert.ok(target.logs.every((line) => !line.includes('stale-password') && !line.includes(target.ftpPassword)));
    });

    it('two companions sharing one grant: one refused login is renewed by exactly one rotation', async () => {
        const first = await open();
        const batch = async (name: string, count: number) => {
            const folder = path.join(first.photos, name);
            for (let index = 0; index < count; index++) {
                await writePhoto(folder, `${name}-${index}.jpg`);
            }
            return folder;
        };
        const firstFolder = await batch('One', 2);
        assert.equal((await upload(first, await plan(first, firstFolder))).status, 'completed');
        const second = await startCompanionSharing(first);
        try {
            const secondFolder = await batch('Two', 2);
            assert.equal((await upload(second, await plan(second, secondFolder))).status, 'completed');
            assert.equal(first.remote.toolCalls.filter((call) => call.name === 'rotate_ftp_sublogin').length, 0);

            const rotated = `rotated-${first.ftpPassword}`;
            first.ftp.password = rotated;
            let rotations = 0;
            first.remote.tools.set('rotate_ftp_sublogin', () => {
                rotations++;
                return { data: { host: 'localhost', port: first.ftp.port, tls: 'explicit', username: 'owner-mcp-1', password: rotated, events_root: '/', sublogin_id: 11, created: false } };
            });
            const [a, b] = await Promise.all([
                plan(first, await batch('Three', 4)).then((planId) => upload(first, planId)),
                plan(second, await batch('Four', 4)).then((planId) => upload(second, planId)),
            ]);
            assert.equal(a.status, 'completed');
            assert.equal(b.status, 'completed');
            assert.equal(a.files.uploaded + b.files.uploaded, 8);
            assert.equal(rotations, 1);
            const keychain = first.secrets as unknown as { values: Map<string, string> };
            assert.equal(keychain.values.get(`${first.remote.mcpUrl.href}#ftp-sublogin-11`), rotated);
        } finally {
            await second.close();
        }
    });

    it('stops with a clear message when the FTP login is refused again after one new password', async () => {
        const target = await open();
        const folder = await photos(target, 'Finish', 6);
        target.ftp.password = 'only-the-server-knows';
        const progress = await upload(target, await plan(target, folder));

        assert.equal(progress.status, 'stopped');
        assert.match(progress.stop_reason ?? '', /refused this app's FTP login, even with a new password/);
        assert.equal(target.remote.toolCalls.filter((call) => call.name === 'rotate_ftp_sublogin').length, 1);
        assert.equal(target.ftp.files.size, 0);
    });

    it('stops the whole run when the server refuses protected data connections (PROT P)', async () => {
        const target = await open({ ftp: { refuseProtection: true } });
        const folder = await photos(target, 'Finish', 5);
        const progress = await upload(target, await plan(target, folder));

        assert.equal(progress.status, 'stopped');
        assert.match(progress.stop_reason ?? '', /explicit TLS/);
        assert.equal(progress.files.failed, 0);
        assert.equal(target.ftp.files.size, 0);
    });

    it('checks the certificate is for the FTP host name, even when the certificate itself is trusted', async () => {
        const target = await open({ certificateHost: 'other.example' });
        const folder = await photos(target, 'Finish', 2);
        const progress = await upload(target, await plan(target, folder));

        assert.equal(progress.status, 'stopped');
        assert.match(progress.stop_reason ?? '', /certificate could not be verified/);
        assert.equal(target.ftp.logins, 0);
    });

    it('refuses a file that was replaced by another file after the plan, even with the same size, time and contents', async () => {
        const target = await open();
        const folder = await photos(target, 'Finish', 2);
        const replaced = path.join(folder, 'IMG_0000.jpg');
        const wholeSecond = new Date('2026-11-01T10:00:00Z');
        await utimes(replaced, wholeSecond, wholeSecond);
        const planId = await plan(target, folder);
        const copy = `${replaced}.copy`;
        await writeFile(copy, await readFile(replaced));
        await utimes(copy, wholeSecond, wholeSecond);
        await rename(copy, replaced);

        const progress = await upload(target, planId);
        assert.equal(progress.files.uploaded, 1);
        assert.equal(progress.files.failed, 1);
        assert.match(progress.errors[0]?.message ?? '', /changed, moved or became a link/);
        assert.ok(!target.ftp.files.has('/race/finish/IMG_0000.jpg'));
    });

    it('scan_folder with an event_id asks get_upload_target once for the imported file types, before any plan', async () => {
        const target = await open({ importedFileTypes: ['jpg', 'jpeg', 'jpe', 'tif', 'tiff'] });
        const folder = path.join(target.photos, 'Early');
        await writePhoto(folder, 'a.jpe');
        await writePhoto(folder, 'b.jpg');

        const first = data(await target.call('scan_folder', { path: folder, event_id: DRAFT_EVENT_ID }));
        assert.equal((first.totals as { images: number }).images, 2);
        assert.deepEqual(first.accepted_types, ['jpg', 'jpeg', 'jpe', 'tif', 'tiff']);
        await target.call('scan_folder', { path: folder, event_id: DRAFT_EVENT_ID });
        assert.equal(target.remote.toolCalls.filter((call) => call.name === 'get_upload_target').length, 1);
    });

    it('scan_folder falls back to the built-in file types when get_upload_target fails', async () => {
        const target = await open({ importedFileTypes: ['jpg', 'jpe'] });
        const folder = path.join(target.photos, 'Fallback');
        await writePhoto(folder, 'a.jpe');
        await writePhoto(folder, 'b.jpg');

        const scanned = data(await target.call('scan_folder', { path: folder, event_id: UNKNOWN_EVENT_ID }));
        assert.equal((scanned.totals as { images: number }).images, 1);
        assert.deepEqual(scanned.accepted_types, ['jpg', 'jpeg', 'tif', 'tiff']);
    });

    it('uploads the extensions get_upload_target lists in imported_file_types, such as .jpe', async () => {
        const target = await open({ importedFileTypes: ['.JPG', 'jpeg', 'jpe', 'tif', 'tiff', 'not valid!'] });
        const folder = path.join(target.photos, 'Jpe');
        await writePhoto(folder, 'a.jpe');
        await writePhoto(folder, 'b.jpg');
        const progress = await upload(target, await plan(target, folder));

        assert.equal(progress.files.uploaded, 2);
        assert.ok(target.ftp.files.has('/race/finish/a.jpe'));
        const scanned = data(await target.call('scan_folder', { path: folder }));
        assert.deepEqual(scanned.accepted_types, ['jpg', 'jpeg', 'jpe', 'tif', 'tiff']);
        assert.equal((scanned.totals as { images: number }).images, 2);
    });

    it('counts a remote file of the same name and size as already uploaded, without sending it again', async () => {
        const target = await open();
        const folder = await photos(target, 'Finish', 3);
        target.ftp.files.set('/race/finish/IMG_0002.jpg', await readFile(path.join(folder, 'IMG_0002.jpg')));
        const progress = await upload(target, await plan(target, folder));
        assert.equal(progress.status, 'completed');
        assert.equal(progress.files.already_uploaded, 1);
        assert.equal(progress.files.uploaded, 2);
        assert.equal(target.ftp.stores, 2);
    });

    it('resumes: a rerun skips files already uploaded', async () => {
        const target = await open({ ftp: { failStoresAfter: 5 } });
        const folder = await photos(target, 'Finish', 9);
        const first = await upload(target, await plan(target, folder));
        assert.equal(first.status, 'stopped');
        assert.equal(first.files.uploaded, 5);
        assert.match(first.stop_reason ?? '', /storage/);

        const stored = target.ftp.files.size;
        target.ftp.stores = 0;
        const replan = data(await target.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder, image_folder_name: 'Finish' }] }));
        assert.equal((replan.totals as { already_uploaded: number }).already_uploaded, 5);
        const second = await upload(target, String(replan.plan_id));
        assert.equal(second.status, 'completed');
        assert.equal(second.files.already_uploaded, 5);
        assert.equal(second.files.uploaded, 4);
        assert.equal(target.ftp.files.size, stored + 4);
    });

    it('never overwrites a different remote file of the same name, and never deletes anything', async () => {
        const target = await open();
        const folder = await photos(target, 'Finish', 4);
        target.ftp.files.set('/race/finish/IMG_0001.jpg', Buffer.from('someone else\'s photo'));
        const progress = await upload(target, await plan(target, folder));

        assert.equal(progress.status, 'completed_with_errors');
        assert.equal(progress.files.uploaded, 3);
        assert.equal(progress.files.failed, 1);
        assert.equal(progress.errors[0]?.untrusted.file, 'IMG_0001.jpg');
        assert.match(progress.errors[0]?.message ?? '', /not overwritten/);
        assert.deepEqual(target.ftp.files.get('/race/finish/IMG_0001.jpg'), Buffer.from('someone else\'s photo'));
        assert.deepEqual(target.ftp.destructiveCommands, []);
        for (let index = 0; index < 4; index++) {
            assert.ok(await exists(path.join(folder, `IMG_${String(index).padStart(4, '0')}.jpg`)));
        }
    });

    it('keeps the FTP password only in its own keychain entry: never on disk, in logs or in any tool result', async () => {
        const target = await open({ elicitation: ElicitationMode.ACCEPT });
        const folder = await photos(target, 'Finish', 6);
        const progress = await upload(target, await plan(target, folder));
        assert.equal(progress.status, 'completed');

        const password = target.ftpPassword;
        for (const file of await filesUnder(target.dataDirectory)) {
            assert.ok(!file.content.includes(password), `password found in ${file.path}`);
        }
        assert.ok(target.logs.length > 0);
        assert.ok(target.logs.every((line) => !line.includes(password)));
        assert.ok(target.results.every((result) => !JSON.stringify(result).includes(password)));
        assert.ok(target.elicitations.every((request) => !JSON.stringify(request).includes(password)));
        const keychain = target.secrets as unknown as { values: Map<string, string> };
        const holding = [...keychain.values.entries()].filter(([, value]) => value.includes(password)).map(([account]) => account);
        assert.deepEqual(holding, [`${target.remote.mcpUrl.href}#ftp-sublogin-11`]);
        assert.equal(keychain.values.get(`${target.remote.mcpUrl.href}#ftp-sublogin-11`), password);
        const manifest = (await filesUnder(target.dataDirectory)).map((file) => file.content.toString('utf8')).join('');
        assert.ok(manifest.includes('"state":"done"'));
        assert.ok(!manifest.includes(target.photos));
    });

    it('asks the user directly when the app supports elicitation, and does nothing when they decline', async () => {
        const target = await open({ elicitation: ElicitationMode.DECLINE });
        const folder = await photos(target, 'Finish', 2);
        const planId = await plan(target, folder);
        const answer = data(await target.call('upload_photos', { plan_id: planId, confirmed: true }));

        assert.equal(answer.upload, 'not_started');
        assert.equal(answer.confirmation, 'declined_by_user');
        assert.equal(target.elicitations.length, 1);
        assert.match(target.elicitations[0]?.message ?? '', /Upload 2 photos .* "City Race 2026"/);
        assert.equal(target.ftp.logins, 0);
        assert.ok(!target.remote.toolCalls.some((call) => call.name === 'get_ftp_sublogin'));
        assert.equal(data(await target.call('upload_progress', { plan_id: planId })).upload, 'not_started');
    });

    it('starts after the user confirms through elicitation', async () => {
        const target = await open({ elicitation: ElicitationMode.ACCEPT });
        const folder = await photos(target, 'Finish', 2);
        const planId = await plan(target, folder);
        const answer = data(await target.call('upload_photos', { plan_id: planId, confirmed: true }));
        assert.equal(answer.confirmation, 'confirmed_by_user');
        assert.equal((await target.waitForUpload(planId)).status, 'completed');
    });

    it('proceeds with the plan as given when the app cannot ask (server-side guards still apply)', async () => {
        const target = await open({ elicitation: ElicitationMode.UNSUPPORTED });
        const folder = await photos(target, 'Finish', 1);
        const planId = await plan(target, folder);
        const answer = data(await target.call('upload_photos', { plan_id: planId, confirmed: true }));
        assert.equal(answer.confirmation, 'app_cannot_ask');
        assert.equal(target.elicitations.length, 0);
        await target.waitForUpload(planId);
    });

    it('stops with a clear message when the FTP quota is full', async () => {
        const target = await open({ ftp: { quotaBytes: 10_000 } });
        const folder = await photos(target, 'Finish', 8, 3000);
        const progress = await upload(target, await plan(target, folder));
        assert.equal(progress.status, 'stopped');
        assert.match(progress.stop_reason ?? '', /FTP storage is probably full.*552 Disk quota exceeded/);
        assert.ok(progress.files.uploaded < 8);
    });

    it('does not start while intake is turning photos away', async () => {
        const target = await open();
        target.remote.tools.set('get_intake_status', () => ({ data: {
            blocked: [{ cause: 'storage', level: 'blocked', turning_photos_away: true, label: 'Storage full', message: 'Storage is full: new photos are refused.' }],
            intake_page: 'https://example.test/Dashboard/event/7/#intake',
        } }));
        const folder = await photos(target, 'Finish', 1);
        const result = await target.call('upload_photos', { plan_id: await plan(target, folder), confirmed: true });
        assert.match(errorText(result), /turning photos away.*Storage is full: new photos are refused\..*#intake/);
        assert.equal(target.ftp.logins, 0);
    });

    it('refuses to run a plan that was not made in this session', async () => {
        const target = await open();
        const result = await target.call('upload_photos', { plan_id: '3f1d2a4e-8b7c-4d6e-9f00-112233445566', confirmed: true });
        assert.match(errorText(result), /plan_upload first/);
    });

    it('rotates the FTP sub-login password when the server no longer returns it', async () => {
        const target = await open();
        const folder = await photos(target, 'Finish', 1);
        target.remote.tools.set('get_ftp_sublogin', () => ({ data: {
            host: 'localhost', port: target.ftp.port, tls: 'explicit', username: 'owner-mcp-1', password: null, events_root: '/', sublogin_id: 11, created: false,
        } }));
        const progress = await upload(target, await plan(target, folder));
        assert.equal(progress.status, 'completed');
        assert.deepEqual(target.remote.toolCalls.filter((call) => call.name.endsWith('ftp_sublogin')).map((call) => call.name), ['get_ftp_sublogin', 'rotate_ftp_sublogin']);
    });
});
