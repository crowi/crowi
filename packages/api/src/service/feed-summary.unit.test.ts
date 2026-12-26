import { type FeedDefinition, FeedItemSchema, FeedUnreadCountSchema } from '@crowi/api-contract';
import type { SearchHits } from '@crowi/plugin-api';

import { RENDERER_PIPELINE_VERSION } from 'src/renderer/version';
import type { FeedRecord } from 'src/repository/feed-repository';
import { FeedPageQueryTimeoutError, type FeedRevisionPageRow, type PageListRowSource } from 'src/repository/page-repository';
import { RevisionQueryTimeoutError, type RevisionRenderSource } from 'src/repository/revision-repository';
import type { PageListReadScope } from 'src/service/page-list-read-scope';

import { createFeedServices, FEED_READ_SCAN_DEADLINE_MS, type FeedServiceDependencies } from './feed';

const id = (n: number) => String(n).padStart(24, '0');
const ACTOR = id(1);
const WRITER = id(2);
const NOW = new Date('2026-03-10T00:00:00Z');
const DATE = new Date('2026-03-09T00:00:00Z');
const credential = { kind: 'web' as const, scopes: new Set<string>() } as never;

const DEFINITION: FeedDefinition = { schemaVersion: 1, match: [{ field: 'path', op: 'prefix', values: ['/a'] }], sort: { by: 'updatedAt', dir: 'desc' } };
const KEYWORD: FeedDefinition = { ...DEFINITION, match: [{ field: 'text', query: 'x' }] };

const record = (n: number, definition: FeedDefinition = DEFINITION): FeedRecord => ({
  id: id(9000 + n),
  ownerId: ACTOR,
  name: 'f',
  description: null,
  visibility: 'private',
  sharedWith: { userIds: [], roleIds: [] },
  definition,
  createdAt: DATE,
  updatedAt: DATE,
  version: 0,
});

const pageRow = (n: number, extra: Partial<FeedRevisionPageRow> = {}): FeedRevisionPageRow => ({
  id: id(100 + n),
  revisionId: id(200 + n),
  updatedAt: DATE,
  path: `/a/page-${n}`,
  lastUpdateUserId: WRITER,
  ...extra,
});

const listRow = (n: number): PageListRowSource => ({
  id: id(100 + n),
  path: `/a/page-${n}`,
  revision: { id: id(200 + n), path: `/a/page-${n}`, author: null, createdAt: DATE },
  creator: null,
  lastUpdateUser: null,
  updatedAt: DATE,
  canonicalRevisionId: id(200 + n),
});

const sourceOf = (n: number, renderedAst: unknown = { type: 'root', children: [{ type: 'paragraph', children: [{ type: 'text', value: `body ${n}` }] }] }) => ({
  id: id(200 + n),
  contentType: 'markdown',
  rendererVersion: RENDERER_PIPELINE_VERSION,
  renderedAst,
});

type Options = {
  records?: FeedRecord[];
  items?: PageListRowSource[];
  revisionPages?: () => Promise<{ rows: FeedRevisionPageRow[]; hasMore: boolean }>;
  sources?: () => Promise<RevisionRenderSource[]>;
  query?: () => Promise<SearchHits>;
};

