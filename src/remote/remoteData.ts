import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { z } from 'zod';
import { cleanText, MESSAGE_MAX } from '../untrusted.js';
import { RemoteRefusalError, type RemoteCaller } from './RemoteSession.js';
import type { RemoteTool } from './RemoteTool.js';

const TEXT = 'text';

export function resultText(result: CallToolResult): string {
    return result.content
        .filter((part): part is { type: 'text'; text: string } => part.type === TEXT)
        .map((part) => part.text)
        .join(' ');
}

/** Calls a remote tool and reads its structured result; a tool error becomes a RemoteRefusalError with the server's words. */
export async function callForData<Schema extends z.ZodType>(
    remote: RemoteCaller,
    tool: RemoteTool,
    args: Record<string, unknown>,
    schema: Schema,
): Promise<z.infer<Schema>> {
    const result = await remote.callTool(tool, args);
    if (result.isError === true) {
        throw new RemoteRefusalError(cleanText(resultText(result), MESSAGE_MAX) || `EventPhotos IO refused ${tool}.`);
    }
    let data: unknown = result.structuredContent;
    if (data === undefined) {
        try {
            data = JSON.parse(resultText(result));
        } catch {
            data = undefined;
        }
    }
    const parsed = schema.safeParse(data);
    if (!parsed.success) {
        throw new RemoteRefusalError(`EventPhotos IO sent an answer to ${tool} that this version of the upload companion does not understand. Update the companion and try again.`);
    }
    return parsed.data;
}
