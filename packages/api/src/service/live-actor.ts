/**
 * Who wrote or read a page from outside the editor, as the people editing it are told (`crowi:live-edit` /
 * `crowi:live-read`). The tool's name is decided here, on the server, and is one of a few names: a request header is
 * matched, never passed on.
 */
import { type CollabLiveActor, CROWI_MCP_CLIENT_ID } from '@crowi/api-contract';
import Debug from 'debug';

import type Crowi from 'src/crowi';
import type { AuthContext } from 'src/hono/middleware/auth';
import type { UserDocument } from 'src/models/user';

import { resolveOAuthClient } from './oauth-client-resolver';

const debug = Debug('crowi:service:live-actor');

/** First-party OAuth clients whose name is worth showing; `crowi-mcp` is a sign-in for any MCP client, so it is not. */
const NAMED_FIRST_PARTY_CLIENTS: ReadonlySet<string> = new Set(['crowi-cli', 'crowi-ios']);

/** Longest client name shown, in code points: the limit a client's display name already has. */
const MAX_TOOL_NAME_CODE_POINTS = 128;

/** Self-declared, but only ever shown next to the authenticated user's own name. */
const toolFromUserAgent = (userAgent: string | null): string | null => {
  if (!userAgent) return null;
  if (userAgent.startsWith('claude-code/')) return 'Claude Code';
  if (userAgent.startsWith('codex')) return 'Codex';
  return null;
};

async function oauthClientName(crowi: Crowi, clientId: string): Promise<string | null> {
  // Looked up on every read and write of a page: skip the client that never has a name to show.
  if (clientId === CROWI_MCP_CLIENT_ID) return null;
  try {
    const resolved = await resolveOAuthClient(crowi, clientId);
    if (!resolved.ok) return null;
    const { client } = resolved;
    if (client.source !== 'cimd' && !NAMED_FIRST_PARTY_CLIENTS.has(client.clientId)) return null;
    const name = client.displayName.trim();
    return name !== '' && [...name].length <= MAX_TOOL_NAME_CODE_POINTS ? name : null;
  } catch {
    debug('client name lookup failed');
    return null;
  }
}

export async function resolveLiveActor(
  crowi: Crowi,
  input: Readonly<{
    user: Pick<UserDocument, '_id' | 'username' | 'name' | 'image'>;
    authContext: AuthContext;
    /** The `User-Agent` of the outer `/mcp` request; `undefined` when the request did not come through MCP. */
    mcpUserAgent?: string | null;
  }>,
): Promise<CollabLiveActor> {
  const { user, authContext, mcpUserAgent } = input;
  let toolName = toolFromUserAgent(mcpUserAgent ?? null);
  if (toolName === null && authContext.kind === 'oauth') toolName = await oauthClientName(crowi, authContext.clientId);
  const username = user.username ?? '';
  const name = user.name?.trim() || username;
  return {
    user: { id: user._id.toString(), username, name, image: user.image || null },
    toolName,
    via: authContext.kind,
  };
}
