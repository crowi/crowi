import type { FeedDefinition } from '@crowi/api-contract';
import type { SearchDriver, SearchDriverCapabilities, SearchHits } from '@crowi/plugin-api';

import type { FeedRecord, FeedRepository } from 'src/repository/feed-repository';
import { FeedPageQueryTimeoutError, type PageListRowSource, type PageRepository } from 'src/repository/page-repository';
import type { UserProfileRow } from 'src/repository/user-repository';
import type { FeedRoleActor, FeedRoleCatalog } from 'src/service/feed-role-reader';
import type { PageListReadAuthorizer } from 'src/service/page-list-read-authorizer';
import type { PageListReadScope } from 'src/service/page-list-read-scope';

import { createFeedServices, FEED_WORKSPACE_NOTICE, type FeedServiceDependencies } from './feed';
import { decodeFeedCursor, encodeFeedCursor } from './feed-cursor';

const id = (n: number) => String(n).padStart(24, '0');
const OWNER = id(1);
const OTHER = id(2);
const FEED = id(100);
const DATE = new Date('2026-03-01T00:00:00Z');
const credential = { kind: 'web' as const, scopes: new Set<string>() } as never;

const DEFINITION: FeedDefinition = {
  schemaVersion: 1,
  match: [{ field: 'path', op: 'prefix', values: ['/a'] }],
  sort: { by: 'updatedAt', dir: 'desc' },
};

const withUsers = (users: string[]): FeedDefinition => ({ ...DEFINITION, match: [{ field: 'author', users }] });

const user = (userId: string, username: string, status = 2): UserProfileRow => ({ id: userId, username, name: `Name ${username}`, status });

const record = (extra: Partial<FeedRecord> = {}): FeedRecord => ({
  id: FEED,
  ownerId: OWNER,
  name: 'f',
  description: null,
  visibility: 'private',
  sharedWith: { userIds: [], roleIds: [] },
  definition: DEFINITION,
  createdAt: DATE,
  updatedAt: DATE,
  version: 0,
  ...extra,
});

type SetupOptions = {
  found?: FeedRecord | null;
  users?: UserProfileRow[];
  count?: number;
  rows?: PageListRowSource[];
  hasMore?: boolean;
  catalog?: FeedRoleCatalog;
  members?: Record<string, string[]>;
  /** What the search driver reports; `null` is no driver at all. */
  capabilities?: SearchDriverCapabilities | Error | null;
};

const setup = (options: SetupOptions = {}) => {
  const users = options.users ?? [user(OWNER, 'owner'), user(OTHER, 'other')];
  const feeds = {
    create: jest.fn(async (input) => record({ ...input, id: FEED })),
    findById: jest.fn(async () => (options.found === undefined ? record() : options.found)),
    updateByOwner: jest.fn<ReturnType<FeedRepository['updateByOwner']>, Parameters<FeedRepository['updateByOwner']>>(async (_id, _owner, patch) => ({
      kind: 'updated',
      record: record({ ...(options.found ?? {}), ...patch, version: (options.found?.version ?? 0) + 1 }),
    })),
    deleteByOwner: jest.fn(async () => true),
    deleteVisibleAsAdmin: jest.fn<ReturnType<FeedRepository['deleteVisibleAsAdmin']>, Parameters<FeedRepository['deleteVisibleAsAdmin']>>(async () => ({
      ownerId: OWNER,
    })),
    countByOwner: jest.fn(async () => options.count ?? 0),
    listVisible: jest.fn(async () => ({ rows: [record()], hasMore: false })),
    listVisibleWithDefinition: jest.fn(async () => ({ rows: [record()], hasMore: false })),
  } satisfies FeedRepository;
  const userRepository = {
    findByUsernames: jest.fn(async (names: readonly string[]) => users.filter((u) => names.includes(u.username as string))),
    findByIds: jest.fn(async (ids: readonly string[]) => users.filter((u) => ids.includes(u.id))),
  };
  const pages = {
    findFeedPage: jest.fn(async () => ({ rows: options.rows ?? [], hasMore: options.hasMore ?? false })),
    findFeedCandidates: jest.fn(async () => options.rows ?? []),
    findReadableFeedPositions: jest.fn(async () => []),
    findFeedPageRevisions: jest.fn(async () => ({ rows: [], hasMore: false })),
    readReadablePageRevisions: jest.fn(async () => []),
    countFeedPages: jest.fn<ReturnType<PageRepository['countFeedPages']>, Parameters<PageRepository['countFeedPages']>>(async () => ({
      kind: 'count',
      value: (options.rows ?? []).length,
      capped: false,
    })),
  };
  const reads = {
    findByUserAndPageIds: jest.fn(async () => new Map()),
    setReadState: jest.fn(async () => null),
    setReadStates: jest.fn(async () => undefined),
    findOrCreateBaseline: jest.fn(async ({ baselineAt }: { baselineAt: Date }) => baselineAt),
    removeByPageId: jest.fn(async () => undefined),
  };
  const capabilities = options.capabilities === undefined ? { timeSort: true } : options.capabilities;
  const driver = {
    supportsAuthorizationFilter: true,
    capabilities: jest.fn(async () => {
      if (capabilities instanceof Error) throw capabilities;
      return capabilities as SearchDriverCapabilities;
    }),
    query: jest.fn(async (): Promise<SearchHits> => ({ total: 0, hits: [] })),
  };
  const search = {
    getDriver: jest.fn(() => (capabilities === null ? null : (driver as unknown as SearchDriver))),
    resolveViewer: jest.fn((_scope: PageListReadScope, username: string) => ({
      viewer: { id: OWNER, username },
      authorization: { level: 'read' as const, authority: 'legacy' as const, allowedPolicyIds: [], allowedClaims: [], modelState: 'unavailable' as const },
    })),
  };
  const authorizer = jest.fn<ReturnType<PageListReadAuthorizer>, Parameters<PageListReadAuthorizer>>(async ({ actorId, lifecycle }) => {
    return { kind: 'legacy', authority: 'legacy', actorId, lifecycle } as PageListReadScope;
  });
  const access = { projectCallerAccess: jest.fn(async () => [new Map()]) };
  const relations = {
    likes: { countByPageIds: jest.fn(async () => new Map()), findLikedPageIds: jest.fn(async () => new Set<string>()) },
    seen: { countByPageIds: jest.fn(async () => new Map()) },
  };
  let catalog: FeedRoleCatalog = options.catalog ?? { available: true, roles: [] };
  const roleReader = {
    readCatalog: jest.fn(async (_actor: FeedRoleActor) => catalog),
    readViewerRoleIds: jest.fn(async (_userId: string) => [] as string[]),
    readMembers: jest.fn(async (ids: readonly string[]) => new Map(ids.map((roleId) => [roleId, options.members?.[roleId] ?? []]))),
  };
  const revisions = { findRenderSources: jest.fn(async () => []) };
  const signal = jest.fn<void, Parameters<FeedServiceDependencies['signal']>>();
  const feedNotifications = { findByFeed: jest.fn(async () => null), findByFeeds: jest.fn(async () => []) };
  const deps: FeedServiceDependencies = {
    feeds,
    users: userRepository,
    pages,
    reads,
    revisions,
    authorizer,
    access,
    relations,
    roleReader,
    search,
    signal,
    feedNotifications,
  };
  const setCatalog = (next: FeedRoleCatalog) => {
    catalog = next;
  };
  return { services: createFeedServices(deps), reads, feeds, userRepository, pages, access, roleReader, setCatalog, driver, search, signal, authorizer };
};

