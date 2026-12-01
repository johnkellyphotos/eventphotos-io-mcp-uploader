import { isIP } from 'node:net';
import type { Readable } from 'node:stream';
import type { ConnectionOptions } from 'node:tls';
import { Client, FTPError } from 'basic-ftp';

export interface FtpsEndpoint {
    host: string;
    port: number;
    username: string;
    password: string;
}

export enum FtpFailure {
    TLS_REFUSED = 'tls_refused',
    CERTIFICATE = 'certificate',
    LOGIN_REFUSED = 'login_refused',
    STORAGE_REFUSED = 'storage_refused',
    FILE_REFUSED = 'file_refused',
    FOLDER_MISSING = 'folder_missing',
    NETWORK = 'network',
}

const FATAL_FAILURES = new Set([FtpFailure.TLS_REFUSED, FtpFailure.CERTIFICATE, FtpFailure.LOGIN_REFUSED, FtpFailure.STORAGE_REFUSED, FtpFailure.FOLDER_MISSING]);

const FAILURE_MESSAGES: Record<FtpFailure, string> = {
    [FtpFailure.TLS_REFUSED]: 'The FTP server did not accept an encrypted (FTPS, explicit TLS) connection. The upload companion never sends photos or passwords unencrypted, so it stopped.',
    [FtpFailure.CERTIFICATE]: 'The FTP server\'s TLS certificate could not be verified, so the upload companion stopped.',
    [FtpFailure.LOGIN_REFUSED]: 'The FTP server refused this app\'s FTP login. It may be locked because the connection is paused, or it was removed. Check Connected apps and the FTP page in the EventPhotos IO dashboard.',
    [FtpFailure.STORAGE_REFUSED]: 'The FTP server refused to store more photos. The account\'s FTP storage is probably full, or photo intake is blocked. Check the event\'s intake page in the EventPhotos IO dashboard.',
    [FtpFailure.FILE_REFUSED]: 'The FTP server refused this photo.',
    [FtpFailure.FOLDER_MISSING]: 'The event\'s FTP folder does not exist on the FTP server. Check the monitored folders in the FTP manager.',
    [FtpFailure.NETWORK]: 'The connection to the FTP server failed.',
};

enum FtpReply {
    NOT_LOGGED_IN = 530,
    LOCAL_ERROR = 451,
    INSUFFICIENT_STORAGE = 452,
    STORAGE_EXCEEDED = 552,
    UNAVAILABLE = 550,
}

const STORAGE_REPLIES = new Set<number>([FtpReply.LOCAL_ERROR, FtpReply.INSUFFICIENT_STORAGE, FtpReply.STORAGE_EXCEEDED]);
const CERTIFICATE_ERROR = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS_CERT|HOSTNAME|ALTNAME|DEPTH_ZERO/;
enum ConnectStage {
    CONNECT,
    TLS,
    LOGIN,
    PROTECTION,
}

const PROTECTION_COMMANDS = ['PBSZ 0', 'PROT P'];
const MINIMUM_TLS = 'TLSv1.2';
const CONTROL_TIMEOUT_MS = 30_000;

export class FtpUploadError extends Error {
    constructor(readonly failure: FtpFailure, readonly detail: string | null = null) {
        super(FAILURE_MESSAGES[failure]);
    }

    get isFatal(): boolean {
        return FATAL_FAILURES.has(this.failure);
    }
}

function errorCode(error: unknown): string {
    return error instanceof Error && 'code' in error ? String((error as NodeJS.ErrnoException).code) : '';
}

/** The FTP server's own reply text: no password, no local path. */
function replyText(error: unknown): string | null {
    return error instanceof FTPError ? error.message : null;
}

/**
 * One FTPS connection with explicit TLS (AUTH TLS) and a verified certificate. There is no plaintext path: if the
 * server will not upgrade to TLS, nothing else (not even the user name) is sent. Data connections are protected
 * (PROT P) and must be accepted as such: any failure between AUTH TLS and a ready connection, other than the login
 * itself, stops the whole run. The class can only change directory, read a file's size and store a file:
 * it has no way to delete, rename or remove anything.
 */
export class FtpsConnection {
    private constructor(private readonly client: Client) {}

    static async open(endpoint: FtpsEndpoint, tlsOptions: ConnectionOptions = {}): Promise<FtpsConnection> {
        const client = new Client(CONTROL_TIMEOUT_MS);
        client.ftp.verbose = false;
        const secureOptions: ConnectionOptions = {
            ...tlsOptions,
            rejectUnauthorized: true,
            minVersion: MINIMUM_TLS,
            ...(isIP(endpoint.host) === 0 ? { servername: endpoint.host } : {}),
        };
        let stage = ConnectStage.CONNECT;
        try {
            await client.connect(endpoint.host, endpoint.port);
            stage = ConnectStage.TLS;
            await client.useTLS({ ...secureOptions, host: endpoint.host });
            stage = ConnectStage.LOGIN;
            await client.login(endpoint.username, endpoint.password);
            stage = ConnectStage.PROTECTION;
            await client.useDefaultSettings();
            for (const command of PROTECTION_COMMANDS) {
                await client.send(command);
            }
            return new FtpsConnection(client);
        } catch (error) {
            client.close();
            throw stage === ConnectStage.CONNECT
                ? new FtpUploadError(FtpFailure.NETWORK)
                : FtpsConnection.classify(error, stage === ConnectStage.TLS || stage === ConnectStage.PROTECTION);
        }
    }

    async changeDirectory(directory: string): Promise<void> {
        try {
            await this.client.cd(directory);
        } catch (error) {
            const classified = FtpsConnection.classify(error);
            throw classified.failure === FtpFailure.FILE_REFUSED ? new FtpUploadError(FtpFailure.FOLDER_MISSING, classified.detail) : classified;
        }
    }

    /** The size of a file in the current directory, or null when there is none. */
    async remoteSize(name: string): Promise<number | null> {
        try {
            return await this.client.size(name);
        } catch (error) {
            if (error instanceof FTPError && error.code === FtpReply.UNAVAILABLE) {
                return null;
            }
            throw FtpsConnection.classify(error);
        }
    }

    async store(source: Readable, name: string, onBytes: (bytesSoFar: number) => void): Promise<void> {
        this.client.trackProgress((info) => onBytes(info.bytes));
        try {
            await this.client.uploadFrom(source, name);
        } catch (error) {
            throw FtpsConnection.classify(error);
        } finally {
            this.client.trackProgress();
        }
    }

    get closed(): boolean {
        return this.client.closed;
    }

    close(): void {
        this.client.close();
    }

    private static classify(error: unknown, duringTlsUpgrade = false): FtpUploadError {
        if (error instanceof FtpUploadError) {
            return error;
        }
        const code = errorCode(error);
        const message = error instanceof Error ? error.message : '';
        if (CERTIFICATE_ERROR.test(code) || CERTIFICATE_ERROR.test(message)) {
            return new FtpUploadError(FtpFailure.CERTIFICATE);
        }
        if (duringTlsUpgrade) {
            return new FtpUploadError(FtpFailure.TLS_REFUSED, replyText(error));
        }
        if (error instanceof FTPError) {
            if (error.code === FtpReply.NOT_LOGGED_IN) {
                return new FtpUploadError(FtpFailure.LOGIN_REFUSED, error.message);
            }
            if (STORAGE_REPLIES.has(error.code)) {
                return new FtpUploadError(FtpFailure.STORAGE_REFUSED, error.message);
            }
            return new FtpUploadError(FtpFailure.FILE_REFUSED, error.message);
        }
        return new FtpUploadError(FtpFailure.NETWORK, null);
    }
}
