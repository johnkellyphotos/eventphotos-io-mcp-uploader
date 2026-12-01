import os from 'node:os';
import path from 'node:path';
import { Platform } from '../platform.js';

const MAC_DIRECTORY = 'EventPhotos IO Uploader';
const WINDOWS_DIRECTORY = 'EventPhotos IO Uploader';
const XDG_DIRECTORY = 'eventphotos-mcp-uploader';

/** Where the companion keeps its upload manifests: the OS application-data folder for the current user. */
export function appDataDir(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string {
    switch (platform) {
        case Platform.MAC:
            return path.join(home, 'Library', 'Application Support', MAC_DIRECTORY);
        case Platform.WINDOWS:
            return path.join(env.APPDATA ?? path.join(home, 'AppData', 'Roaming'), WINDOWS_DIRECTORY);
        default:
            return path.join(env.XDG_DATA_HOME ?? path.join(home, '.local', 'share'), XDG_DIRECTORY);
    }
}