const setup = (options: Options = {}) => {
  const records = options.records ?? [record(0)];
  const items = options.items ?? [listRow(0), listRow(1)];
  const feeds = {
    findById: jest.fn(async () => records[0]),
    listVisibleWithDefinition: jest.fn(async () => ({ rows: records, hasMore: false })),
    create: jest.fn(),
    updateByOwner: jest.fn(),
    deleteByOwner: jest.fn(),
    deleteVisibleAsAdmin: jest.fn(),
  };
  const reads = {
    findByUserAndPageIds: jest.fn(async () => new Map()),
    findOrCreateBaseline: jest.fn(async () => new Date(0)),
    setReadState: jest.fn(),
    setReadStates: jest.fn(),
    removeByPageId: jest.fn(),
  };
  const pages = {
    findFeedPage: jest.fn(async () => ({ rows: items, hasMore: true })),
    findFeedPageRevisions: jest.fn(options.revisionPages ?? (async () => ({ rows: [pageRow(0), pageRow(1)], hasMore: false }))),
    findFeedCandidates: jest.fn(async () => []),
    findReadableFeedPositions: jest.fn(async () => []),
    readReadablePageRevisions: jest.fn(async () => []),
  };
  const users = {
    findByIds: jest.fn(async (ids: readonly string[]) =>
      [
        { id: WRITER, username: 'writer', name: 'Writer', status: 2 },
        { id: ACTOR, username: 'actor', name: 'Actor', status: 2 },
      ].filter((user) => ids.includes(user.id)),
    ),
    findByUsernames: jest.fn(async () => []),
  };
  const revisions = { findRenderSources: jest.fn(options.sources ?? (async () => [sourceOf(0), sourceOf(1)])) };
  const driver = {
    supportsAuthorizationFilter: true,
    capabilities: async () => ({ timeSort: true }),
    query: jest.fn(options.query ?? (async () => ({ total: 0, hits: [] }))),
  };
  const deps = {
    feeds,
    pages,
    reads,
    users,
    revisions,
    authorizer: async ({ actorId, lifecycle }: { actorId: string; lifecycle: 'live' }) =>
      ({ kind: 'legacy', authority: 'legacy', actorId, lifecycle }) as unknown as PageListReadScope,
    access: { projectCallerAccess: async () => [new Map()] },
    relations: { likes: { countByPageIds: async () => new Map(), findLikedPageIds: async () => new Set() }, seen: { countByPageIds: async () => new Map() } },
    roleReader: { readViewerRoleIds: async () => [] },
    search: { getDriver: () => driver, resolveViewer: () => ({ viewer: { id: ACTOR, username: 'actor' }, authorization: {} }) },
  } as unknown as FeedServiceDependencies;
  return { services: createFeedServices(deps), feeds, reads, pages, users, revisions };
};

type Services = ReturnType<typeof setup>['services'];

const listItems = async (services: Services) => {
  const result = await services.listFeedItems({
    actorId: ACTOR,
    hasRolesReadScope: false,
    credential,
    feedId: id(9000),
    query: { limit: 20, unread: false },
    now: NOW,
  });
  if (result.kind !== 'ok') throw new Error(`unexpected ${result.kind}`);
  return result.response;
};

const count = (services: Services, now = new Date()) => services.countUnreadForVisibleFeeds({ actorId: ACTOR, hasRolesReadScope: false, now });
const latestOf = async (services: Services) => (await count(services)).counts[0];

describe('excerpts of feed items', () => {
  it('reads the revisions of the items once and keeps the other fields', async () => {
    const { services, revisions } = setup();
    const response = await listItems(services);

    expect(revisions.findRenderSources).toHaveBeenCalledTimes(1);
    expect(revisions.findRenderSources).toHaveBeenCalledWith([id(200), id(201)]);
    expect(response.items.map((item) => item.excerpt)).toEqual(['body 0', 'body 1']);
    expect(response.items[0].read).toEqual({ unread: true, lastReadRevisionId: null, readAt: null });
    expect(response.nextCursor).toBeDefined();
    expect(response.newestCursor).toBeDefined();
    expect(response.degraded).toBeUndefined();
  });

  it('answers without excerpts when the revision read times out, and rethrows other failures', async () => {
    const slow = setup({ sources: async () => Promise.reject(new RevisionQueryTimeoutError('slow')) });
    const response = await listItems(slow.services);
    expect(response.items).toHaveLength(2);
    expect(response.items.every((item) => !('excerpt' in item))).toBe(true);

    const broken = setup({ sources: async () => Promise.reject(new Error('down')) });
    await expect(listItems(broken.services)).rejects.toThrow('down');
  });

  it('drops only the excerpt of a revision whose stored tree is unusable', async () => {
    const { services } = setup({ sources: async () => [sourceOf(0, 'broken'), sourceOf(1)] });
    const { items } = await listItems(services);
    expect(items[0]).not.toHaveProperty('excerpt');
    expect(items[1].excerpt).toBe('body 1');
  });

  it('gives a preview no excerpt and reads no revision', async () => {
    const { services, revisions } = setup();
    const result = await services.previewFeed({
      actorId: ACTOR,
      hasRolesReadScope: false,
      credential,
      request: { definition: DEFINITION, limit: 20 },
      now: NOW,
    });
    expect(result.kind).toBe('ok');
    expect(result.kind === 'ok' && result.response.items.every((item) => !('excerpt' in item))).toBe(true);
    expect(revisions.findRenderSources).not.toHaveBeenCalled();
  });
});

