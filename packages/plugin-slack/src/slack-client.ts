import type { FeedChannel } from '@crowi/plugin-api';
import { WebAPIPlatformError, WebAPIRateLimitedError, WebClient } from '@slack/web-api';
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
  /** For `chat.unfurl`, with the SDK's default retries. */
  client: WebClient | null;
  /**
   * For digests and the channel list. The SDK defaults retry for about half an hour and sleep through a 429 while
   * holding the request queue, which would outlive the caller's deadline and hold back unfurls.
   */
  feedClient: WebClient | null;
  /** The app's own user id, read once per token. */
  botUserId: string | null;
}

const state: SlackClientState = {
  client: null,
  feedClient: null,
  botUserId: null,
};

export const SLACK_REQUEST_TIMEOUT_MS = 15_000;
export const SLACK_CHANNEL_PAGE_SIZE = 999;
export const SLACK_CHANNEL_LIST_MAX_CHANNELS = 5_000;
/** Slack filters archived channels after filling a page, so pages can be short; this bounds the calls too. */
export const SLACK_CHANNEL_LIST_MAX_PAGES = 10;
export const SLACK_PRIVATE_CHANNEL_LIST_MAX_CHANNELS = 500;
export const SLACK_PRIVATE_CHANNEL_LIST_MAX_PAGES = 5;

export class SlackNotConfiguredError extends Error {
  constructor() {
    super('@crowi/plugin-slack: bot token is not configured, or contains characters a token cannot have.');
    this.name = 'SlackNotConfiguredError';
  }
}

/**
 * Rebuild both clients from a (decrypted) bot token, or clear them when unset. A token with characters no header can
 * carry (a pasted line break) is treated as unset: `fetch` would refuse it with an error that quotes the token.
 */
export function configureSlackClient(botToken: string): void {
  const token = botToken.trim();
  const usable = /^[\x21-\x7e]+$/.test(token);
  state.botUserId = null;
  state.client = usable ? new WebClient(token) : null;
  state.feedClient = usable ? new WebClient(token, { retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, timeout: SLACK_REQUEST_TIMEOUT_MS }) : null;
}

export function isFeedClientConfigured(): boolean {
  return state.feedClient !== null;
}

function requireFeedClient(): WebClient {
  if (!state.feedClient) throw new SlackNotConfiguredError();
  return state.feedClient;
}

export async function postMessage(args: { channel: string; text: string }): Promise<{ ts: string | null }> {
  const result = await requireFeedClient().chat.postMessage({
    channel: args.channel,
    text: args.text,
    mrkdwn: true,
    // No automatic links, mentions or previews: the only links in a digest are the ones it writes itself.
    parse: 'none',
    link_names: false,
    unfurl_links: false,
    unfurl_media: false,
  });
  return { ts: result.ts ?? null };
}

