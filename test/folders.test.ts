import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
    exactMatch, folderNameProblem, nameSimilarity, normalizedName, proposedFolderName, suggestFolders,
} from '../src/upload/folderNames.js';
import { REQUESTED_SCOPES } from '../src/config.js';
import { RemoteTool } from '../src/remote/RemoteTool.js';
import { TOOL_SCOPES } from './support/FakeRemoteServer.js';
import { data, DRAFT_EVENT_ID, EDIT_PRESET_ID, ElicitationMode, errorText, type Harness, type HarnessOptions, LIVE_EVENT_ID, startHarness, writePhoto } from './support/harness.js';

interface Decision {
    untrusted: { local_folder: string; wanted_name: string; proposed_new_name: string };
    photos: number;
    suggestions: Array<{ folder_id: number; untrusted: { name: string }; score: number }>;
    name_rule: string;
}

interface Blocker {
    code: string;
    message: string;
    fix: string;
}

const EXISTING = [
    { folderId: 3, name: 'Finish' },
    { folderId: 4, name: 'Start' },
    { folderId: 5, name: 'Award Ceremony' },
];
const CREATING_TOOLS = ['add_image_folder', 'add_monitored_folder', 'update_upload_settings'];

describe('image folder names', () => {
    it('matches exactly, ignoring case, spaces, punctuation and accents', () => {
        assert.equal(normalizedName(' Finish-Line_2026! '), 'finishline2026');
        assert.equal(exactMatch('FINISH', EXISTING)?.folderId, 3);
        assert.equal(exactMatch('award-ceremony', EXISTING)?.folderId, 5);
        assert.equal(exactMatch('Départ', [{ folderId: 9, name: 'depart' }])?.folderId, 9);
        assert.equal(exactMatch('!!!', [{ folderId: 9, name: '???' }]), undefined);
    });

    it('suggests similar names: small typos, shared words, one name inside the other', () => {
        assert.deepEqual(suggestFolders('Finsh', EXISTING).map((folder) => folder.folderId), [3]);
        assert.deepEqual(suggestFolders('Finish Line', EXISTING).map((folder) => folder.folderId), [3]);
        assert.deepEqual(suggestFolders('Ceremony Award', EXISTING).map((folder) => folder.folderId), [5]);
        assert.ok(nameSimilarity('Finsh', 'Finish') > 0.8);
    });

    it('suggests nothing for an unrelated name', () => {
        assert.deepEqual(suggestFolders('Podium', EXISTING), []);
        assert.equal(nameSimilarity('Start', 'Finish'), 0);
    });

    it('checks new names: 2 to 64 characters, unique in the event', () => {
        assert.equal(folderNameProblem('Podium', EXISTING), null);
        assert.match(folderNameProblem('P', EXISTING) ?? '', /2 to 64 bytes/);
        assert.match(folderNameProblem('x'.repeat(65), EXISTING) ?? '', /65 bytes/);
        assert.equal(folderNameProblem('é'.repeat(32), EXISTING), null);
        assert.match(folderNameProblem('é'.repeat(33), EXISTING) ?? '', /66 bytes in UTF-8/);
        assert.equal(folderNameProblem('é', EXISTING), null);
        assert.equal(proposedFolderName('é'.repeat(40)), 'é'.repeat(32));
        assert.equal(proposedFolderName(`${'x'.repeat(62)}😀`), 'x'.repeat(62));
        assert.match(folderNameProblem('--', EXISTING) ?? '', /letter or digit/);
        assert.match(folderNameProblem('finish', EXISTING) ?? '', /image_folder_id 3/);
        assert.equal(proposedFolderName('A'), 'Folder A');
        assert.equal(proposedFolderName('y'.repeat(80)).length, 64);
    });
});

let harness: Harness | null = null;

async function open(options: HarnessOptions = {}): Promise<Harness> {
    harness = await startHarness(options);
    return harness;
}

async function photos(target: Harness, folder: string, count: number): Promise<string> {
    const location = path.join(target.photos, folder);
    for (let index = 0; index < count; index++) {
        await writePhoto(location, `IMG_${index}.jpg`, 3000 + index);
    }
    return location;
}

function created(target: Harness): string[] {
    return target.remote.toolCalls.map((call) => call.name).filter((name) => CREATING_TOOLS.includes(name));
}

afterEach(async () => {
    await harness?.close();
    harness = null;
});