const request = (extra: Record<string, unknown> = {}) => ({ name: 'f', visibility: 'private' as const, definition: DEFINITION, ...extra });

describe('createFeed', () => {
  it('stores usernames as ids, resolving them in one batch, and returns current names', async () => {
    const { services, feeds, userRepository } = setup();
    const result = await services.createFeed({
      actorId: OWNER,
      hasRolesReadScope: false,
      request: request({ definition: withUsers(['owner', 'other', 'owner']) }),
    });
    expect(userRepository.findByUsernames).toHaveBeenCalledTimes(1);
    expect(feeds.create.mock.calls[0][0].definition.match[0]).toEqual({ field: 'author', users: [OWNER, OTHER, OWNER] });
    expect(result).toMatchObject({
      kind: 'ok',
      response: {
        feed: {
          owner: { id: OWNER, username: 'owner', name: 'Name owner' },
          definition: { match: [{ users: [{ username: 'owner' }, { username: 'other' }, {}] }] },
        },
      },
    });
  });

  it.each([
    ['unknown', []],
    ['invited', [user(OTHER, 'ghost', 5)]],
    ['pending', [user(OTHER, 'ghost', 1)]],
    ['deleted', [user(OTHER, 'ghost', 4)]],
  ])('gives the same error for an %s user', async (_label, users) => {
    const { services, feeds } = setup({ users });
    const result = await services.createFeed({ actorId: OWNER, hasRolesReadScope: false, request: request({ definition: withUsers(['ghost']) }) });
    expect(result).toEqual({
      kind: 'validation-error',
      details: { fieldErrors: { definition: ['definition.match.0.users.0: no user named "ghost"'] }, formErrors: [] },
    });
    expect(feeds.create).not.toHaveBeenCalled();
  });

  it('keys grammar errors under definition with the dot path', async () => {
    const { services } = setup();
    const result = await services.createFeed({
      actorId: OWNER,
      hasRolesReadScope: false,
      request: request({ definition: { ...DEFINITION, exclude: [{ field: 'text', query: 'x' }] } }),
    });
    expect(result).toMatchObject({ kind: 'validation-error' });
    expect((result as { details: { fieldErrors: Record<string, string[]> } }).details.fieldErrors.definition[0]).toMatch(/^definition\.exclude\.0\.field: /);
  });

  it('refuses a definition that only outgrows the limit once usernames become ids', async () => {
    const many = Array.from({ length: 50 }, (_, i) => `u${i}`);
    const users = many.map((name, i) => user(id(1000 + i), name));
    const definition: FeedDefinition = { ...DEFINITION, match: Array.from({ length: 13 }, () => ({ field: 'author' as const, users: many })) };
    expect(new TextEncoder().encode(JSON.stringify(definition)).length).toBeLessThanOrEqual(16 * 1024);
    const { services } = setup({ users });
    const result = await services.createFeed({ actorId: OWNER, hasRolesReadScope: false, request: request({ definition }) });
    expect(result).toMatchObject({
      kind: 'validation-error',
      details: { fieldErrors: { definition: [expect.stringMatching(/^definition: must be at most/)] } },
    });
  });

  it('stops at 50 feeds', async () => {
    const atCap = setup({ count: 50 });
    const result = await atCap.services.createFeed({ actorId: OWNER, hasRolesReadScope: false, request: request() });
    expect(result).toMatchObject({ kind: 'validation-error', details: { formErrors: [expect.stringContaining('50')] } });
    expect(atCap.feeds.create).not.toHaveBeenCalled();
    expect(await setup({ count: 49 }).services.createFeed({ actorId: OWNER, hasRolesReadScope: false, request: request() })).toMatchObject({ kind: 'ok' });
  });

  it('adds the disclosure notice for a workspace feed only', async () => {
    const shared = await setup().services.createFeed({ actorId: OWNER, hasRolesReadScope: false, request: request({ visibility: 'workspace' }) });
    expect(shared).toMatchObject({ response: { notice: FEED_WORKSPACE_NOTICE } });
    const own = await setup().services.createFeed({ actorId: OWNER, hasRolesReadScope: false, request: request() });
    expect((own as { response: { notice?: string } }).response.notice).toBeUndefined();
  });
});

