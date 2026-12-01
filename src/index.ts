#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { openSystemBrowser } from './auth/browser.js';
import { OsKeychain } from './auth/Keychain.js';
import { createCompanion } from './companion.js';
import { remoteMcpUrl } from './config.js';
import { Logger } from './Logger.js';
import { PathPolicy } from './scan/PathPolicy.js';
import { appDataDir } from './upload/appDataDir.js';
import { VERSION } from './version.js';

const SHUTDOWN_SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];
const FAILURE_EXIT_CODE = 1;

async function main(): Promise<void> {
    const logger = new Logger();
    const serverUrl = remoteMcpUrl();
    const companion = createCompanion({
        serverUrl,
        secrets: new OsKeychain(),
        dataDirectory: appDataDir(),
        policy: PathPolicy.forThisMachine(),
        logger,
        openBrowser: openSystemBrowser,
    });

    const shutdown = () => {
        void companion.close().finally(() => process.exit(0));
    };
    for (const signal of SHUTDOWN_SIGNALS) {
        process.once(signal, shutdown);
    }

    await companion.server.connect(new StdioServerTransport());
    logger.info(`Version ${VERSION} ready, talking to ${serverUrl.origin}.`);
}

main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(FAILURE_EXIT_CODE);
});