describe('plan_upload folder decisions', () => {
    it('phase 1: matches what it can and asks about the rest, with suggestions, a proposed name and the rule, creating nothing', async () => {
        const target = await open();
        const finishLine = await photos(target, 'Finish Line', 2);
        const start = await photos(target, 'start', 1);
        const podium = await photos(target, 'Podium', 1);

        const outcome = data(await target.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder: finishLine }, { folder: start }, { folder: podium }] }));

        assert.equal(outcome.status, 'needs_decision');
        assert.equal(outcome.plan_id, undefined);
        const decisions = outcome.needs_decision as Decision[];
        assert.deepEqual(decisions.map((decision) => [decision.untrusted.local_folder, decision.photos, decision.untrusted.proposed_new_name]), [
            [finishLine, 2, 'Finish Line'],
            [podium, 1, 'Podium'],
        ]);
        assert.deepEqual(decisions[0]?.suggestions.map((suggestion) => [suggestion.folder_id, suggestion.untrusted.name]), [[3, 'Finish']]);
        assert.ok((decisions[0]?.suggestions[0]?.score ?? 0) > 0);
        assert.deepEqual(decisions[1]?.suggestions, []);
        assert.match(decisions[0]?.name_rule ?? '', /2 to 64 bytes long in UTF-8/);
        assert.deepEqual(outcome.matched, [{ untrusted: { local_folder: start, image_folder: 'Start' }, image_folder_id: 4, matched_by: 'name' }]);
        assert.deepEqual(outcome.image_folders, [
            { folder_id: 3, untrusted: { name: 'Finish' }, photo_count: 0, monitored: true },
            { folder_id: 4, untrusted: { name: 'Start' }, photo_count: 0, monitored: true },
        ]);
        assert.match(String(outcome.next_step), /ask the user/);
        assert.deepEqual(target.remote.toolCalls.map((call) => call.name), ['get_upload_target', 'list_image_folders']);
    });

    it('phase 2: every folder resolved gives a plan that lists what it will create, and creates nothing', async () => {
        const target = await open();
        const finishLine = await photos(target, 'Finish Line', 2);
        const podium = await photos(target, 'Podium', 1);
        const morePodium = await photos(target, 'Podium 2', 1);

        const plan = data(await target.call('plan_upload', {
            event_id: DRAFT_EVENT_ID,
            mappings: [
                { folder: finishLine, image_folder_id: 3 },
                { folder: podium, new_folder_name: 'Podium' },
                { folder: morePodium, new_folder_name: 'podium' },
            ],
        }));

        assert.equal(plan.status, 'plan');
        assert.deepEqual(plan.will_create, { untrusted: { image_folders: ['Podium'], monitors: ['Podium'] } });
        assert.deepEqual((plan.folders as Array<{ image_folder_id: number | null; photos: number; bytes: number }>).map((folder) => [folder.image_folder_id, folder.photos, folder.bytes]), [
            [3, 2, 6001], [null, 1, 3000], [null, 1, 3000],
        ]);
        assert.deepEqual(created(target), []);
        assert.equal(target.state.folders.length, 2);
    });

    it('refuses a new name that breaks the rule or exists, an unknown id, and more than one choice for a folder', async () => {
        const target = await open();
        const folder = await photos(target, 'Podium', 1);
        const plan = (mapping: Record<string, unknown>) => target.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder, ...mapping }] });

        assert.match(errorText(await plan({ new_folder_name: 'P' })), /2 to 64 bytes/);
        assert.match(errorText(await plan({ new_folder_name: 'f.i.n.i.s.h' })), /already has an image folder named "Finish" \(image_folder_id 3\)/);
        assert.match(errorText(await plan({ image_folder_id: 99 })), /no image folder with image_folder_id 99/);
        assert.match(errorText(await plan({ image_folder_id: 3, new_folder_name: 'Podium' })), /only one of/);
        assert.deepEqual(created(target), []);
    });
});

