import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { UNTRUSTED_NOTE } from '../untrusted.js';
import { type CompanionContext, LocalTool } from './CompanionContext.js';
import { resultText } from '../remote/remoteData.js';
import { JobStatus } from '../upload/UploadJob.js';
import { UploadBlockedError } from '../upload/UploadService.js';
import { Confirmation, confirmWithUser } from './confirmation.js';
import { createdSummary } from './planUpload.js';
import { failure, guarded, success } from './results.js';

enum UploadState {
    STARTED = 'started',
    ALREADY_RUNNING = 'already_running',
    NOT_STARTED = 'not_started',
}

const FOLLOW_UP = 'Call upload_progress with this plan_id to follow the upload. It runs while this app stays open. If it '
    + 'stops, run the plan again (or plan the same folders again after a restart): photos already uploaded are skipped.';
const DECLINED_MESSAGE = 'The user did not approve this upload, so nothing was uploaded.';
const NOT_CONFIRMED_MESSAGE = 'Nothing was uploaded. Show the user the plan (folders, counts, credits) and ask them in the conversation; only after they say yes, call upload_photos again with confirmed: true.';
const confirmedSchema = z.boolean().optional().describe('true only after the user has seen the plan and said yes in the conversation. Never set it on your own.');

const MONITORS_KEPT_NOTE = 'The monitored FTP folders created for this upload stay on for 72 hours. Running this plan again '
    + '(or planning the same folders again) reuses them, and photos already uploaded are skipped. Tell the user.';

const planIdSchema = z.uuid().describe('The plan_id that plan_upload returned.');

export function registerUploadPhotos(server: McpServer, context: CompanionContext): void {
    server.registerTool(LocalTool.UPLOAD_PHOTOS, {
        title: 'Upload photos',
        description: 'Runs a plan from plan_upload. Call it only after the user has seen the plan (folders, photo counts, the '
            + 'image folders and monitored FTP folders it creates, credits, blockers) and said yes in the conversation, and pass '
            + 'confirmed: true; without it nothing is uploaded. If this app supports it, the user may also be asked directly, '
            + 'and an explicit decline there stops the upload. It checks the blockers again and refuses, listing each with its fix and '
            + 'creating nothing, while any remain. Then it creates the image folders and monitored FTP folders the plan lists '
            + '(their ids are in created) and uploads the JPEG and TIFF photos over encrypted FTP (FTPS), 4 files at a time, in '
            + 'the background. Files the intake would refuse (wrong contents, no EXIF capture date, outside the size limits) are left out, never sent. Photos already uploaded are skipped, so a '
            + `rerun resumes. Nothing is ever deleted, on this computer or on EventPhotos IO. ${UNTRUSTED_NOTE}`,
        inputSchema: { plan_id: planIdSchema, confirmed: confirmedSchema },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    }, async ({ plan_id, confirmed }) => guarded(context, LocalTool.UPLOAD_PHOTOS, async () => {
        await context.ensureReady();
        const plan = context.uploads.planFor(plan_id);
        const running = context.uploads.job(plan_id);
        if (running !== undefined && !running.finished) {
            return success({ plan_id, upload: UploadState.ALREADY_RUNNING, progress: running.progress(), next_step: FOLLOW_UP });
        }

        const blockers = await context.uploads.blockers(plan_id);
        if (blockers.length > 0) {
            throw new UploadBlockedError(blockers);
        }
        if (confirmed !== true) {
            return success({ plan_id, upload: UploadState.NOT_STARTED, confirmation: Confirmation.NO_ANSWER, message: NOT_CONFIRMED_MESSAGE });
        }

        const confirmation = await confirmWithUser(server, plan, context.logger);
        if (confirmation === Confirmation.DECLINED_BY_USER) {
            return success({ plan_id, upload: UploadState.NOT_STARTED, confirmation, message: DECLINED_MESSAGE });
        }

        const started = await guarded(context, LocalTool.UPLOAD_PHOTOS, async () => {
            const job = await context.uploads.start(plan_id);
            return success({ plan_id, upload: UploadState.STARTED, confirmation, created: createdSummary(plan), progress: job.progress(), next_step: FOLLOW_UP });
        });
        if (started.isError === true && plan.created.monitors.length > 0) {
            return failure(`${resultText(started)} ${MONITORS_KEPT_NOTE}`);
        }
        return started;
    }));
}

export function registerUploadProgress(server: McpServer, context: CompanionContext): void {
    server.registerTool(LocalTool.UPLOAD_PROGRESS, {
        title: 'Upload progress',
        description: 'How an upload started with upload_photos is going: the image folders and monitored FTP folders it created, '
            + `photos uploaded, already uploaded, failed and left, bytes, current speed, time left, and any errors. ${UNTRUSTED_NOTE}`,
        inputSchema: { plan_id: planIdSchema },
        annotations: { readOnlyHint: true, openWorldHint: false },
    }, async ({ plan_id }) => guarded(context, LocalTool.UPLOAD_PROGRESS, async () => {
        const plan = context.uploads.planFor(plan_id);
        const job = context.uploads.job(plan_id);
        if (job === undefined) {
            return success({ plan_id, upload: UploadState.NOT_STARTED, created: createdSummary(plan) });
        }
        const progress = job.progress();
        const failed = job.finished && progress.status !== JobStatus.COMPLETED && plan.created.monitors.length > 0;
        return success({ plan_id, created: createdSummary(plan), progress, ...(failed ? { created_note: MONITORS_KEPT_NOTE } : {}) });
    }));
}
