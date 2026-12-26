import type { SearchDriver, SearchDriverCapabilities, SearchHits, SearchQuery } from '@crowi/plugin-api';

import type { PageListRowSource, PageRepository } from 'src/repository/page-repository';
import type { PageListReadScope } from 'src/service/page-list-read-scope';

import { decodeFeedCursor, encodeFeedCursor, type FeedPosition } from './feed-cursor';
import type { FeedQueryClause } from './feed-query-plan';
import { evaluateKeywordFeed, FeedKeywordUnavailableError, getFeedKeywordAvailability, type KeywordFeedEvaluationInput } from './feed-search';

const NOW = new Date('2026-06-01T00:00:00.000Z');
const BASE = Date.parse('2026-05-01T00:00:00.000Z');
const MAX_ID = 'f'.repeat(24);

type Position = Readonly<{ updatedAt: Date; id: string }>;

/** The n-th position: a larger n is newer. */
const at = (n: number): Position => ({ updatedAt: new Date(BASE + n * 1000), id: String(n).padStart(24, '0') });
/** `count` positions from `from` downwards. */
const down = (from: number, count: number): Position[] => Array.from({ length: count }, (_, i) => at(from - i));
const wire = (position: Position) => ({ id: position.id, updatedAt: position.updatedAt.toISOString() });
const hit = (position: Position) => ({ ...wire(position), path: '/never-returned' });
const hits = (positions: Position[], next?: Position): SearchHits => ({ total: 0, hits: positions.map(hit), ...(next ? { next: wire(next) } : {}) });
const nOf = (position: { id: string }): number => Number(position.id);

type SetupOptions = {
  /** Driver responses in call order; a function sees the query. */
  responses: (SearchHits | Error)[];
  /** Which positions the Page reads accept; every one by default. */
  matches?: (n: number) => boolean;
  readable?: (n: number) => boolean;
  stale?: number[];
  indexLagMs?: number;
  /** Conditions beside the path one. */
  clauses?: FeedQueryClause[];
  exclude?: FeedQueryClause[];
};

const setup = ({ responses, matches = () => true, readable = () => true, stale = [], indexLagMs = 0, clauses = [], exclude = [] }: SetupOptions) => {
  const queries: SearchQuery[] = [];
  const driver = {
    query: jest.fn(async (query: SearchQuery) => {
      const response = responses[queries.length];
      queries.push(query);
      if (response === undefined) throw new Error('an unexpected search call');
      if (response instanceof Error) throw response;
      return response;
    }),
  } as unknown as SearchDriver;
  const pages = {
    findFeedCandidates: jest.fn<ReturnType<PageRepository['findFeedCandidates']>, Parameters<PageRepository['findFeedCandidates']>>(async ({ candidates }) =>
      // Returned oldest first: the evaluator is the one that restores the driver's order.
      candidates
        .filter((position) => readable(nOf(position)) && matches(nOf(position)))
        .map((position) => {
          const updatedAt = stale.includes(nOf(position)) ? new Date(position.updatedAt.getTime() + 1) : position.updatedAt;
          return { id: position.id, path: `/p/${nOf(position)}`, updatedAt } as unknown as PageListRowSource;
        })
        .reverse(),
    ),
    findReadableFeedPositions: jest.fn<ReturnType<PageRepository['findReadableFeedPositions']>, Parameters<PageRepository['findReadableFeedPositions']>>(
      async ({ candidates }) => candidates.filter((position) => readable(nOf(position))),
    ),
  };
  const run = (extra: Partial<Pick<KeywordFeedEvaluationInput, 'cursor' | 'since' | 'limit' | 'now'>> = {}) =>
    evaluateKeywordFeed({
      driver,
      availability: { available: true, indexLagMs },
      scope: {} as PageListReadScope,
      viewer: { id: 'a'.repeat(24), username: 'reader' },
      authorization: { level: 'read', authority: 'legacy', allowedPolicyIds: [], allowedClaims: [], modelState: 'unavailable' },
      plan: { match: [{ kind: 'path', values: [{ op: 'prefix', segments: ['team', 'docs'] }] }, ...clauses], exclude },
      keyword: { query: 'hello', matchIndex: 1 },
      now: NOW,
      limit: 100,
      pages,
      ...extra,
    });
  return { run, queries, pages };
};

const numbers = (rows: readonly PageListRowSource[]) => rows.map(nOf);
const range = (from: number, to: number) => Array.from({ length: from - to + 1 }, (_, i) => from - i);

