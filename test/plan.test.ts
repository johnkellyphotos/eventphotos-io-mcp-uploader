import assert from 'node:assert/strict';
import { stat, symlink } from 'node:fs/promises';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { UploadManifest } from '../src/upload/UploadManifest.js';
import { data, DRAFT_EVENT_ID, errorText, type Harness, LIVE_EVENT_ID, startCompanionSharing, startHarness, writePhoto, exifTiff } from './support/harness.js';
import { NO_CAPTURE_DATE_REASON } from '../src/scan/CaptureDate.js';

interface PlannedFolderSummary {
    untrusted: { local_folder: string; image_folder: string; remote_folder: string | null };
    image_folder_id: number | null;
    creates_image_folder: boolean;
    creates_monitor: boolean;
    photos: number;
    bytes: number;
    already_uploaded: number;
    to_upload: number;
    renamed_to_avoid_clashes: number;
    left_out: { not_accepted_photos: { reason: string; photos: number; by_type: Record<string, number> } };
}

describe('plan_upload', () => {
    let harness: Harness;
    let finish: string;
    let start: string;
    let loose: string;

    before(async () => {
        harness = await startHarness();
        finish = path.join(harness.photos, 'Finish');
        start = path.join(harness.photos, 'Start');
        loose = path.join(harness.photos, 'Loose');
        for (let index = 0; index < 3; index++) {
            await writePhoto(finish, `IMG_${index}.jpg`, 1000);
        }
        await writePhoto(path.join(finish, 'nested'), 'deeper.jpg', 1000);
        await writePhoto(start, 'IMG_0.jpg', 500);
        await writePhoto(start, 'IMG_9.heic', 500);
        await writePhoto(start, 'IMG_8.CR3', 500);
        await writePhoto(loose, 'one.tif', 700);
        await writePhoto(loose, 'two.png', 300);
    });

    beforeEach(() => {
        harness.remote.toolCalls.length = 0;
    });

    after(async () => {
        await harness.close();
    });

    it('maps each folder (not its subfolders) to an image folder by its own name, by id or as a new folder, creating nothing', async () => {
        const plan = data(await harness.call('plan_upload', {
            event_id: DRAFT_EVENT_ID,
            mappings: [
                { folder: finish },
                { folder: start, image_folder_id: 4 },
                { folder: loose, new_folder_name: '  Loose   photos ' },
            ],
        }));

        assert.equal(plan.status, 'plan');
        assert.match(String(plan.plan_id), /^[0-9a-f-]{36}$/);
        const folders = plan.folders as PlannedFolderSummary[];
        assert.deepEqual(folders.map((folder) => [folder.untrusted.image_folder, folder.untrusted.remote_folder, folder.image_folder_id, folder.creates_image_folder, folder.creates_monitor, folder.photos]), [
            ['Finish', 'Home/race/finish', 3, false, false, 3],
            ['Start', 'Home/race/start', 4, false, false, 1],
            ['Loose photos', null, null, true, true, 1],
        ]);
        assert.deepEqual(plan.will_create, { untrusted: { image_folders: ['Loose photos'], monitors: ['Loose photos'] } });
        assert.deepEqual(plan.totals, { photos: 5, bytes: 4200, already_uploaded: 0, to_upload: 5, bytes_to_upload: 4200 });
        assert.deepEqual(plan.credits, { photo_count: 5, credits_per_photo: 1, total_credits: 5, balance: 100_000, shortfall: 0, keep_original: false, untrusted: { edit_preset: null } });
        assert.deepEqual(plan.upload_settings, { accept_uploads: true, max_photos: 10_000, photos_over_max: 0 });
        assert.deepEqual(plan.blockers, []);
        assert.match(String(plan.next_step), /say yes/);
        assert.deepEqual(folders.map((folder) => folder.left_out.not_accepted_photos.photos), [0, 2, 1]);
        assert.deepEqual(plan.left_out, {
            not_accepted_photos: { reason: 'not accepted by intake, export as JPEG', photos: 3, by_type: { heic: 1, cr3: 1, png: 1 } },
            content_mismatch: { reason: 'file contents do not match its name', photos: 0, untrusted: { files: [] }, files_not_listed: 0 },
            no_capture_date: { reason: NO_CAPTURE_DATE_REASON, photos: 0, untrusted: { files: [] }, files_not_listed: 0 },
            unreadable_names: 0,
            hidden_or_system: 0,
            symlinks: 0,
            other_files: 0,
        });
        assert.equal(typeof plan.estimated_seconds, 'number');
        assert.equal(plan.connections, 4);
        assert.deepEqual(harness.remote.toolCalls.map((call) => call.name), ['get_upload_target', 'list_image_folders', 'estimate_upload_cost', 'get_upload_settings']);
        assert.deepEqual(harness.remote.toolCalls[2]?.args, { event_id: DRAFT_EVENT_ID, photo_count: 5 });
        assert.deepEqual(harness.state.folders.map((folder) => folder.name), ['Finish', 'Start']);
        assert.equal(harness.ftp.logins, 0);
    });

    it('leaves out photos with no EXIF capture date, naming them, as the intake would reject them', async () => {
        const folder = path.join(harness.photos, 'Undated');
        await writePhoto(folder, 'camera.jpg', 1000);
        await writePhoto(folder, 'screenshot.jpg', 1000, undefined, false);
        await writePhoto(folder, 'export.jpg', 1000, undefined, false);

        const plan = data(await harness.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder, image_folder_id: 3 }] }));

        assert.equal(plan.status, 'plan');
        assert.deepEqual(plan.totals, { photos: 1, bytes: 1000, already_uploaded: 0, to_upload: 1, bytes_to_upload: 1000 });
        const leftOut = (plan.left_out as { no_capture_date: { reason: string; photos: number; untrusted: { files: string[] } } }).no_capture_date;
        assert.equal(leftOut.reason, NO_CAPTURE_DATE_REASON);
        assert.equal(leftOut.photos, 2);
        assert.deepEqual(leftOut.untrusted.files.sort(), ['export.jpg', 'screenshot.jpg']);
    });

    it('renames files that would collide in one FTP folder instead of overwriting', async () => {
        const plan = data(await harness.call('plan_upload', {
            event_id: DRAFT_EVENT_ID,
            mappings: [{ folder: finish, image_folder_name: 'Finish' }, { folder: start, image_folder_name: 'finish' }],
        }));
        const folders = plan.folders as PlannedFolderSummary[];
        assert.equal(folders[0]?.renamed_to_avoid_clashes, 0);
        assert.equal(folders[1]?.renamed_to_avoid_clashes, 1);
    });

    it('skips files the manifest records as uploaded', async () => {
        const manifest = await UploadManifest.open(harness.dataDirectory, harness.remote.mcpUrl);
        const file = path.join(finish, 'IMG_1.jpg');
        const stats = await stat(file);
        await manifest.markDone({ event_id: DRAFT_EVENT_ID, path: 'race/finish/IMG_1.jpg', size: stats.size, mtime_ms: Math.trunc(stats.mtimeMs) });
        await manifest.markStarted({ event_id: DRAFT_EVENT_ID, path: 'race/finish/IMG_2.jpg', size: 1000, mtime_ms: Math.trunc((await stat(path.join(finish, 'IMG_2.jpg'))).mtimeMs) });

        const restarted = await startCompanionSharing(harness);
        try {
            const plan = data(await restarted.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder: finish, image_folder_name: 'Finish' }] }));
            assert.deepEqual(plan.totals, { photos: 3, bytes: 3000, already_uploaded: 1, to_upload: 2, bytes_to_upload: 2000 });
        } finally {
            await restarted.close();
        }
    });

    it('plans a live event exactly as a draft event', async () => {
        const live = data(await harness.call('plan_upload', { event_id: LIVE_EVENT_ID, mappings: [{ folder: finish }] }));
        const draft = data(await harness.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder: finish }] }));
        assert.equal(live.status, 'plan');
        assert.deepEqual(live.blockers, []);
        assert.deepEqual([live.folders, live.totals, live.will_create, live.credits], [draft.folders, draft.totals, draft.will_create, draft.credits]);
    });

    it('lists a monitored FTP folder to create for an image folder whose monitors expired', async () => {
        const startFolder = harness.state.folders.find((folder) => folder.name === 'Start')!;
        const monitors = startFolder.monitors;
        startFolder.monitors = [{ monitor_id: 42, folder_path: 'Home/race/start', expires_at: new Date(Date.now() - 1000).toISOString() }];
        try {
            const plan = data(await harness.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder: start }] }));
            const folder = (plan.folders as PlannedFolderSummary[])[0];
            assert.deepEqual([folder?.image_folder_id, folder?.creates_image_folder, folder?.creates_monitor, folder?.untrusted.remote_folder], [4, false, true, null]);
            assert.deepEqual(plan.will_create, { untrusted: { image_folders: [], monitors: ['Start'] } });
        } finally {
            startFolder.monitors = monitors;
        }
    });

    it('refuses folders the path rules refuse, and the same folder twice', async () => {
        const link = path.join(harness.photos, 'link-to-finish');
        await symlink(finish, link);
        assert.match(errorText(await harness.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder: link, image_folder_name: 'Finish' }] })), /symbolic link/);
        assert.match(errorText(await harness.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder: harness.home, image_folder_name: 'Finish' }] })), /home folder/);
        assert.match(errorText(await harness.call('plan_upload', {
            event_id: DRAFT_EVENT_ID,
            mappings: [{ folder: finish, image_folder_name: 'Finish' }, { folder: path.join(finish, '..', 'Finish'), image_folder_name: 'Start' }],
        })), /mapped more than once/);
    });

    it('lists the account\'s FTP summary as a blocker when FTP is not ready', async () => {
        const original = harness.remote.tools.get('get_upload_target');
        harness.remote.tools.set('get_upload_target', () => ({ data: {
            ftp: { ready: false, state: 'pending', summary: 'Your FTP account is being set up. It is usually ready within an hour.' },
            monitored_folders: [],
        } }));
        try {
            const plan = data(await harness.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder: finish }] }));
            const blockers = plan.blockers as Array<{ code: string; message: string; fix: string }>;
            assert.deepEqual(blockers.map((blocker) => [blocker.code, blocker.message]), [['ftp_not_ready', 'Your FTP account is being set up. It is usually ready within an hour.']]);
            assert.match(blockers[0]?.fix ?? '', /FTP page/);
            assert.match(String(plan.next_step), /Do not call upload_photos/);
        } finally {
            harness.remote.tools.set('get_upload_target', original!);
        }
    });

    it('refuses a server folder path that tries to leave the events root', async () => {
        const original = harness.remote.tools.get('list_image_folders');
        harness.remote.tools.set('list_image_folders', () => ({ data: {
            event_id: DRAFT_EVENT_ID,
            folders: [{ folder_id: 3, photo_count: 0, monitored: [{ monitor_id: 1, expires_at: null, untrusted: { folder_path: 'Home/../../etc' } }], untrusted: { name: 'Finish' } }],
        } }));
        try {
            const result = await harness.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder: finish }] });
            assert.match(errorText(result), /cannot use/);
        } finally {
            harness.remote.tools.set('list_image_folders', original!);
        }
    });
});

