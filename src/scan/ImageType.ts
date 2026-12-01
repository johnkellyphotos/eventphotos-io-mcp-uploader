import path from 'node:path';

/** What the EventPhotos IO FTP intake imports (help article ftp-file-policy): JPEG and TIFF only. */
export enum AcceptedExtension {
    JPG = 'jpg',
    JPEG = 'jpeg',
    TIF = 'tif',
    TIFF = 'tiff',
}

/** Photo formats the FTP intake turns away: reported as left out, never uploaded. */
export enum NotAcceptedPhotoExtension {
    PNG = 'png',
    HEIC = 'heic',
    CR2 = 'cr2',
    CR3 = 'cr3',
    NEF = 'nef',
    ARW = 'arw',
    DNG = 'dng',
    RAF = 'raf',
    ORF = 'orf',
    RW2 = 'rw2',
    GIF = 'gif',
    WEBP = 'webp',
    BMP = 'bmp',
}

export const NOT_ACCEPTED_REASON = 'not accepted by intake, export as JPEG';

export type FileKind =
    | { accepted: string }
    | { notAccepted: NotAcceptedPhotoExtension }
    | { other: string };

const NOT_ACCEPTED = new Set<string>(Object.values(NotAcceptedPhotoExtension));
const HIDDEN_PREFIX = '.';
export const NO_EXTENSION = '(none)';

/** Operating system bookkeeping files and folders, compared lower case. */
const SYSTEM_ENTRY_NAMES = new Set([
    'thumbs.db',
    'ehthumbs.db',
    'ehthumbs_vista.db',
    'desktop.ini',
    'icon\r',
    '$recycle.bin',
    'system volume information',
    '__macosx',
]);

export function extensionOf(fileName: string): string {
    const extension = path.extname(fileName).slice(1).toLowerCase();
    return extension === '' ? NO_EXTENSION : extension;
}

/** Accepted when the intake imports the extension; the server's list wins over the not-accepted list. */
export function kindOf(fileName: string, accepts: (extension: string) => boolean): FileKind {
    const extension = extensionOf(fileName);
    if (accepts(extension)) {
        return { accepted: extension };
    }
    if (NOT_ACCEPTED.has(extension)) {
        return { notAccepted: extension as NotAcceptedPhotoExtension };
    }
    return { other: extension };
}

export function isHiddenOrSystemEntry(name: string): boolean {
    return name.startsWith(HIDDEN_PREFIX) || SYSTEM_ENTRY_NAMES.has(name.toLowerCase());
}

export function countInto<K>(counts: Map<K, number>, key: K): void {
    counts.set(key, (counts.get(key) ?? 0) + 1);
}
