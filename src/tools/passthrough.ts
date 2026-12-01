import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { RemoteArgument, RemoteTool } from '../remote/RemoteTool.js';
import { UNTRUSTED_NOTE } from '../untrusted.js';
import type { CompanionContext } from './CompanionContext.js';
import { guarded } from './results.js';

enum EventStatus {
    DRAFT = 'Draft',
    LIVE = 'Live',
}

enum ImportMode {
    SUPPLEMENT = 'supplement',
    REPLACE = 'replace',
}

const LIST_LIMIT_MAX = 100;
const PROBLEMS_LIMIT_MAX = 200;
const URL_MAX = 1028;
const RESULT_SETS_MAX = 50;
const RESULTS_WORKFLOW = 'If the user names a race but gives no link, search the web for its official results page on a supported '
    + 'provider (see get_results_import_status), show the user the candidate link and ask them to confirm it; if nothing is found, ask '
    + 'the user for the link. Call preview_results_url, show the user the race, year and result sets, and import only after an '
    + 'explicit yes.';
const SERVER_NOTE = 'Answered by EventPhotos IO through this app\'s own sign-in.';

const eventId = z.number().int().min(1).describe('The event\'s id, from list_events.');
const resultsUrl = z.string().min(1).max(URL_MAX).describe('The results page link, on a supported provider.');

/** Only the parts of a CallToolResult an app reads, as EventPhotos IO sent them. */
function relayed(result: CallToolResult): CallToolResult {
    return {
        content: result.content,
        ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
        ...(result.isError === true ? { isError: true } : {}),
    };
}

function relay(context: CompanionContext, tool: RemoteTool, args: Record<string, unknown>): Promise<CallToolResult> {
    return guarded(context, tool, async () => {
        await context.ensureReady();
        return relayed(await context.remote.callTool(tool, args));
    });
}

function withoutUnset(args: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(args).filter(([, value]) => value !== undefined));
}

/**
 * EventPhotos IO tools passed through, so the AI can report status and fix plan_upload's blockers and import race results
 * without a second connector. Only update_upload_settings, update_photo_sales_settings and import_results change anything.
 */
