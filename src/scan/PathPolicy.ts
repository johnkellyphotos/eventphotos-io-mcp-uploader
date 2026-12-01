import { realpathSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Platform } from '../platform.js';

export enum PathRefusal {
    NOT_ABSOLUTE = 'not_absolute',
    NOT_FOUND = 'not_found',
    NOT_A_FOLDER = 'not_a_folder',
    SYMLINK = 'symlink',
    FILESYSTEM_ROOT = 'filesystem_root',
    HOME_OR_ABOVE = 'home_or_above',
    HIDDEN = 'hidden',
    SYSTEM = 'system',
    UNREADABLE = 'unreadable',
}

const REFUSAL_MESSAGES: Record<PathRefusal, string> = {
    [PathRefusal.NOT_ABSOLUTE]: 'Give the full path of the folder, for example /Users/me/Pictures/Race or C:\\Photos\\Race.',
    [PathRefusal.NOT_FOUND]: 'That folder does not exist.',
    [PathRefusal.NOT_A_FOLDER]: 'That path is a file, not a folder.',
    [PathRefusal.SYMLINK]: 'That path is a symbolic link or shortcut. Give the real folder instead.',
    [PathRefusal.FILESYSTEM_ROOT]: 'The top of a drive cannot be scanned. Pick the folder that holds the photos.',
    [PathRefusal.HOME_OR_ABOVE]: 'The home folder itself, or a folder above it, cannot be scanned. Pick the folder that holds the photos.',
    [PathRefusal.HIDDEN]: 'Hidden folders (names starting with a dot) cannot be scanned.',
    [PathRefusal.SYSTEM]: 'Operating system and application folders cannot be scanned. Pick the folder that holds the photos.',
    [PathRefusal.UNREADABLE]: 'That folder cannot be read (permission denied).',
};

export class PathRefusedError extends Error {
    constructor(readonly reason: PathRefusal) {
        super(REFUSAL_MESSAGES[reason]);
    }
}

export interface PathPolicyOptions {
    platform: NodeJS.Platform;
    homeDirectory: string;
    systemRoots: string[];
    temporaryRoot: string | null;
}

const HOME_SHORTHAND = '~';
const HIDDEN_PREFIX = '.';
const PARENT = '..';
const NOT_FOUND_CODES = new Set(['ENOENT', 'ENOTDIR']);
const DENIED_CODES = new Set(['EACCES', 'EPERM']);

const POSIX_SYSTEM_ROOTS = [
    '/bin', '/boot', '/cores', '/dev', '/etc', '/lib', '/lib32', '/lib64', '/libx32', '/opt', '/private', '/proc',
    '/root', '/run', '/sbin', '/snap', '/srv', '/sys', '/usr', '/var', '/Applications', '/Library', '/Network',
    '/System',
];

function windowsSystemRoots(env: NodeJS.ProcessEnv, home: string): string[] {
    const drive = env.SystemDrive ?? 'C:';
    return [
        env.SystemRoot ?? `${drive}\\Windows`,
        env.ProgramFiles ?? `${drive}\\Program Files`,
        env['ProgramFiles(x86)'] ?? `${drive}\\Program Files (x86)`,
        env.ProgramData ?? `${drive}\\ProgramData`,
        path.win32.join(home, 'AppData'),
    ];
}

function realOrAsGiven(directory: string): string {
    try {
        return realpathSync(directory);
    } catch {
        return directory;
    }
}

function errorCode(error: unknown): string | undefined {
    return error instanceof Error && 'code' in error ? String((error as NodeJS.ErrnoException).code) : undefined;
}

/**
 * Which local folders the companion may read. A folder is resolved to its real path; refused are symbolic links,
 * the top of a drive, the home folder and anything above it, hidden (dot) folders, and operating system folders.
 */
export class PathPolicy {
    private readonly caseInsensitive: boolean;
    private readonly pathApi: path.PlatformPath;

    constructor(private readonly options: PathPolicyOptions) {
        this.caseInsensitive = options.platform === Platform.WINDOWS || options.platform === Platform.MAC;
        this.pathApi = options.platform === Platform.WINDOWS ? path.win32 : path.posix;
    }

