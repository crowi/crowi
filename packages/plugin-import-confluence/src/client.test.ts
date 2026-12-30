import { createImportTrialCollector, IMPORT_LIMITS, ImportSourceFailureError, SourceHttpError } from '@crowi/import-contract';

import { RetainedBudget } from './budget';
import { asSourceFailure, ConfluenceClient, parseSelection, parseSite } from './client';
import { CONFLUENCE_OBSERVATION } from './observation';
import { basicOf, CLOUD, EMAIL, fakeCloud, jsonResponse, type Override, statusResponse, TOKEN } from './test-fixtures';

const selection = { instance: 'i', dataset: 'd', email: EMAIL, roots: [{ kind: 'space', id: '10' }] };

function setup(override?: Override) {
  const cloud = fakeCloud(undefined, override);
  const trial = createImportTrialCollector();
  trial.allowDeclarations();
  trial.declare(CONFLUENCE_OBSERVATION);
  const client = new ConfluenceClient({
    site: CLOUD,
    email: EMAIL,
    token: TOKEN,
    signal: new AbortController().signal,
    limits: IMPORT_LIMITS,
    observe: trial.channel().observe,
    runtime: cloud.runtime,
  });
  return { cloud, client, trial };
}

async function collect<T>(items: AsyncGenerator<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of items) out.push(item);
  return out;
}

const scope = () => new RetainedBudget(IMPORT_LIMITS.indexBudgetBytes).openScope();
const pages = (client: ConfluenceClient) => collect(client.listSpacePages('10', scope()));
const page = (id: string) => ({ id, status: 'current', title: `T ${id}`, spaceId: '10', version: { number: 1 } });

const PATH = '/wiki/api/v2/spaces/10/pages';
const next = (cursor: string) => `${PATH}?cursor=${cursor}`;

/** Answers the listing with `replies` in order. */
const listing = (...replies: { results: unknown[]; next?: string; link?: string }[]): Override => {
  let at = 0;
  return (url) => {
    if (url.pathname !== PATH) return undefined;
    const reply = replies[at++];
    return jsonResponse({ results: reply.results, ...(reply.next && { _links: { next: reply.next } }) }, reply.link ? { link: reply.link } : {});
  };
};

describe('the selection and the site', () => {
  test('accepts a strict selection', () => {
    expect(parseSelection(selection, IMPORT_LIMITS)).toEqual(selection);
  });

  test.each<[string, unknown]>([
    ['not an object', null],
    ['an extra key', { ...selection, extra: 1 }],
    ['an empty instance', { ...selection, instance: '' }],
    ['space around a dataset', { ...selection, dataset: ' d' }],
    ['a control character', { ...selection, instance: 'a\u0001' }],
    ['a lone surrogate', { ...selection, instance: '\ud800' }],
    ['a colon in the email', { ...selection, email: 'a:b@example.com' }],
    ['a space in the email', { ...selection, email: 'a b@example.com' }],
    ['no roots', { ...selection, roots: [] }],
    ['a numeric id', { ...selection, roots: [{ kind: 'space', id: 10 }] }],
    ['a leading zero', { ...selection, roots: [{ kind: 'page', id: '010' }] }],
    ['an unknown kind', { ...selection, roots: [{ kind: 'folder', id: '10' }] }],
    [
      'a repeated root',
      {
        ...selection,
        roots: [
          { kind: 'page', id: '1' },
          { kind: 'page', id: '1' },
        ],
      },
    ],
  ])('refuses a selection with %s', (_name, value) => {
    expect(() => parseSelection(value as never, IMPORT_LIMITS)).toThrow(ImportSourceFailureError);
  });

  test.each([`${CLOUD}`, `${CLOUD}/`, `${CLOUD}/wiki`, `${CLOUD}/wiki/`, `${CLOUD}:443/wiki`])('reads %s as the site', (locator) => {
    expect(parseSite(locator)).toBe(CLOUD);
  });

  test.each([
    'http://example.atlassian.net',
    'https://user@example.atlassian.net',
    'https://@example.atlassian.net',
    'https://example.atlassian.net:8443/wiki',
    'https://example.atlassian.net/wiki?x=1',
    'https://example.atlassian.net/wiki#a',
    'https://example.atlassian.net/other',
    'https://example.atlassian.net.invalid/wiki',
    'https://atlassian.net/wiki',
    'not a url',
  ])('refuses %s', (locator) => {
    expect(() => parseSite(locator)).toThrow(expect.objectContaining({ code: 'import.source.invalid_selection' }));
  });
});