describe('get / update / delete', () => {
  const run = (found: FeedRecord | null, actorId: string) => {
    const s = setup({ found });
    return {
      s,
      get: () => s.services.getFeed({ actorId, hasRolesReadScope: false, feedId: FEED }),
      update: () => s.services.updateFeed({ actorId, hasRolesReadScope: false, feedId: FEED, request: { name: 'n' } }),
      remove: () => s.services.deleteFeed({ actorId, feedId: FEED }),
    };
  };

  it('hides another user private feed, an unknown feed and a malformed id alike', async () => {
    for (const found of [record(), null]) {
      const { get, update, remove, s } = run(found, OTHER);
      expect([await get(), await update(), await remove()]).toEqual([{ kind: 'not-found' }, { kind: 'not-found' }, { kind: 'not-found' }]);
      expect(s.feeds.updateByOwner).not.toHaveBeenCalled();
      expect(s.feeds.deleteByOwner).not.toHaveBeenCalled();
    }
    const { services, feeds } = setup();
    expect(await services.getFeed({ actorId: OWNER, hasRolesReadScope: false, feedId: 'bad' })).toEqual({ kind: 'not-found' });
    expect(feeds.findById).not.toHaveBeenCalled();
  });

  it('lets anyone read a workspace feed but only its owner change or delete it', async () => {
    const { get, update, remove, s } = run(record({ visibility: 'workspace' }), OTHER);
    const got = await get();
    expect(got).toMatchObject({ kind: 'ok' });
    expect((got as { response: { notice?: string } }).response.notice).toBeUndefined();
    expect([await update(), await remove()]).toEqual([{ kind: 'forbidden' }, { kind: 'forbidden' }]);
    expect(s.userRepository.findByUsernames).not.toHaveBeenCalled();
  });

  it('writes the given keys only, and nothing for an empty request', async () => {
    const found = record({ visibility: 'workspace' });
    const { services, feeds } = setup({ found });
    const noop = await services.updateFeed({ actorId: OWNER, hasRolesReadScope: false, feedId: FEED, request: {} });
    expect(feeds.updateByOwner).not.toHaveBeenCalled();
    expect(noop).toMatchObject({ kind: 'ok', response: { notice: FEED_WORKSPACE_NOTICE } });

    const made = await services.updateFeed({ actorId: OWNER, hasRolesReadScope: false, feedId: FEED, request: { description: null, visibility: 'private' } });
    expect(feeds.updateByOwner).toHaveBeenCalledWith(FEED, OWNER, { description: null, visibility: 'private' }, undefined);
    expect((made as { response: { notice?: string } }).response.notice).toBeUndefined();
  });

  it('reports not-found when the row vanished between the check and the write', async () => {
    const { services, feeds } = setup();
    feeds.updateByOwner.mockResolvedValueOnce({ kind: 'not-found' });
    feeds.deleteByOwner.mockResolvedValueOnce(false);
    expect(await services.updateFeed({ actorId: OWNER, hasRolesReadScope: false, feedId: FEED, request: { name: 'n' } })).toEqual({ kind: 'not-found' });
    expect(await services.deleteFeed({ actorId: OWNER, feedId: FEED })).toEqual({ kind: 'not-found' });
  });

  it('answers not-found for a malformed or missed admin deletion', async () => {
    const { services, feeds } = setup();
    expect(await services.deleteFeedAsAdmin({ actorId: OTHER, feedId: 'nope' })).toEqual({ kind: 'not-found' });
    expect(feeds.deleteVisibleAsAdmin).not.toHaveBeenCalled();
    feeds.deleteVisibleAsAdmin.mockResolvedValueOnce(null);
    expect(await services.deleteFeedAsAdmin({ actorId: OTHER, feedId: FEED })).toEqual({ kind: 'not-found' });
    expect(await services.deleteFeedAsAdmin({ actorId: OTHER, feedId: FEED })).toEqual({ kind: 'ok' });
  });
});

describe('versions and change signals', () => {
  const actor = { actorId: OWNER, hasRolesReadScope: false };
  const update = (s: ReturnType<typeof setup>, body: object) => s.services.updateFeed({ ...actor, feedId: FEED, request: body });

  it('passes the version of the request as the expected one, and answers a conflict with the current feed without a signal', async () => {
    const s = setup();
    expect(await update(s, { name: 'n', version: 0 })).toMatchObject({ kind: 'ok', response: { feed: { version: 1 } } });
    expect(s.feeds.updateByOwner).toHaveBeenLastCalledWith(FEED, OWNER, { name: 'n' }, { expectedVersion: 0 });

    s.signal.mockClear();
    s.feeds.updateByOwner.mockResolvedValueOnce({ kind: 'conflict', record: record({ name: 'theirs', version: 4 }) });
    const result = await update(s, { name: 'mine', version: 3 });
    expect(result).toMatchObject({ kind: 'conflict', response: { feed: { name: 'theirs', version: 4 } } });
    expect(s.signal).not.toHaveBeenCalled();
  });

  it('signals the owner once for an update, a deletion and an admin deletion', async () => {
    const s = setup();
    await update(s, { name: 'n' });
    await s.services.deleteFeed({ actorId: OWNER, feedId: FEED });
    s.feeds.deleteVisibleAsAdmin.mockResolvedValueOnce({ ownerId: OTHER });
    await s.services.deleteFeedAsAdmin({ actorId: OTHER, feedId: FEED });
    expect(s.signal.mock.calls).toEqual([[{ ownerId: OWNER, feedId: FEED }], [{ ownerId: OWNER, feedId: FEED }], [{ ownerId: OTHER, feedId: FEED }]]);
  });

  it('signals nothing for a creation, an empty patch, a refusal or a missed write', async () => {
    const s = setup();
    await s.services.createFeed({ ...actor, request: request() });
    await update(s, {});
    await update(s, { version: 9 });
    await update(s, { definition: withUsers(['nobody']) });
    s.feeds.updateByOwner.mockResolvedValueOnce({ kind: 'not-found' });
    await update(s, { name: 'n' });
    s.feeds.deleteByOwner.mockResolvedValueOnce(false);
    await s.services.deleteFeed({ actorId: OWNER, feedId: FEED });
    s.feeds.deleteVisibleAsAdmin.mockResolvedValueOnce(null);
    await s.services.deleteFeedAsAdmin({ actorId: OTHER, feedId: FEED });
    expect(s.signal).not.toHaveBeenCalled();
    expect(s.feeds.updateByOwner).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['unknown', null, OWNER, { name: 'n', version: 9 }, 'not-found'],
    ['another owner', record({ visibility: 'workspace' }), OTHER, { name: 'n', version: 9 }, 'forbidden'],
    ['an invalid definition', record(), OWNER, { definition: withUsers(['nobody']), version: 9 }, 'validation-error'],
  ] as const)('refuses %s before the version is looked at', async (_name, found, actorId, body, kind) => {
    const s = setup({ found });
    const result = await s.services.updateFeed({ actorId, hasRolesReadScope: false, feedId: FEED, request: body as never });
    expect(result.kind).toBe(kind);
    expect(s.feeds.updateByOwner).not.toHaveBeenCalled();
  });

  it('refuses a keyword definition the search cannot be asked about before the version is looked at', async () => {
    const s = setup({ capabilities: new Error('down') });
    const definition: FeedDefinition = { ...DEFINITION, match: [...DEFINITION.match, { field: 'text', query: 'hello' }] };
    expect(await update(s, { definition, version: 9 })).toEqual({ kind: 'unavailable', keywordUnavailableCode: 'unreachable' });
    expect(s.feeds.updateByOwner).not.toHaveBeenCalled();
  });
});

