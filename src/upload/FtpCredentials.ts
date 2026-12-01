import type { SecretStore } from '../auth/Keychain.js';
import type { RefreshLock } from '../auth/RefreshLock.js';
import { type Logger, REDACTED } from '../Logger.js';
import { type FtpSublogin, FtpSubloginSchema, FtpTlsMode } from '../remote/contracts.js';
import { callForData } from '../remote/remoteData.js';
import { RemoteRefusalError, type RemoteCaller } from '../remote/RemoteSession.js';
import { RemoteTool } from '../remote/RemoteTool.js';
import type { FtpsEndpoint } from './FtpsConnection.js';

export interface FtpAccess {
    endpoint: FtpsEndpoint;
    eventsRoot: string;
    subloginId: number;
}

const ACCOUNT_SEPARATOR = '#';
const SUBLOGIN_ACCOUNT = 'ftp-sublogin-';

/**
 * This app's own FTP sub-login (docs/mcp-spec.md 5.4). Its password is kept in the OS keychain next to the OAuth
 * tokens, because several companion processes can share one grant: never on disk in clear, never logged, never in a
 * tool result. The server returns it once, when the sub-login is created. When it is missing or the FTP server refused
 * it, one process at a time (the shared lock) first reads the keychain again, uses a newer password another companion
 * saved, and only otherwise asks the server to rotate it and saves the new one.
 */
export class FtpCredentials {
    private readonly seenPasswords = new Set<string>();

    constructor(
        private readonly remote: RemoteCaller,
        private readonly logger: Logger,
        private readonly secrets: SecretStore,
        private readonly serverUrl: URL,
        private readonly lock: RefreshLock,
    ) {}

    async access(): Promise<FtpAccess> {
        const sublogin = await this.fetch(RemoteTool.GET_FTP_SUBLOGIN);
        if (sublogin.password !== null) {
            await this.save(sublogin.sublogin_id, sublogin.password);
            return this.accessWith(sublogin, sublogin.password);
        }
        const stored = await this.stored(sublogin.sublogin_id);
        if (stored !== null) {
            return this.accessWith(sublogin, stored);
        }
        return this.lock.hold(async () => {
            const savedMeanwhile = await this.stored(sublogin.sublogin_id);
            return savedMeanwhile === null ? this.rotated() : this.accessWith(sublogin, savedMeanwhile);
        });
    }

    /** After the FTP server refused a login: a newer password another companion saved, or a rotated one. */
    async rotate(refused: FtpAccess): Promise<FtpAccess> {
        return this.lock.hold(async () => {
            const stored = await this.stored(refused.subloginId);
            if (stored !== null && stored !== refused.endpoint.password) {
                return { ...refused, endpoint: { ...refused.endpoint, password: stored } };
            }
            return this.rotated();
        });
    }

    /** Applied to any text that leaves the companion, as a second line of defence. */
    redact(text: string): string {
        let redacted = text;
        for (const password of this.seenPasswords) {
            redacted = redacted.split(password).join(REDACTED);
        }
        return redacted;
    }

    private async rotated(): Promise<FtpAccess> {
        const sublogin = await this.fetch(RemoteTool.ROTATE_FTP_SUBLOGIN);
        if (sublogin.password === null) {
            throw new RemoteRefusalError('EventPhotos IO did not provide a password for this app\'s FTP login. Try again.');
        }
        await this.save(sublogin.sublogin_id, sublogin.password);
        return this.accessWith(sublogin, sublogin.password);
    }

    private async save(subloginId: number, password: string): Promise<void> {
        this.see(password);
        await this.secrets.set(this.account(subloginId), password);
    }

    private async stored(subloginId: number): Promise<string | null> {
        const password = await this.secrets.get(this.account(subloginId));
        if (password === null || password === '') {
            return null;
        }
        this.see(password);
        return password;
    }

    private see(password: string): void {
        this.seenPasswords.add(password);
        this.logger.forget(password);
    }

    private accessWith(sublogin: FtpSublogin, password: string): FtpAccess {
        return {
            endpoint: { host: sublogin.host, port: sublogin.port, username: sublogin.username, password },
            eventsRoot: sublogin.events_root,
            subloginId: sublogin.sublogin_id,
        };
    }

    private account(subloginId: number): string {
        return `${this.serverUrl.href}${ACCOUNT_SEPARATOR}${SUBLOGIN_ACCOUNT}${subloginId}`;
    }

    private async fetch(tool: RemoteTool.GET_FTP_SUBLOGIN | RemoteTool.ROTATE_FTP_SUBLOGIN): Promise<FtpSublogin> {
        const sublogin = await callForData(this.remote, tool, {}, FtpSubloginSchema);
        if (sublogin.tls !== FtpTlsMode.EXPLICIT) {
            throw new RemoteRefusalError('EventPhotos IO offered an FTP login without explicit TLS. The upload companion only uploads over FTPS (explicit TLS), so it stopped.');
        }
        return sublogin;
    }
}
