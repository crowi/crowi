import { WebAPIHTTPError, WebAPIPlatformError, WebAPIRateLimitedError, WebAPIRequestError } from '@slack/web-api';
import { createSlackFeedChannelDirectory, mapSlackListError } from './feed-channel';
import { configureSlackClient, SLACK_CHANNEL_LIST_MAX_CHANNELS, SLACK_CHANNEL_LIST_MAX_PAGES, SLACK_CHANNEL_PAGE_SIZE } from './slack-client';

const log = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
const directory = createSlackFeedChannelDirectory({ log });

const reply = (body: object, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const channel = (n: number) => ({ id: `C${n}`, name: `channel-${n}`, is_member: n % 2 === 0, topic: { value: 'not returned' }, num_members: 3 });

describe('listChannels', () => {
  const originalFetch = globalThis.fetch;
  let fetchMock: jest.Mock<Promise<Response>, Parameters<typeof fetch>>;

  /** A workspace of `total` channels served a full page at a time. */
  const serve = (total: number) =>
    fetchMock.mockImplementation(async (_url, init) => {
      const start = Number(new URLSearchParams(String(init?.body)).get('cursor') ?? 0);
      const end = Math.min(start + SLACK_CHANNEL_PAGE_SIZE, total);
      return reply({
        ok: true,
        channels: Array.from({ length: end - start }, (_, i) => channel(start + i)),
        response_metadata: { next_cursor: end < total ? String(end) : '' },
      });
    });

  beforeEach(() => {
    fetchMock = jest.fn();
    globalThis.fetch = fetchMock;
    configureSlackClient('xoxb-test-token');
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    configureSlackClient('');
  });

  it('asks for public, unarchived channels and returns only id, name and membership', async () => {
    serve(2);

    await expect(directory.listChannels()).resolves.toEqual({
      ok: true,
      channels: [
        { id: 'C0', name: 'channel-0', isMember: true },
        { id: 'C1', name: 'channel-1', isMember: false },
      ],
      truncated: false,
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://slack.com/api/conversations.list');
    expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual({ types: 'public_channel', exclude_archived: 'true', limit: '999' });
  });

  it.each([
    [0, 0, 1, false],
    [1, 1, 1, false],
    [1_999, 1_999, 3, false],
    [5_000, SLACK_CHANNEL_LIST_MAX_CHANNELS, 6, false],
    [5_001, SLACK_CHANNEL_LIST_MAX_CHANNELS, 6, true],
    [20_000, SLACK_CHANNEL_LIST_MAX_CHANNELS, 6, true],
  ])('reads %i channels as %i, in %i calls, truncated: %s', async (total, expected, calls, truncated) => {
    serve(total);

    const result = await directory.listChannels();

    expect(result.ok && [result.channels.length, result.truncated]).toEqual([expected, truncated]);
    expect(fetchMock).toHaveBeenCalledTimes(calls);
  });

  it.each([
    [SLACK_CHANNEL_LIST_MAX_PAGES, false],
    [SLACK_CHANNEL_LIST_MAX_PAGES + 1, true],
  ])('stops after ten short pages of %i, truncated: %s', async (pages, truncated) => {
    let page = 0;
    fetchMock.mockImplementation(async () =>
      reply({ ok: true, channels: [channel(page)], response_metadata: { next_cursor: ++page < pages ? String(page) : '' } }),
    );

    const result = await directory.listChannels();

    expect(result.ok && [result.channels.length, result.truncated]).toEqual([SLACK_CHANNEL_LIST_MAX_PAGES, truncated]);
    expect(fetchMock).toHaveBeenCalledTimes(SLACK_CHANNEL_LIST_MAX_PAGES);
  });

  it('returns the pages read so far when a later page is rate limited', async () => {
    fetchMock
      .mockResolvedValueOnce(reply({ ok: true, channels: [channel(1)], response_metadata: { next_cursor: 'next' } }))
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '30' } }));

    await expect(directory.listChannels()).resolves.toEqual({ ok: true, channels: [{ id: 'C1', name: 'channel-1', isMember: false }], truncated: true });
  });

  it('reports a rate limit on the first page as a failure', async () => {
    fetchMock.mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '30' } }));

    await expect(directory.listChannels()).resolves.toEqual({ ok: false, code: 'rate-limited' });
  });

  it('returns no partial list when a later page fails', async () => {
    fetchMock
      .mockResolvedValueOnce(reply({ ok: true, channels: [channel(1)], response_metadata: { next_cursor: 'next' } }))
      .mockResolvedValueOnce(reply({ ok: false, error: 'missing_scope' }));

    await expect(directory.listChannels()).resolves.toEqual({ ok: false, code: 'unsupported' });
    expect(log.warn).toHaveBeenLastCalledWith('slack channel list failed', { code: 'unsupported' });
  });

  it('reports a missing token without calling Slack', async () => {
    configureSlackClient('');

    await expect(directory.listChannels()).resolves.toEqual({ ok: false, code: 'not-configured' });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('mapSlackListError', () => {
  const platform = (error: string) => new WebAPIPlatformError({ ok: false, error });

  it.each([
    ['unsupported', platform('missing_scope')],
    ['not-configured', platform('invalid_auth')],
    ['rate-limited', new WebAPIRateLimitedError(1)],
    ['transient', platform('internal_error')],
    ['transient', new WebAPIHTTPError(500, 'Error', {})],
    ['transient', new WebAPIRequestError(new Error('timeout'))],
    ['rejected', platform('invalid_cursor')],
    ['rejected', platform('channel_not_found')],
  ])('maps to %s (%s)', (code, error) => {
    expect(mapSlackListError(error)).toBe(code);
  });
});