describe('preview count', () => {
  const actor = { actorId: OWNER, hasRolesReadScope: false };
  const TEXT: FeedDefinition = { ...DEFINITION, match: [...DEFINITION.match, { field: 'text', query: 'hello' }] };
  const row = (n: number) =>
    ({
      id: id(1000 + n),
      path: `/a/${n}`,
      updatedAt: new Date(DATE.getTime() - n * 1000),
      createdAt: DATE,
      creator: null,
      lastUpdateUser: null,
      revision: null,
    }) as unknown as PageListRowSource;
  const preview = (s: ReturnType<typeof setup>, definition = DEFINITION, cursor?: string) =>
    s.services.previewFeed({ ...actor, credential, request: { definition, limit: 4, ...(cursor ? { cursor } : {}) }, now: DATE });
  const countOf = (result: Awaited<ReturnType<typeof preview>>) => (result.kind === 'ok' ? result.response.count : result.kind);

  /** A search engine holding `total` matching pages, all readable. */
  const searching = (total: number) => {
    const rows = Array.from({ length: total }, (_, n) => row(n + 1));
    const s = setup({ rows });
    s.driver.query.mockImplementation((async ({ after, limit }: { after?: { id: string }; limit: number }) => {
      const from = after ? rows.findIndex((r) => r.id === after.id) + 1 : 0;
      const hits = rows.slice(from, from + limit).map((r) => ({ id: r.id, updatedAt: (r.updatedAt as Date).toISOString() }));
      return { total, hits, ...(hits.length === limit ? { next: hits[hits.length - 1] } : {}) };
    }) as never);
    return s;
  };

  it('counts with the scope and plan the items were read with, on the first request only', async () => {
    const s = setup({ rows: [row(1)] });
    expect(countOf(await preview(s))).toEqual({ value: 1, capped: false });
    const items = (s.pages.findFeedPage.mock.calls[0] as unknown as [{ scope: unknown; plan: unknown }])[0];
    expect(s.pages.countFeedPages.mock.calls[0][0].scope).toBe(items.scope);
    expect(s.pages.countFeedPages.mock.calls[0][0].plan).toBe(items.plan);
    expect(s.authorizer).toHaveBeenCalledTimes(1);

    s.pages.countFeedPages.mockClear();
    const next = await preview(s, DEFINITION, encodeFeedCursor({ updatedAt: DATE, id: FEED }));
    expect(next).toMatchObject({ kind: 'ok' });
    expect(countOf(next)).toBeUndefined();
    expect(s.pages.countFeedPages).not.toHaveBeenCalled();
  });

  it.each([
    ['is unknown', async () => ({ kind: 'unknown' }) as const],
    [
      'rejects',
      async () => {
        throw new Error('connection lost');
      },
    ],
  ])('leaves the count out when the count %s, keeping the items', async (_name, failing) => {
    const s = setup({ rows: [row(1)] });
    s.pages.countFeedPages.mockImplementationOnce(failing);
    const result = await preview(s);
    expect(result).toMatchObject({ kind: 'ok', response: { items: [{ path: '/a/1' }] } });
    expect(result).not.toHaveProperty('response.count');
  });

  it('keeps an items timeout unavailable and counts nothing then', async () => {
    const s = setup();
    s.pages.findFeedPage.mockRejectedValueOnce(new FeedPageQueryTimeoutError());
    expect(await preview(s)).toEqual({ kind: 'unavailable' });
    expect(s.pages.countFeedPages).not.toHaveBeenCalled();
  });

  it('uses the items of a keyword evaluation that reached the end, with no further walk', async () => {
    const s = searching(3);
    expect(countOf(await preview(s, TEXT))).toEqual({ value: 3, capped: false });
    expect(s.driver.query).toHaveBeenCalledTimes(1);
    expect(s.pages.countFeedPages).not.toHaveBeenCalled();
  });

  it.each([
    [60, { value: 60, capped: false }],
    [100, { value: 100, capped: false }],
    [101, { value: 100, capped: true }],
  ])('walks further for a keyword feed of %i pages', async (total, expected) => {
    expect(countOf(await preview(searching(total), TEXT))).toEqual(expected);
  });

  it('reports the pages seen as a lower bound when the search calls run out', async () => {
    const s = searching(0);
    const stale = (n: number) => ({ id: id(5000 + n), updatedAt: new Date(DATE.getTime() - n * 1000).toISOString() });
    // Each call returns a full page of which only the first few still exist.
    const rows = Array.from({ length: 5 }, (_, n) => ({ ...row(n), id: id(5000 + n * 200), updatedAt: new Date(DATE.getTime() - n * 200 * 1000) }));
    s.driver.query.mockImplementation((async ({ after, limit }: { after?: { id: string }; limit: number }) => {
      const from = after ? Number(after.id) - 5000 + 1 : 0;
      const hits = Array.from({ length: limit }, (_, i) => stale(from + i));
      return { total: 10_000, hits, next: hits[hits.length - 1] };
    }) as never);
    s.pages.findFeedCandidates.mockImplementation((async ({ candidates }: { candidates: { id: string }[] }) =>
      rows.filter((r) => candidates.some((c) => c.id === r.id))) as never);
    s.pages.findReadableFeedPositions.mockImplementation((async ({ candidates }: { candidates: unknown[] }) => candidates) as never);
    const result = await preview(s, TEXT);
    expect(countOf(result)).toEqual({ value: 5, capped: true });
  });

  it('leaves the count out when the further walk fails', async () => {
    const s = searching(60);
    const serve = s.driver.query.getMockImplementation() as (input: never) => Promise<SearchHits>;
    s.driver.query.mockImplementationOnce(serve as never).mockRejectedValueOnce(new Error('search failed'));
    const result = await preview(s, TEXT);
    expect(result).toMatchObject({ kind: 'ok' });
    expect(result).not.toHaveProperty('response.count');
  });
});

