import { SERVER_NAME } from './version.js';

export enum LogLevel {
    INFO = 'info',
    WARN = 'warn',
    ERROR = 'error',
}

export type LogSink = (line: string) => void;

export const REDACTED = '[redacted]';

const standardError: LogSink = (line) => {
    process.stderr.write(`${line}\n`);
};

/**
 * Logs to stderr (stdout carries the MCP stdio protocol). Secrets handed to forget() are redacted from every line as
 * a second line of defence; the code never passes them to the logger in the first place.
 */
export class Logger {
    private readonly secrets = new Set<string>();

    constructor(private readonly sink: LogSink = standardError) {}

    forget(secret: string): void {
        if (secret !== '') {
            this.secrets.add(secret);
        }
    }

    info(message: string): void {
        this.write(LogLevel.INFO, message);
    }

    warn(message: string): void {
        this.write(LogLevel.WARN, message);
    }

    error(message: string): void {
        this.write(LogLevel.ERROR, message);
    }

    private write(level: LogLevel, message: string): void {
        let line = `[${SERVER_NAME}] ${level}: ${message}`;
        for (const secret of this.secrets) {
            line = line.split(secret).join(REDACTED);
        }
        this.sink(line);
    }
}