describe('evaluateKeywordFeed', () => {
  it('asks the driver for the newest matches under the path hint, at or below now minus the index lag', async () => {
    const { run, queries } = setup({ responses: [hits(down(3, 3))], indexLagMs: 10_000 });
    const result = await run({ cursor: at(9) });
    expect(queries[0]).toEqual({
      q: 'hello',
      viewer: { id: 'a'.repeat(24), username: 'reader' },
      authorization: expect.objectContaining({ authority: 'legacy' }),
      pathPrefix: '/team',
      sort: 'updatedAtDesc',
      updatedAtMax: new Date(NOW.getTime() - 10_000).toISOString(),
      limit: 200,
      after: wire(at(9)),
    });
    expect(numbers(result.rows)).toEqual([3, 2, 1]);
    expect(result.next).toBeUndefined();
    // A later page carries no watermark.
    expect(result.newest).toBeUndefined();
  });

  it('keeps the driver order, drops stale entries and continues from the last returned row at the limit', async () => {
    const { run } = setup({ responses: [hits(down(6, 6))], stale: [5] });
    const first = await run({ limit: 3 });
    expect(numbers(first.rows)).toEqual([6, 4, 3]);
    expect(first.next).toEqual(at(3));
    expect(first.newest).toEqual(at(6));

    const exhausted = await setup({ responses: [hits(down(3, 3))] }).run({ limit: 3 });
    expect([numbers(exhausted.rows), exhausted.next]).toEqual([[3, 2, 1], undefined]);
  });

  it('walks full search pages until the limit, following each continuation', async () => {
    const { run, queries } = setup({
      responses: [hits(down(1000, 200), at(801)), hits(down(800, 200), at(601)), hits(down(600, 200), at(401))],
      matches: (n) => n % 100 === 0,
    });
    const result = await run({ limit: 5 });
    expect(numbers(result.rows)).toEqual([1000, 900, 800, 700, 600]);
    expect(queries.map((query) => query.after)).toEqual([undefined, wire(at(801)), wire(at(601))]);
    expect(result.next).toEqual(at(600));
  });

  it('follows an empty continuation and ends where the driver does', async () => {
    const { run, queries } = setup({ responses: [hits([], at(50)), hits(down(49, 2))] });
    const result = await run();
    expect(numbers(result.rows)).toEqual([49, 48]);
    expect(queries[1].after).toEqual(wire(at(50)));
    expect(result.next).toBeUndefined();
  });

  describe('when the search calls run out', () => {
    // Five calls, one hit and one continuation each, from `last + 10` down to `last + 1`.
    const scan = (last: number) => [0, 1, 2, 3, 4].map((call) => hits([at(last + 10 - 2 * call)], at(last + 9 - 2 * call)));

    it('returns a short page and continues from the readable position nearest to where the scan got', async () => {
      // Five empty continuations, 99 down to 95.
      const responses = [0, 1, 2, 3, 4].map((call) => hits([], at(99 - call)));
      const { run, pages } = setup({ responses, matches: () => false, readable: (n) => n >= 97 });
      const result = await run();
      expect(result.rows).toEqual([]);
      expect(result.next).toEqual(at(97));
      expect(pages.findReadableFeedPositions).toHaveBeenCalledTimes(1);
      // A poller still gets a watermark, above every page that could have been selected.
      expect(result.newest).toEqual({ updatedAt: NOW, id: MAX_ID });
    });

    it('uses a position a metadata condition rejected, but never a hidden or removed one', async () => {
      const { run } = setup({ responses: scan(20), matches: (n) => n === 30, readable: (n) => n >= 26 });
      const result = await run();
      expect(numbers(result.rows)).toEqual([30]);
      expect(result.next).toEqual(at(26));
    });

    it('falls back to the last returned row', async () => {
      const { run } = setup({ responses: scan(20), matches: (n) => n === 30, readable: (n) => n === 30 });
      expect((await run()).next).toEqual(at(30));
    });

    it('fails when no position can be handed out safely, rather than re-issuing the cursor', async () => {
      const { run } = setup({ responses: scan(20), matches: () => false, readable: () => false });
      await expect(run({ cursor: at(40) })).rejects.toBeInstanceOf(FeedKeywordUnavailableError);
    });
  });

  it('takes a since as a strict bound and stops once the walk reaches it', async () => {
    const reached = setup({ responses: [hits(down(206, 200), at(7))] });
    const result = await reached.run({ since: at(204) });
    expect([numbers(result.rows), result.next, reached.queries.length]).toEqual([[206, 205], undefined, 1]);

    const byContinuation = setup({ responses: [hits([], at(3))] });
    expect(await byContinuation.run({ since: at(4) })).toEqual({ rows: [] });
    expect(byContinuation.queries).toHaveLength(1);

    const limited = setup({ responses: [hits(down(8, 8))] });
    expect((await limited.run({ since: at(3), limit: 2 })).next).toEqual(at(7));
  });

  describe('with a lower bound on the update time', () => {
    const updatedSince = (n: number): FeedQueryClause => ({ kind: 'time', field: 'updatedAt', after: at(n).updatedAt });

    it('ends at the newest bound, keeping a page that stands exactly on it', async () => {
      const { run, queries, pages } = setup({ responses: [hits(down(300, 200), at(101))], clauses: [updatedSince(200), updatedSince(298)] });
      const result = await run();
      expect(numbers(result.rows)).toEqual([300, 299, 298]);
      expect(result.next).toBeUndefined();
      expect(queries).toHaveLength(1);
      expect(pages.findFeedCandidates.mock.calls[0][0].candidates.map(nOf)).toEqual([300, 299, 298]);
    });

    it('offers no next page when the last page within the bound fills the limit', async () => {
      const { run } = setup({ responses: [hits(down(300, 200), at(101))], clauses: [updatedSince(298)] });
      expect((await run({ limit: 3 })).next).toBeUndefined();
      expect((await setup({ responses: [hits(down(300, 200), at(101))], clauses: [updatedSince(298)] }).run({ limit: 2 })).next).toEqual(at(299));
    });

    it('ends at a continuation older than the bound, but follows one that stands on it', async () => {
      const older = setup({ responses: [hits([at(50)], at(39))], clauses: [updatedSince(40)] });
      expect((await older.run()).next).toBeUndefined();
      expect(older.queries).toHaveLength(1);

      const onBound = setup({ responses: [hits([at(50)], at(40)), hits([])], clauses: [updatedSince(40)] });
      await onBound.run();
      expect(onBound.queries).toHaveLength(2);
    });

    it('takes no bound from the creation time, an upper bound or an exclusion', async () => {
      const { run, queries } = setup({
        responses: [hits([at(50)], at(40)), hits([at(39)])],
        clauses: [
          { kind: 'time', field: 'createdAt', after: at(45).updatedAt },
          { kind: 'time', field: 'updatedAt', before: at(60).updatedAt },
        ],
        exclude: [updatedSince(45)],
      });
      expect(numbers((await run()).rows)).toEqual([50, 39]);
      expect(queries).toHaveLength(2);
    });
  });

  it('searches nothing for a cursor among the undated pages or a since at or above the bound', async () => {
    const { run, queries } = setup({ responses: [], indexLagMs: 10_000 });
    const bound = new Date(NOW.getTime() - 10_000);
    expect(await run({ cursor: { updatedAt: null, id: MAX_ID } })).toEqual({ rows: [] });
    expect(await run({ since: { updatedAt: bound, id: MAX_ID } })).toEqual({ rows: [] });
    expect(await run({ since: { updatedAt: NOW, id: at(1).id } })).toEqual({ rows: [] });
    expect(queries).toEqual([]);

    const undatedSince = setup({ responses: [hits(down(2, 2))] });
    expect(numbers((await undatedSince.run({ since: { updatedAt: null, id: MAX_ID } })).rows)).toEqual([2, 1]);
  });

  it('round-trips positions before the epoch and a synthetic watermark through the cursor format', async () => {
    const old = { updatedAt: new Date('1960-01-01T00:00:00.000Z'), id: at(1).id };
    const { run } = setup({ responses: [hits([old, { updatedAt: new Date('1959-01-01T00:00:00.000Z'), id: at(2).id }])] });
    const result = await run({ limit: 1 });
    expect(decodeFeedCursor(encodeFeedCursor(result.next as FeedPosition))).toEqual(old);
    const watermark: FeedPosition = { updatedAt: NOW, id: MAX_ID };
    expect(decodeFeedCursor(encodeFeedCursor(watermark))).toEqual(watermark);
  });

  it('collects every match exactly once across requests and polls from the first watermark', async () => {
    // 450 matches; only every third satisfies the Page conditions.
    const all = down(450, 450);
    const search = (after?: Position): SearchHits => {
      const rest = all.filter((position) => !after || position.updatedAt < after.updatedAt);
      return hits(rest.slice(0, 200), rest.length >= 200 ? rest[199] : undefined);
    };
    const seen: number[] = [];
    let cursor: FeedPosition | undefined;
    do {
      const after = cursor ? { updatedAt: cursor.updatedAt as Date, id: cursor.id } : undefined;
      const first = search(after);
      const second = first.next ? search(at(nOf(first.next))) : hits([]);
      const third = second.next ? search(at(nOf(second.next))) : hits([]);
      const result = await setup({ responses: [first, second, third], matches: (n) => n % 3 === 0 }).run({ limit: 7, ...(cursor ? { cursor } : {}) });
      seen.push(...numbers(result.rows));
      cursor = result.next;
    } while (cursor);
    expect(seen).toEqual(range(450, 1).filter((n) => n % 3 === 0));
  });

  it('goes on from short and empty pages until every sparse match is returned', async () => {
    const all = down(2500, 2500);
    const search = (after?: Position): SearchHits => {
      const rest = all.filter((position) => !after || position.updatedAt < after.updatedAt);
      return hits(rest.slice(0, 200), rest.length >= 200 ? rest[199] : undefined);
    };
    // The five search answers one request can ask for.
    const answers = (after?: Position): SearchHits[] => {
      const responses = [search(after)];
      for (let next = responses[0].next; next && responses.length < 5; next = responses.at(-1)?.next) responses.push(search(at(nOf(next))));
      return responses;
    };
    const pages: number[][] = [];
    let cursor: FeedPosition | undefined;
    do {
      const after = cursor ? { updatedAt: cursor.updatedAt as Date, id: cursor.id } : undefined;
      const result = await setup({ responses: answers(after), matches: (n) => n === 2400 || n === 3 }).run(cursor ? { cursor } : {});
      pages.push(numbers(result.rows));
      cursor = result.next;
    } while (cursor && pages.length < 10);
    expect(pages).toEqual([[2400], [], [3]]);
  });

  it('returns nothing when a later search call fails after rows were found', async () => {
    const { run, pages } = setup({ responses: [hits(down(400, 200), at(201)), new Error('boom')] });
    await expect(run({ limit: 300 })).rejects.toBeInstanceOf(FeedKeywordUnavailableError);
    expect(pages.findFeedCandidates).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a failing search', new Error('boom')],
    ['a hit without a time', { total: 0, hits: [{ id: at(1).id, path: '/x' }] }],
    ['a time that is not a millisecond instant', { total: 0, hits: [{ id: at(1).id, path: '/x', updatedAt: '2026-05-01T00:00:00Z' }] }],
    ['an id that is not lowercase hex', { total: 0, hits: [{ ...hit(at(1)), id: 'A'.repeat(24) }] }],
    ['hits out of order', hits([at(1), at(2)])],
    ['a repeated id', hits([at(2), { updatedAt: at(1).updatedAt, id: at(2).id }])],
    ['a hit newer than the bound', hits([{ updatedAt: new Date(NOW.getTime() + 1), id: at(1).id }])],
    ['a hit that is not older than the cursor', hits([at(1000)])],
    ['more hits than asked for', hits(down(300, 201), at(100))],
    ['a full page without a continuation', hits(down(300, 200))],
    ['a full page whose continuation is older than its last hit', hits(down(300, 200), at(50))],
    ['a continuation newer than the last hit', hits(down(3, 2), at(3))],
    ['a continuation that does not advance', hits([], at(1000))],
  ])('refuses %s without returning any row', async (_label, response) => {
    const { run } = setup({ responses: [response as SearchHits | Error] });
    await expect(run({ cursor: at(1000) })).rejects.toBeInstanceOf(FeedKeywordUnavailableError);
  });
});

