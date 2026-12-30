import {
  createImportTrialCollector,
  IMPORT_LIMITS,
  type ImportLimits,
  type ImportObservationEvent,
  NumberLiteral,
  type SourceRuntime,
} from '@crowi/import-contract';

import { apiFixtures, type Call, fakeNotion, rt, TOKEN, uuid, WORKSPACE, type World } from './api-fixtures';
import { NotionClient, parseSelection } from './client';
import { observation } from './observations';

const { blockObject, list, pageObject } = apiFixtures;

const PAGE = uuid(1);

function clientFor(world: World, options: { token?: string; runtime?: SourceRuntime } = {}) {
  const fake = fakeNotion(world);
  const events: ImportObservationEvent[] = [];
  const client = new NotionClient({
    token: 'token' in options ? options.token : TOKEN,
    signal: new AbortController().signal,
    limits: IMPORT_LIMITS,
    observe: (event) => {
      events.push(event);
      return undefined;
    },
    runtime: options.runtime ?? fake.runtime,
  });
  return { client, events, ...fake };
}

const collect = async <T>(source: AsyncIterable<readonly T[]>): Promise<T[]> => {
  const all: T[] = [];
  for await (const batch of source) all.push(...batch);
  return all;
};

describe('parseSelection', () => {
  const valid = { instance: 'example', dataset: 'guide', roots: [{ kind: 'page', id: PAGE.replace(/-/g, '').toUpperCase() }] };

  test('normalizes root ids and keeps the workspace', () => {
    expect(parseSelection({ ...valid, workspaceId: 'w1' }, IMPORT_LIMITS)).toEqual({ ...valid, roots: [{ kind: 'page', id: PAGE }], workspaceId: 'w1' });
  });

  test.each([
    ['not an object', []],
    ['an unknown key', { ...valid, extra: 1 }],
    ['no roots', { ...valid, roots: [] }],
    ['a name with outer space', { ...valid, instance: ' example' }],
    ['a control character', { ...valid, dataset: 'a\u0001' }],
    ['an unknown root kind', { ...valid, roots: [{ kind: 'block', id: PAGE }] }],
    ['an unknown root key', { ...valid, roots: [{ kind: 'page', id: PAGE, title: 'x' }] }],
    ['a bad id', { ...valid, roots: [{ kind: 'page', id: 'nope' }] }],
    [
      'the same root twice',
      {
        ...valid,
        roots: [
          { kind: 'page', id: PAGE },
          { kind: 'page', id: PAGE.replace(/-/g, '') },
        ],
      },
    ],
  ])('refuses %s', (_name, value) => {
    expect(() => parseSelection(value as never, IMPORT_LIMITS)).toThrow(expect.objectContaining({ code: 'import.source.invalid_selection' }));
  });

  test('is bounded by the selection limits', () => {
    expect(() => parseSelection(valid, { ...IMPORT_LIMITS, jsonNodes: 3 } as unknown as ImportLimits)).toThrow(
      expect.objectContaining({ code: 'import.bound.exceeded' }),
    );
  });
});

