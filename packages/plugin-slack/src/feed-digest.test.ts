import type { FeedDigest } from '@crowi/plugin-api';
import { WebAPIHTTPError, WebAPIPlatformError, WebAPIRateLimitedError, WebAPIRequestError, WebClient } from '@slack/web-api';
import { createSlackFeedDigestDriver, mapSlackSendError } from './feed-digest';
import * as slackClient from './slack-client';

jest.mock('@slack/web-api', () => {
  const actual = jest.requireActual('@slack/web-api');
  class RecordingWebClient extends actual.WebClient {
    static constructed: unknown[][] = [];
    constructor(...args: unknown[]) {
      super(...args);
      RecordingWebClient.constructed.push(args);
    }
  }
  return { ...actual, WebClient: RecordingWebClient };
});

const constructed = (WebClient as unknown as { constructed: unknown[][] }).constructed;
const TOKEN = 'xoxb-test-token';

/** Each test uses its own channel: the pacing queue outlives a test. */
let channelSeq = 0;
const digest = (channel = `C${String(++channelSeq).padStart(7, '0')}`): FeedDigest => ({
  locale: 'en',
  feed: { id: 'feed-1', name: 'Daily' },
  feedUrl: 'https://wiki.example.com/_feeds/feed-1',
  destination: { id: channel, name: 'general' },
  items: [
    {
      pageId: 'p1',
      title: 'Secret title',
      path: '/a',
      url: 'https://wiki.example.com/p1',
      updatedAt: '2026-12-25T00:00:00.000Z',
      author: 'Author',
      excerpt: 'Secret excerpt',
    },
  ],
  totalItems: 1,
  truncated: false,
  slotKey: 'slot-1',
  scheduledAt: '2026-12-25T09:00:00.000Z',
  test: false,
});

const log = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
const driver = createSlackFeedDigestDriver({ log });
const platform = (error: string) => new WebAPIPlatformError({ ok: false, error });

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  log.warn.mockClear();
  slackClient.configureSlackClient('');
});

