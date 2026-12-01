import net, { type AddressInfo, type Server, type Socket } from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import type { TestCertificate } from './certificate.js';

export interface FakeFtpsOptions {
    certificate: TestCertificate | null;
    username: string;
    password: string;
    directories: string[];
    quotaBytes?: number;
    refuseProtection?: boolean;
    storeDelayMs?: number;
    failStoresAfter?: number;
}

const DESTRUCTIVE = new Set(['DELE', 'RMD', 'XRMD', 'RNFR', 'RNTO', 'MKD', 'XMKD', 'SITE', 'APPE']);
const CRLF = '\r\n';
const LOOPBACK = '127.0.0.1';

interface PassiveListener {
    server: Server;
    socket: Promise<Socket>;
}

/**
 * A minimal FTP server with explicit TLS (AUTH TLS, PBSZ, PROT P) for tests: in-memory files, passive data
 * connections, and a record of everything that matters to the companion's guarantees: concurrent logins, credentials
 * sent before TLS, and any delete, rename or make-directory command.
 */
export class FakeFtpsServer {
    readonly files = new Map<string, Buffer>();
    readonly directories: Set<string>;
    readonly destructiveCommands: string[] = [];
    readonly credentialsBeforeTls: string[] = [];
    readonly protections: string[] = [];
    logins = 0;
    password: string;
    activeLogins = 0;
    maxConcurrentLogins = 0;
    stores = 0;
    private server: Server | null = null;
    private readonly sockets = new Set<Socket>();

    constructor(private readonly options: FakeFtpsOptions) {
        this.directories = new Set(['/', ...options.directories]);
        this.password = options.password;
    }

    get port(): number {
        return (this.server?.address() as AddressInfo).port;
    }

    async start(): Promise<void> {
        this.server = net.createServer((socket) => new FtpSession(this, socket, this.options).begin());
        this.server.on('connection', (socket) => {
            this.sockets.add(socket);
            socket.on('close', () => this.sockets.delete(socket));
        });
        await new Promise<void>((resolve) => this.server?.listen(0, LOOPBACK, resolve));
    }

    async close(): Promise<void> {
        for (const socket of this.sockets) {
            socket.destroy();
        }
        await new Promise<void>((resolve) => (this.server === null ? resolve() : this.server.close(() => resolve())));
    }

    storedBytes(): number {
        let total = 0;
        for (const content of this.files.values()) {
            total += content.length;
        }
        return total;
    }
}

class FtpSession {
    private control: Socket;
    private secure = false;
    private protectData = false;
    private user: string | null = null;
    private loggedIn = false;
    private cwd = '/';
    private passive: PassiveListener | null = null;
    private buffer = '';
    private queue: Promise<void> = Promise.resolve();

    constructor(
        private readonly fake: FakeFtpsServer,
        socket: Socket,
        private readonly options: FakeFtpsOptions,
    ) {
        this.control = socket;
    }

    begin(): void {
        this.listen(this.control);
        this.control.on('close', () => this.ended());
        this.control.on('error', () => undefined);
        this.reply('220 Fake FTPS ready');
    }

    private listen(socket: Socket): void {
        socket.on('data', (chunk: Buffer) => {
            this.buffer += chunk.toString('utf8');
            let index: number;
            while ((index = this.buffer.indexOf(CRLF)) !== -1) {
                const line = this.buffer.slice(0, index);
                this.buffer = this.buffer.slice(index + CRLF.length);
                this.queue = this.queue.then(() => this.handle(line)).catch(() => undefined);
            }
        });
    }

    private ended(): void {
        if (this.loggedIn) {
            this.fake.activeLogins--;
            this.loggedIn = false;
        }
        this.passive?.server.close();
    }

    private reply(text: string): void {
        if (!this.control.destroyed) {
            this.control.write(text + CRLF);
        }
    }

    private resolve(name: string): string {
        return path.posix.resolve(this.cwd, name);
    }

    private async handle(line: string): Promise<void> {
        const space = line.indexOf(' ');
        const command = (space === -1 ? line : line.slice(0, space)).toUpperCase();
        const argument = space === -1 ? '' : line.slice(space + 1);
        if (DESTRUCTIVE.has(command)) {
            this.fake.destructiveCommands.push(command);
            this.reply('550 Not allowed');
            return;
        }
        switch (command) {
            case 'AUTH':
                return this.upgrade();
            case 'USER':
                return this.userCommand(argument);
            case 'PASS':
                return this.passCommand(argument);
            case 'PBSZ':
                return this.reply(this.secure ? '200 PBSZ=0' : '503 Secure the connection first');
            case 'PROT':
                this.fake.protections.push(argument);
                if (argument === 'P' && this.secure && this.options.refuseProtection !== true) {
                    this.protectData = true;
                    return this.reply('200 Protection set to Private');
                }
                return this.reply('536 Only private data connections are allowed');
            case 'FEAT':
                return this.reply(`211-Features:${CRLF} EPSV${CRLF} PASV${CRLF} SIZE${CRLF} UTF8${CRLF}211 End`);
            case 'OPTS':
            case 'TYPE':
            case 'STRU':
            case 'NOOP':
                return this.reply('200 OK');
            case 'QUIT':
                this.reply('221 Bye');
                this.control.end();
                return;
        }
        if (!this.loggedIn) {
            return this.reply('530 Please login with USER and PASS');
        }
        switch (command) {
            case 'PWD':
                return this.reply(`257 "${this.cwd}"`);
            case 'CWD':
                return this.changeDirectory(argument);
            case 'SIZE':
                return this.size(argument);
            case 'EPSV':
                return this.openPassive(true);
            case 'PASV':
                return this.openPassive(false);
            case 'STOR':
                return this.store(argument);
            default:
                return this.reply('502 Command not implemented');
        }
    }

