import type { SearchHits } from '@crowi/plugin-api';
import type { FeedDefinition } from '@crowi/api-contract';

import type { FeedRecord } from 'src/repository/feed-repository';
import { createMongoosePageReadRepository } from 'src/repository/mongoose/page-read-repository';
import { FeedPageQueryTimeoutError, type FeedRevisionPageRow, type FeedRevisionScanInput, type PageListRowSource } from 'src/repository/page-repository';
import type { PageReadRow } from 'src/repository/page-read-repository';
import type { PageListReadScope } from 'src/service/page-list-read-scope';

import { createFeedServices, FEED_READ_SCAN_LIMIT, type FeedServiceDependencies } from './feed';
import { decodeFeedCursor } from './feed-cursor';
import { ensureReadBaseline, isPageUnread } from './page-read';

const id = (n: number) => String(n).padStart(24, '0');
const ACTOR = id(1);
const FEED = id(9000);
const NOW = new Date();
const BASELINE = new Date(NOW.getTime() - 7 * 24 * 60 * 60 * 1000);
const credential = { kind: 'web' as const, scopes: new Set<string>() } as never;

const DEFINITION: FeedDefinition = { schemaVersion: 1, match: [{ field: 'path', op: 'prefix', values: ['/a'] }], sort: { by: 'updatedAt', dir: 'desc' } };
const KEYWORD: FeedDefinition = { ...DEFINITION, match: [{ field: 'text', query: 'x' }] };

/** `n` pages, newest first, all updated after the baseline. */
const pagesOf = (n: number): FeedRevisionPageRow[] =>
  Array.from({ length: n }, (_, i) => ({
    id: id(100_000 - i),
    revisionId: id(200_000 - i),
    updatedAt: new Date(NOW.getTime() - (i + 1) * 1000),
    path: `/a/${id(100_000 - i)}`,
    lastUpdateUserId: null,
  }));

/** The `latest` of a count over `pagesOf`. */
const latestOf = (page: FeedRevisionPageRow) => ({ path: page.path, title: id(100_000), updatedBy: null, updatedAt: (page.updatedAt as Date).toISOString() });

const readRow = (page: FeedRevisionPageRow): PageReadRow => ({ pageId: page.id, lastReadRevisionId: page.revisionId, readAt: NOW });

const listRow = (page: FeedRevisionPageRow): PageListRowSource => ({
  id: page.id,
  path: `/a/${page.id}`,
  creator: null,
  lastUpdateUser: null,
  updatedAt: page.updatedAt,
  canonicalRevisionId: page.revisionId,
});

const setup = ({ pages, read = [], definition = DEFINITION }: { pages: FeedRevisionPageRow[]; read?: PageReadRow[]; definition?: FeedDefinition }) => {
  const record: FeedRecord = {
    id: FEED,
    ownerId: ACTOR,
    name: 'f',
    description: null,
    visibility: 'private',
    sharedWith: { userIds: [], roleIds: [] },
    definition,
    createdAt: NOW,
    updatedAt: NOW,
    version: 0,
  };
  const states = new Map(read.map((row) => [row.pageId, row]));
  const reads = {
    findByUserAndPageIds: jest.fn(async (_userId: string, ids: readonly string[]) => new Map([...states].filter(([pageId]) => ids.includes(pageId)))),
    setReadState: jest.fn(async () => null),
    setReadStates: jest.fn(async (_input: { userId: string; rows: readonly { pageId: string; lastReadRevisionId: string | null }[] }) => undefined),
    findOrCreateBaseline: jest.fn(async () => BASELINE),
    removeByPageId: jest.fn(async () => undefined),
  };
  const after = (cursor?: { updatedAt: Date | null; id: string }) =>
    cursor ? pages.filter((page) => (page.updatedAt as Date).getTime() < (cursor.updatedAt as Date).getTime()) : pages;
  const repository = {
    findFeedPageRevisions: jest.fn(async ({ cursor, limit }: FeedRevisionScanInput) => {
      const rest = after(cursor);
      return { rows: rest.slice(0, limit), hasMore: rest.length > limit };
    }),
    findFeedPage: jest.fn(async ({ cursor, limit }: { cursor?: { updatedAt: Date | null; id: string }; limit: number }) => {
      const rest = after(cursor);
      return { rows: rest.slice(0, limit).map(listRow), hasMore: rest.length > limit };
    }),
    findFeedCandidates: jest.fn(async ({ candidates }: { candidates: readonly { id: string }[] }) =>
      pages.filter((page) => candidates.some((candidate) => candidate.id === page.id)).map(listRow),
    ),
    findReadableFeedPositions: jest.fn(async () => []),
    readReadablePageRevisions: jest.fn(async () => []),
  };
  const driver = {
    supportsAuthorizationFilter: true,
    capabilities: async () => ({ timeSort: true }),
    query: jest.fn(async ({ after: from }: { after?: { updatedAt: string; id: string } }): Promise<SearchHits> => {
      const hits = pages
        .filter((page) => !from || (page.updatedAt as Date).toISOString() < from.updatedAt)
        .slice(0, 200)
        .map((page) => ({ id: page.id, updatedAt: (page.updatedAt as Date).toISOString() }));
      return { total: hits.length, hits, ...(hits.length === 200 ? { next: hits[199] } : {}) };
    }),
  };
  const deps = {
    feeds: { findById: async () => record, listVisibleWithDefinition: async () => ({ rows: [record], hasMore: false }) },
    pages: repository,
    reads,
    users: { findByIds: async () => [{ id: ACTOR, username: 'actor', name: 'A', status: 2 }], findByUsernames: async () => [] },
    authorizer: async ({ actorId, lifecycle }: { actorId: string; lifecycle: 'live' }) =>
      ({ kind: 'legacy', authority: 'legacy', actorId, lifecycle }) as unknown as PageListReadScope,
    access: { projectCallerAccess: async () => [new Map()] },
    relations: { likes: { countByPageIds: async () => new Map(), findLikedPageIds: async () => new Set() }, seen: { countByPageIds: async () => new Map() } },
    roleReader: { readViewerRoleIds: async () => [] },
    search: { getDriver: () => driver, resolveViewer: () => ({ viewer: { id: ACTOR, username: 'actor' }, authorization: {} }) },
  } as unknown as FeedServiceDependencies;
  return { services: createFeedServices(deps), reads, repository, driver };
};

