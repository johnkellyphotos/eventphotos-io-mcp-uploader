import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Logger } from '../Logger.js';
import { mergeLeftOut, notAcceptedSummary } from '../leftOut.js';
import { NO_CAPTURE_DATE_REASON } from '../scan/CaptureDate.js';
import { CONTENT_MISMATCH_REASON, tooLargeReason, tooSmallReason } from '../scan/IntakeRules.js';
import { cleanText, NAME_MAX, PATH_MAX, UNTRUSTED } from '../untrusted.js';
import { planTargets, planTotals, type UploadPlan } from '../upload/UploadPlan.js';

export enum Confirmation {
    CONFIRMED_BY_USER = 'confirmed_by_user',
    DECLINED_BY_USER = 'declined_by_user',
    NO_ANSWER = 'no_answer',
    APP_CANNOT_ASK = 'app_cannot_ask',
}

export const CONFIRM_FIELD = 'start_upload';
const ACCEPT = 'accept';
const DECLINE = 'decline';
const BOOLEAN = 'boolean';
const OBJECT = 'object';
const EVENT_NAME = 'event_name';
const CONFIRM_TIMEOUT_MS = 10 * 60 * 1000;
const MEGABYTE = 1024 * 1024;
const LINE = '\n';

function photos(count: number): string {
    return count === 1 ? '1 photo' : `${count} photos`;
}

function areLeftOut(count: number): string {
    return `${photos(count)} ${count === 1 ? 'is' : 'are'} left out`;
}

function eventName(plan: UploadPlan): string {
    const shown = (plan.event?.[UNTRUSTED] as Record<string, unknown> | undefined)?.[EVENT_NAME];
    return typeof shown === 'string' && shown !== '' ? `"${cleanText(shown, NAME_MAX)}"` : `#${plan.eventId}`;
}

export function confirmationMessage(plan: UploadPlan): string {
    const totals = planTotals(plan);
    const megabytes = (totals.bytesToUpload / MEGABYTE).toFixed(1);
    const lines = [`Upload ${photos(totals.toUpload)} (${megabytes} MB) to the EventPhotos IO event ${eventName(plan)}?`];
    for (const folder of plan.folders) {
        const pending = folder.files.filter((file) => !file.alreadyUploaded).length;
        const created = folder.target.createFolder ? ' (new)' : '';
        lines.push(`- ${cleanText(folder.localFolder, PATH_MAX)} -> image folder "${cleanText(folder.target.name, NAME_MAX)}"${created}: ${photos(pending)}`);
    }
    lines.push(...createLines(plan));
    if (plan.cost !== null) {
        lines.push(`Cost: ${plan.cost.total_credits} credits (${plan.cost.credits_per_photo} per photo). Balance: ${plan.cost.balance} credits.`);
    }
    if (totals.alreadyUploaded > 0) {
        lines.push(`${photos(totals.alreadyUploaded)} uploaded before will be skipped.`);
    }
    lines.push(...leftOutLines(plan));
    lines.push('Nothing on this computer or on EventPhotos IO is deleted.');
    return lines.join(LINE);
}

function quoted(names: string[]): string {
    return names.map((name) => `"${cleanText(name, NAME_MAX)}"`).join(', ');
}

function createLines(plan: UploadPlan): string[] {
    const targets = planTargets(plan);
    const folders = targets.filter((target) => target.createFolder).map((target) => target.name);
    const monitors = targets.filter((target) => target.createMonitor).map((target) => target.name);
    const lines: string[] = [];
    if (folders.length > 0) {
        lines.push(`Creates image folders: ${quoted(folders)}.`);
    }
    if (monitors.length > 0) {
        lines.push(`Creates monitored FTP folders for: ${quoted(monitors)}.`);
    }
    return lines;
}

function leftOutLines(plan: UploadPlan): string[] {
    const lines: string[] = [];
    const notAccepted = notAcceptedSummary(...plan.folders.map((folder) => folder.notAcceptedPhotos));
    if (notAccepted.photos > 0) {
        const types = Object.keys(notAccepted.by_type).map((type) => type.toUpperCase()).join(', ');
        lines.push(`${areLeftOut(notAccepted.photos)} (${types}): ${notAccepted.reason}.`);
    }
    const files = mergeLeftOut(plan.folders.map((folder) => folder.leftOut));
    const counted: Array<[number, string]> = [
        [files.contentMismatches.length, CONTENT_MISMATCH_REASON],
        [files.noCaptureDate.length, NO_CAPTURE_DATE_REASON],
    ];
    if (plan.limits !== null) {
        counted.push([files.tooSmall.length, tooSmallReason(plan.limits)], [files.tooLarge.length, tooLargeReason(plan.limits)]);
    }
    for (const [count, reason] of counted) {
        if (count > 0) {
            lines.push(`${areLeftOut(count)}: ${reason}.`);
        }
    }
    return lines;
}

/**
 * Asks the user directly (MCP elicitation) when the app supports it. Only an explicit accept with the box ticked confirms and only
 * an explicit decline declines; a cancelled or unreadable reply is NO_ANSWER, because some apps answer the popup themselves without
 * showing it. The raw reply is logged so that can be seen.
 */
export async function confirmWithUser(server: McpServer, plan: UploadPlan, logger: Logger): Promise<Confirmation> {
    if (server.server.getClientCapabilities()?.elicitation?.form === undefined) {
        return Confirmation.APP_CANNOT_ASK;
    }
    try {
        const answer = await server.server.elicitInput({
            message: confirmationMessage(plan),
            requestedSchema: {
                type: OBJECT,
                properties: {
                    [CONFIRM_FIELD]: { type: BOOLEAN, title: 'Start this upload', description: 'Upload these photos to EventPhotos IO now.', default: false },
                },
                required: [CONFIRM_FIELD],
            },
        }, { timeout: CONFIRM_TIMEOUT_MS });
        const ticked = answer.content?.[CONFIRM_FIELD];
        logger.info(`Confirmation popup answered: action=${String(answer.action)} ${CONFIRM_FIELD}=${JSON.stringify(ticked)}`);
        if (answer.action === ACCEPT && ticked === true) {
            return Confirmation.CONFIRMED_BY_USER;
        }
        if (answer.action === DECLINE || (answer.action === ACCEPT && ticked === false)) {
            return Confirmation.DECLINED_BY_USER;
        }
        return Confirmation.NO_ANSWER;
    } catch (error) {
        logger.warn(`Confirmation popup failed or its answer could not be read: ${error instanceof Error ? error.message : String(error)}`);
        return Confirmation.NO_ANSWER;
    }
}
