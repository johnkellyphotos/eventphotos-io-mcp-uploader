import { spawn } from 'node:child_process';
import { Platform } from '../platform.js';

export type BrowserOpener = (url: string) => Promise<void>;

const WEB_PROTOCOLS = new Set(['https:', 'http:']);

const OPEN_COMMANDS: Partial<Record<NodeJS.Platform, { command: string; leadingArguments: string[] }>> = {
    [Platform.MAC]: { command: 'open', leadingArguments: [] },
    [Platform.WINDOWS]: { command: 'rundll32', leadingArguments: ['url.dll,FileProtocolHandler'] },
};
const DEFAULT_OPEN_COMMAND = { command: 'xdg-open', leadingArguments: [] };

/** Opens a web URL in the default browser without a shell. Failure is not fatal: the URL is also given to the user. */
export const openSystemBrowser: BrowserOpener = async (url) => {
    if (!WEB_PROTOCOLS.has(new URL(url).protocol)) {
        throw new Error('Only web addresses can be opened.');
    }
    const { command, leadingArguments } = OPEN_COMMANDS[process.platform] ?? DEFAULT_OPEN_COMMAND;
    await new Promise<void>((resolve) => {
        const child = spawn(command, [...leadingArguments, url], { stdio: 'ignore', detached: true, shell: false });
        child.once('error', () => resolve());
        child.once('spawn', () => {
            child.unref();
            resolve();
        });
    });
};