describe('authentication', () => {
  test.each([undefined, '', 'ab cd', 'ab\ncd'])('refuses the token %j before any request', (token) => {
    expect(() => clientFor({}, { token })).toThrow(expect.objectContaining({ code: 'import.source.access_denied' }));
  });

  test.each([
    [401, 'import.source.access_denied'],
    [403, 'import.source.access_denied'],
    [404, 'import.source.read_failed'],
  ])('reads a %i from users.me as %s', async (status, code) => {
    const { client } = clientFor({ answer: () => status });
    await expect(client.authenticate()).rejects.toMatchObject({ code, status });
  });

  test('returns the connection and compares the workspace the operator named', async () => {
    const { client, calls } = clientFor({});
    await expect(client.authenticate(uuid(0xc0))).resolves.toEqual({ userId: uuid(0xb0), workspaceId: uuid(0xc0) });
    expect(calls.map((call) => call.path)).toEqual(['/v1/users/me']);
  });

  test.each([
    ['another workspace', { workspace_id: uuid(0xc1) }, 'inconsistent'],
    ['a response without one', {}, 'type'],
  ])('refuses %s and reports it', async (_name, bot, problem) => {
    const { client, events } = clientFor({ me: { object: 'user', id: uuid(0xb0), bot } });
    await expect(client.authenticate(uuid(0xc0))).rejects.toMatchObject({ code: 'import.source.invalid_selection' });
    expect(events).toContainEqual(expect.objectContaining({ type: 'shape', request: 'users.me', field: 'bot.workspace_id', problem }));
  });

  test('a later 403 is not a refused connection', async () => {
    const { client } = clientFor({ answer: () => 403 });
    await expect(client.page(PAGE)).rejects.toMatchObject({ code: 'import.source.read_failed', status: 403 });
  });
});

describe('requests', () => {
  test('uses the documented routes, versions and bodies', async () => {
    const id = uuid(2);
    const { client, calls } = clientFor({
      answer: ({ path }: Call) => {
        if (path === `/v1/pages/${id}/properties/a%3Ab`) return { object: 'property_item', type: 'number', id: 'a%3Ab', number: 1 };
        if (path === '/v1/comments') return list([]);
        if (path.endsWith('/children') || path.endsWith('/query')) return list([]);
        if (path.endsWith('/markdown')) return { object: 'page_markdown', markdown: 'x', truncated: false, unknown_block_ids: [] };
        const [, , kind, object] = path.split('/');
        const name = { users: 'user', pages: 'page', blocks: 'block', databases: 'database', data_sources: 'data_source' }[kind];
        return { object: name, id: object };
      },
    });
    await client.user(id);
    await client.page(id);
    await client.pageMarkdown(id);
    await client.property(id, 'a%3Ab');
    await collect(client.children(id));
    await client.block(id);
    await client.database(id);
    await client.dataSource(id);
    await collect(client.query(id));
    await client.comments(id);

    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      `GET /v1/users/${id}`,
      `GET /v1/pages/${id}`,
      `GET /v1/pages/${id}/markdown`,
      `GET /v1/pages/${id}/properties/a%3Ab`,
      `GET /v1/blocks/${id}/children`,
      `GET /v1/blocks/${id}`,
      `GET /v1/databases/${id}`,
      `GET /v1/data_sources/${id}`,
      `POST /v1/data_sources/${id}/query`,
      'GET /v1/comments',
    ]);
    expect(calls[4].query.get('page_size')).toBe('100');
    expect(calls[8].body).toEqual({ archive_status: 'all', page_size: 100 });
    expect(calls[9].query.toString()).toBe(`block_id=${id}&page_size=1`);
  });

  test('refuses a property id that is more than one path segment', async () => {
    const { client, calls } = clientFor({});
    await expect(client.property(PAGE, '../users')).rejects.toMatchObject({ code: 'import.source.invalid_response' });
    await expect(client.property(PAGE, '..')).rejects.toMatchObject({ code: 'import.source.invalid_response' });
    expect(calls).toHaveLength(0);
  });

  test('keeps the spelling of numbers', async () => {
    const { client } = clientFor({ pages: { [PAGE]: pageObject(PAGE, WORKSPACE, 'a') } });
    const world = clientFor({ answer: () => ({ object: 'page', id: PAGE, value: 1.5 }) });
    await expect(world.client.page(PAGE)).resolves.toMatchObject({ value: new NumberLiteral('1.5') });
    await expect(client.page(PAGE)).resolves.toMatchObject({ object: 'page' });
  });

  test('accepts a response whose node count is above the small JSON bound', async () => {
    const results = Array.from({ length: 100 }, (_, i) => blockObject(uuid(i + 10), 'paragraph', { rich_text: Array.from({ length: 12 }, () => rt('a')[0]) }));
    const { client } = clientFor({ blocks: { [PAGE]: results } });
    await expect(collect(client.children(PAGE))).resolves.toHaveLength(100);
  });

  test('refuses another object than the one asked for', async () => {
    const { client, events } = clientFor({ pages: { [PAGE]: { object: 'page', id: uuid(9) } } });
    await expect(client.page(PAGE)).rejects.toMatchObject({ code: 'import.source.invalid_response' });
    expect(events).toContainEqual(expect.objectContaining({ type: 'shape', request: 'pages.get', field: 'id', problem: 'inconsistent' }));
  });
});

