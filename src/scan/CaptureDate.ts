import { constants } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';

/**
 * The intake's EXIF test: a photo must carry DateTimeOriginal, DateTimeDigitized or DateTime, or the scan sets it
 * aside in .rejected (ImageUploader::hasCaptureDate). The same tags are read here, from the JPEG APP1 Exif segment or
 * the TIFF header, with a few small positioned reads so a folder of thousands of photos is still quick.
 */
export const NO_CAPTURE_DATE_REASON = 'no capture date and time in its EXIF data (screenshots, images exported without metadata '
    + 'and some edited files have none; re-export the photo with EXIF data kept)';

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const JPEG_SOI = 0xd8;
const JPEG_EOI = 0xd9;
const JPEG_SOS = 0xda;
const JPEG_APP1 = 0xe1;
const JPEG_TEM = 0x01;
const JPEG_RST_FIRST = 0xd0;
const JPEG_RST_LAST = 0xd7;
const JPEG_MARKER_PREFIX = 0xff;
const MARKER_BYTES = 2;
const LENGTH_BYTES = 2;
const EXIF_HEADER = Buffer.from('Exif\0\0', 'latin1');
const MAX_SEGMENTS = 64;
const MAX_SEGMENT_BYTES = 65535;
const TIFF_LITTLE = 0x4949;
const TIFF_BIG = 0x4d4d;
const TIFF_MAGIC = 42;
const TIFF_HEADER_BYTES = 8;
const IFD_ENTRY_BYTES = 12;
const MAX_IFD_ENTRIES = 512;
const MAX_TIFF_READ = 1024 * 1024;
const TAG_DATE_TIME = 0x0132;
const TAG_EXIF_IFD = 0x8769;
const TAG_DATE_TIME_ORIGINAL = 0x9003;
const TAG_DATE_TIME_DIGITIZED = 0x9004;
const TYPE_ASCII = 2;
const TYPE_LONG = 4;
const INLINE_VALUE_BYTES = 4;
const MAX_DATE_BYTES = 64;

type ByteSource = (offset: number, length: number) => Promise<Buffer>;

export async function fileHasCaptureDate(file: string): Promise<boolean> {
    let handle: FileHandle | null = null;
    try {
        handle = await open(file, constants.O_RDONLY | NO_FOLLOW);
        const opened = handle;
        return await bytesHaveCaptureDate(async (offset, length) => {
            const buffer = Buffer.alloc(length);
            const { bytesRead } = await opened.read(buffer, 0, length, offset);
            return buffer.subarray(0, bytesRead);
        });
    } catch {
        return false;
    } finally {
        await handle?.close().catch(() => undefined);
    }
}

/** For tests and in-memory files: the same decision over a buffer. */
export function bufferHasCaptureDate(content: Buffer): Promise<boolean> {
    return bytesHaveCaptureDate(async (offset, length) => content.subarray(offset, offset + length));
}

async function bytesHaveCaptureDate(read: ByteSource): Promise<boolean> {
    const head = await read(0, MARKER_BYTES);
    if (head.length < MARKER_BYTES) {
        return false;
    }
    if (head[0] === JPEG_MARKER_PREFIX && head[1] === JPEG_SOI) {
        const exif = await exifSegment(read);
        return exif !== null && tiffHasCaptureDate(exif);
    }
    const order = head.readUInt16BE(0);
    if (order === TIFF_LITTLE || order === TIFF_BIG) {
        return tiffHasCaptureDate(await read(0, MAX_TIFF_READ));
    }
    return false;
}

/** The TIFF block inside the first APP1 segment whose payload starts "Exif\0\0", or null when the file has none. */
async function exifSegment(read: ByteSource): Promise<Buffer | null> {
    let offset = MARKER_BYTES;
    for (let segment = 0; segment < MAX_SEGMENTS; segment++) {
        const header = await read(offset, MARKER_BYTES + LENGTH_BYTES + EXIF_HEADER.length);
        if (header.length < MARKER_BYTES || header[0] !== JPEG_MARKER_PREFIX) {
            return null;
        }
        const marker = header[1] ?? 0;
        if (marker === JPEG_MARKER_PREFIX) {
            offset++;
            continue;
        }
        if (marker === JPEG_TEM || (marker >= JPEG_RST_FIRST && marker <= JPEG_RST_LAST)) {
            offset += MARKER_BYTES;
            continue;
        }
        if (marker === JPEG_SOS || marker === JPEG_EOI || header.length < MARKER_BYTES + LENGTH_BYTES) {
            return null;
        }
        const length = header.readUInt16BE(MARKER_BYTES);
        if (length < LENGTH_BYTES || length > MAX_SEGMENT_BYTES) {
            return null;
        }
        if (marker === JPEG_APP1 && header.subarray(MARKER_BYTES + LENGTH_BYTES).equals(EXIF_HEADER)) {
            const start = offset + MARKER_BYTES + LENGTH_BYTES + EXIF_HEADER.length;
            const size = length - LENGTH_BYTES - EXIF_HEADER.length;
            return size >= TIFF_HEADER_BYTES ? read(start, size) : null;
        }
        offset += MARKER_BYTES + length;
    }
    return null;
}

function tiffHasCaptureDate(tiff: Buffer): boolean {
    if (tiff.length < TIFF_HEADER_BYTES) {
        return false;
    }
    const order = tiff.readUInt16BE(0);
    if (order !== TIFF_LITTLE && order !== TIFF_BIG) {
        return false;
    }
    const little = order === TIFF_LITTLE;
    const u16 = (at: number) => (little ? tiff.readUInt16LE(at) : tiff.readUInt16BE(at));
    const u32 = (at: number) => (little ? tiff.readUInt32LE(at) : tiff.readUInt32BE(at));
    if (u16(2) !== TIFF_MAGIC) {
        return false;
    }
    const entries = (ifdOffset: number): Map<number, { type: number; count: number; at: number }> => {
        const found = new Map<number, { type: number; count: number; at: number }>();
        if (ifdOffset + 2 > tiff.length) {
            return found;
        }
        const count = Math.min(u16(ifdOffset), MAX_IFD_ENTRIES);
        for (let index = 0; index < count; index++) {
            const at = ifdOffset + 2 + index * IFD_ENTRY_BYTES;
            if (at + IFD_ENTRY_BYTES > tiff.length) {
                break;
            }
            found.set(u16(at), { type: u16(at + 2), count: u32(at + 4), at: at + 8 });
        }
        return found;
    };
    const asciiPresent = (entry: { type: number; count: number; at: number } | undefined): boolean => {
        if (entry === undefined || entry.type !== TYPE_ASCII || entry.count === 0 || entry.count > MAX_DATE_BYTES) {
            return false;
        }
        const start = entry.count <= INLINE_VALUE_BYTES ? entry.at : u32(entry.at);
        if (start + entry.count > tiff.length) {
            return false;
        }
        return tiff.subarray(start, start + entry.count).toString('latin1').replace(/\0/g, '').trim() !== '';
    };
    const ifd0 = entries(u32(4));
    if (asciiPresent(ifd0.get(TAG_DATE_TIME))) {
        return true;
    }
    const pointer = ifd0.get(TAG_EXIF_IFD);
    if (pointer === undefined || pointer.type !== TYPE_LONG) {
        return false;
    }
    const exif = entries(u32(pointer.at));
    return asciiPresent(exif.get(TAG_DATE_TIME_ORIGINAL)) || asciiPresent(exif.get(TAG_DATE_TIME_DIGITIZED));
}
