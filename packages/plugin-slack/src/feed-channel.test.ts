import { WebAPIHTTPError, WebAPIPlatformError, WebAPIRateLimitedError, WebAPIRequestError } from '@slack/web-api';
import { createSlackFeedChannelDirectory, mapSlackListError } from './feed-channel';
import {
  configureSlackClient,
  SLACK_CHANNEL_LIST_MAX_CHANNELS,
  SLACK_CHANNEL_LIST_MAX_PAGES,
  SLACK_CHANNEL_PAGE_SIZE,
  SLACK_PRIVATE_CHANNEL_LIST_MAX_CHANNELS,
} from './slack-client';

const log = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
const directory = createSlackFeedChannelDirectory({ log });

const reply = (body: object, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
/** The private side of a list asked for without a confirmed address: none, and no calls. */
const PUBLIC_ONLY = { privateChannels: 'no-email' as const };
const listPublic = () => directory.listChannels({ viewerEmail: null });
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

    await expect(listPublic()).resolves.toEqual({
      ok: true,
      channels: [
        { id: 'C0', name: 'channel-0', isMember: true, isPrivate: false },
        { id: 'C1', name: 'channel-1', isMember: false, isPrivate: false },
      ],
      truncated: false,
      ...PUBLIC_ONLY,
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

    const result = await listPublic();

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

    const result = await listPublic();

    expect(result.ok && [result.channels.length, result.truncated]).toEqual([SLACK_CHANNEL_LIST_MAX_PAGES, truncated]);
    expect(fetchMock).toHaveBeenCalledTimes(SLACK_CHANNEL_LIST_MAX_PAGES);
  });

  it('returns the pages read so far when a later page is rate limited', async () => {
    fetchMock
      .mockResolvedValueOnce(reply({ ok: true, channels: [channel(1)], response_metadata: { next_cursor: 'next' } }))
      .mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '30' } }));

    await expect(listPublic()).resolves.toEqual({
      ok: true,
      channels: [{ id: 'C1', name: 'channel-1', isMember: false, isPrivate: false }],
      truncated: true,
      ...PUBLIC_ONLY,
    });
  });

  it('reports a rate limit on the first page as a failure', async () => {
    fetchMock.mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '30' } }));

    await expect(listPublic()).resolves.toEqual({ ok: false, code: 'rate-limited' });
  });

  it('returns no partial list when a later page fails', async () => {
    fetchMock
      .mockResolvedValueOnce(reply({ ok: true, channels: [channel(1)], response_metadata: { next_cursor: 'next' } }))
      .mockResolvedValueOnce(reply({ ok: false, error: 'missing_scope' }));

    await expect(listPublic()).resolves.toEqual({ ok: false, code: 'unsupported' });
    expect(log.warn).toHaveBeenLastCalledWith('slack channel list failed', { code: 'unsupported' });
  });

  it('reports a missing token without calling Slack', async () => {
    configureSlackClient('');

    await expect(listPublic()).resolves.toEqual({ ok: false, code: 'not-configured' });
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

/** Answers each Web API method from `handlers`, recording what was asked. */
function fakeSlack(handlers: Record<string, (params: Record<string, string>) => Response | Promise<Response>>) {
  const calls: { method: string; params: Record<string, string> }[] = [];
  globalThis.fetch = jest.fn(async (url: unknown, init?: RequestInit) => {
    const method = String(url).replace('https://slack.com/api/', '');
    const params = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')));
    calls.push({ method, params });
    const handler = handlers[method];
    if (!handler) throw new Error(`unexpected call ${method}`);
    return handler(params);
  }) as typeof fetch;
  // The SDK takes `fetch` when the client is built.
  configureSlackClient('xoxb-test-token');
  return calls;
}

const EMAIL = 'owner@example.test';
const platformError = (error: string) => () => reply({ ok: false, error });
const rateLimited = () => new Response('', { status: 429, headers: { 'retry-after': '30' } });
const priv = (n: number, extra: object = {}) => ({ id: `G${n}`, name: `private-${n}`, is_private: true, ...extra });
const publicList = () => reply({ ok: true, channels: [channel(2)], response_metadata: { next_cursor: '' } });
const baseHandlers = {
  'conversations.list': publicList,
  'users.lookupByEmail': () => reply({ ok: true, user: { id: 'U1' } }),
  'auth.test': () => reply({ ok: true, user_id: 'UBOT' }),
  'users.conversations': () => reply({ ok: true, channels: [priv(1)], response_metadata: { next_cursor: '' } }),
};

describe('private channels', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    log.warn.mockClear();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    configureSlackClient('');
  });

  const list = () => directory.listChannels({ viewerEmail: EMAIL });
  const publicOnly = [{ id: 'C2', name: 'channel-2', isMember: true, isPrivate: false }];

  it('lists public then the viewer private channels, dropping DMs', async () => {
    const calls = fakeSlack({
      ...baseHandlers,
      'users.conversations': () => reply({ ok: true, channels: [priv(1), priv(2, { is_mpim: true }), priv(3, { is_im: true }), priv(4, { name: '#hashed' })] }),
    });

    await expect(list()).resolves.toEqual({
      ok: true,
      channels: [
        ...publicOnly,
        { id: 'G1', name: 'private-1', isMember: true, isPrivate: true },
        { id: 'G4', name: 'hashed', isMember: true, isPrivate: true },
      ],
      truncated: false,
      privateChannels: 'included',
    });
    expect(calls.find(({ method }) => method === 'users.conversations')?.params).toMatchObject({
      user: 'U1',
      types: 'private_channel',
      exclude_archived: 'true',
    });
  });

  it('reads the app user id once per token', async () => {
    const calls = fakeSlack(baseHandlers);
    await list();
    await list();
    expect(calls.filter(({ method }) => method === 'auth.test')).toHaveLength(1);
  });

  it.each<[string, object, string]>([
    ['nobody has the address', { 'users.lookupByEmail': platformError('users_not_found') }, 'no-slack-user'],
    ['the address is the app itself', { 'users.lookupByEmail': () => reply({ ok: true, user: { id: 'UBOT' } }) }, 'no-slack-user'],
    ['the lookup lacks a scope', { 'users.lookupByEmail': platformError('missing_scope') }, 'app-update-needed'],
    ['the list lacks a scope', { 'users.conversations': platformError('missing_scope') }, 'app-update-needed'],
    ['the list is rate limited', { 'users.conversations': rateLimited }, 'unavailable'],
    ['the lookup fails to connect', { 'users.lookupByEmail': () => Promise.reject(new TypeError('fetch failed')) }, 'unavailable'],
  ])('keeps the public list when %s', async (_name, handlers, privateChannels) => {
    fakeSlack({ ...baseHandlers, ...(handlers as typeof baseHandlers) });

    await expect(list()).resolves.toEqual({ ok: true, channels: publicOnly, truncated: false, privateChannels });
  });

  it('follows the cursor over short pages', async () => {
    let page = 0;
    fakeSlack({
      ...baseHandlers,
      'users.conversations': () => reply({ ok: true, channels: [priv(page)], response_metadata: { next_cursor: ++page < 3 ? String(page) : '' } }),
    });

    const result = await list();
    expect(result.ok && [result.channels.length, result.truncated]).toEqual([4, false]);
  });

  it.each([
    ['the page limit', () => reply({ ok: true, channels: [priv(1)], response_metadata: { next_cursor: 'more' } })],
    ['the channel limit', () => reply({ ok: true, channels: Array.from({ length: SLACK_PRIVATE_CHANNEL_LIST_MAX_CHANNELS + 1 }, (_, i) => priv(i)) })],
  ])('marks the list truncated at %s', async (_name, conversations) => {
    fakeSlack({ ...baseHandlers, 'users.conversations': conversations });

    const result = await list();
    expect(result.ok && [result.truncated, result.privateChannels]).toEqual([true, 'included']);
    expect(result.ok && result.channels.length).toBeLessThanOrEqual(1 + SLACK_PRIVATE_CHANNEL_LIST_MAX_CHANNELS);
  });

  it('returns the pages read so far when a later one is rate limited', async () => {
    let page = 0;
    fakeSlack({
      ...baseHandlers,
      'users.conversations': () => (page++ === 0 ? reply({ ok: true, channels: [priv(1)], response_metadata: { next_cursor: 'next' } }) : rateLimited()),
    });

    const result = await list();
    expect(result.ok && [result.channels.length, result.truncated, result.privateChannels]).toEqual([2, true, 'included']);
  });

  describe('resolveChannel', () => {
    const resolve = (id: string, viewerEmail: string | null = EMAIL) => directory.resolveChannel({ id, viewerEmail });
    const info = (channelInfo: object) => () => reply({ ok: true, channel: channelInfo });
    const privateInfo = info({ name: 'private-1', is_private: true });

    it('takes a public channel as it is, dropping the leading #', async () => {
      const calls = fakeSlack({ 'conversations.info': info({ name: '#general', is_member: true }) });

      await expect(resolve('C0000001', null)).resolves.toEqual({
        ok: true,
        channel: { id: 'C0000001', name: 'general', isMember: true, isPrivate: false },
      });
      expect(calls).toHaveLength(1);
    });

    it('takes a private channel only when the viewer shares it with the app', async () => {
      fakeSlack({ ...baseHandlers, 'conversations.info': privateInfo });

      await expect(resolve('G1')).resolves.toEqual({ ok: true, channel: { id: 'G1', name: 'private-1', isMember: true, isPrivate: true } });
      await expect(resolve('G999999')).resolves.toEqual({ ok: false, code: 'not-selectable' });
      await expect(resolve('G1', null)).resolves.toEqual({ ok: false, code: 'not-selectable' });
    });

    it.each([
      ['channel_not_found', platformError('channel_not_found')],
      ['not_in_channel', platformError('not_in_channel')],
      ['missing_scope', platformError('missing_scope')],
      ['an unlisted error', platformError('something_new')],
      ['an archived channel', info({ name: 'old', is_archived: true })],
      ['a direct message', info({ name: 'dm', is_im: true })],
      ['a group direct message', info({ name: 'mpdm', is_mpim: true })],
      ['a channel without a name', info({})],
    ])('refuses %s as not selectable', async (_name, handler) => {
      fakeSlack({ ...baseHandlers, 'conversations.info': handler });

      await expect(resolve('G1')).resolves.toEqual({ ok: false, code: 'not-selectable' });
    });

    it.each([
      ['users.lookupByEmail', 'missing_scope'],
      ['users.conversations', 'something_new'],
    ])('refuses a private channel as not selectable when %s reports %s', async (method, error) => {
      fakeSlack({ ...baseHandlers, 'conversations.info': privateInfo, [method]: platformError(error) });

      await expect(resolve('G1')).resolves.toEqual({ ok: false, code: 'not-selectable' });
    });

    it.each([
      ['rate-limited', rateLimited],
      ['transient', platformError('internal_error')],
      ['not-configured', platformError('invalid_auth')],
    ])('reports %s from conversations.info and from the viewer side', async (code, handler) => {
      fakeSlack({ ...baseHandlers, 'conversations.info': handler });
      await expect(resolve('G1')).resolves.toEqual({ ok: false, code });
      fakeSlack({ ...baseHandlers, 'conversations.info': privateInfo, 'users.lookupByEmail': handler });
      await expect(resolve('G1')).resolves.toEqual({ ok: false, code });
    });

    it('reports why a list was cut off instead of refusing a channel it does not reach', async () => {
      let page = 0;
      fakeSlack({
        ...baseHandlers,
        'conversations.info': privateInfo,
        'users.conversations': () => (page++ === 0 ? reply({ ok: true, channels: [priv(5)], response_metadata: { next_cursor: 'next' } }) : rateLimited()),
      });
      await expect(resolve('G1')).resolves.toEqual({ ok: false, code: 'rate-limited' });

      fakeSlack({
        ...baseHandlers,
        'conversations.info': privateInfo,
        'users.conversations': () => reply({ ok: true, channels: [priv(5)], response_metadata: { next_cursor: 'more' } }),
      });
      await expect(resolve('G1')).resolves.toEqual({ ok: false, code: 'unsupported' });
    });
  });

  describe('inspectChannel', () => {
    it('reports the current visibility and name of an archived channel too', async () => {
      fakeSlack({ 'conversations.info': () => reply({ ok: true, channel: { name: '#old', is_private: false, is_archived: true, is_member: false } }) });

      await expect(directory.inspectChannel({ id: 'C0000001' })).resolves.toEqual({
        ok: true,
        channel: { id: 'C0000001', name: 'old', isMember: false, isPrivate: false },
      });
    });

    it('reports a failure', async () => {
      fakeSlack({ 'conversations.info': platformError('channel_not_found') });

      await expect(directory.inspectChannel({ id: 'C0000001' })).resolves.toEqual({ ok: false, code: 'rejected' });
    });
  });

  it('logs neither the address nor a channel name on a failure', async () => {
    fakeSlack({ ...baseHandlers, 'users.lookupByEmail': platformError('invalid_auth') });
    await list();
    fakeSlack({ 'conversations.info': platformError('channel_not_found') });
    await directory.resolveChannel({ id: 'G1', viewerEmail: EMAIL });
    await directory.inspectChannel({ id: 'G1' });

    const logged = JSON.stringify(log.warn.mock.calls);
    expect(log.warn).toHaveBeenCalled();
    expect(logged).not.toContain(EMAIL);
    expect(logged).not.toContain('private-');
  });
});
