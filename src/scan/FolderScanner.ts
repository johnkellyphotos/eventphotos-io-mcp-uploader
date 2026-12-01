import type { BigIntStats, Dirent, Stats } from 'node:fs';
import { lstat, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { countInto, isHiddenOrSystemEntry, kindOf, type NotAcceptedPhotoExtension } from './ImageType.js';
import { IntakeFileTypes } from './IntakeFileTypes.js';
import { fileHasAcceptedSignature } from './IntakeRules.js';
import { PathPolicy } from './PathPolicy.js';

export interface ScanLimits {
    maxDepth: number;
    maxFiles: number;
    maxListedFolders: number;
}

export const DEFAULT_SCAN_LIMITS: ScanLimits = { maxDepth: 6, maxFiles: 50_000, maxListedFolders: 500 };

const SIGNATURE_READS_AT_ONCE = 16;

export enum ScanTruncation {
    DEPTH_LIMIT = 'depth_limit',
    FILE_LIMIT = 'file_limit',
}

export interface ScannedFolder {
    path: string;
    relativePath: string;
    depth: number;
    images: number;
    imageBytes: number;
    imagesByType: Record<string, number>;
    notAcceptedPhotos: number;
    otherFiles: number;
    subfolders: number;
}

export interface LeftOut {
    notAcceptedPhotos: Map<NotAcceptedPhotoExtension, number>;
    otherExtensions: Map<string, number>;
    hiddenOrSystem: number;
    symlinks: number;
    unreadable: number;
    special: number;
    foldersBelowDepthLimit: number;
}

export interface ScanResult {
    root: string;
    folders: ScannedFolder[];
    foldersNotListed: number;
    totalImages: number;
    totalImageBytes: number;
    leftOut: LeftOut;
    truncation: Set<ScanTruncation>;
    limits: ScanLimits;
}

/** A local image file directly inside a folder. */
export interface LocalImage {
    path: string;
    name: string;
    size: number;
    mtimeMs: number;
    ino: string;
    dev: string;
}

export interface FolderImages {
    images: LocalImage[];
    contentMismatches: string[];
    notAcceptedPhotos: Map<NotAcceptedPhotoExtension, number>;
    hiddenOrSystem: number;
    symlinks: number;
    otherFiles: number;
}

interface PendingFolder {
    path: string;
    depth: number;
}

/**
 * Walks a folder the PathPolicy allowed. Symbolic links are never followed, hidden and system entries are skipped and
 * never descended into, every folder must resolve inside the root, and depth and file count are capped.
 */
export class FolderScanner {
    constructor(
        private readonly policy: PathPolicy,
        private readonly limits: ScanLimits = DEFAULT_SCAN_LIMITS,
        readonly types: IntakeFileTypes = new IntakeFileTypes(),
    ) {}

    async scan(requestedPath: string): Promise<ScanResult> {
        const root = await this.policy.resolveFolder(requestedPath);
        const result: ScanResult = {
            root,
            folders: [],
            foldersNotListed: 0,
            totalImages: 0,
            totalImageBytes: 0,
            leftOut: {
                notAcceptedPhotos: new Map(),
                otherExtensions: new Map(),
                hiddenOrSystem: 0,
                symlinks: 0,
                unreadable: 0,
                special: 0,
                foldersBelowDepthLimit: 0,
            },
            truncation: new Set(),
            limits: this.limits,
        };

        let filesSeen = 0;
        const queue: PendingFolder[] = [{ path: root, depth: 0 }];
        while (queue.length > 0 && !result.truncation.has(ScanTruncation.FILE_LIMIT)) {
            const current = queue.shift() as PendingFolder;
            const folder: ScannedFolder = {
                path: current.path,
                relativePath: path.relative(root, current.path),
                depth: current.depth,
                images: 0,
                imageBytes: 0,
                imagesByType: {},
                notAcceptedPhotos: 0,
                otherFiles: 0,
                subfolders: 0,
            };

            let entries: Dirent[];
            try {
                entries = await this.readEntries(current.path);
            } catch {
                result.leftOut.unreadable++;
                continue;
            }

            for (const entry of entries) {
                if (isHiddenOrSystemEntry(entry.name)) {
                    result.leftOut.hiddenOrSystem++;
                    continue;
                }
                const entryPath = path.join(current.path, entry.name);
                const stats = await this.lstatOrNull(entryPath);
                if (stats === null) {
                    result.leftOut.unreadable++;
                    continue;
                }
                if (stats.isSymbolicLink()) {
                    result.leftOut.symlinks++;
                    continue;
                }
                if (stats.isDirectory()) {
                    folder.subfolders++;
                    if (current.depth + 1 > this.limits.maxDepth) {
                        result.leftOut.foldersBelowDepthLimit++;
                        result.truncation.add(ScanTruncation.DEPTH_LIMIT);
                    } else if (await this.resolvesInside(root, entryPath)) {
                        queue.push({ path: entryPath, depth: current.depth + 1 });
                    } else {
                        result.leftOut.symlinks++;
                    }
                    continue;
                }
                if (!stats.isFile()) {
                    result.leftOut.special++;
                    continue;
                }
                if (++filesSeen > this.limits.maxFiles) {
                    result.truncation.add(ScanTruncation.FILE_LIMIT);
                    break;
                }
                const kind = kindOf(entry.name, (extension) => this.types.accepts(extension));
                if ('notAccepted' in kind) {
                    folder.notAcceptedPhotos++;
                    countInto(result.leftOut.notAcceptedPhotos, kind.notAccepted);
                    continue;
                }
                if ('other' in kind) {
                    folder.otherFiles++;
                    countInto(result.leftOut.otherExtensions, kind.other);
                    continue;
                }
                folder.images++;
                folder.imageBytes += stats.size;
                folder.imagesByType[kind.accepted] = (folder.imagesByType[kind.accepted] ?? 0) + 1;
            }

            result.totalImages += folder.images;
            result.totalImageBytes += folder.imageBytes;
            if (result.folders.length < this.limits.maxListedFolders) {
                result.folders.push(folder);
            } else {
                result.foldersNotListed++;
            }
        }

        result.folders.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
        return result;
    }

    /**
     * The photos the intake accepts directly inside one folder (not its subfolders), for a plan. Each one's first bytes
     * must be JPEG or TIFF; the others are listed as content mismatches.
     */
    async imagesIn(requestedPath: string, maxFiles: number = this.limits.maxFiles): Promise<{ folder: string } & FolderImages> {
        const folder = await this.policy.resolveFolder(requestedPath);
        const found: FolderImages = { images: [], contentMismatches: [], notAcceptedPhotos: new Map(), hiddenOrSystem: 0, symlinks: 0, otherFiles: 0 };
        const candidates: LocalImage[] = [];
        for (const entry of await this.readEntries(folder)) {
            if (isHiddenOrSystemEntry(entry.name)) {
                found.hiddenOrSystem++;
                continue;
            }
            const entryPath = path.join(folder, entry.name);
            const stats = await lstat(entryPath, { bigint: true }).catch((): BigIntStats | null => null);
            if (stats === null || stats.isDirectory()) {
                continue;
            }
            if (stats.isSymbolicLink()) {
                found.symlinks++;
                continue;
            }
            const kind = kindOf(entry.name, (extension) => this.types.accepts(extension));
            if (stats.isFile() && 'notAccepted' in kind) {
                countInto(found.notAcceptedPhotos, kind.notAccepted);
                continue;
            }
            if (!stats.isFile() || !('accepted' in kind)) {
                found.otherFiles++;
                continue;
            }
            if (candidates.length >= maxFiles) {
                throw new FolderTooLargeError(maxFiles);
            }
            candidates.push({
                path: entryPath,
                name: entry.name,
                size: Number(stats.size),
                mtimeMs: Number(stats.mtimeMs),
                ino: String(stats.ino),
                dev: String(stats.dev),
            });
        }
        for (let start = 0; start < candidates.length; start += SIGNATURE_READS_AT_ONCE) {
            const batch = candidates.slice(start, start + SIGNATURE_READS_AT_ONCE);
            const matches = await Promise.all(batch.map((image) => fileHasAcceptedSignature(image.path)));
            batch.forEach((image, index) => {
                if (matches[index] === true) {
                    found.images.push(image);
                } else {
                    found.contentMismatches.push(image.name);
                }
            });
        }
        found.images.sort((a, b) => a.name.localeCompare(b.name));
        return { folder, ...found };
    }

    private async readEntries(folder: string): Promise<Dirent[]> {
        const entries: Dirent[] = [];
        const directory = await opendir(folder);
        for await (const entry of directory) {
            entries.push(entry);
        }
        return entries;
    }

    private async lstatOrNull(target: string): Promise<Stats | null> {
        try {
            return await lstat(target);
        } catch {
            return null;
        }
    }

    private async resolvesInside(root: string, folder: string): Promise<boolean> {
        try {
            return this.policy.isInside(root, await realpath(folder));
        } catch {
            return false;
        }
    }
}

export class FolderTooLargeError extends Error {
    constructor(readonly maxFiles: number) {
        super(`A single upload plan can hold at most ${maxFiles} photos. Split the folders into more than one plan.`);
    }
}
