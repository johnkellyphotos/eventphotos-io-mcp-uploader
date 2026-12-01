import { createHash } from 'node:crypto';

export const DEFAULT_MCP_URL = 'https://www.event-photos.io/mcp';

export enum EnvVar {
    MCP_URL = 'EVENTPHOTOS_MCP_URL',
}

export enum CompanionHeader {
    USER_AGENT = 'User-Agent',
    VERSION = 'X-EventPhotos-Companion-Version',
}

export enum Scope {
    EVENTS_READ = 'events:read',
    EVENTS_WRITE = 'events:write',
    INTAKE_READ = 'intake:read',
    FTP_SUBLOGIN = 'ftp:sublogin',
}

export const SCOPE_SEPARATOR = ' ';
export const REQUESTED_SCOPES = Object.values(Scope).join(SCOPE_SEPARATOR);

const HTTPS = 'https:';
const HTTP = 'http:';
const LOOPBACK_HOSTS = ['127.0.0.1', '[::1]', 'localhost'];
const LOCALHOST_SUFFIX = '.localhost';

const SERVER_KEY_LENGTH = 16;

export class ConfigurationError extends Error {}

/** A short stable name for one EventPhotos IO server, for files kept per server in the app-data folder. */
export function serverKey(serverUrl: URL): string {
    return createHash('sha256').update(serverUrl.href).digest('hex').slice(0, SERVER_KEY_LENGTH);
}

function isLocalDevelopmentHost(hostname: string): boolean {
    const host = hostname.toLowerCase();
    return LOOPBACK_HOSTS.includes(host) || host.endsWith(LOCALHOST_SUFFIX);
}

/** The remote EventPhotos IO MCP endpoint: https always, plain http only for a local development host. */
export function remoteMcpUrl(env: NodeJS.ProcessEnv = process.env): URL {
    const configured = env[EnvVar.MCP_URL]?.trim() || DEFAULT_MCP_URL;
    let url: URL;
    try {
        url = new URL(configured);
    } catch {
        throw new ConfigurationError(`${EnvVar.MCP_URL} is not a valid URL.`);
    }
    const allowed = url.protocol === HTTPS || (url.protocol === HTTP && isLocalDevelopmentHost(url.hostname));
    if (!allowed || url.username !== '' || url.password !== '' || url.hash !== '') {
        throw new ConfigurationError(`${EnvVar.MCP_URL} must be an https:// URL (plain http:// only for a local development host).`);
    }
    return url;
}