describe('plan_upload intake checks', () => {
    let harness: Harness;
    let folder: string;

    before(async () => {
        harness = await startHarness();
        folder = path.join(harness.photos, 'Checks');
        await writePhoto(folder, 'small.jpg', 1000);
        await writePhoto(folder, 'fine.jpg', 3000);
        await writePhoto(folder, 'large.jpg', 1024 * 1024 + 1);
        await writeBytes(folder, 'intel.tif', [...exifTiff()], 3000);
        await writeBytes(folder, 'motorola.TIFF', [...exifTiff(undefined, false)], 3000);
        await writeBytes(folder, 'archive.jpg', [0x50, 0x4b, 0x03, 0x04], 3000);
        await writeBytes(folder, 'script.jpeg', [...Buffer.from('<?php')], 3000);
        await writeBytes(folder, 'empty.jpg', [], 0);
    });

    after(async () => {
        await harness.close();
    });

    it('leaves out files whose first bytes are not JPEG or TIFF, listing them', async () => {
        const plan = data(await harness.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder, image_folder_name: 'Finish' }] }));
        assert.equal((plan.totals as { photos: number }).photos, 5);
        const leftOut = plan.left_out as Record<string, { reason: string; photos: number; untrusted: { files: string[] } }>;
        assert.equal(leftOut.content_mismatch?.reason, 'file contents do not match its name');
        assert.deepEqual([...(leftOut.content_mismatch?.untrusted.files ?? [])].sort(), ['archive.jpg', 'empty.jpg', 'script.jpeg']);
        assert.equal(leftOut.too_small, undefined);
        assert.equal(leftOut.too_large, undefined);
        assert.equal(plan.limits, null);
    });

    it('reports hidden, system, linked, other and unreadably named files under left_out', async () => {
        const mixed = path.join(harness.photos, 'Mixed');
        await writePhoto(mixed, 'good.jpg', 3000);
        await writePhoto(mixed, 'bad\u0007name.jpg', 3000);
        await writePhoto(mixed, '.hidden.jpg', 3000);
        await writePhoto(mixed, 'Thumbs.db', 10);
        await writePhoto(mixed, 'notes.txt', 10);
        await symlink(path.join(mixed, 'good.jpg'), path.join(mixed, 'link.jpg'));

        const plan = data(await harness.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder: mixed, image_folder_name: 'Finish' }] }));
        const leftOut = plan.left_out as Record<string, unknown>;
        assert.equal((plan.totals as { photos: number }).photos, 1);
        assert.equal(leftOut.unreadable_names, 1);
        assert.equal(leftOut.hidden_or_system, 2);
        assert.equal(leftOut.symlinks, 1);
        assert.equal(leftOut.other_files, 1);
        const folderLeftOut = (plan.folders as Array<{ left_out: Record<string, unknown> }>)[0]?.left_out;
        assert.equal(folderLeftOut?.unreadable_names, 1);
        assert.equal('skipped_unreadable_names' in ((plan.folders as Array<Record<string, unknown>>)[0] ?? {}), false);
    });

    it('keeps at most 20 plans, forgetting the oldest', async () => {
        const first = String(data(await harness.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder, image_folder_name: 'Finish' }] })).plan_id);
        let latest = first;
        for (let count = 0; count < 20; count++) {
            latest = String(data(await harness.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder, image_folder_name: 'Finish' }] })).plan_id);
        }
        assert.match(errorText(await harness.call('upload_progress', { plan_id: first })), /plan_upload first/);
        assert.equal(data(await harness.call('upload_progress', { plan_id: latest })).upload, 'not_started');
    });

    it('applies the intake size limits from get_upload_target, naming the limit', async () => {
        harness.setLimits({ min_file_kb: 2, max_file_mb: 1 });
        try {
            const plan = data(await harness.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder, image_folder_name: 'Finish' }] }));
            assert.deepEqual(plan.limits, { min_file_kb: 2, max_file_mb: 1 });
            assert.equal((plan.totals as { photos: number }).photos, 3);
            const folders = plan.folders as Array<{ left_out: Record<string, { reason: string; photos: number; untrusted: { files: string[] }; min_file_kb?: number; max_file_mb?: number }> }>;
            const leftOut = folders[0]?.left_out ?? {};
            assert.deepEqual(leftOut.too_small, { reason: 'smaller than the intake minimum of 2 KB', photos: 1, untrusted: { files: ['small.jpg'] }, files_not_listed: 0, min_file_kb: 2 });
            assert.deepEqual(leftOut.too_large, { reason: 'larger than the intake maximum of 1 MB', photos: 1, untrusted: { files: ['large.jpg'] }, files_not_listed: 0, max_file_mb: 1 });
            assert.equal(leftOut.content_mismatch?.photos, 3);
        } finally {
            harness.setLimits(undefined);
        }
    });
});

async function writeBytes(folder: string, name: string, header: number[], size: number): Promise<void> {
    const { mkdir, writeFile } = await import('node:fs/promises');
    const { randomBytes } = await import('node:crypto');
    await mkdir(folder, { recursive: true });
    const start = Buffer.from(header);
    await writeFile(path.join(folder, name), Buffer.concat([start, randomBytes(Math.max(0, size - start.length))]));
}