describe('plan_upload blockers', () => {
    async function blockers(target: Harness, count = 3): Promise<{ plan: Record<string, unknown>; blockers: Blocker[] }> {
        const folder = await photos(target, 'Finish', count);
        const plan = data(await target.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder }] }));
        return { plan, blockers: plan.blockers as Blocker[] };
    }

    it('uploads turned off: the fix is update_upload_settings accept_uploads=true after the user agrees', async () => {
        const target = await open();
        target.state.settings.accept_uploads = false;
        const { plan, blockers: found } = await blockers(target);
        assert.deepEqual(found.map((blocker) => blocker.code), ['accept_uploads_off']);
        assert.match(found[0]?.fix ?? '', /after they agree, call update_upload_settings with event_id and accept_uploads=true/);
        assert.match(String(plan.next_step), /Do not call upload_photos yet/);
        assert.deepEqual(created(target), []);
    });

    it('more photos than the event takes: the fix names the max_photos needed', async () => {
        const target = await open();
        target.state.settings.max_photos = 100;
        target.state.folders[0]!.photo_count = 99;
        const { plan, blockers: found } = await blockers(target);
        assert.deepEqual(found.map((blocker) => blocker.code), ['over_max_photos']);
        assert.match(found[0]?.message ?? '', /2 photos past its limit of 100/);
        assert.match(found[0]?.fix ?? '', /max_photos=102 or more/);
        assert.deepEqual(plan.upload_settings, { accept_uploads: true, max_photos: 100, photos_over_max: 2 });
    });

    it('not enough credits: the plan shows the cost and the shortfall', async () => {
        const target = await open();
        target.state.creditsPerPhoto = 2;
        target.state.balance = 5;
        const { plan, blockers: found } = await blockers(target);
        assert.deepEqual(plan.credits, { photo_count: 3, credits_per_photo: 2, total_credits: 6, balance: 5, shortfall: 1, keep_original: false, untrusted: { edit_preset: null } });
        assert.deepEqual(found.map((blocker) => blocker.code), ['credit_shortfall']);
        assert.match(found[0]?.message ?? '', /needs 6 credits \(2 per photo\) and the account has 5: 1 short/);
    });

    it('the cost section names the edit preset and whether originals are kept', async () => {
        const target = await open();
        Object.assign(target.state.settings, { edit_preset_id: EDIT_PRESET_ID, keep_original: true });
        const { plan } = await blockers(target);
        assert.equal((plan.credits as Record<string, unknown>).keep_original, true);
        assert.deepEqual((plan.credits as Record<string, unknown>).untrusted, { edit_preset: 'Bright finish' });
    });

    it('update_upload_settings relays the edit preset and keep the original, and null to stop editing', async () => {
        const target = await open();
        data(await target.call('update_upload_settings', { event_id: DRAFT_EVENT_ID, edit_preset_id: EDIT_PRESET_ID, keep_original: true }));
        data(await target.call('update_upload_settings', { event_id: DRAFT_EVENT_ID, edit_preset_id: null }));
        assert.deepEqual(target.remote.toolCalls.filter((call) => call.name === 'update_upload_settings').map((call) => call.args), [
            { event_id: DRAFT_EVENT_ID, edit_preset_id: EDIT_PRESET_ID, keep_original: true },
            { event_id: DRAFT_EVENT_ID, edit_preset_id: null },
        ]);
    });

    it('passes the server warnings through', async () => {
        const target = await open();
        target.state.warnings = ['Touch-up adds 1 credit per photo.'];
        const { plan } = await blockers(target);
        assert.deepEqual(plan.warnings, ['Touch-up adds 1 credit per photo.']);
    });
});