describe('requests', () => {
  test('sends the Basic header of email and token and asks for JSON', async () => {
    const { cloud, client } = setup();
    await client.getMe();
    expect(cloud.calls[0].headers).toEqual({ Authorization: `Basic ${basicOf(EMAIL, TOKEN)}`, Accept: 'application/json' });
  });

  test('spaces requests half a second apart', async () => {
    const { cloud, client } = setup();
    await client.getMe();
    await client.getSpace('10');
    await client.getSpace('10');
    expect(cloud.clock.slept).toEqual([500, 500]);
  });

  test.each([
    [{ type: 'anonymous' }, 'type', 'enum'],
    [{ type: 'known' }, 'accountId', 'type'],
  ])('refuses the principal %j and reports its shape', async (me, field, problem) => {
    const { client, trial } = setup((url) => (url.pathname === '/wiki/rest/api/user/current' ? jsonResponse(me) : undefined));
    await expect(client.getMe()).rejects.toMatchObject({ code: 'import.source.access_denied' });
    expect(trial.snapshot().shapes).toEqual([expect.objectContaining({ request: 'users.current', field, problem })]);
  });

  test.each([
    ['a missing id', { status: 'current' }, 'results[].id'],
    ['a numeric id', { ...page('1'), id: 1 }, 'results[].id'],
    ['no title', { ...page('1'), title: '' }, 'results[].title'],
    ['an unknown status', { ...page('1'), status: 'draft' }, 'results[].status'],
    ['no version', { ...page('1'), version: undefined }, 'results[].version'],
    ['a version of zero', { ...page('1'), version: { number: 0 } }, 'results[].version.number'],
    ['a time that does not exist', { ...page('1'), createdAt: '2024-02-30T00:00:00Z' }, 'results[].createdAt'],
  ])('refuses a page with %s', async (_name, item, field) => {
    const { client, trial } = setup(listing({ results: [item] }));
    await expect(pages(client)).rejects.toMatchObject({ code: 'import.source.invalid_response' });
    expect(trial.snapshot().shapes).toEqual([expect.objectContaining({ request: 'spaces.pages', field })]);
  });

  test('refuses a space answered under another id', async () => {
    const { client, trial } = setup(() => jsonResponse({ id: '11', key: 'DOC', status: 'current' }));
    await expect(client.getSpace('10')).rejects.toMatchObject({ code: 'import.source.invalid_response' });
    expect(trial.snapshot().shapes).toEqual([expect.objectContaining({ request: 'spaces.get', field: 'id', problem: 'inconsistent' })]);
  });

  test('requires a string body and accepts an empty one', async () => {
    const reply =
      (value: unknown): Override =>
      (url) =>
        url.pathname === '/wiki/api/v2/pages/1' ? jsonResponse({ ...page('1'), body: { storage: { value } } }) : undefined;
    await expect(setup(reply('')).client.getPage('1', { body: true })).resolves.toMatchObject({ body: '' });
    await expect(setup(reply(null)).client.getPage('1', { body: true })).rejects.toMatchObject({ code: 'import.source.invalid_response' });
  });
});

describe('pagination', () => {
  test('takes only the cursor of the next URL, with the first query', async () => {
    const { cloud, client, trial } = setup(listing({ results: [page('1')], next: next('abc') }, { results: [], next: next('def') }, { results: [page('2')] }));
    await expect(pages(client)).resolves.toHaveLength(2);
    expect(cloud.calls.map((call) => call.url.search)).toEqual([
      '?status=current&limit=250',
      '?status=current&limit=250&cursor=abc',
      '?status=current&limit=250&cursor=def',
    ]);
    expect(trial.snapshot().shapes).toEqual([]);
  });

  test('follows the Link header alone and reports it, and accepts both when they agree', async () => {
    const link = (cursor: string) => `<${next(cursor)}>; rel="next"`;
    const only = setup(listing({ results: [page('1')], link: link('h') }, { results: [page('2')], next: next('z'), link: link('z') }, { results: [] }));
    await expect(pages(only.client)).resolves.toHaveLength(2);
    expect(only.trial.snapshot().shapes).toEqual([expect.objectContaining({ field: 'links.next', problem: 'inconsistent', count: 1 })]);
  });

  test.each<[string, Parameters<typeof listing>, string]>([
    ['the two differ', [{ results: [], next: next('a'), link: `<${next('b')}>; rel="next"` }], 'inconsistent'],
    ['another origin', [{ results: [], next: 'https://other.invalid/wiki/api/v2/spaces/10/pages?cursor=a' }], 'format'],
    ['another path', [{ results: [], next: '/wiki/api/v2/spaces/11/pages?cursor=a' }], 'format'],
    ['no cursor', [{ results: [], next: `${PATH}?limit=250` }], 'format'],
    ['an empty cursor', [{ results: [], next: next('') }], 'format'],
    [
      'a cursor seen before',
      [
        { results: [], next: next('a') },
        { results: [], next: next('a') },
      ],
      'inconsistent',
    ],
  ])('stops when %s', async (_name, replies, problem) => {
    const { client, trial } = setup(listing(...replies));
    await expect(pages(client)).rejects.toMatchObject({ code: 'import.source.invalid_response' });
    expect(trial.snapshot().shapes).toEqual([expect.objectContaining({ field: 'links.next', problem })]);
  });

  test('stops at an id given twice', async () => {
    const { client, trial } = setup(listing({ results: [page('1')], next: next('a') }, { results: [page('1')] }));
    await expect(pages(client)).rejects.toMatchObject({ code: 'import.source.invalid_response' });
    expect(trial.snapshot().shapes).toEqual([expect.objectContaining({ field: 'results[].id', problem: 'inconsistent' })]);
  });

  test('requires results', async () => {
    const { client } = setup((url) => (url.pathname === PATH ? jsonResponse({}) : undefined));
    await expect(pages(client)).rejects.toMatchObject({ code: 'import.source.invalid_response' });
  });
});

describe('failures by status', () => {
  test.each([403, 404])('reads a %i as what the caller says it means', async (status) => {
    const { client } = setup(() => statusResponse(status));
    const error = await client.getSpace('10').catch((thrown) => thrown);
    expect(error).toBeInstanceOf(SourceHttpError);
    expect(() => asSourceFailure(error, 'import.source.unavailable')).toThrow(expect.objectContaining({ code: 'import.source.unavailable' }));
    expect(() => asSourceFailure(error)).toThrow(expect.objectContaining({ code: 'import.source.read_failed' }));
  });

  test('keeps the codes of a response that cannot be read', () => {
    const invalid = new SourceHttpError('import.source.invalid_response', 200, 'json');
    expect(() => asSourceFailure(invalid, 'import.source.changed')).toThrow(invalid);
  });
});