const stripHash = (name: string): string => name.replace(/^#/, '');

/** Null when no account of the workspace has this address. */
export async function lookupSlackUserIdByEmail(email: string): Promise<string | null> {
  try {
    const result = await requireFeedClient().users.lookupByEmail({ email });
    return result.user?.id ?? null;
  } catch (error) {
    if (error instanceof WebAPIPlatformError && error.data.error === 'users_not_found') return null;
    throw error;
  }
}

export async function botUserId(): Promise<string | null> {
  if (state.botUserId) return state.botUserId;
  const client = requireFeedClient();
  const id = (await client.auth.test()).user_id ?? null;
  // A reconfigured token has a different user.
  if (state.feedClient === client) state.botUserId = id;
  return id;
}

/** The private channels the app shares with `userId`. `truncatedBy` says why some are missing. */
export async function listPrivateChannelsForUser(userId: string): Promise<{ channels: FeedChannel[]; truncatedBy: 'rate-limited' | 'limit' | null }> {
  const client = requireFeedClient();
  const channels: FeedChannel[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < SLACK_PRIVATE_CHANNEL_LIST_MAX_PAGES; page++) {
    let result: Awaited<ReturnType<typeof client.users.conversations>>;
    try {
      result = await client.users.conversations({
        user: userId,
        types: 'private_channel',
        exclude_archived: true,
        limit: SLACK_CHANNEL_PAGE_SIZE,
        cursor,
      });
    } catch (error) {
      if (cursor && error instanceof WebAPIRateLimitedError) return { channels, truncatedBy: 'rate-limited' };
      throw error;
    }
    for (const { id, name, is_mpim, is_im } of (result.channels ?? []) as { id?: string; name?: string; is_mpim?: boolean; is_im?: boolean }[]) {
      const stripped = name ? stripHash(name) : '';
      if (id && stripped && !is_mpim && !is_im) channels.push({ id, name: stripped, isMember: true, isPrivate: true });
    }
    cursor = result.response_metadata?.next_cursor || undefined;
    if (!cursor || channels.length >= SLACK_PRIVATE_CHANNEL_LIST_MAX_CHANNELS) break;
  }
  const truncated = cursor !== undefined || channels.length > SLACK_PRIVATE_CHANNEL_LIST_MAX_CHANNELS;
  return { channels: channels.slice(0, SLACK_PRIVATE_CHANNEL_LIST_MAX_CHANNELS), truncatedBy: truncated ? 'limit' : null };
}

export interface SlackChannelInfo {
  /** Without the leading `#`; empty when Slack reports none. */
  name: string;
  isPrivate: boolean;
  isArchived: boolean;
  isMember: boolean;
  isIm: boolean;
  isMpim: boolean;
}

export async function inspectChannelInfo(id: string): Promise<SlackChannelInfo> {
  const { channel } = await requireFeedClient().conversations.info({ channel: id });
  const info = (channel ?? {}) as { name?: string; is_private?: boolean; is_archived?: boolean; is_member?: boolean; is_im?: boolean; is_mpim?: boolean };
  return {
    name: stripHash(info.name ?? ''),
    isPrivate: info.is_private === true,
    isArchived: info.is_archived === true,
    isMember: info.is_member === true,
    isIm: info.is_im === true,
    isMpim: info.is_mpim === true,
  };
}

/** Public channels only; `truncated` says a limit (ours or Slack's rate limit) left some out. Any other failure fails the whole list. */
export async function listPublicChannels(): Promise<{ channels: FeedChannel[]; truncated: boolean }> {
  const client = requireFeedClient();
  const channels: FeedChannel[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < SLACK_CHANNEL_LIST_MAX_PAGES; page++) {
    let result: Awaited<ReturnType<typeof client.conversations.list>>;
    try {
      result = await client.conversations.list({ types: 'public_channel', exclude_archived: true, limit: SLACK_CHANNEL_PAGE_SIZE, cursor });
    } catch (error) {
      // A rate limit leaves the cursor set, so the pages already read come back marked truncated.
      if (cursor && error instanceof WebAPIRateLimitedError) break;
      throw error;
    }
    for (const { id, name, is_member } of result.channels ?? []) {
      if (id && name) channels.push({ id, name: stripHash(name), isMember: is_member === true, isPrivate: false });
    }
    cursor = result.response_metadata?.next_cursor || undefined;
    if (!cursor || channels.length >= SLACK_CHANNEL_LIST_MAX_CHANNELS) break;
  }
  // A cursor left over means the loop stopped at a limit, not at the end of the list.
  const truncated = cursor !== undefined || channels.length > SLACK_CHANNEL_LIST_MAX_CHANNELS;
  return { channels: channels.slice(0, SLACK_CHANNEL_LIST_MAX_CHANNELS), truncated };
}

/** `fetch failed` says nothing by itself; the reason (`ENOTFOUND`, a TLS code) is on a nested error. */
function networkErrorCode(error: unknown): string | undefined {
  for (let e = error as { code?: unknown; cause?: unknown; original?: unknown } | undefined, depth = 0; e && depth < 5; depth++) {
    if (typeof e.code === 'string' && /^(E[A-Z_]+|UND_ERR_[A-Z_]+|[A-Z_]*CERT[A-Z_]*)$/.test(e.code)) return e.code;
    e = (e.original ?? e.cause) as typeof e;
  }
  return undefined;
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
    throw new SlackNotConfiguredError();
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
