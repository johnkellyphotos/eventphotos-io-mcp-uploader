import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { CompanionHeader } from '../config.js';
import { USER_AGENT, VERSION } from '../version.js';

/** Every request to EventPhotos IO (discovery, registration, token, MCP) names the companion and its version. */
export function companionFetch(base: FetchLike = fetch): FetchLike {
    return (url, init) => {
        const headers = new Headers(init?.headers);
        headers.set(CompanionHeader.USER_AGENT, USER_AGENT);
        headers.set(CompanionHeader.VERSION, VERSION);
        return base(url, { ...init, headers });
    };
}