describe('getFeedKeywordAvailability', () => {
  const driver = (capabilities?: SearchDriverCapabilities | Error, extra: Partial<SearchDriver> = {}) =>
    ({
      supportsAuthorizationFilter: true,
      ...(capabilities
        ? {
            capabilities: async () => {
              if (capabilities instanceof Error) throw capabilities;
              return capabilities;
            },
          }
        : {}),
      ...extra,
    }) as SearchDriver;

  it.each([
    ['no driver', null, { available: false, reason: 'not-configured' }],
    [
      'a driver without an authorization filter',
      driver({ timeSort: true }, { supportsAuthorizationFilter: false }),
      { available: false, reason: 'unsupported' },
    ],
    ['a driver without capabilities', driver(), { available: false, reason: 'unsupported' }],
    ['a driver without time sort', driver({}), { available: false, reason: 'unsupported' }],
    ['an unknown reason', driver({ timeSort: false, timeSortUnavailableReason: 'soon' as never }), { available: false, reason: 'unsupported' }],
    ['an old index', driver({ timeSort: false, timeSortUnavailableReason: 'rebuild-required' }), { available: false, reason: 'rebuild-required' }],
    ['an unset engine', driver({ timeSort: false, timeSortUnavailableReason: 'not-configured' }), { available: false, reason: 'not-configured' }],
    ['a failing check', driver(new Error('down')), { available: false, reason: 'unreachable' }],
    ['a negative lag', driver({ timeSort: true, indexLagMs: -1 }), { available: false, reason: 'unreachable' }],
    ['a lag that is no number of milliseconds', driver({ timeSort: true, indexLagMs: Number.POSITIVE_INFINITY }), { available: false, reason: 'unreachable' }],
    ['an omitted lag', driver({ timeSort: true }), { available: true, indexLagMs: 0 }],
    ['a declared lag', driver({ timeSort: true, indexLagMs: 10_000 }), { available: true, indexLagMs: 10_000 }],
  ])('answers for %s', async (_label, given, expected) => {
    expect(await getFeedKeywordAvailability(given)).toEqual(expected);
  });
});