    static forThisMachine(env: NodeJS.ProcessEnv = process.env, homeDirectory: string = os.homedir()): PathPolicy {
        const home = realOrAsGiven(homeDirectory);
        const platform = process.platform;
        const systemRoots = platform === Platform.WINDOWS
            ? windowsSystemRoots(env, home)
            : [...POSIX_SYSTEM_ROOTS, ...(platform === Platform.MAC ? [path.join(home, 'Library')] : [])];
        return new PathPolicy({ platform, homeDirectory: home, systemRoots, temporaryRoot: realOrAsGiven(os.tmpdir()) });
    }

    /** The folder's real path, or a PathRefusedError saying why it may not be read. */
    async resolveFolder(input: string): Promise<string> {
        const expanded = this.expandHome(input.trim());
        if (!this.pathApi.isAbsolute(expanded)) {
            throw new PathRefusedError(PathRefusal.NOT_ABSOLUTE);
        }
        const named = this.pathApi.resolve(expanded);
        const stats = await this.lstatOrRefuse(named);
        if (stats.isSymbolicLink()) {
            throw new PathRefusedError(PathRefusal.SYMLINK);
        }
        if (!stats.isDirectory()) {
            throw new PathRefusedError(PathRefusal.NOT_A_FOLDER);
        }
        const real = await this.realpathOrRefuse(named);
        const refusal = this.refusalOf(real);
        if (refusal !== null) {
            throw new PathRefusedError(refusal);
        }
        return real;
    }

    /** Whether candidate is root or inside it (both real paths). */
    isInside(root: string, candidate: string): boolean {
        const relative = this.pathApi.relative(this.comparable(root), this.comparable(candidate));
        if (relative === '') {
            return true;
        }
        return relative.split(this.pathApi.sep)[0] !== PARENT && !this.pathApi.isAbsolute(relative);
    }

    /** Why a real (already resolved) folder path may not be read, or null when it may. */
    refusalOf(real: string): PathRefusal | null {
        if (this.pathApi.parse(real).root === real) {
            return PathRefusal.FILESYSTEM_ROOT;
        }
        if (this.isInside(real, this.options.homeDirectory)) {
            return PathRefusal.HOME_OR_ABOVE;
        }
        const segments = real.slice(this.pathApi.parse(real).root.length).split(this.pathApi.sep);
        if (segments.some((segment) => segment.startsWith(HIDDEN_PREFIX))) {
            return PathRefusal.HIDDEN;
        }
        return this.isSystemPath(real) ? PathRefusal.SYSTEM : null;
    }

    private isSystemPath(real: string): boolean {
        const insideSystem = this.options.systemRoots.some((root) => this.isInside(root, real));
        if (!insideSystem) {
            return false;
        }
        const temporary = this.options.temporaryRoot;
        const temporaryIsSafe = temporary !== null
            && this.pathApi.parse(temporary).root !== temporary
            && !this.options.systemRoots.some((root) => this.comparable(root) === this.comparable(temporary));
        return !(temporaryIsSafe && this.isInside(temporary, real));
    }

    private comparable(value: string): string {
        const normalised = this.pathApi.normalize(value);
        return this.caseInsensitive ? normalised.toLowerCase() : normalised;
    }

    private expandHome(input: string): string {
        if (input === HOME_SHORTHAND) {
            return this.options.homeDirectory;
        }
        if (input.startsWith(HOME_SHORTHAND + '/') || input.startsWith(HOME_SHORTHAND + '\\')) {
            return this.pathApi.join(this.options.homeDirectory, input.slice(2));
        }
        return input;
    }

    private async lstatOrRefuse(target: string) {
        try {
            return await lstat(target);
        } catch (error) {
            throw this.refusalForError(error);
        }
    }

    private async realpathOrRefuse(target: string): Promise<string> {
        try {
            return await realpath(target);
        } catch (error) {
            throw this.refusalForError(error);
        }
    }

    private refusalForError(error: unknown): Error {
        const code = errorCode(error);
        if (code !== undefined && NOT_FOUND_CODES.has(code)) {
            return new PathRefusedError(PathRefusal.NOT_FOUND);
        }
        if (code !== undefined && DENIED_CODES.has(code)) {
            return new PathRefusedError(PathRefusal.UNREADABLE);
        }
        return error instanceof Error ? error : new Error(String(error));
    }
}
