import { constants } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';

/** The FTP intake's own checks, applied before upload so nothing it would refuse is sent (help article ftp-file-policy). */
export const CONTENT_MISMATCH_REASON = 'file contents do not match its name';

const SIGNATURE_BYTES = 4;
const SIGNATURES = [
    Buffer.from([0xff, 0xd8, 0xff]),
    Buffer.from([0x49, 0x49, 0x2a, 0x00]),
    Buffer.from([0x4d, 0x4d, 0x00, 0x2a]),
];
const KILOBYTE = 1024;
const MEGABYTE = 1024 * 1024;
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

export interface SizeLimits {
    minFileKb: number;
    maxFileMb: number;
}

export enum SizeVerdict {
    WITHIN_LIMITS,
    TOO_SMALL,
    TOO_LARGE,
}

/** JPEG (FF D8 FF) or TIFF (49 49 2A 00 or 4D 4D 00 2A). */
export function hasAcceptedSignature(head: Buffer): boolean {
    return SIGNATURES.some((signature) => head.length >= signature.length && head.subarray(0, signature.length).equals(signature));
}

export async function readSignature(handle: FileHandle): Promise<Buffer> {
    const buffer = Buffer.alloc(SIGNATURE_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, SIGNATURE_BYTES, 0);
    return buffer.subarray(0, bytesRead);
}

/** Whether the file starts like a JPEG or TIFF. An unreadable file counts as not matching. */
export async function fileHasAcceptedSignature(file: string): Promise<boolean> {
    let handle: FileHandle | null = null;
    try {
        handle = await open(file, constants.O_RDONLY | NO_FOLLOW);
        return hasAcceptedSignature(await readSignature(handle));
    } catch {
        return false;
    } finally {
        await handle?.close().catch(() => undefined);
    }
}

/** The same comparison the intake makes: below min_file_kb KiB or above max_file_mb MiB is refused. */
export function sizeVerdict(size: number, limits: SizeLimits | null): SizeVerdict {
    if (limits === null) {
        return SizeVerdict.WITHIN_LIMITS;
    }
    if (size < limits.minFileKb * KILOBYTE) {
        return SizeVerdict.TOO_SMALL;
    }
    return size > Math.max(1, limits.maxFileMb) * MEGABYTE ? SizeVerdict.TOO_LARGE : SizeVerdict.WITHIN_LIMITS;
}

export function tooSmallReason(limits: SizeLimits): string {
    return `smaller than the intake minimum of ${limits.minFileKb} KB`;
}

export function tooLargeReason(limits: SizeLimits): string {
    return `larger than the intake maximum of ${limits.maxFileMb} MB`;
}
