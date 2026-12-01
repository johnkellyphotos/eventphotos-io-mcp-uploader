import { cleanText } from '../untrusted.js';

export const FOLDER_NAME_MIN = 2;
export const FOLDER_NAME_MAX = 64;
export const MAX_SUGGESTIONS = 5;
export const NAME_RULE = `A new image folder name is ${FOLDER_NAME_MIN} to ${FOLDER_NAME_MAX} bytes long in UTF-8 (a plain letter `
    + 'is 1 byte, an accented letter usually 2, an emoji 4) and must differ from every other image folder of the event '
    + '(ignoring case, spaces and punctuation).';

const MAX_DISTANCE_RATIO = 0.4;
const MIN_TOKEN_OVERLAP = 0.5;
const MIN_CONTAINED_LENGTH = 3;
const SCORE_DECIMALS = 100;
const NOT_LETTER_OR_DIGIT = /[^\p{L}\p{N}]+/gu;
const COMBINING_MARKS = /\p{M}/gu;
const FALLBACK_PREFIX = 'Folder ';

export interface NamedFolder {
    folderId: number;
    name: string;
}

export interface FolderSuggestion extends NamedFolder {
    score: number;
}

/** Lower case, accents dropped, everything but letters and digits removed: "Finish-Line " and "finish line" match. */
export function normalizedName(name: string): string {
    return name.normalize('NFKD').replace(COMBINING_MARKS, '').toLocaleLowerCase().replace(NOT_LETTER_OR_DIGIT, '');
}

function tokens(name: string): Set<string> {
    return new Set(name.normalize('NFKD').replace(COMBINING_MARKS, '').toLocaleLowerCase().split(NOT_LETTER_OR_DIGIT).filter((token) => token !== ''));
}

function levenshtein(a: string, b: string): number {
    let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
    for (let i = 1; i <= a.length; i++) {
        const current = [i];
        for (let j = 1; j <= b.length; j++) {
            current[j] = Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1));
        }
        previous = current;
    }
    return previous[b.length] ?? 0;
}

/** 0 to 1: edit similarity of the normalized names, word overlap, or one name containing the other. */
export function nameSimilarity(a: string, b: string): number {
    const left = normalizedName(a);
    const right = normalizedName(b);
    if (left === '' || right === '') {
        return 0;
    }
    const longest = Math.max(left.length, right.length);
    const distanceRatio = levenshtein(left, right) / longest;
    const edit = distanceRatio <= MAX_DISTANCE_RATIO ? 1 - distanceRatio : 0;

    const leftTokens = tokens(a);
    const rightTokens = tokens(b);
    const shared = [...leftTokens].filter((token) => rightTokens.has(token)).length;
    const union = new Set([...leftTokens, ...rightTokens]).size;
    const overlap = union === 0 ? 0 : shared / union;
    const tokenScore = overlap >= MIN_TOKEN_OVERLAP ? overlap : 0;

    const shorter = Math.min(left.length, right.length);
    const contained = shorter >= MIN_CONTAINED_LENGTH && (left.includes(right) || right.includes(left)) ? shorter / longest : 0;
    return Math.round(Math.max(edit, tokenScore, contained) * SCORE_DECIMALS) / SCORE_DECIMALS;
}

export function exactMatch<T extends NamedFolder>(name: string, folders: T[]): T | undefined {
    const wanted = normalizedName(name);
    return wanted === '' ? undefined : folders.find((folder) => normalizedName(folder.name) === wanted);
}

export function suggestFolders(name: string, folders: NamedFolder[]): FolderSuggestion[] {
    return folders
        .map((folder) => ({ ...folder, score: nameSimilarity(name, folder.name) }))
        .filter((folder) => folder.score > 0)
        .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
        .slice(0, MAX_SUGGESTIONS);
}

export function tidyFolderName(name: string): string {
    return cleanText(name).trim().replace(/\s+/g, ' ');
}

export function nameBytes(name: string): number {
    return Buffer.byteLength(name, 'utf8');
}

/** Whole characters from the start of the name, up to max UTF-8 bytes. */
function truncateToBytes(name: string, max: number): string {
    let kept = '';
    for (const character of name) {
        if (nameBytes(kept + character) > max) {
            break;
        }
        kept += character;
    }
    return kept;
}

/** A new folder name that follows NAME_RULE, made from a local folder's name. */
export function proposedFolderName(localName: string): string {
    const tidy = tidyFolderName(localName);
    const named = nameBytes(tidy) >= FOLDER_NAME_MIN ? tidy : `${FALLBACK_PREFIX}${tidy}`.trim();
    return truncateToBytes(named, FOLDER_NAME_MAX).trim();
}

/** Why a new folder name breaks NAME_RULE, or null when it follows it. */
export function folderNameProblem(name: string, existing: NamedFolder[]): string | null {
    const length = nameBytes(tidyFolderName(name));
    if (length < FOLDER_NAME_MIN || length > FOLDER_NAME_MAX) {
        return `The new image folder name "${tidyFolderName(name)}" is ${length} bytes in UTF-8; it must be ${FOLDER_NAME_MIN} to ${FOLDER_NAME_MAX} bytes.`;
    }
    if (normalizedName(name) === '') {
        return `The new image folder name "${tidyFolderName(name)}" needs at least one letter or digit.`;
    }
    const clash = exactMatch(name, existing);
    if (clash !== undefined) {
        return `The event already has an image folder named "${cleanText(clash.name)}" (image_folder_id ${clash.folderId}). Use image_folder_id ${clash.folderId} or choose another name.`;
    }
    return null;
}
