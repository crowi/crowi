import type { FeedDigestDriver, FeedDigestFailureCode, PluginLogger } from '@crowi/plugin-api';
import { WebAPIHTTPError, WebAPIPlatformError, WebAPIRateLimitedError, WebAPIRequestError } from '@slack/web-api';
import { buildDigestMessage } from './digest-message';
import { isFeedClientConfigured, postMessage, SlackNotConfiguredError } from './slack-client';

/** Slack allows about one message a second to a channel. */
export const SLACK_SEND_PACING_MS = 1_000;
/** A longer `retry-after` is left to the caller, whose own deadline is 60 seconds. */
export const SLACK_RATE_LIMIT_MAX_WAIT_MS = 20_000;

export type SlackSendFailure = Readonly<{ code: FeedDigestFailureCode; retryable: boolean; retryAfterMs: number | null }>;

const PLATFORM_ERROR_CODES: Readonly<Record<string, FeedDigestFailureCode>> = {
  not_in_channel: 'channel-unavailable',
  channel_not_found: 'channel-unavailable',
  is_archived: 'channel-unavailable',
  cant_post_to_archived: 'channel-unavailable',
  missing_scope: 'unsupported',
  invalid_auth: 'not-configured',
  not_authed: 'not-configured',
  token_revoked: 'not-configured',
  token_expired: 'not-configured',
  account_inactive: 'not-configured',
  team_access_not_granted: 'not-configured',
  ratelimited: 'rate-limited',
  // `chat.postMessage` also documents this spelling.
  rate_limited: 'rate-limited',
  internal_error: 'transient',
  fatal_error: 'transient',
  service_unavailable: 'transient',
  request_timeout: 'transient',
};

const failure = (code: FeedDigestFailureCode, retryAfterMs: number | null = null): SlackSendFailure => ({
  code,
  retryable: code === 'transient' || code === 'rate-limited',
  retryAfterMs,
});

export function mapSlackSendError(error: unknown): SlackSendFailure {
  if (error instanceof WebAPIPlatformError) {
    // `msg_too_long`, `invalid_arguments` and every code not listed will not succeed on a second attempt.
    return failure(Object.hasOwn(PLATFORM_ERROR_CODES, error.data.error) ? PLATFORM_ERROR_CODES[error.data.error] : 'rejected');
  }
  if (error instanceof WebAPIRateLimitedError) return failure('rate-limited', error.retryAfter * 1000);
  if (error instanceof WebAPIHTTPError) return failure(error.statusCode >= 500 ? 'transient' : 'rejected');
  if (error instanceof WebAPIRequestError) return failure('transient');
  if (error instanceof SlackNotConfiguredError) return failure('not-configured');
  return failure('transient');
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** One queue per channel, in this process only. */
const channelQueues = new Map<string, { tail: Promise<unknown>; lastAt: number }>();

/** Run `send` after the earlier sends to the channel, at least `SLACK_SEND_PACING_MS` after the last one ended. */
function paced<T>(channelId: string, send: () => Promise<T>): Promise<T> {
  let queue = channelQueues.get(channelId);
  if (!queue) {
    queue = { tail: Promise.resolve(), lastAt: Number.NEGATIVE_INFINITY };
    channelQueues.set(channelId, queue);
  }
  const current = queue;
  const run = current.tail.then(async () => {
    const wait = current.lastAt + SLACK_SEND_PACING_MS - Date.now();
    if (wait > 0) await sleep(wait);
    try {
      return await send();
    } finally {
      current.lastAt = Date.now();
    }
  });
  current.tail = run.catch(() => undefined);
  return run;
}

async function postWithOneRetry(message: { channel: string; text: string }): Promise<void> {
  try {
    await postMessage(message);
  } catch (error) {
    const { code, retryAfterMs } = mapSlackSendError(error);
    if (code !== 'rate-limited' || retryAfterMs === null || retryAfterMs > SLACK_RATE_LIMIT_MAX_WAIT_MS) throw error;
    await sleep(retryAfterMs);
    await postMessage(message);
  }
}

export function createSlackFeedDigestDriver({ log }: { log: PluginLogger }): FeedDigestDriver {
  return {
    sendDigest: async (digest) => {
      try {
        if (!isFeedClientConfigured()) return { ok: false, code: 'not-configured', retryable: false };
        const message = { channel: digest.destination.id, text: buildDigestMessage(digest) };
        await paced(message.channel, () => postWithOneRetry(message));
        return { ok: true };
      } catch (error) {
        const { code, retryable } = mapSlackSendError(error);
        // Ids only: the error and Slack's message can quote the request, which holds page titles and excerpts.
        log.warn('slack digest send failed', { code, channelId: digest.destination.id, feedId: digest.feed.id, slotKey: digest.slotKey });
        return { ok: false, code, retryable };
      }
    },
  };
}
