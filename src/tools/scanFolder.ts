import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ScanResult } from '../scan/FolderScanner.js';
import { NOT_ACCEPTED_REASON } from '../scan/ImageType.js';
import { cleanText, PATH_MAX, UNTRUSTED, UNTRUSTED_NOTE, untrusted } from '../untrusted.js';
import { type CompanionContext, LocalTool } from './CompanionContext.js';
import { notAcceptedSummary } from '../leftOut.js';
import { guarded, success } from './results.js';

const EXTENSION_MAX = 16;
const NEXT_STEP = 'Show the user the folders that hold photos and agree which ones to upload. Then call plan_upload with '
    + 'each folder\'s untrusted.path: it matches each folder to an image folder of the event by name and asks about the rest.';

function otherFileTypes(result: ScanResult): Record<string, number> {
    const types: Record<string, number> = {};
    for (const [extension, count] of result.leftOut.otherExtensions) {
        const shown = cleanText(extension, EXTENSION_MAX);
        types[shown] = (types[shown] ?? 0) + count;
    }
    return types;
}

export function scanSummary(result: ScanResult, acceptedTypes: string[]): Record<string, unknown> {
    return {
        ...untrusted({ root: result.root }, PATH_MAX),
        totals: { folders_scanned: result.folders.length + result.foldersNotListed, images: result.totalImages, image_bytes: result.totalImageBytes },
        folders: result.folders.map((folder) => ({
            depth: folder.depth,
            images: folder.images,
            image_bytes: folder.imageBytes,
            images_by_type: folder.imagesByType,
            not_accepted_photos: folder.notAcceptedPhotos,
            other_files: folder.otherFiles,
            subfolders: folder.subfolders,
            ...untrusted({ path: folder.path, relative_path: folder.relativePath }, PATH_MAX),
        })),
        folders_not_listed: result.foldersNotListed,
        left_out: {
            not_accepted_photos: notAcceptedSummary(result.leftOut.notAcceptedPhotos),
            hidden_or_system: result.leftOut.hiddenOrSystem,
            symlinks: result.leftOut.symlinks,
            unreadable: result.leftOut.unreadable,
            special_files: result.leftOut.special,
            folders_below_depth_limit: result.leftOut.foldersBelowDepthLimit,
            [UNTRUSTED]: { other_file_types: otherFileTypes(result) },
        },
        truncated: [...result.truncation],
        limits: { max_depth: result.limits.maxDepth, max_files: result.limits.maxFiles },
        accepted_types: acceptedTypes,
        next_step: NEXT_STEP,
    };
}

export function registerScanFolder(server: McpServer, context: CompanionContext): void {
    server.registerTool(LocalTool.SCAN_FOLDER, {
        title: 'Scan a photo folder',
        description: 'Looks through a folder on this computer and its subfolders (read-only) and reports each folder with its '
            + 'photo count and size, plus what it will leave out. Only what the EventPhotos IO FTP intake imports counts as a '
            + 'photo: JPEG and TIFF (jpg, jpeg, tif, tiff, or the list EventPhotos IO sends). Other photo formats (PNG, HEIC, RAW, GIF, WEBP, BMP) are '
            + `listed under left_out.not_accepted_photos (${NOT_ACCEPTED_REASON}) and are never uploaded. Hidden and system `
            + 'files, symbolic links, the home folder itself, drive roots and system folders are refused or skipped. Depth '
            + `and file count are capped. ${UNTRUSTED_NOTE}`,
        inputSchema: {
            path: z.string().min(1).max(PATH_MAX).describe('Full path of the folder that holds the photos, for example /Users/me/Pictures/Race 2026.'),
            event_id: z.number().int().min(1).optional()
                .describe('The event the photos are for, from list_events. Optional: with it, the scan counts exactly the file types EventPhotos IO imports.'),
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
    }, async ({ path, event_id }) => guarded(context, LocalTool.SCAN_FOLDER, async () => {
        if (event_id !== undefined && !context.scanner.types.fromServer) {
            await context.uploads.learnFileTypes(event_id);
        }
        return success(scanSummary(await context.scanner.scan(path), context.scanner.types.list()));
    }));
}