describe('upload_photos with folders to create', () => {
    it('after the user approves, creates the image folder and its monitored FTP folder, then uploads into it', async () => {
        const target = await open({ elicitation: ElicitationMode.ACCEPT });
        const folder = await photos(target, 'Podium', 3);
        const plan = data(await target.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder, new_folder_name: 'Podium' }] }));
        const planId = String(plan.plan_id);

        const started = data(await target.call('upload_photos', { plan_id: planId, confirmed: true }));
        assert.equal(started.upload, 'started');
        assert.equal(started.confirmation, 'confirmed_by_user');
        assert.deepEqual(started.created, {
            image_folders: [{ folder_id: 100, untrusted: { name: 'Podium' } }],
            monitors: [{ monitor_id: 101, folder_id: 100, untrusted: { folder_path: 'Home/race/podium' } }],
        });
        const message = target.elicitations[0]?.message ?? '';
        assert.match(message, /-> image folder "Podium" \(new\): 3 photos/);
        assert.match(message, /Creates image folders: "Podium"\./);
        assert.match(message, /Creates monitored FTP folders for: "Podium"\./);
        assert.match(message, /Cost: 3 credits \(1 per photo\)\. Balance: 100000 credits\./);

        const progress = await target.waitForUpload(planId);
        assert.equal(progress.status, 'completed');
        assert.equal(target.ftp.files.size, 3);
        assert.ok([...target.ftp.files.keys()].every((file) => file.startsWith('/race/podium/')));
        const names = target.remote.toolCalls.map((call) => call.name);
        assert.ok(names.indexOf('add_image_folder') < names.indexOf('add_monitored_folder'));
        assert.ok(names.indexOf('add_monitored_folder') < names.indexOf('get_ftp_sublogin'));
        assert.deepEqual(target.remote.toolCalls.find((call) => call.name === 'add_image_folder')?.args, { event_id: DRAFT_EVENT_ID, name: 'Podium' });
        assert.deepEqual(target.remote.toolCalls.find((call) => call.name === 'add_monitored_folder')?.args, { event_id: DRAFT_EVENT_ID, folder_id: 100 });
        assert.deepEqual(data(await target.call('upload_progress', { plan_id: planId })).created, started.created);
    });

    it('creates and uploads nothing without confirmed: true, even when the popup would accept', async () => {
        const target = await open({ elicitation: ElicitationMode.ACCEPT });
        const folder = await photos(target, 'Podium', 1);
        const plan = data(await target.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder, new_folder_name: 'Podium' }] }));
        const result = data(await target.call('upload_photos', { plan_id: String(plan.plan_id) }));
        assert.equal(result.upload, 'not_started');
        assert.equal(result.confirmation, 'no_answer');
        assert.match(String(result.message), /confirmed: true/);
        assert.equal(target.elicitations.length, 0);
        assert.deepEqual(created(target), []);
        assert.equal(target.ftp.files.size, 0);
    });

    it('uploads on the chat confirmation when the app cancels the popup, and logs the reply', async () => {
        const target = await open({ elicitation: ElicitationMode.CANCEL });
        const folder = await photos(target, 'Podium', 1);
        const plan = data(await target.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder, new_folder_name: 'Podium' }] }));
        const started = data(await target.call('upload_photos', { plan_id: String(plan.plan_id), confirmed: true }));
        assert.equal(started.upload, 'started');
        assert.equal(started.confirmation, 'no_answer');
        assert.equal((await target.waitForUpload(String(plan.plan_id))).status, 'completed');
        assert.ok(target.logs.some((line) => /Confirmation popup answered: action=cancel/.test(line)));
    });

    it('treats an unreadable popup answer as no answer, not a decline', async () => {
        const target = await open({ elicitation: ElicitationMode.UNREADABLE });
        const folder = await photos(target, 'Podium', 1);
        const plan = data(await target.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder, new_folder_name: 'Podium' }] }));
        const started = data(await target.call('upload_photos', { plan_id: String(plan.plan_id), confirmed: true }));
        assert.equal(started.upload, 'started');
        assert.equal(started.confirmation, 'no_answer');
        assert.ok(target.logs.some((line) => /Confirmation popup (answered: action=accept start_upload="true"|failed or its answer could not be read)/.test(line)));
    });

    it('creates nothing when the user declines', async () => {
        const target = await open({ elicitation: ElicitationMode.DECLINE });
        const folder = await photos(target, 'Podium', 1);
        const plan = data(await target.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder, new_folder_name: 'Podium' }] }));
        assert.equal(data(await target.call('upload_photos', { plan_id: String(plan.plan_id), confirmed: true })).upload, 'not_started');
        assert.deepEqual(created(target), []);
    });

    it('refuses while a blocker remains, listing the fix and creating nothing; uploads once the user agreed to the change', async () => {
        const target = await open({ elicitation: ElicitationMode.ACCEPT });
        target.state.settings.accept_uploads = false;
        const folder = await photos(target, 'Podium', 2);
        const plan = data(await target.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder, new_folder_name: 'Podium' }] }));
        const planId = String(plan.plan_id);

        const refused = errorText(await target.call('upload_photos', { plan_id: planId, confirmed: true }));
        assert.match(refused, /did not start and nothing was created/);
        assert.match(refused, /"Accept image uploads" is off.*accept_uploads=true/);
        assert.deepEqual(created(target), []);
        assert.equal(target.elicitations.length, 0);
        assert.equal(target.ftp.logins, 0);

        data(await target.call('update_upload_settings', { event_id: DRAFT_EVENT_ID, accept_uploads: true }));
        assert.deepEqual(target.remote.toolCalls.find((call) => call.name === 'update_upload_settings')?.args, { event_id: DRAFT_EVENT_ID, accept_uploads: true });
        assert.equal(data(await target.call('upload_photos', { plan_id: planId, confirmed: true })).upload, 'started');
        assert.equal((await target.waitForUpload(planId)).status, 'completed');
        assert.equal(target.ftp.files.size, 2);
    });

    it('reuses an existing image folder and adds only its missing monitored FTP folder', async () => {
        const target = await open();
        target.state.folders.push({ folder_id: 9, name: 'Podium', photo_count: 0, monitors: [] });
        const folder = await photos(target, 'Podium', 1);
        const plan = data(await target.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder }] }));
        assert.deepEqual(plan.will_create, { untrusted: { image_folders: [], monitors: ['Podium'] } });

        const started = data(await target.call('upload_photos', { plan_id: String(plan.plan_id), confirmed: true }));
        assert.deepEqual(started.created, { image_folders: [], monitors: [{ monitor_id: 100, folder_id: 9, untrusted: { folder_path: 'Home/race/podium' } }] });
        assert.deepEqual(created(target), ['add_monitored_folder']);
        assert.equal((await target.waitForUpload(String(plan.plan_id))).status, 'completed');
    });
});