export function registerPassthroughTools(server: McpServer, context: CompanionContext): void {
    server.registerTool(RemoteTool.LIST_EVENTS, {
        title: 'List events',
        description: `The account's events, newest event date first, with each one's id, draft or live state, date and timezone. ${SERVER_NOTE} ${UNTRUSTED_NOTE}`,
        inputSchema: {
            status: z.enum([EventStatus.DRAFT, EventStatus.LIVE]).optional().describe('Only events in this state.'),
            limit: z.number().int().min(1).max(LIST_LIMIT_MAX).optional().describe(`How many events to return (at most ${LIST_LIMIT_MAX}).`),
            offset: z.number().int().min(0).optional().describe('How many to skip, for the next page.'),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async ({ status, limit, offset }) => relay(context, RemoteTool.LIST_EVENTS, withoutUnset({
        [RemoteArgument.STATUS]: status,
        [RemoteArgument.LIMIT]: limit,
        [RemoteArgument.OFFSET]: offset,
    })));

    server.registerTool(RemoteTool.GET_INTAKE_STATUS, {
        title: 'Photo intake status',
        description: 'How photo intake is going for an event: photos received, still being imported, tagging progress, photos '
            + `waiting or failed, and anything turning photos away. ${SERVER_NOTE} ${UNTRUSTED_NOTE}`,
        inputSchema: { event_id: eventId },
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async ({ event_id }) => relay(context, RemoteTool.GET_INTAKE_STATUS, { [RemoteArgument.EVENT_ID]: event_id }));

    server.registerTool(RemoteTool.GET_EVENT_PROBLEMS, {
        title: 'Event problems',
        description: 'The problems the event page shows for an event: each distinct message with its urgency, how often it happened, '
            + 'when, and whether it is open, dismissed or resolved. The intake explains every file it could not import here (no EXIF '
            + `capture date, not an image, over the photo limit), so read it when fewer photos arrived than were uploaded. ${SERVER_NOTE} ${UNTRUSTED_NOTE}`,
        inputSchema: {
            event_id: eventId,
            status: z.enum(['open', 'dismissed', 'resolved', 'all']).optional().describe('Which problems to list; open is the default.'),
            limit: z.number().int().min(1).max(PROBLEMS_LIMIT_MAX).optional().describe(`At most this many problem groups (default 50, at most ${PROBLEMS_LIMIT_MAX}).`),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async ({ event_id, status, limit }) => relay(context, RemoteTool.GET_EVENT_PROBLEMS, withoutUnset({
        [RemoteArgument.EVENT_ID]: event_id,
        [RemoteArgument.PROBLEM_STATUS]: status,
        [RemoteArgument.LIMIT]: limit,
    })));

    server.registerTool(RemoteTool.GET_EVENT_LINKS, {
        title: 'Event links',
        description: 'Links for an event: its dashboard page, the intake section, the photo manager, analytics and the gallery. '
            + `${SERVER_NOTE} ${UNTRUSTED_NOTE}`,
        inputSchema: { event_id: eventId },
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async ({ event_id }) => relay(context, RemoteTool.GET_EVENT_LINKS, { [RemoteArgument.EVENT_ID]: event_id }));

    server.registerTool(RemoteTool.LIST_IMAGE_FOLDERS, {
        title: 'List image folders',
        description: 'The event\'s image folders (photo categories), each with its id, photo count and monitored FTP folders. '
            + `${SERVER_NOTE} ${UNTRUSTED_NOTE}`,
        inputSchema: { event_id: eventId },
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async ({ event_id }) => relay(context, RemoteTool.LIST_IMAGE_FOLDERS, { [RemoteArgument.EVENT_ID]: event_id }));

    server.registerTool(RemoteTool.GET_UPLOAD_SETTINGS, {
        title: 'Upload settings',
        description: 'The event\'s upload settings: whether it accepts image uploads, bib tagging, the edit preset and keep the original on upload, image '
            + 'resolution, the most photos it takes (and the plan\'s highest limit), and the credits per photo for each setting '
            + `and at the current settings. ${SERVER_NOTE}`,
        inputSchema: { event_id: eventId },
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async ({ event_id }) => relay(context, RemoteTool.GET_UPLOAD_SETTINGS, { [RemoteArgument.EVENT_ID]: event_id }));

    server.registerTool(RemoteTool.UPDATE_UPLOAD_SETTINGS, {
        title: 'Change upload settings',
        description: 'Changes the event\'s upload settings; only the fields given change. Settings change what each photo costs '
            + 'and whether photos are imported, so call it only after telling the user exactly what will change and getting '
            + 'their agreement; never on your own to clear a plan_upload blocker. For an edit preset, ask the user which preset '
            + '(list them) and whether to keep originals; tell them the credit cost per photo before changing. '
            + `${SERVER_NOTE}`,
        inputSchema: {
            event_id: eventId,
            accept_uploads: z.boolean().optional().describe('"Accept image uploads": photos are imported only while this is on.'),
            bib_tag_on_upload: z.boolean().optional().describe('Read bib numbers when photos arrive.'),
            edit_preset_id: z.number().int().min(1).nullable().optional().describe('Edit new photos with this saved preset (a preset_id from get_upload_settings\' edit_preset_options), or null for no edit.'),
            keep_original: z.boolean().optional().describe('With a preset: keep each photo\'s untouched original beside the edit. Costs credits per photo.'),
            bib_tag_type: z.string().optional().describe('The bib tagging type, as get_upload_settings shows it.'),
            image_resolution: z.union([z.string(), z.number()]).optional().describe('The stored image resolution, as get_upload_settings shows it.'),
            max_photos: z.number().int().min(1).optional().describe('The most photos the event takes, up to limits.max_photos_plan.'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    }, async ({ event_id, ...settings }) => relay(context, RemoteTool.UPDATE_UPLOAD_SETTINGS, withoutUnset({
        [RemoteArgument.EVENT_ID]: event_id,
        ...settings,
    })));

    server.registerTool(RemoteTool.ESTIMATE_UPLOAD_COST, {
        title: 'Estimate upload cost',
        description: 'The credits an upload of a number of photos costs at the event\'s current upload settings, the account '
            + `balance and any shortfall, and whether the event accepts that many photos now. ${SERVER_NOTE}`,
        inputSchema: {
            event_id: eventId,
            photo_count: z.number().int().min(1).describe('How many photos would be uploaded.'),
        },
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async ({ event_id, photo_count }) => relay(context, RemoteTool.ESTIMATE_UPLOAD_COST, {
        [RemoteArgument.EVENT_ID]: event_id,
        [RemoteArgument.PHOTO_COUNT]: photo_count,
    }));

    server.registerTool(RemoteTool.GET_PHOTO_SALES_SETTINGS, {
        title: 'Photo sales settings',
        description: 'The event\'s photo sales settings: the mode (free, paid or hybrid), the price per photo, bundle discounts '
            + 'and client share with their limits in US dollars, and whether the account can sell yet (with the reason and '
            + `where to fix it). ${SERVER_NOTE} ${UNTRUSTED_NOTE}`,
        inputSchema: { event_id: eventId },
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async ({ event_id }) => relay(context, RemoteTool.GET_PHOTO_SALES_SETTINGS, { [RemoteArgument.EVENT_ID]: event_id }));

    server.registerTool(RemoteTool.UPDATE_PHOTO_SALES_SETTINGS, {
        title: 'Change photo sales settings',
        description: 'Changes the event\'s photo sales settings; only the fields given change. First show the user the current '
            + 'mode and prices from get_photo_sales_settings and what will change, and call it only after they agree. Paid '
            + `and hybrid need Stripe connected on the account (the dashboard's Photo sales page). ${SERVER_NOTE}`,
        inputSchema: {
            event_id: eventId,
            mode: z.enum(['free', 'paid', 'hybrid']).optional().describe('free, paid or hybrid (a free watermarked download, also sold without the watermark).'),
            price: z.union([z.number(), z.string()]).nullable().optional().describe('Dollars per photo; null uses the account default price.'),
            bundle_source: z.enum(['default', 'none', 'custom']).optional().describe('Where the bundle discounts come from.'),
            bundle_tiers: z.array(z.object({ min: z.number().int().min(2), pct_off: z.number().int().min(1) })).optional().describe('This event\'s own bundle discounts.'),
            bundle_cap_photos: z.number().int().min(1).nullable().optional().describe('The most photos one order is charged for; null for no cap.'),
            client_share_pct: z.number().min(0).max(100).optional().describe('The percent of the net settled with the client.'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    }, async ({ event_id, ...settings }) => relay(context, RemoteTool.UPDATE_PHOTO_SALES_SETTINGS, withoutUnset({
        [RemoteArgument.EVENT_ID]: event_id,
        ...settings,
    })));

    server.registerTool(RemoteTool.GET_RESULTS_IMPORT_STATUS, {
        title: 'Race results import status',
        description: 'The race results imported for an event: the last import, the participant estimate and the supported results '
            + `providers. ${RESULTS_WORKFLOW} ${SERVER_NOTE} ${UNTRUSTED_NOTE}`,
        inputSchema: { event_id: eventId },
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async ({ event_id }) => relay(context, RemoteTool.GET_RESULTS_IMPORT_STATUS, { [RemoteArgument.EVENT_ID]: event_id }));

    server.registerTool(RemoteTool.PREVIEW_RESULTS_URL, {
        title: 'Preview race results link',
        description: 'Reads a race results page link without importing: provider, race name, year, result sets with participants, '
            + `and the import modes. ${RESULTS_WORKFLOW} ${SERVER_NOTE} ${UNTRUSTED_NOTE}`,
        inputSchema: { event_id: eventId, url: resultsUrl },
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async ({ event_id, url }) => relay(context, RemoteTool.PREVIEW_RESULTS_URL, {
        [RemoteArgument.EVENT_ID]: event_id,
        [RemoteArgument.URL]: url,
    }));

    server.registerTool(RemoteTool.IMPORT_RESULTS, {
        title: 'Import race results',
        description: 'Imports names, bibs and results from a race results link into an event and sets the participant estimate. '
            + `First call preview_results_url and get the user's explicit yes. ${RESULTS_WORKFLOW} ${SERVER_NOTE} ${UNTRUSTED_NOTE}`,
        inputSchema: {
            event_id: eventId,
            url: resultsUrl,
            result_set_ids: z.array(z.number().int().min(0)).min(1).max(RESULT_SETS_MAX).describe('The result_set_id values to import, from preview_results_url.'),
            mode: z.enum([ImportMode.SUPPLEMENT, ImportMode.REPLACE]).describe('supplement keeps the event\'s existing names; replace deletes them first.'),
            confirmed: z.boolean().describe('True only after the user explicitly approved this import.'),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    }, async ({ event_id, url, result_set_ids, mode, confirmed }) => relay(context, RemoteTool.IMPORT_RESULTS, {
        [RemoteArgument.EVENT_ID]: event_id,
        [RemoteArgument.URL]: url,
        [RemoteArgument.RESULT_SET_IDS]: result_set_ids,
        [RemoteArgument.MODE]: mode,
        [RemoteArgument.CONFIRMED]: confirmed,
    }));

    server.registerTool(RemoteTool.GET_WATERMARK_INFO, {
        title: 'Watermark info',
        description: 'Whether the event (draft or live) has an active watermark, its watermarks and manage_url, the dashboard page '
            + 'for them. Watermarks are viewed, previewed and changed only in the dashboard at manage_url. Give the user that link; '
            + `you cannot add, change, apply or remove a watermark, so never say you can. ${SERVER_NOTE} ${UNTRUSTED_NOTE}`,
        inputSchema: { event_id: eventId },
        annotations: { readOnlyHint: true, openWorldHint: true },
    }, async ({ event_id }) => relay(context, RemoteTool.GET_WATERMARK_INFO, { [RemoteArgument.EVENT_ID]: event_id }));
}
