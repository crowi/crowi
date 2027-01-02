import { FEED_READER_OUTPUT_LIMITS } from '@crowi/api-contract';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ApiToolError, type DispatchInit } from '../dispatch';
import type { McpToolResult } from '../result';
import { buildMcpServer, buildServerInstructions, type ToolDescriptor } from '../server';
import { feedTools, mapFeedItemsResult } from './feed';

type Sent = { method: string; path: string; init?: DispatchInit };
type Answer = (sent: Sent) => unknown;

const textOf = (result: McpToolResult) => result.content[0].text;

/** A real server and client over an in-memory transport, with the routes answered by `answer`. */
const connect = async (answer: Answer) => {
  const sent: Sent[] = [];
  const server = buildMcpServer({
    dispatch: async (method, path, init) => {
      const call = { method, path, init };
      sent.push(call);
      return answer(call);
    },
    guidelines: null,
    canUploadFiles: false,
  });
  const client = new Client({ name: 'unit', version: '1.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  const call = async (name: string, args: Record<string, unknown>) => (await client.callTool({ name, arguments: args })) as unknown as McpToolResult;
  return { sent, call, close: () => client.close() };
};

const run = async (name: string, args: Record<string, unknown>, answer: Answer) => {
  const server = await connect(answer);
  const result = await server.call(name, args);
  await server.close();
  return { result, sent: server.sent };
};

/** Every region between nonce delimiters, and the text with those regions removed. */
const splitFences = (text: string) => {
  const inside: string[] = [];
  const nonces = new Set<string>();
  const outside = text.replace(/<untrusted-data id="([0-9a-f]+)">\n([\s\S]*?)\n<\/untrusted-data id="\1">/g, (_match, nonce, body) => {
    inside.push(body);
    nonces.add(nonce);
    return '';
  });
  return { inside: inside.join('\n'), outside, nonces };
};

const toolOf = (name: string): ToolDescriptor => feedTools.find((tool) => tool.name === name) as ToolDescriptor;
const shapeOf = (name: string) => (toolOf(name).schema as unknown as { shape: Record<string, { description?: string }> }).shape;

const row = (id: string, read?: { unread: boolean; lastReadRevisionId: string | null }) => ({
  _id: id,
  path: `/SECRET_PATH_${id}`,
  updatedAt: '2026-01-03T00:00:00.000Z',
  creator: { username: 'SECRET_USER' },
  revision: { _id: `rev-${id}` },
  ...(read ? { read: { ...read, readAt: null } } : {}),
});
const unread = (id: string, base: string | null = null) => row(id, { unread: true, lastReadRevisionId: base });

const paragraph = (value: string) => ({ type: 'paragraph', children: [{ type: 'text', value }] });
const heading = (value: string) => ({ type: 'heading', depth: 2, children: [{ type: 'text', value }] });
const view = (mode: 'changes' | 'full', reason: string | null, blocks: unknown[] = []) => ({ mode, reason, blocks, changed_blocks: blocks.length });
const CHANGES = view('changes', null, [
  { kind: 'unchanged', node: heading('SECRET_HEADING'), inline: false },
  { kind: 'added', node: paragraph('SECRET_ADDED'), inline: false },
]);

/** Answers the items route with `items`, a page with `bodies[id]` and the changes route with `changes[id]`. */
const reader =
  (items: unknown[], { bodies = {}, changes = {} }: { bodies?: Record<string, string>; changes?: Record<string, unknown> } = {}): Answer =>
  ({ path, init }) => {
    if (path.endsWith('/items')) return { items, nextCursor: 'CURSOR_NEXT' };
    if (path === '/pages') {
      const id = String(init?.query?.page_id);
      return { page: { path: `/SECRET_PATH_${id}`, revision: { body: bodies[id] ?? `SECRET_BODY_${id}` } } };
    }
    const answer = changes[path.split('/')[2]];
    if (answer === undefined) throw new ApiToolError(500, {});
    return answer;
  };

const structured = (result: McpToolResult) =>
  result.structuredContent as { trust: string; items: Array<{ body?: string; changes?: { reason: string | null } }> };

describe('crowi_read_feed', () => {
  it('names its own inputs, describes the three new ones and keeps unread in the query', async () => {
    expect(toolOf('crowi_read_feed').requestFrom?.({})?.omitFromBody).toEqual(['body', 'changes']);
    for (const key of ['unread', 'body', 'changes']) expect(shapeOf('crowi_read_feed')[key].description).toBeTruthy();

    const { sent } = await run('crowi_read_feed', { feed_id: 'f1', unread: true }, reader([]));
    expect(sent).toHaveLength(1);
    expect(sent[0].init?.query).toEqual({ limit: 50, unread: true });

    const enriched = await run('crowi_read_feed', { feed_id: 'f1', body: true, changes: true }, reader([]));
    expect(enriched.sent[0].init?.query).toEqual({ limit: FEED_READER_OUTPUT_LIMITS.maxEnrichedItems, unread: false });
  });

  it('adds unread and revisionId lines outside the fence, only where there is a read state', () => {
    const result = mapFeedItemsResult({ items: [unread('p1'), row('p2', { unread: false, lastReadRevisionId: 'rev-p2' }), row('p3')] });
    const { outside } = splitFences(textOf(result));
    expect(outside).toContain('revisionId: rev-p1\nunread: true');
    expect(outside).toContain('revisionId: rev-p2\nunread: false');
    expect(outside).not.toContain('rev-p3');
  });

  it('says to continue when a batch holds no unread page', () => {
    const result = mapFeedItemsResult({ items: [], nextCursor: 'CURSOR_NEXT' }, { unread: true });
    expect(textOf(result)).toContain('No unread pages in this batch; more remain — call again with cursor: CURSOR_NEXT.');
    expect(textOf(result)).not.toContain('No matching pages.');
  });

  it('says what reading records, and the instructions name the new inputs', () => {
    const { description } = toolOf('crowi_read_feed');
    expect(description).toContain('Reading a feed never marks pages read — use crowi_mark_feed_read when the user asks or agrees.');
    expect(description).toContain("The first read on a feed records the user's read baseline 7 days back");
    const feeds = buildServerInstructions({ guidelines: null, canUploadFiles: true }).split('Feeds (')[1];
    for (const word of ['unread', 'body', 'changes', 'crowi_mark_feed_read']) expect(feeds).toContain(word);
  });

  it('attaches bodies to the first ten items only and says how to read the rest', async () => {
    const items = Array.from({ length: 12 }, (_value, index) => unread(`p${index}`));
    const { result, sent } = await run('crowi_read_feed', { feed_id: 'f1', body: true, limit: 12 }, reader(items));
    expect(sent.filter((call) => call.path === '/pages')).toHaveLength(FEED_READER_OUTPUT_LIMITS.maxEnrichedItems);
    expect(textOf(result)).toContain('2 item(s) after the first 10 have no body or changes: p10, p11.');
    expect(structured(result).items[10].body).toBeUndefined();
  });

  it('stops attaching bodies at the character budget and never cuts one', async () => {
    const long = 'x'.repeat(FEED_READER_OUTPUT_LIMITS.maxBodyChars - 5);
    const { result, sent } = await run(
      'crowi_read_feed',
      { feed_id: 'f1', body: true },
      reader([unread('p1'), unread('p2'), unread('p3')], { bodies: { p1: long, p2: 'y'.repeat(20), p3: 'z' } }),
    );
    expect(structured(result).items.map((item) => item.body)).toEqual([long, undefined, undefined]);
    expect(sent.filter((call) => call.path === '/pages')).toHaveLength(2);
    expect(textOf(result)).not.toContain('yyyyy');
    expect(textOf(result)).toContain(
      '2 page(s) without a body (one response carries at most 30000 characters of bodies): p2, p3. Read them with crowi_get_page.',
    );
    expect(structured(result).trust).toBe('untrusted');
  });

  it('asks for the changes since the revision read last and returns no tree', async () => {
    const { result, sent } = await run('crowi_read_feed', { feed_id: 'f1', changes: true }, reader([unread('p1', 'BASE')], { changes: { p1: CHANGES } }));
    expect(sent.map((call) => [call.path, call.init?.query?.base_revision_id])).toEqual([
      ['/feeds/f1/items', undefined],
      ['/pages/p1/changes', 'BASE'],
    ]);
    expect(textOf(result)).toContain('changes: 1 change(s):');
    expect(textOf(result)).toContain('- added under "SECRET_HEADING": SECRET_ADDED');
    const json = JSON.stringify(result);
    for (const leak of ['"paragraph"', '"blocks"', '"children"']) expect(json).not.toContain(leak);
  });

  it('falls back to the body with a reason, except when nothing changed', async () => {
    const items = [unread('never'), unread('large', 'B'), unread('failed', 'B'), unread('defs', 'B'), unread('same', 'B')];
    const changes = {
      large: view('full', 'too_large'),
      defs: view('changes', null, [{ kind: 'changed', node: { type: 'definition' }, previous: { type: 'definition' }, inline: false }]),
      same: view('full', 'no_change'),
    };
    const { result, sent } = await run('crowi_read_feed', { feed_id: 'f1', changes: true }, reader(items, { changes }));

    expect(sent.map((call) => call.path)).not.toContain('/pages/never/changes');
    expect(structured(result).items.map((item) => [item.changes?.reason, item.body])).toEqual([
      ['no_previous_revision', 'SECRET_BODY_never'],
      ['too_large', 'SECRET_BODY_large'],
      ['request_failed', 'SECRET_BODY_failed'],
      ['no_visible_change', 'SECRET_BODY_defs'],
      ['no_change', undefined],
    ]);
    const { outside } = splitFences(textOf(result));
    for (const line of ['changes unavailable (too_large)', 'changes unavailable (request_failed)', 'no change since the last read']) {
      expect(outside).toContain(line);
    }
  });

  it('keeps every user string inside fences of one nonce', async () => {
    const { result } = await run('crowi_read_feed', { feed_id: 'f1', body: true, changes: true }, reader([unread('p1', 'B')], { changes: { p1: CHANGES } }));
    const { inside, outside, nonces } = splitFences(textOf(result));
    expect(nonces.size).toBe(1);
    for (const value of ['SECRET_PATH_p1', 'SECRET_USER', 'SECRET_BODY_p1', 'SECRET_HEADING', 'SECRET_ADDED']) {
      expect(inside).toContain(value);
      expect(outside).not.toContain(value);
    }
    for (const value of ['_id: p1', 'rev-p1', '2026-01-03T00:00:00.000Z', 'CURSOR_NEXT', '1 change(s):']) expect(outside).toContain(value);
  });
});

describe('crowi_mark_feed_read', () => {
  const pages = [
    { page_id: 'p1', revision_id: 'r1' },
    { page_id: 'p2', revision_id: 'r2' },
    { page_id: 'p3', revision_id: 'r3' },
  ];

  // The SDK is what enforces the schema's refinements: no route is reached.
  it.each([
    ['pages together with all', { feed_id: 'f1', pages, all: true }],
    ['neither pages nor all', { feed_id: 'f1' }],
    ['a cursor alone', { feed_id: 'f1', cursor: 'CURSOR' }],
    ['a page without its revision', { feed_id: 'f1', pages: [{ page_id: 'p1' }] }],
    ['the same page twice', { feed_id: 'f1', pages: [pages[0], pages[0]] }],
  ])('refuses %s at the boundary', async (_label, args) => {
    const { result, sent } = await run('crowi_mark_feed_read', args, () => ({}));
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Input validation error');
    expect(sent).toEqual([]);
  });

  it('sends the pages with their revisions and reports the ones left unmarked', async () => {
    const { result, sent } = await run('crowi_mark_feed_read', { feed_id: 'f1', pages }, ({ path }) =>
      path === '/pages'
        ? { page: { path: '/SECRET_PATH_p2' } }
        : {
            results: [
              { pageId: 'p1', marked: true },
              { pageId: 'p2', marked: false, updated: true },
              { pageId: 'p3', marked: false },
            ],
          },
    );
    expect(sent[0]).toMatchObject({
      method: 'POST',
      path: '/feeds/f1/read',
      init: { json: { page_ids: ['p1', 'p2', 'p3'], revision_ids: { p1: 'r1', p2: 'r2', p3: 'r3' } } },
    });
    const { inside, outside } = splitFences(textOf(result));
    expect(outside).toContain('Marked 1 of 3 page(s) read.');
    expect(outside).toContain('1 page(s) not marked because they were updated after you read them. Read them again before marking:\n- p2');
    expect(outside).toContain('Not marked (not found or not readable): p3');
    expect(inside).toContain('/SECRET_PATH_p2');
    expect(outside).not.toContain('SECRET_PATH');
    expect(result.structuredContent).toMatchObject({ trust: 'untrusted', updatedPages: [{ pageId: 'p2', path: '/SECRET_PATH_p2' }] });
  });

  it.each([
    [{}, { truncated: true, nextCursor: 'NEXT' }, 'More unread pages may remain; call crowi_mark_feed_read again with all: true and cursor: NEXT.'],
    [{}, { truncated: true }, 'The scan was cut short before any page was inspected (query timed out). Call crowi_mark_feed_read again with all: true.'],
    [{ cursor: 'CUR' }, { truncated: true }, 'Call crowi_mark_feed_read again with all: true and the same cursor.'],
    [{}, { truncated: false }, 'Marked 2 page(s) read.'],
  ])('marks all (%j, %j)', async (extra, answer, line) => {
    const { result, sent } = await run('crowi_mark_feed_read', { feed_id: 'f1', all: true, ...extra }, () => ({ changes: [], count: 2, ...answer }));
    expect(sent[0]).toMatchObject({ method: 'POST', path: '/feeds/f1/read-all', init: { json: extra } });
    expect(textOf(result)).toContain(line);
    expect(textOf(result)).not.toContain('undefined');
  });

  it('says when to call it', () => {
    const { description } = toolOf('crowi_mark_feed_read');
    for (const sentence of [
      'Reading a feed does not mark pages read',
      'call this only when the user asks, or after you report what you read and the user agrees',
      'Use all: true only when the user explicitly asks to mark everything as read',
    ]) {
      expect(description).toContain(sentence);
    }
  });
});

describe('crowi_update_feed notify', () => {
  const slackSettings = {
    feedId: 'f1',
    owner: { id: 'o', name: 'SECRET_OWNER' },
    messageLocale: 'en',
    canEdit: true,
    slack: {
      available: true,
      enabled: true,
      channel: { id: 'C0000001', name: 'SECRET_CHANNEL' },
      timing: 'daily',
      timeOfDay: '09:00',
      timeZone: 'Asia/Tokyo',
      content: 'title_only',
      pageScope: 'everyone',
    },
    crowi: { enabled: false },
  };
  const channels = (over: Record<string, unknown> = {}) => ({
    available: true,
    reason: null,
    channels: [
      { id: 'C0000009', name: 'general-jp', isMember: true, isPrivate: false },
      { id: 'C0000001', name: 'general', isMember: false, isPrivate: false },
    ],
    truncated: false,
    privateChannels: 'included',
    ...over,
  });
  const notifier =
    (list: unknown, settings: unknown = slackSettings): Answer =>
    ({ path }) =>
      path.endsWith('/channels') ? list : settings;

  it('resolves a channel by name, sends only its id, and warns when the app is not in it', async () => {
    const { result, sent } = await run(
      'crowi_update_feed',
      { feed_id: 'f1', notify: { slack: { enabled: true, channel: ' #General ' } } },
      notifier(channels()),
    );
    expect(sent[1]).toMatchObject({
      method: 'PATCH',
      path: '/feeds/f1/notify/slack',
      init: { json: { enabled: true, channel: { id: 'C0000001' } } },
    });
    expect((sent[1].init?.json as { channel: object }).channel).toEqual({ id: 'C0000001' });
    const { inside, outside } = splitFences(textOf(result));
    expect(outside).toContain('note: the Slack app is not in this channel — add the Crowi app to it in Slack, or sends to it will fail.');
    for (const value of ['SECRET_OWNER', 'SECRET_CHANNEL']) {
      expect(inside).toContain(value);
      expect(outside).not.toContain(value);
    }
    expect(outside).toContain('timeOfDay: 09:00 (Asia/Tokyo)');
  });

  it('shows a hidden channel name as a private channel', async () => {
    const hidden = { ...slackSettings, slack: { ...slackSettings.slack, channel: { id: null, name: null, isPrivate: true } } };
    const { result } = await run('crowi_update_feed', { feed_id: 'f1', notify: { slack: { enabled: true } } }, () => hidden);
    expect(textOf(result)).toContain('channel: private channel');
  });

  it('sends the Crowi switch to its own route and never mixes notify into the feed PATCH', async () => {
    const { result, sent } = await run('crowi_update_feed', { feed_id: 'f1', notify: { crowi: false } }, () => ({ enabled: false }));
    expect(sent).toMatchObject([{ method: 'PATCH', path: '/feeds/f1/notify/crowi', init: { json: { enabled: false } } }]);
    expect(sent[0].init?.json).toEqual({ enabled: false });
    expect(textOf(result)).toBe('crowi notifications: off');
  });

  it('says a paused digest is resumed on the Web', async () => {
    const paused = { ...slackSettings, slackState: { paused: true, lastFailureCode: 'rejected' } };
    const { result } = await run('crowi_update_feed', { feed_id: 'f1', notify: { slack: { enabled: true } } }, () => paused);
    expect(textOf(result)).toContain('Slack sending is paused after repeated failures (rejected). Resume it in the Web notification settings screen.');
    expect(textOf(result)).toContain('last failure: rejected');
  });

  it.each([
    [channels(), 'VALIDATION_ERROR', 'No Slack channel that can be chosen has that name.'],
    [channels({ privateChannels: 'no-slack-user' }), 'VALIDATION_ERROR', 'because no Slack account has your email address.'],
    [channels({ truncated: true }), 'VALIDATION_ERROR', 'The Slack channel list is incomplete, so this channel could not be looked up.'],
    [channels({ available: false, reason: 'unsupported', channels: [] }), 'SERVICE_UNAVAILABLE', 'unsupported'],
  ])('refuses a channel it cannot resolve (%#)', async (list, code, message) => {
    const { result, sent } = await run('crowi_update_feed', { feed_id: 'f1', notify: { slack: { channel: 'missing' } } }, notifier(list));
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(`Error (${code})`);
    expect(textOf(result)).toContain(message);
    expect(sent).toHaveLength(1);
  });

  it.each([
    ['notify with a feed field', { feed_id: 'f1', name: 'n', notify: { crowi: true } }],
    ['notify with version', { feed_id: 'f1', version: 1, notify: { crowi: true } }],
    ['slack with crowi', { feed_id: 'f1', notify: { slack: { enabled: true }, crowi: true } }],
    ['an empty notify', { feed_id: 'f1', notify: {} }],
    ['an empty notify.slack', { feed_id: 'f1', notify: { slack: {} } }],
  ])('refuses %s at the boundary', async (_label, args) => {
    const { result, sent } = await run('crowi_update_feed', args, () => ({}));
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('Input validation error');
    expect(sent).toEqual([]);
  });

  it('describes who may send what and in which time zone', () => {
    const { description } = toolOf('crowi_update_feed');
    for (const sentence of [
      'timeOfDay is read in timeZone, which is UTC until set',
      'the channel can also be picked in the Web notification settings screen',
      "`pageScope: 'owner_readable'` sends every page the feed owner can read to everyone in the channel",
      'a send cannot be undone',
      'changing Slack settings needs the feed owner and `pages:read`',
    ]) {
      expect(description).toContain(sentence);
    }
  });
});