describe('sendDigest through the SDK', () => {
  const originalFetch = globalThis.fetch;
  let fetchMock: jest.Mock<Promise<Response>, Parameters<typeof fetch>>;

  const reply = (body: object, init: ResponseInit = { status: 200 }) =>
    new Response(JSON.stringify(body), { ...init, headers: { 'content-type': 'application/json', ...(init.headers as Record<string, string>) } });

  beforeEach(() => {
    fetchMock = jest.fn();
    // The WebClient keeps the `fetch` it saw when constructed, so swap it first.
    globalThis.fetch = fetchMock;
    constructed.length = 0;
    slackClient.configureSlackClient(TOKEN);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('builds a client of its own without SDK retries, leaving the unfurl client on the defaults', () => {
    expect(constructed).toEqual([
      [TOKEN],
      [TOKEN, { retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, timeout: slackClient.SLACK_REQUEST_TIMEOUT_MS }],
    ]);
  });

  it('posts to the destination with mentions, automatic links and previews off', async () => {
    fetchMock.mockResolvedValue(reply({ ok: true, ts: '1.2' }));

    await expect(driver.sendDigest(digest('C9999999'))).resolves.toEqual({ ok: true });

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://slack.com/api/chat.postMessage');
    const body = Object.fromEntries(new URLSearchParams(String(init?.body)));
    expect(body).toEqual({
      channel: 'C9999999',
      text: expect.stringContaining('Secret title'),
      mrkdwn: 'true',
      parse: 'none',
      link_names: 'false',
      unfurl_links: 'false',
      unfurl_media: 'false',
    });
  });

  it('receives a 429 at once, waits its retry-after and tries once more', async () => {
    fetchMock.mockResolvedValue(reply({ ok: false }, { status: 429, headers: { 'retry-after': '1' } }));
    const startedAt = Date.now();

    await expect(driver.sendDigest(digest())).resolves.toEqual({ ok: false, code: 'rate-limited', retryable: true });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(900);
  });

  it('treats a 429 without a retry-after as transient, without trying again', async () => {
    fetchMock.mockResolvedValue(reply({ ok: false }, { status: 429 }));

    await expect(driver.sendDigest(digest())).resolves.toEqual({ ok: false, code: 'transient', retryable: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry a server error inside the SDK', async () => {
    fetchMock.mockResolvedValue(reply({}, { status: 503 }));

    await expect(driver.sendDigest(digest())).resolves.toEqual({ ok: false, code: 'transient', retryable: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(['', 'xoxb-test\n-token'])('does not call Slack without a usable token (%j)', async (token) => {
    slackClient.configureSlackClient(token);

    await expect(driver.sendDigest(digest())).resolves.toEqual({ ok: false, code: 'not-configured', retryable: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('logs ids only', async () => {
    fetchMock.mockResolvedValue(reply({ ok: false, error: 'not_in_channel', message: 'Secret slack message' }));

    await driver.sendDigest(digest('C8888888'));

    expect(log.warn.mock.calls).toEqual([
      ['slack digest send failed', { code: 'channel-unavailable', channelId: 'C8888888', feedId: 'feed-1', slotKey: 'slot-1' }],
    ]);
  });
});

describe('mapSlackSendError', () => {
  it.each([
    ['channel-unavailable', false, ['not_in_channel', 'channel_not_found', 'is_archived', 'cant_post_to_archived']],
    ['unsupported', false, ['missing_scope']],
    ['not-configured', false, ['invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive', 'team_access_not_granted']],
    ['rate-limited', true, ['ratelimited', 'rate_limited']],
    ['transient', true, ['internal_error', 'fatal_error', 'service_unavailable', 'request_timeout']],
    ['rejected', false, ['msg_too_long', 'invalid_blocks', 'no_text', 'invalid_arguments', 'invalid_arg_name', 'something_new', 'constructor']],
  ])('maps platform errors to %s', (code, retryable, errors) => {
    for (const error of errors) expect(mapSlackSendError(platform(error))).toEqual({ code, retryable, retryAfterMs: null });
  });

  it.each([
    ['a 429', new WebAPIRateLimitedError(7), { code: 'rate-limited', retryable: true, retryAfterMs: 7_000 }],
    ['a 5xx', new WebAPIHTTPError(502, 'Bad Gateway', {}), { code: 'transient', retryable: true, retryAfterMs: null }],
    ['another status', new WebAPIHTTPError(404, 'Not Found', {}), { code: 'rejected', retryable: false, retryAfterMs: null }],
    ['a network failure', new WebAPIRequestError(new Error('fetch failed')), { code: 'transient', retryable: true, retryAfterMs: null }],
    ['no client', new slackClient.SlackNotConfiguredError(), { code: 'not-configured', retryable: false, retryAfterMs: null }],
    ['anything else', 'boom', { code: 'transient', retryable: true, retryAfterMs: null }],
  ])('maps %s', (_case, error, expected) => {
    expect(mapSlackSendError(error)).toEqual(expected);
  });
});

describe('sendDigest retries and pacing', () => {
  let sentAt: { channel: string; at: number }[];
  let post: jest.SpyInstance;

  beforeEach(() => {
    jest.useFakeTimers();
    sentAt = [];
    jest.spyOn(slackClient, 'isFeedClientConfigured').mockReturnValue(true);
    post = jest.spyOn(slackClient, 'postMessage').mockImplementation(async ({ channel }) => {
      sentAt.push({ channel, at: Date.now() });
      return { ts: '1' };
    });
  });

  it.each([
    ['a platform `ratelimited`, whose wait is unknown', platform('ratelimited')],
    ['a wait over the limit', new WebAPIRateLimitedError(21)],
  ])('returns at once on %s', async (_case, error) => {
    post.mockRejectedValue(error);

    const result = driver.sendDigest(digest());
    await jest.advanceTimersByTimeAsync(0);

    await expect(result).resolves.toEqual({ ok: false, code: 'rate-limited', retryable: true });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('waits the whole retry-after before the one retry', async () => {
    post.mockRejectedValueOnce(new WebAPIRateLimitedError(20));

    const result = driver.sendDigest(digest());
    await jest.advanceTimersByTimeAsync(19_999);
    expect(post).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);

    await expect(result).resolves.toEqual({ ok: true });
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('spaces sends to one channel, without holding back another channel or stopping at a failure', async () => {
    post.mockImplementationOnce(async ({ channel }) => {
      sentAt.push({ channel, at: Date.now() });
      throw platform('not_in_channel');
    });
    const start = Date.now();

    const results = Promise.all([driver.sendDigest(digest('CPACED01')), driver.sendDigest(digest('CPACED01')), driver.sendDigest(digest('CPACED02'))]);
    await jest.advanceTimersByTimeAsync(slackClient.SLACK_REQUEST_TIMEOUT_MS);

    await expect(results).resolves.toEqual([{ ok: false, code: 'channel-unavailable', retryable: false }, { ok: true }, { ok: true }]);
    expect(sentAt.map(({ channel, at }) => [channel, at - start])).toEqual([
      ['CPACED01', 0],
      ['CPACED02', 0],
      ['CPACED01', 1_000],
    ]);
  });
});