describe('pagination', () => {
  const block = (n: number) => blockObject(uuid(n), 'paragraph', { rich_text: [] });

  test('follows every cursor, whatever the number of results', async () => {
    const answers: Record<string, ReturnType<typeof list>> = {
      '': list([block(1)], { has_more: true, next_cursor: 'a' }),
      a: list([], { has_more: true, next_cursor: 'b' }),
      b: list([block(2)]),
    };
    const { client, calls } = clientFor({ answer: ({ query }) => answers[query.get('start_cursor') ?? ''] });
    await expect(collect(client.children(PAGE))).resolves.toHaveLength(2);
    expect(calls.map((call) => call.query.get('start_cursor'))).toEqual([null, 'a', 'b']);
  });

  test.each([
    ['a repeated cursor', list([], { has_more: true, next_cursor: 'a' }), 'inconsistent'],
    ['more without a cursor', list([], { has_more: true }), 'type'],
  ])('stops on %s', async (_name, response, problem) => {
    const { client, events } = clientFor({ answer: () => response });
    await expect(collect(client.children(PAGE))).rejects.toMatchObject({ code: 'import.source.invalid_response' });
    expect(events).toContainEqual(expect.objectContaining({ type: 'shape', field: 'next_cursor', problem }));
  });

  test.each(['incomplete', 'something_new'])('stops on a query that says it is %s', async (type) => {
    const { client, events } = clientFor({ answer: () => list([], { request_status: { type } }) });
    await expect(collect(client.query(PAGE))).rejects.toMatchObject({ code: 'import.source.result_limit' });
    expect(events).toContainEqual(expect.objectContaining({ field: 'request_status.type', problem: 'enum' }));
  });

  test('stops at the query limit when the response says nothing', async () => {
    let calls = 0;
    const rows = Array.from({ length: 100 }, (_, i) => ({ object: 'page', id: uuid(i + 1) }));
    const { client } = clientFor({ answer: () => list(rows, { has_more: true, next_cursor: `c${calls++}` }) });
    await expect(collect(client.query(PAGE))).rejects.toMatchObject({ code: 'import.source.result_limit' });
    expect(calls).toBe(100);
  });
});

describe('pacing and retries', () => {
  test('spaces starts by 334 ms and retries a 429', async () => {
    let attempts = 0;
    const { client, runtime } = clientFor({ answer: () => (++attempts === 1 ? 429 : { object: 'page', id: PAGE }) });
    const now = runtime.now as () => number;
    await client.page(PAGE);
    expect(attempts).toBe(2);
    const afterRetry = now();
    await client.page(PAGE);
    expect(now() - afterRetry).toBe(334);
  });
});

test('the declared words are accepted by the diagnostic collector', () => {
  const collector = createImportTrialCollector();
  collector.allowDeclarations();
  collector.declare(observation);
  const { observe } = collector.channel();
  for (const field of observation.fields ?? []) observe({ type: 'shape', request: 'pages.get', field, expected: 'string', problem: 'type', value: 1 });
  for (const kind of observation.kinds?.block ?? []) observe({ type: 'convert', category: 'block', kind, result: 'converted' });
  const { shapes, conversions } = collector.snapshot();
  expect(shapes.filter((shape) => shape.field === 'other')).toEqual([]);
  expect(conversions.filter((entry) => entry.kind === 'other')).toEqual([]);
});