const readAll = async (services: ReturnType<typeof setup>['services'], now = NOW) => {
  const result = await services.markFeedAllRead({ actorId: ACTOR, hasRolesReadScope: false, feedId: FEED, request: {}, now });
  if (result.kind !== 'ok') throw new Error(result.kind);
  return result.response;
};

const positionOf = (cursor: string | undefined) => (cursor ? decodeFeedCursor(cursor).id : undefined);

describe('isPageUnread', () => {
  const after = new Date(BASELINE.getTime() + 1);
  const before = new Date(BASELINE.getTime() - 1);
  const unread = (pageUpdatedAt: unknown, row?: Partial<PageReadRow>, pageRevisionId: string | null = id(5)) =>
    isPageUnread({
      pageRevisionId,
      pageUpdatedAt,
      baselineAt: BASELINE,
      row: row ? { pageId: id(4), lastReadRevisionId: null, readAt: null, ...row } : undefined,
    });

  it('reads a row of the current revision as read, and another revision by the baseline', () => {
    expect(unread(after, { lastReadRevisionId: id(5) })).toBe(false);
    expect(unread(after, { lastReadRevisionId: id(6) })).toBe(true);
    expect(unread(before, { lastReadRevisionId: id(6) })).toBe(false);
    expect(unread(after)).toBe(true);
  });

  it('counts a page older than the baseline only when the reader marked it unread', () => {
    expect(unread(before)).toBe(false);
    expect(unread(BASELINE)).toBe(false);
    expect(unread(before, {})).toBe(true);
    expect(unread('2026-01-01')).toBe(false);
  });

  it('never counts a page without a revision pointer', () => {
    expect(unread(after, {}, null)).toBe(false);
  });
});

describe('the baseline', () => {
  it('gives concurrent first calls one value', async () => {
    let stored: { baselineAt: Date } | undefined;
    const baselines = {
      findOneAndUpdate: (_filter: unknown, update: { $setOnInsert: { baselineAt: Date } }) => ({
        exec: async () => {
          if (stored) throw Object.assign(new Error('duplicate'), { code: 11000 });
          stored = { baselineAt: update.$setOnInsert.baselineAt };
          return stored;
        },
      }),
      findOne: () => ({ read: () => ({ exec: async () => stored }) }),
    };
    const reads = createMongoosePageReadRepository({} as never, baselines as never);
    const [first, second] = await Promise.all([ensureReadBaseline(reads, ACTOR, NOW), ensureReadBaseline(reads, ACTOR, new Date(NOW.getTime() + 1000))]);
    expect(second).toBe(first);
  });
});