describe('after a failed upload', () => {
    it('says the created monitored FTP folders stay on for 72 hours and a rerun reuses them, when the start fails', async () => {
        const target = await open();
        target.remote.tools.set('get_intake_status', () => ({ data: { blocked: [{ turning_photos_away: true, message: 'Storage is full.' }] } }));
        const folder = await photos(target, 'Podium', 1);
        const plan = data(await target.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder, new_folder_name: 'Podium' }] }));

        const refused = errorText(await target.call('upload_photos', { plan_id: String(plan.plan_id), confirmed: true }));
        assert.match(refused, /Storage is full\..*stay on for 72 hours.*reuses them/);
        assert.deepEqual(created(target), ['add_image_folder', 'add_monitored_folder']);
    });

    it('says so in upload_progress when the upload stops', async () => {
        const target = await open({ ftp: { failStoresAfter: 1 } });
        const folder = await photos(target, 'Podium', 3);
        const plan = data(await target.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder, new_folder_name: 'Podium' }] }));
        const planId = String(plan.plan_id);
        data(await target.call('upload_photos', { plan_id: planId, confirmed: true }));
        assert.equal((await target.waitForUpload(planId)).status, 'stopped');
        assert.match(String(data(await target.call('upload_progress', { plan_id: planId })).created_note), /72 hours/);

        const rerun = data(await target.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder, image_folder_name: 'Podium' }] }));
        assert.deepEqual(rerun.will_create, { untrusted: { image_folders: [], monitors: [] } });
    });

    it('adds no note when the upload completes', async () => {
        const target = await open();
        const folder = await photos(target, 'Podium', 1);
        const plan = data(await target.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder, new_folder_name: 'Podium' }] }));
        data(await target.call('upload_photos', { plan_id: String(plan.plan_id), confirmed: true }));
        await target.waitForUpload(String(plan.plan_id));
        assert.equal(data(await target.call('upload_progress', { plan_id: String(plan.plan_id) })).created_note, undefined);
    });
});

describe('permissions', () => {
    it('requests a scope for every EventPhotos IO tool the companion calls', () => {
        const requested = REQUESTED_SCOPES.split(' ');
        for (const tool of Object.values(RemoteTool)) {
            assert.ok(requested.includes(TOOL_SCOPES[tool] ?? 'missing'), tool);
        }
        assert.deepEqual(requested, ['events:read', 'events:write', 'intake:read', 'ftp:sublogin']);
    });

    it('a full flow (create folders, change a setting, upload) is never refused for a missing scope', async () => {
        const target = await open();
        target.state.settings.accept_uploads = false;
        const folder = await photos(target, 'Podium', 1);
        data(await target.call('update_upload_settings', { event_id: DRAFT_EVENT_ID, accept_uploads: true, edit_preset_id: EDIT_PRESET_ID, keep_original: true, max_photos: 500 }));
        const plan = data(await target.call('plan_upload', { event_id: DRAFT_EVENT_ID, mappings: [{ folder, new_folder_name: 'Podium' }] }));
        data(await target.call('upload_photos', { plan_id: String(plan.plan_id), confirmed: true }));
        assert.equal((await target.waitForUpload(String(plan.plan_id))).status, 'completed');
        assert.deepEqual(target.remote.scopeRefusals, []);
        assert.deepEqual(created(target), ['update_upload_settings', 'add_image_folder', 'add_monitored_folder']);
    });

    it('the fake server refuses a tool whose scope was not granted', async () => {
        const target = await open();
        delete TOOL_SCOPES.list_events;
        try {
            assert.match(errorText(await target.call('list_events', {})), /was not given/);
            assert.deepEqual(target.remote.scopeRefusals, ['list_events']);
        } finally {
            TOOL_SCOPES.list_events = 'events:read';
        }
    });

    it('rejects passthrough values the server would refuse: edit_preset_id as text, keep_original as text, max_photos or photo_count of 0', async () => {
        const target = await open();
        for (const args of [{ edit_preset_id: 'Bright' }, { keep_original: 'yes' }, { max_photos: 0 }]) {
            const result = await target.call('update_upload_settings', { event_id: DRAFT_EVENT_ID, ...args });
            assert.equal(result.isError, true);
        }
        assert.equal((await target.call('estimate_upload_cost', { event_id: DRAFT_EVENT_ID, photo_count: 0 })).isError, true);
        assert.equal(target.remote.toolCalls.length, 0);
    });
});

