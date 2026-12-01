import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { KeychainUnavailableError } from '../auth/Keychain.js';
import { SignInFailedError } from '../auth/LoopbackReceiver.js';
import { ConfigurationError } from '../config.js';
import { RemoteRefusalError, SignInPendingError } from '../remote/RemoteSession.js';
import { FolderTooLargeError } from '../scan/FolderScanner.js';
import { PathRefusedError } from '../scan/PathPolicy.js';
import { cleanText, MESSAGE_MAX } from '../untrusted.js';
import { UnusableRemotePathError } from '../upload/remotePath.js';
import { UnknownPlanError, UploadBlockedError } from '../upload/UploadService.js';
import { PlanRefusedError } from '../upload/UploadPlanner.js';
import type { CompanionContext } from './CompanionContext.js';

const TEXT = 'text';

const EXPECTED_ERRORS = [
    KeychainUnavailableError,
    SignInFailedError,
    SignInPendingError,
    ConfigurationError,
    RemoteRefusalError,
    FolderTooLargeError,
    PathRefusedError,
    PlanRefusedError,
    UnknownPlanError,
    UnusableRemotePathError,
    UploadBlockedError,
];

/** Structured JSON, and the same JSON as text for apps that read only text. */
export function success(data: Record<string, unknown>): CallToolResult {
    return {
        content: [{ type: TEXT, text: JSON.stringify(data) }],
        structuredContent: data,
    };
}

export function failure(message: string): CallToolResult {
    return { content: [{ type: TEXT, text: message }], isError: true };
}

/**
 * Runs a tool body; expected refusals become tool errors with their message, anything else a generic one. Every
 * message passes through the FTP password redaction as a second line of defence.
 */
export async function guarded(context: Pick<CompanionContext, 'logger' | 'redact'>, tool: string, body: () => Promise<CallToolResult>): Promise<CallToolResult> {
    try {
        return await body();
    } catch (error) {
        if (EXPECTED_ERRORS.some((expected) => error instanceof expected)) {
            return failure(context.redact((error as Error).message));
        }
        const detail = cleanText(context.redact(error instanceof Error ? error.message : String(error)), MESSAGE_MAX);
        context.logger.error(`${tool} failed: ${detail}`);
        return failure(`The upload companion could not finish ${tool}: ${detail}`);
    }
}