describe('latest page of a feed', () => {
  it('comes from the first scanned row with the same scan', async () => {
    const { services, pages } = setup();
    expect(await latestOf(services)).toEqual({
      feedId: id(9000),
      count: 2,
      truncated: false,
      latest: { path: '/a/page-0', title: 'page-0', updatedBy: { id: WRITER, username: 'writer', name: 'Writer' }, updatedAt: DATE.toISOString() },
    });
    expect(pages.findFeedPageRevisions).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['/user/foo/日報/2026/05/23', '2026/05/23'],
    ['/', '/'],
  ])('titles %s as %s', async (path, title) => {
    const { services } = setup({ revisionPages: async () => ({ rows: [pageRow(0, { path })], hasMore: false }) });
    expect((await latestOf(services)).latest).toMatchObject({ path, title });
  });

  it('is null only when the scan reached the end with no row', async () => {
    const empty = setup({ revisionPages: async () => ({ rows: [], hasMore: false }) });
    expect((await latestOf(empty.services)).latest).toBeNull();
  });

  it('is absent when the scan could not tell', async () => {
    const timedOut = setup({ revisionPages: async () => Promise.reject(new FeedPageQueryTimeoutError('slow')) });
    const undated = setup({ revisionPages: async () => ({ rows: [pageRow(0, { updatedAt: null })], hasMore: false }) });
    for (const { services } of [timedOut, undated]) expect(await latestOf(services)).not.toHaveProperty('latest');
    expect(timedOut.pages.findFeedPageRevisions).toHaveBeenCalledTimes(1);
  });

  it('is absent when the deadline cuts a keyword feed that still has a continuation', async () => {
    const start = NOW.getTime();
    let calls = 0;
    const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
    const { services, pages } = setup({
      records: [record(0, KEYWORD)],
      // Unreadable hits with a continuation: no row, and the search is not over.
      query: async () => {
        clock.mockReturnValue(start + FEED_READ_SCAN_DEADLINE_MS * 2);
        calls += 1;
        const hit = { id: id(100_000 - calls), updatedAt: new Date(DATE.getTime() - calls * 1000).toISOString() };
        return { total: 1, hits: [hit], next: hit };
      },
    });
    pages.findReadableFeedPositions.mockImplementation((async ({ candidates }: { candidates: readonly unknown[] }) => candidates) as never);
    try {
      const response = await count(services, NOW);
      expect(response.counts[0]).toEqual({ feedId: id(9000), count: 0, truncated: true });
    } finally {
      clock.mockRestore();
    }
  });

  it('resolves the updaters of all feeds in one lookup, and none when there are none', async () => {
    const two = setup({ records: [record(0), record(1)] });
    const response = await count(two.services);
    expect(response.counts.map((entry) => entry.latest?.updatedBy?.username)).toEqual(['writer', 'writer']);
    expect(two.users.findByIds).toHaveBeenCalledTimes(1);
    expect(two.users.findByIds).toHaveBeenCalledWith([WRITER]);

    const none = setup({ revisionPages: async () => ({ rows: [pageRow(0, { lastUpdateUserId: null })], hasMore: false }) });
    expect((await latestOf(none.services)).latest?.updatedBy).toBeNull();
    expect(none.users.findByIds).not.toHaveBeenCalled();
  });
});

it('writes nothing but the read baseline', async () => {
  const { services, feeds, reads } = setup();
  await listItems(services);
  await count(services);

  for (const write of [reads.setReadState, reads.setReadStates, reads.removeByPageId, feeds.create, feeds.updateByOwner, feeds.deleteByOwner]) {
    expect(write).not.toHaveBeenCalled();
  }
  expect(reads.findOrCreateBaseline).toHaveBeenCalled();
});

it('accepts the two new fields as optional in the response schemas', () => {
  const item = {
    _id: id(1),
    path: '/a',
    createdAt: DATE.toISOString(),
    creator: null,
    lastUpdateUser: null,
    redirectTo: null,
    likerCount: 0,
    seenUsersCount: 0,
    isLiked: false,
    contentType: 'markdown',
    access: null,
  };
  expect(FeedItemSchema.safeParse({ ...item, excerpt: 'x' }).success).toBe(true);
  expect(FeedItemSchema.safeParse(item).success).toBe(true);

  const entry = { feedId: 'f', count: 0, truncated: false };
  const latest = { path: '/a', title: 'a', updatedBy: null, updatedAt: DATE.toISOString() };
  for (const value of [entry, { ...entry, latest: null }, { ...entry, latest }]) expect(FeedUnreadCountSchema.safeParse(value).success).toBe(true);
  for (const missing of Object.keys(latest)) {
    const { [missing as keyof typeof latest]: _omitted, ...rest } = latest;
    expect(FeedUnreadCountSchema.safeParse({ ...entry, latest: rest }).success).toBe(false);
  }
});