describe('listFeeds and responses', () => {
  it('passes the scope and position to the repository, returns summaries without definitions and resolves owners in one batch', async () => {
    const { services, feeds, userRepository } = setup();
    for (const scope of ['mine', 'shared', 'all'] as const) await services.listFeeds({ actorId: OWNER, query: { scope, limit: 10 } });
    expect(feeds.listVisible.mock.calls.map(([input]) => (input as { scope: string }).scope)).toEqual(['mine', 'shared', 'all']);

    feeds.listVisible.mockResolvedValueOnce({ rows: [record(), record({ id: id(101), ownerId: id(9) })], hasMore: true });
    userRepository.findByIds.mockClear();
    const cursor = encodeFeedCursor({ updatedAt: DATE, id: FEED });
    const result = await services.listFeeds({ actorId: OWNER, query: { scope: 'all', limit: 2, cursor } });
    expect(feeds.listVisible).toHaveBeenLastCalledWith({ actorId: OWNER, scope: 'all', limit: 2, position: { updatedAt: DATE, id: FEED }, roleIds: [] });
    expect(userRepository.findByIds).toHaveBeenCalledTimes(1);
    const response = (result as { response: { feeds: object[]; nextCursor: string } }).response;
    expect(response.feeds[0]).not.toHaveProperty('definition');
    expect(response.feeds[1]).toMatchObject({ owner: { id: id(9), username: '', name: '', deleted: true } });
    expect(decodeFeedCursor(response.nextCursor)).toEqual({ updatedAt: DATE, id: id(101) });
  });

  it('rejects a bad cursor', async () => {
    const { services, feeds } = setup();
    const result = await services.listFeeds({ actorId: OWNER, query: { scope: 'all', limit: 2, cursor: 'AAAA' } });
    expect(result).toMatchObject({ kind: 'validation-error', details: { fieldErrors: { cursor: [expect.any(String)] } } });
    expect(feeds.listVisible).not.toHaveBeenCalled();
  });

  it('resolves definition users to names, tombstones deleted and missing ones and hides roles', async () => {
    const definition: FeedDefinition = { ...DEFINITION, match: [{ field: 'author', users: [OTHER, id(9)], roles: [id(50)] }] };
    const { services } = setup({ found: record({ definition }), users: [user(OWNER, 'owner'), user(OTHER, 'gone', 4)] });
    const result = await services.getFeed({ actorId: OWNER, hasRolesReadScope: false, feedId: FEED });
    expect(result).toMatchObject({
      response: {
        feed: {
          definition: {
            match: [
              {
                users: [
                  { id: OTHER, deleted: true, username: '' },
                  { id: id(9), deleted: true },
                ],
                roles: [{ hidden: true }],
              },
            ],
          },
        },
      },
    });
    expect(result).toMatchObject({ response: { feed: { degraded: { clauses: ['match.0.roles'] } } } });
  });
});

