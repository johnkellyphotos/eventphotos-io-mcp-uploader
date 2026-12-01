import { NO_CAPTURE_DATE_REASON } from './scan/CaptureDate.js';
import { CONTENT_MISMATCH_REASON, type SizeLimits, tooLargeReason, tooSmallReason } from './scan/IntakeRules.js';
import { NOT_ACCEPTED_REASON, NotAcceptedPhotoExtension } from './scan/ImageType.js';
import { cleanText, NAME_MAX, UNTRUSTED } from './untrusted.js';

export const MAX_LISTED_FILES = 20;

export interface NotAcceptedSummary {
    reason: string;
    photos: number;
    by_type: Partial<Record<NotAcceptedPhotoExtension, number>>;
}

export interface FileListSummary {
    reason: string;
    photos: number;
    [UNTRUSTED]: { files: string[] };
    files_not_listed: number;
}

/** The files left out of an upload for each reason, by local file name. */
export interface LeftOutFiles {
    contentMismatches: string[];
    noCaptureDate: string[];
    tooSmall: string[];
    tooLarge: string[];
}

export function noFilesLeftOut(): LeftOutFiles {
    return { contentMismatches: [], noCaptureDate: [], tooSmall: [], tooLarge: [] };
}

/** Photos in formats the FTP intake turns away, as scan_folder and plan_upload report them under left_out. */
export function notAcceptedSummary(...counts: Array<Map<NotAcceptedPhotoExtension, number>>): NotAcceptedSummary {
    const summary: NotAcceptedSummary = { reason: NOT_ACCEPTED_REASON, photos: 0, by_type: {} };
    for (const extension of Object.values(NotAcceptedPhotoExtension)) {
        const count = counts.reduce((sum, map) => sum + (map.get(extension) ?? 0), 0);
        if (count > 0) {
            summary.photos += count;
            summary.by_type[extension] = count;
        }
    }
    return summary;
}

export function fileListSummary(reason: string, names: string[]): FileListSummary {
    return {
        reason,
        photos: names.length,
        [UNTRUSTED]: { files: names.slice(0, MAX_LISTED_FILES).map((name) => cleanText(name, NAME_MAX)) },
        files_not_listed: Math.max(0, names.length - MAX_LISTED_FILES),
    };
}

/** content_mismatch and no_capture_date always; too_small and too_large only when EventPhotos IO sent size limits. */
export function leftOutFilesSummary(files: LeftOutFiles, limits: SizeLimits | null): Record<string, unknown> {
    return {
        content_mismatch: fileListSummary(CONTENT_MISMATCH_REASON, files.contentMismatches),
        no_capture_date: fileListSummary(NO_CAPTURE_DATE_REASON, files.noCaptureDate),
        ...(limits === null ? {} : {
            too_small: { ...fileListSummary(tooSmallReason(limits), files.tooSmall), min_file_kb: limits.minFileKb },
            too_large: { ...fileListSummary(tooLargeReason(limits), files.tooLarge), max_file_mb: limits.maxFileMb },
        }),
    };
}

export function mergeLeftOut(all: LeftOutFiles[]): LeftOutFiles {
    return {
        contentMismatches: all.flatMap((files) => files.contentMismatches),
        noCaptureDate: all.flatMap((files) => files.noCaptureDate),
        tooSmall: all.flatMap((files) => files.tooSmall),
        tooLarge: all.flatMap((files) => files.tooLarge),
    };
}