describe('photo sales passthrough', () => {
    it('relays get_photo_sales_settings and update_photo_sales_settings with only the fields given', async () => {
        const target = await open();
        target.remote.tools.set('get_photo_sales_settings', (args) => ({ data: { event_id: args.event_id, mode: 'free' } }));
        target.remote.tools.set('update_photo_sales_settings', (args) => ({ data: { event_id: args.event_id, mode: args.mode } }));

        assert.equal(data(await target.call('get_photo_sales_settings', { event_id: LIVE_EVENT_ID })).mode, 'free');
        assert.equal(data(await target.call('update_photo_sales_settings', { event_id: LIVE_EVENT_ID, mode: 'paid', price: 5 })).mode, 'paid');
        assert.deepEqual(target.remote.toolCalls.find((call) => call.name === 'update_photo_sales_settings')?.args, { event_id: LIVE_EVENT_ID, mode: 'paid', price: 5 });
        assert.equal((await target.call('update_photo_sales_settings', { event_id: LIVE_EVENT_ID, mode: 'auction' })).isError, true);
        assert.deepEqual(target.remote.scopeRefusals, []);
    });
});

describe('watermark info passthrough', () => {
    it('relays get_watermark_info read-only', async () => {
        const target = await open();
        target.remote.tools.set('get_watermark_info', (args) => ({ data: { event_id: args.event_id, has_active_watermark: true } }));

        assert.equal(data(await target.call('get_watermark_info', { event_id: LIVE_EVENT_ID })).has_active_watermark, true);
        assert.deepEqual(target.remote.toolCalls.find((call) => call.name === 'get_watermark_info')?.args, { event_id: LIVE_EVENT_ID });
        assert.deepEqual(target.remote.scopeRefusals, []);
    });
});

describe('live events', () => {
    it('creates folders and uploads to a live event exactly as to a draft event', async () => {
        const target = await open();
        const folder = await photos(target, 'Podium', 2);
        const plan = data(await target.call('plan_upload', { event_id: LIVE_EVENT_ID, mappings: [{ folder, new_folder_name: 'Podium' }] }));
        const started = data(await target.call('upload_photos', { plan_id: String(plan.plan_id), confirmed: true }));
        assert.equal(started.upload, 'started');
        assert.deepEqual(target.remote.toolCalls.find((call) => call.name === 'add_image_folder')?.args, { event_id: LIVE_EVENT_ID, name: 'Podium' });
        assert.equal((await target.waitForUpload(String(plan.plan_id))).status, 'completed');
        assert.equal(target.ftp.files.size, 2);
    });
});

describe('upload settings pass-through tools', () => {
    it('relays list_image_folders, get_upload_settings and estimate_upload_cost as the server answers them', async () => {
        const target = await open();
        assert.equal((data(await target.call('list_image_folders', { event_id: DRAFT_EVENT_ID })).folders as unknown[]).length, 2);
        assert.deepEqual(data(await target.call('get_upload_settings', { event_id: DRAFT_EVENT_ID })).limits, { max_photos_plan: 50_000 });
        assert.equal(data(await target.call('estimate_upload_cost', { event_id: DRAFT_EVENT_ID, photo_count: 7 })).total_credits, 7);
        assert.deepEqual(created(target), []);
    });
});