describe('items and preview', () => {
  const row = (n: number): PageListRowSource => ({ id: id(200 + n), path: `/a/${n}`, creator: null, lastUpdateUser: null, updatedAt: DATE });
  const query = { limit: 2 };

  it('reads nothing for a feed the caller cannot see, not even the cursors', async () => {
    const { services, pages } = setup();
    const result = await services.listFeedItems({
      actorId: OTHER,
      hasRolesReadScope: false,
      credential,
      feedId: FEED,
      query: { limit: 2, cursor: 'AAAA' },
      now: DATE,
    });
    expect(result).toEqual({ kind: 'not-found' });
    expect(pages.findFeedPage).not.toHaveBeenCalled();
  });

  it('rejects bad cursor and since together', async () => {
    const { services, pages } = setup();
    const result = await services.listFeedItems({
      actorId: OWNER,
      hasRolesReadScope: false,
      credential,
      feedId: FEED,
      query: { limit: 2, cursor: 'AAAA', since: 'BBBB' },
      now: DATE,
    });
    expect(result).toMatchObject({ details: { fieldErrors: { cursor: [expect.any(String)], since: [expect.any(String)] } } });
    expect(pages.findFeedPage).not.toHaveBeenCalled();
  });

  it('builds cursors from the returned rows: next only with more, newest only without a cursor', async () => {
    const { services, access } = setup({ rows: [row(2), row(1)], hasMore: true });
    const first = await services.listFeedItems({ actorId: OWNER, hasRolesReadScope: false, credential, feedId: FEED, query, now: DATE });
    const response = (first as { response: { items: { access: unknown }[]; nextCursor: string; newestCursor: string } }).response;
    expect(response.items.map((item) => item.access)).toEqual([null, null]);
    expect(decodeFeedCursor(response.nextCursor).id).toBe(row(1).id);
    expect(decodeFeedCursor(response.newestCursor).id).toBe(row(2).id);
    expect(access.projectCallerAccess).toHaveBeenCalledTimes(1);

    const second = await services.listFeedItems({
      actorId: OWNER,
      hasRolesReadScope: false,
      credential,
      feedId: FEED,
      query: { limit: 2, cursor: response.nextCursor },
      now: DATE,
    });
    expect(second).not.toHaveProperty('response.newestCursor');
  });

  it('returns no cursor on an empty page', async () => {
    const result = await setup().services.listFeedItems({ actorId: OWNER, hasRolesReadScope: false, credential, feedId: FEED, query, now: DATE });
    expect(result).toEqual({ kind: 'ok', response: { items: [] } });
  });

  it('previews without touching the feed repository', async () => {
    const { services, feeds, pages } = setup();
    const result = await services.previewFeed({
      actorId: OWNER,
      hasRolesReadScope: false,
      credential,
      request: { definition: DEFINITION, limit: 5 },
      now: DATE,
    });
    expect(result).toMatchObject({ kind: 'ok' });
    for (const method of Object.values(feeds)) expect(method).not.toHaveBeenCalled();
    expect(pages.findFeedPage).toHaveBeenCalledWith(expect.objectContaining({ limit: 5, plan: expect.anything() }));
  });

  it('answers unavailable on a query timeout and passes other errors through', async () => {
    const { services, pages } = setup();
    pages.findFeedPage.mockRejectedValueOnce(new FeedPageQueryTimeoutError());
    expect(await services.listFeedItems({ actorId: OWNER, hasRolesReadScope: false, credential, feedId: FEED, query, now: DATE })).toEqual({
      kind: 'unavailable',
    });
    pages.findFeedPage.mockRejectedValueOnce(new Error('boom'));
    await expect(services.listFeedItems({ actorId: OWNER, hasRolesReadScope: false, credential, feedId: FEED, query, now: DATE })).rejects.toThrow('boom');
  });
});

describe('role conditions', () => {
  const [DEV, OPS, GONE] = [id(50), id(51), id(52)];
  const catalog = (...roles: [string, string][]): FeedRoleCatalog => ({ available: true, roles: roles.map(([roleId, name]) => ({ id: roleId, name })) });
  const withRoles = (match: string[], exclude?: string[]): FeedDefinition => ({
    ...DEFINITION,
    match: [{ field: 'author', roles: match }],
    ...(exclude ? { exclude: [{ field: 'author', roles: exclude }] } : {}),
  });
  const actor = { actorId: OWNER, hasRolesReadScope: false };
  const items = (s: ReturnType<typeof setup>) => s.services.listFeedItems({ ...actor, credential, feedId: FEED, query: { limit: 10 }, now: DATE });
  const planOf = (s: ReturnType<typeof setup>) => (s.pages.findFeedPage.mock.calls as unknown as [{ plan: unknown }][])[0][0].plan;

  it('hides an invisible, missing or inactive role in one shape, on the definition and on the items', async () => {
    const found = record({ definition: withRoles([DEV, OPS, OPS], [GONE]) });
    const s = setup({ found, catalog: catalog([DEV, 'dev']), members: { [DEV]: [OTHER] } });

    const got = await s.services.getFeed({ ...actor, feedId: FEED });
    expect(got).toMatchObject({
      response: {
        feed: {
          definition: {
            match: [{ roles: [{ id: DEV, name: 'dev' }, { hidden: true }, { hidden: true }] }],
            exclude: [{ roles: [{ hidden: true }] }],
          },
          degraded: { clauses: ['match.0.roles', 'exclude.0.roles'] },
        },
      },
    });
    expect(JSON.stringify(got)).not.toContain(OPS);
    expect(JSON.stringify(got)).not.toContain('roleConditionsUnavailable');
    expect(s.roleReader.readMembers).not.toHaveBeenCalled();

    expect(await items(s)).toMatchObject({ response: { degraded: { clauses: ['match.0.roles', 'exclude.0.roles'] } } });
    expect(s.roleReader.readMembers.mock.calls).toEqual([[[DEV]]]);
    expect(planOf(s)).toEqual({
      match: [{ kind: 'user', field: 'creator', userIds: [OTHER] }],
      exclude: [{ kind: 'user', field: 'creator', userIds: [] }],
    });
  });

  it('reports nothing for a visible role without members', async () => {
    const s = setup({ found: record({ definition: withRoles([DEV]) }), catalog: catalog([DEV, 'dev']) });
    const result = await items(s);
    expect((result as { response: { degraded?: unknown } }).response.degraded).toBeUndefined();
    expect(planOf(s)).toMatchObject({ match: [{ userIds: [] }] });
  });

  it('drops a role the reader lost between the membership read and the second catalog read', async () => {
    const s = setup({ found: record({ definition: withRoles([DEV, OPS]) }), members: { [DEV]: [OWNER], [OPS]: [OTHER] } });
    s.roleReader.readCatalog.mockResolvedValueOnce(catalog([DEV, 'dev'], [OPS, 'ops'])).mockResolvedValueOnce(catalog([DEV, 'dev']));
    expect(await items(s)).toMatchObject({ response: { degraded: { clauses: ['match.0.roles'] } } });
    expect(s.roleReader.readCatalog).toHaveBeenCalledTimes(2);
    expect(planOf(s)).toMatchObject({ match: [{ userIds: [OWNER] }] });
  });

  it('reads no catalog and no membership for a feed without roles or a feed the caller cannot see', async () => {
    const free = setup();
    await items(free);
    await free.services.getFeed({ ...actor, feedId: FEED });
    const unseen = setup({ found: record({ ownerId: OTHER, definition: withRoles([DEV]) }) });
    await items(unseen);
    await unseen.services.getFeed({ ...actor, feedId: FEED });
    for (const s of [free, unseen]) {
      expect(s.roleReader.readCatalog).not.toHaveBeenCalled();
      expect(s.roleReader.readMembers).not.toHaveBeenCalled();
    }
  });

  it('expands hundreds of members of only the visible roles in one read', async () => {
    const members = Array.from({ length: 501 }, (_, i) => id(2000 + i));
    const s = setup({
      found: record({ definition: withRoles([DEV], [OPS]) }),
      catalog: catalog([DEV, 'dev'], [OPS, 'ops']),
      members: { [DEV]: members, [OPS]: [] },
    });
    await items(s);
    expect(s.roleReader.readMembers.mock.calls).toEqual([[[DEV, OPS]]]);
    expect(planOf(s)).toMatchObject({ match: [{ userIds: members }] });
    expect(s.pages.findFeedPage).toHaveBeenCalledTimes(1);
  });

  it('passes a failed catalog or membership read on instead of answering an empty result', async () => {
    const found = record({ definition: withRoles([DEV]) });
    for (const method of ['readCatalog', 'readMembers'] as const) {
      const s = setup({ found, catalog: catalog([DEV, 'dev']) });
      s.roleReader[method].mockRejectedValueOnce(new Error(`${method} failed`));
      await expect(items(s)).rejects.toThrow(`${method} failed`);
      expect(s.pages.findFeedPage).not.toHaveBeenCalled();
    }
  });

  it('replaces a driver error of the expanded Page query with a fixed one, and keeps the timeout result', async () => {
    const s = setup({ found: record({ definition: withRoles([DEV]) }), catalog: catalog([DEV, 'dev']) });
    s.pages.findFeedPage.mockRejectedValueOnce(new Error(`bad filter ${OTHER}`));
    const thrown = (await items(s).catch((err: unknown) => err)) as Error & { cause?: unknown };
    expect([thrown.message, thrown.cause]).toEqual(['feed page query failed', undefined]);
    s.pages.findFeedPage.mockRejectedValueOnce(new FeedPageQueryTimeoutError());
    expect(await items(s)).toEqual({ kind: 'unavailable' });
  });

  it('asks no membership under the legacy authority', async () => {
    const s = setup({ found: record({ definition: withRoles([DEV]) }), catalog: { available: false, roles: [] } });
    expect(await items(s)).toMatchObject({ kind: 'validation-error' });
    expect(s.roleReader.readMembers).not.toHaveBeenCalled();
    expect(s.pages.findFeedPage).not.toHaveBeenCalled();
  });
});

