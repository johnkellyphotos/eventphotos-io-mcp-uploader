import path from 'node:path';
import { hasInvisibleCharacters } from '../untrusted.js';

/** The FTP manager shows the owner's FTP home as "Home"; get_upload_target folder paths start with it. */
export const HOME_PREFIX = 'Home';

const SEPARATOR = '/';
const CURRENT = '.';
const PARENT = '..';
const BACKSLASH = '\\';

export class UnusableRemotePathError extends Error {
    constructor() {
        super('EventPhotos IO named an FTP folder the upload companion cannot use. Check the folder in the FTP manager.');
    }
}

function assertUsable(value: string): void {
    if (hasInvisibleCharacters(value) || value.includes(BACKSLASH)) {
        throw new UnusableRemotePathError();
    }
}

/** "Home/Race/Finish" (as get_upload_target shows it) to "Race/Finish", relative to the FTP events root. */
export function relativeEventFolder(displayPath: string): string {
    assertUsable(displayPath);
    const segments = displayPath.split(SEPARATOR).filter((segment) => segment !== '');
    if (segments[0] === HOME_PREFIX) {
        segments.shift();
    }
    if (segments.some((segment) => segment === CURRENT || segment === PARENT)) {
        throw new UnusableRemotePathError();
    }
    return segments.join(SEPARATOR);
}

/** The absolute FTP directory: the sub-login's events root joined with a relative event folder. */
export function ftpDirectory(eventsRoot: string, relativeDir: string): string {
    assertUsable(eventsRoot);
    if (eventsRoot.split(SEPARATOR).some((segment) => segment === PARENT)) {
        throw new UnusableRemotePathError();
    }
    const root = eventsRoot.startsWith(SEPARATOR) ? eventsRoot : SEPARATOR + eventsRoot;
    return path.posix.join(root, relativeDir);
}