describe('mark all read', () => {
  it('stops at the cap and writes the revisions it saw', async () => {
    const pages = pagesOf(150);
    const { services, reads } = setup({ pages });
    const response = await readAll(services);

    expect([response.count, response.changes.length, response.truncated]).toEqual([100, 100, true]);
    expect(positionOf(response.nextCursor)).toBe(pages[99].id);
    expect(reads.setReadStates.mock.calls[0][0].rows.map((row) => row.lastReadRevisionId)).toEqual(pages.slice(0, 100).map((page) => page.revisionId));
  });

  it('marks the next pages when the returned cursor is sent back', async () => {
    const pages = pagesOf(150);
    const { services, reads } = setup({ pages });
    const { nextCursor } = await readAll(services);
    const next = await services.markFeedAllRead({ actorId: ACTOR, hasRolesReadScope: false, feedId: FEED, request: { cursor: nextCursor }, now: NOW });

    expect(next).toMatchObject({ kind: 'ok', response: { count: 50, truncated: false } });
    expect(reads.setReadStates.mock.calls[1][0].rows.map((row) => row.pageId)).toEqual(pages.slice(100).map((page) => page.id));
  });

  it('reaches the end without a cursor when exactly the cap is left', async () => {
    const response = await readAll(setup({ pages: pagesOf(100) }).services);
    expect(response).toMatchObject({ count: 100, truncated: false });
    expect(response.nextCursor).toBeUndefined();
  });

  it('stops after the window of candidates', async () => {
    const pages = pagesOf(FEED_READ_SCAN_LIMIT + 50);
    const { services } = setup({ pages, read: pages.map(readRow) });
    const response = await readAll(services);

    expect(response).toMatchObject({ count: 0, truncated: true });
    expect(positionOf(response.nextCursor)).toBe(pages[FEED_READ_SCAN_LIMIT - 1].id);
  });

  it('stops between batches once the deadline passed', async () => {
    const pages = pagesOf(250);
    const { services, repository } = setup({ pages, read: pages.map(readRow) });
    const response = await readAll(services, new Date(NOW.getTime() - 60_000));

    expect(repository.findFeedPageRevisions).toHaveBeenCalledTimes(1);
    expect(response).toMatchObject({ count: 0, truncated: true });
    expect(positionOf(response.nextCursor)).toBe(pages[99].id);
  });

  it('answers truncated without a cursor when the first query times out', async () => {
    const { services, repository } = setup({ pages: pagesOf(3) });
    repository.findFeedPageRevisions.mockRejectedValueOnce(new FeedPageQueryTimeoutError('slow'));
    const response = await readAll(services);

    expect(response).toEqual({ changes: [], count: 0, truncated: true });
  });

  it('goes on past a hundred read pages of a keyword feed', async () => {
    const pages = pagesOf(155);
    const { services, driver } = setup({ pages, read: pages.slice(0, 150).map(readRow), definition: KEYWORD });
    const response = await readAll(services);

    expect(response).toMatchObject({ count: 5, truncated: false });
    expect(driver.query.mock.calls.length).toBeGreaterThan(1);
  });
});

describe('unread items and counts', () => {
  it('keeps a next cursor when nothing unread was found yet', async () => {
    const pages = pagesOf(FEED_READ_SCAN_LIMIT + 10);
    const { services } = setup({ pages, read: pages.map(readRow) });
    const result = await services.listFeedItems({
      actorId: ACTOR,
      hasRolesReadScope: false,
      credential,
      feedId: FEED,
      query: { limit: 100, unread: true },
      now: NOW,
    });
    if (result.kind !== 'ok') throw new Error(result.kind);
    expect(result.response.items).toEqual([]);
    expect(positionOf(result.response.nextCursor)).toBe(pages[FEED_READ_SCAN_LIMIT - 1].id);
  });

  it('counts up to the cap and writes nothing', async () => {
    const { services, reads } = setup({ pages: pagesOf(130) });
    const response = await services.countUnreadForVisibleFeeds({ actorId: ACTOR, hasRolesReadScope: false, now: NOW });

    expect(response).toEqual({ counts: [{ feedId: FEED, count: 100, truncated: true, latest: latestOf(pagesOf(1)[0]) }], truncated: false });
    expect(reads.setReadState).not.toHaveBeenCalled();
    expect(reads.setReadStates).not.toHaveBeenCalled();
  });

  it.each([
    ['metadata', DEFINITION],
    ['keyword', KEYWORD],
  ])('counts a fully read window of a %s feed as exact, however many older matches remain', async (_kind, definition) => {
    const pages = pagesOf(FEED_READ_SCAN_LIMIT + 50);
    const { services } = setup({ pages, read: pages.slice(0, FEED_READ_SCAN_LIMIT).map(readRow), definition });
    const response = await services.countUnreadForVisibleFeeds({ actorId: ACTOR, hasRolesReadScope: false, now: NOW });

    expect(response).toEqual({ counts: [{ feedId: FEED, count: 0, truncated: false, latest: latestOf(pages[0]) }], truncated: false });
  });

  it('marks a count truncated when the deadline passes inside the window', async () => {
    const pages = pagesOf(250);
    const { services, repository } = setup({ pages, read: pages.map(readRow) });
    const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW.getTime());
    const read = repository.findFeedPageRevisions.getMockImplementation() as NonNullable<
      ReturnType<typeof repository.findFeedPageRevisions.getMockImplementation>
    >;
    repository.findFeedPageRevisions.mockImplementationOnce(async (input) => {
      clock.mockReturnValue(NOW.getTime() + 60_000);
      return read(input);
    });
    try {
      const response = await services.countUnreadForVisibleFeeds({ actorId: ACTOR, hasRolesReadScope: false, now: NOW });

      expect(response).toEqual({ counts: [{ feedId: FEED, count: 0, truncated: true, latest: latestOf(pages[0]) }], truncated: false });
      expect(repository.findFeedPageRevisions).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });
});