describe('keyword conditions', () => {
  const [DEV, OPS] = [id(50), id(51)];
  const TEXT: FeedDefinition = { ...DEFINITION, match: [...DEFINITION.match, { field: 'text', query: 'hello' }] };
  const actor = { actorId: OWNER, hasRolesReadScope: false };
  const create = (s: ReturnType<typeof setup>, definition = TEXT) => s.services.createFeed({ ...actor, request: request({ definition }) });
  const patch = (s: ReturnType<typeof setup>, body: object) => s.services.updateFeed({ ...actor, feedId: FEED, request: body });
  const preview = (s: ReturnType<typeof setup>, definition = TEXT) =>
    s.services.previewFeed({ ...actor, credential, request: { definition, limit: 5 }, now: DATE });
  const items = (s: ReturnType<typeof setup>) => s.services.listFeedItems({ ...actor, credential, feedId: FEED, query: { limit: 5 }, now: DATE });

  const REFUSED = [
    ['unsupported', { timeSort: false }],
    ['rebuild-required', { timeSort: false, timeSortUnavailableReason: 'rebuild-required' }],
    ['not-configured', null],
  ] as const;

  it('searches nothing for a definition without text', async () => {
    const s = setup({ rows: [] });
    await create(s, DEFINITION);
    await patch(s, { definition: DEFINITION });
    await preview(s, DEFINITION);
    await items(s);
    expect(s.search.getDriver).not.toHaveBeenCalled();
    expect(s.driver.capabilities).not.toHaveBeenCalled();
    expect(s.driver.query).not.toHaveBeenCalled();
  });

  it('saves, previews and reads a keyword definition through one capability check per request', async () => {
    const s = setup({ found: record({ definition: TEXT }) });
    expect(await create(s)).toMatchObject({ kind: 'ok', response: { feed: { definition: { match: [{}, { field: 'text', query: 'hello' }] } } } });
    expect(await patch(s, { definition: TEXT })).toMatchObject({ kind: 'ok' });
    expect(await preview(s)).toEqual({ kind: 'ok', response: { items: [], count: { value: 0, capped: false } } });
    expect(await items(s)).toEqual({ kind: 'ok', response: { items: [] } });
    expect(s.driver.capabilities).toHaveBeenCalledTimes(4);
    expect(s.search.getDriver).toHaveBeenCalledTimes(4);
    expect(s.driver.query).toHaveBeenCalledTimes(2);
    expect(s.pages.findFeedPage).not.toHaveBeenCalled();
  });

  it.each(REFUSED)('refuses a %s text definition on write and preview, and marks the clause of a saved one', async (reason, capabilities) => {
    const s = setup({ found: record({ definition: TEXT }), capabilities });
    for (const result of [await create(s), await patch(s, { definition: TEXT }), await preview(s)]) {
      expect(result).toMatchObject({
        kind: 'validation-error',
        keywordUnavailableCode: reason,
        details: { fieldErrors: { definition: [expect.stringMatching(/^definition\.match\.1\.field: /)] } },
      });
    }
    expect(s.feeds.create).not.toHaveBeenCalled();
    expect(s.feeds.updateByOwner).not.toHaveBeenCalled();
    expect(await items(s)).toEqual({ kind: 'ok', response: { items: [], degraded: { clauses: ['match.1'] } } });
    expect(s.driver.query).not.toHaveBeenCalled();
  });

  it('answers unavailable when the engine cannot be asked or the search fails', async () => {
    const down = setup({ found: record({ definition: TEXT }), capabilities: new Error('down') });
    for (const result of [await create(down), await patch(down, { definition: TEXT }), await preview(down), await items(down)]) {
      expect(result).toEqual({ kind: 'unavailable', keywordUnavailableCode: 'unreachable' });
    }
    expect(down.feeds.create).not.toHaveBeenCalled();

    const failing = setup({ found: record({ definition: TEXT }) });
    failing.driver.query.mockRejectedValue(new Error('search failed'));
    expect(await items(failing)).toEqual({ kind: 'unavailable', keywordUnavailableCode: 'unreachable' });
    expect(await preview(failing)).toEqual({ kind: 'unavailable', keywordUnavailableCode: 'unreachable' });
  });

  it.each([
    ...REFUSED,
    ['unreachable', new Error('down')] as const,
  ])('writes name, description and visibility of a feed without a search call while keyword is %s', async (_reason, capabilities) => {
    const s = setup({ found: record({ definition: TEXT, visibility: 'workspace' }), capabilities });
    for (const body of [{ visibility: 'private' }, { name: 'n', description: 'd' }, {}]) expect(await patch(s, body)).toMatchObject({ kind: 'ok' });
    expect(await patch(s, { definition: DEFINITION })).toMatchObject({ kind: 'ok' });
    expect(s.search.getDriver).not.toHaveBeenCalled();
  });

  it('keeps the unknown, private and non-owner answers ahead of the search side', async () => {
    const s = setup({ found: record({ visibility: 'workspace', ownerId: OTHER }), capabilities: new Error('down') });
    expect(await patch(s, { definition: TEXT })).toEqual({ kind: 'forbidden' });
    expect(s.search.getDriver).not.toHaveBeenCalled();
  });

  it('refuses a role condition under the legacy authority before asking about keywords', async () => {
    const definition: FeedDefinition = { ...TEXT, match: [...TEXT.match, { field: 'author', roles: [DEV] }] };
    for (const capabilities of [{ timeSort: true }, null]) {
      const s = setup({ found: record({ definition }), capabilities, catalog: { available: false, roles: [] } });
      for (const result of [await items(s), await preview(s, definition), await create(s, definition)]) {
        expect(result).toMatchObject({ kind: 'validation-error' });
        expect(result).not.toHaveProperty('keywordUnavailableCode');
      }
      expect(s.search.getDriver).not.toHaveBeenCalled();
    }
  });

  it('names a hidden role and an unavailable keyword together', async () => {
    const definition: FeedDefinition = { ...TEXT, match: [...TEXT.match, { field: 'author', roles: [OPS] }] };
    const s = setup({ found: record({ definition }), capabilities: null });
    expect(await items(s)).toEqual({ kind: 'ok', response: { items: [], degraded: { clauses: ['match.2.roles', 'match.1'] } } });
  });

  it('masks a Page read error of a keyword feed with expanded roles', async () => {
    const definition: FeedDefinition = { ...TEXT, match: [...TEXT.match, { field: 'author', roles: [DEV] }] };
    const s = setup({ found: record({ definition }), catalog: { available: true, roles: [{ id: DEV, name: 'dev' }] }, members: { [DEV]: [OTHER] } });
    s.driver.query.mockResolvedValue({ total: 0, hits: [{ id: id(300), path: '/x', updatedAt: '2026-01-01T00:00:00.000Z' }] });
    s.pages.findFeedCandidates.mockRejectedValueOnce(new Error(`bad filter ${OTHER}`));
    await expect(items(s)).rejects.toThrow('feed page query failed');
    s.pages.findFeedCandidates.mockRejectedValueOnce(new FeedPageQueryTimeoutError());
    expect(await items(s)).toEqual({ kind: 'unavailable' });
  });
});