    private upgrade(): void {
        const certificate = this.options.certificate;
        if (certificate === null) {
            return this.reply('502 TLS not available');
        }
        this.control.removeAllListeners('data');
        this.control.write(`234 AUTH TLS OK${CRLF}`);
        const secure = new tls.TLSSocket(this.control, { isServer: true, secureContext: tls.createSecureContext(certificate) });
        secure.on('error', () => undefined);
        this.control = secure;
        this.secure = true;
        this.listen(secure);
    }

    private userCommand(name: string): void {
        if (!this.secure) {
            this.fake.credentialsBeforeTls.push(`USER ${name}`);
            return this.reply('530 TLS required');
        }
        this.user = name;
        this.reply('331 Password required');
    }

    private passCommand(password: string): void {
        if (!this.secure) {
            this.fake.credentialsBeforeTls.push('PASS');
            return this.reply('530 TLS required');
        }
        if (this.user !== this.options.username || password !== this.fake.password) {
            return this.reply('530 Login incorrect');
        }
        this.loggedIn = true;
        this.fake.logins++;
        this.fake.activeLogins++;
        this.fake.maxConcurrentLogins = Math.max(this.fake.maxConcurrentLogins, this.fake.activeLogins);
        this.reply('230 Login successful');
    }

    private changeDirectory(target: string): void {
        const resolved = this.resolve(target);
        if (!this.fake.directories.has(resolved)) {
            return this.reply('550 Failed to change directory');
        }
        this.cwd = resolved;
        this.reply('250 Directory changed');
    }

    private size(name: string): void {
        const content = this.fake.files.get(this.resolve(name));
        this.reply(content === undefined ? '550 Could not get file size' : `213 ${content.length}`);
    }

    private async openPassive(extended: boolean): Promise<void> {
        this.passive?.server.close();
        const certificate = this.options.certificate;
        let accept: (socket: Socket) => void = () => undefined;
        const socket = new Promise<Socket>((resolve) => {
            accept = resolve;
        });
        const server = this.protectData && certificate !== null
            ? tls.createServer({ ...certificate }, (secure) => accept(secure))
            : net.createServer((plain) => accept(plain));
        server.on('error', () => undefined);
        await new Promise<void>((resolve) => server.listen(0, LOOPBACK, resolve));
        this.passive = { server, socket };
        const port = (server.address() as AddressInfo).port;
        if (extended) {
            return this.reply(`229 Entering Extended Passive Mode (|||${port}|)`);
        }
        this.reply(`227 Entering Passive Mode (127,0,0,1,${Math.floor(port / 256)},${port % 256})`);
    }

    private async store(name: string): Promise<void> {
        const passive = this.passive;
        this.passive = null;
        if (passive === null) {
            return this.reply('425 Use PASV or EPSV first');
        }
        const target = this.resolve(name);
        if (!this.fake.directories.has(path.posix.dirname(target))) {
            passive.server.close();
            return this.reply('553 Could not create file');
        }
        this.reply('150 Ok to send data');
        const socket = await passive.socket;
        const chunks: Buffer[] = [];
        await new Promise<void>((resolve) => {
            socket.on('data', (chunk: Buffer) => chunks.push(chunk));
            socket.on('end', resolve);
            socket.on('close', resolve);
            socket.on('error', () => resolve());
        });
        passive.server.close();
        const content = Buffer.concat(chunks);
        if (this.options.storeDelayMs !== undefined) {
            await new Promise((resolve) => setTimeout(resolve, this.options.storeDelayMs));
        }
        const quota = this.options.quotaBytes;
        const failAfter = this.options.failStoresAfter;
        if ((quota !== undefined && this.fake.storedBytes() + content.length > quota) || (failAfter !== undefined && this.fake.stores >= failAfter)) {
            return this.reply('552 Disk quota exceeded');
        }
        this.fake.files.set(target, content);
        this.fake.stores++;
        this.reply('226 Transfer complete');
    }
}
