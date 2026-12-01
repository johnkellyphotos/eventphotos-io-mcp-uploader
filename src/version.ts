import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PACKAGE_NAME = '@eventphotos-io/mcp-uploader';
export const SERVER_NAME = 'eventphotos-mcp-uploader';
export const SERVER_TITLE = 'EventPhotos IO upload companion';

const PACKAGE_FILE = 'package.json';

interface PackageFile {
    name?: string;
    version?: string;
}

function ownPackageVersion(): string {
    let directory = path.dirname(fileURLToPath(import.meta.url));
    for (;;) {
        const candidate = path.join(directory, PACKAGE_FILE);
        if (existsSync(candidate)) {
            const parsed = JSON.parse(readFileSync(candidate, 'utf8')) as PackageFile;
            if (parsed.name === PACKAGE_NAME && typeof parsed.version === 'string') {
                return parsed.version;
            }
        }
        const parent = path.dirname(directory);
        if (parent === directory) {
            throw new Error(`${PACKAGE_FILE} for ${PACKAGE_NAME} not found`);
        }
        directory = parent;
    }
}

export const VERSION = ownPackageVersion();
export const USER_AGENT = `${SERVER_NAME}/${VERSION}`;