describe('evaluateFeedForDelivery', () => {
  const row = (n: number): PageListRowSource => ({
    id: id(200 + n),
    path: `/a/${n}`,
    creator: null,
    lastUpdateUser: null,
    updatedAt: new Date(DATE.getTime() - n),
  });
  const input = { feed: record(), actorId: OWNER, limit: 2, maxScanRows: 500, now: DATE };

  it('neither reads nor creates read state, and scans past the rows accept drops', async () => {
    const { services, reads, pages } = setup();
    pages.findFeedPage.mockResolvedValueOnce({ rows: [row(1), row(2)], hasMore: true });
    pages.findFeedPage.mockResolvedValueOnce({ rows: [row(3), row(4)], hasMore: true });
    const result = await services.evaluateFeedForDelivery({ ...input, accept: async (pageId) => pageId !== row(1).id && pageId !== row(2).id });
    expect(result).toMatchObject({ kind: 'ok', totalItems: 2, truncated: true, hasRaw: true, newest: { id: row(1).id } });
    for (const method of Object.values(reads)) expect(method).not.toHaveBeenCalled();
    expect(pages.findFeedPage).toHaveBeenCalledTimes(2);
  });

  it('stops at the row limit and reports the rest as truncated', async () => {
    const { services, pages } = setup();
    pages.findFeedPage.mockResolvedValue({ rows: [row(1), row(2)], hasMore: true });
    const result = await services.evaluateFeedForDelivery({ ...input, maxScanRows: 4, accept: async () => false });
    expect(result).toMatchObject({ kind: 'ok', candidates: [], truncated: true, hasRaw: true });
    expect(pages.findFeedPage).toHaveBeenCalledTimes(2);
  });

  it('excludes the given last updater in the query', async () => {
    const { services, pages } = setup();
    await services.evaluateFeedForDelivery({ ...input, excludeLastUpdateUser: OWNER });
    expect(pages.findFeedPage).toHaveBeenCalledWith(
      expect.objectContaining({ plan: expect.objectContaining({ exclude: [{ kind: 'user', field: 'lastUpdateUser', userIds: [OWNER] }] }) }),
    );
  });

  it('answers unavailable on a query timeout', async () => {
    const { services, pages } = setup();
    pages.findFeedPage.mockRejectedValueOnce(new FeedPageQueryTimeoutError());
    expect(await services.evaluateFeedForDelivery(input)).toEqual({ kind: 'unavailable' });
  });
});
