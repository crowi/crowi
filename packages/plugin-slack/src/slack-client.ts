import { WebClient } from '@slack/web-api';
import type { SlackUnfurls } from './unfurl';

/**
 * Module-scope state ref holding the live `WebClient`. `registerRoutes`
 * initialises it from boot-time config; `reconfigure` rebuilds it when the
 * admin saves a new bot token (the same state-ref pattern as
 * `@crowi/plugin-mail-smtp`). Kept in its own module so the rest of the
 * plugin (signature / manifest / unfurl builders) stays free of the
 * ESM-only `@slack/web-api` import and remains unit-testable.
 */
export interface SlackClientState {
  client: WebClient | null;
}

const state: SlackClientState = {
  client: null,
};

/**
 * Rebuild the WebClient from a (decrypted) bot token, or clear it when unset. A token with characters no header can
 * carry (a pasted line break) is treated as unset: `fetch` would refuse it with an error that quotes the token.
 */
export function configureSlackClient(botToken: string): void {
  const token = botToken.trim();
  state.client = /^[\x21-\x7e]+$/.test(token) ? new WebClient(token) : null;
}

/** `fetch failed` says nothing by itself; the reason (`ENOTFOUND`, a TLS code) is on a nested error. */
function networkErrorCode(error: unknown): string | undefined {
  for (let e = error as { code?: unknown; cause?: unknown; original?: unknown } | undefined, depth = 0; e && depth < 5; depth++) {
    if (typeof e.code === 'string' && /^(E[A-Z_]+|UND_ERR_[A-Z_]+|[A-Z_]*CERT[A-Z_]*)$/.test(e.code)) return e.code;
    e = (e.original ?? e.cause) as typeof e;
  }
  return undefined;
}

/** The current WebClient, or null when no bot token is configured. */
export function getSlackClient(): WebClient | null {
  return state.client;
}

/**
 * Call `chat.unfurl` for one channel + message. Thin pass-through to the
 * SDK; the caller has already built the `unfurls` payload via the pure
 * `buildUnfurlAttachment` builder. Throws when the client is unconfigured
 * so the async caller can log it.
 */
export async function postUnfurls(args: { channel: string; ts: string; unfurls: SlackUnfurls }): Promise<void> {
  const client = state.client;
  if (!client) {
    throw new Error('@crowi/plugin-slack: bot token is not configured, or contains characters a token cannot have.');
  }
  try {
    await client.chat.unfurl({
      channel: args.channel,
      ts: args.ts,
      unfurls: args.unfurls,
    });
  } catch (error) {
    const code = networkErrorCode(error);
    if (code && error instanceof Error && !error.message.includes(code)) error.message += ` (${code})`;
    throw error;
  }
}
