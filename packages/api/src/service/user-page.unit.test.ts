import type { PageListRowSource } from 'src/repository/page-repository';
import type { UserProfileRow } from 'src/repository/user-repository';
import type { LegacyProfileBookmarkReader, LegacyProfileBookmarkRow } from 'src/service/legacy-profile-bookmark-reader';
import type { PageListReadAuthorizer } from 'src/service/page-list-read-authorizer';
import type { PageListReadScope } from 'src/service/page-list-read-scope';
import { PAGE_LIST_USERS as U } from 'src/test/page-list-repository-contract';

import { createUserPageService, type UserPageDependencies } from './user-page';
import { isViewableUserStatus } from 'src/service/user-profile-status';

const OWNER = U.alice;
const VIEWER = U.bob;
const row = (id: string): PageListRowSource => ({ id, path: `/p/${id}`, creator: null, lastUpdateUser: null });
const scopeOf = (actorId: string, lifecycle: 'live' | 'any' = 'live'): PageListReadScope => ({ kind: 'legacy', authority: 'legacy', actorId, lifecycle });
const bookmarkRow = (id: string, pageId: string, extra: Partial<LegacyProfileBookmarkRow> = {}): LegacyProfileBookmarkRow => ({
  id,
  user: { kind: 'reference', value: OWNER },
  createdAt: new Date('2026-01-01T00:00:00Z'),
  page: row(pageId),
  ...extra,
});
const profile = (status: number | undefined = 2): UserProfileRow => ({ id: OWNER, username: 'owner', status });

type Calls = string[];
const build = (
  overrides: Partial<UserPageDependencies> = {},
  state: { created?: PageListRowSource[]; bookmarks?: LegacyProfileBookmarkRow[]; user?: UserProfileRow | null } = {},
) => {
  const calls: Calls = [];
  const likedBy = new Set<string>();
  const authorizer = jest.fn<ReturnType<PageListReadAuthorizer>, Parameters<PageListReadAuthorizer>>(
    async ({ actorId, lifecycle }) => (calls.push('authorize'), scopeOf(actorId, lifecycle)),
  );
  const listByCreator = jest.fn(
    async (_id: string, _scope: PageListReadScope, _window: { limit: number; offset: number }) => (
      calls.push('created'), { rows: state.created ?? [], total: 42 }
    ),
  );
  const recentBookmarks = jest.fn<ReturnType<LegacyProfileBookmarkReader>, Parameters<LegacyProfileBookmarkReader>>(
    async () => (calls.push('bookmarks'), state.bookmarks ?? []),
  );
  const likes: UserPageDependencies['likes'] = {
    countByUserId: async () => (calls.push('likes-count'), 7),
    countByPageIds: jest.fn(async (ids: readonly string[]) => (calls.push('like-counts'), new Map(ids.map((id) => [id, 2])))),
    findLikedPageIds: jest.fn(async (ids: readonly string[]) => (calls.push('liked'), new Set(ids.filter((id) => likedBy.has(id))))),
  };
  const deps: UserPageDependencies = {
    users: { findByUsername: jest.fn(async () => (calls.push('user'), state.user === undefined ? profile() : state.user)) },
    authorizer,
    pages: { listByCreator },
    bookmarks: { countByUserId: async () => (calls.push('bookmarks-count'), 5) },
    likes,
    seen: { countByPageIds: jest.fn(async (ids: readonly string[]) => (calls.push('seen-counts'), new Map(ids.map((id) => [id, 3])))) },
    comments: { countByCreatorId: async () => (calls.push('comments-count'), 9) },
    recentBookmarks,
    ...overrides,
  };
  return { service: createUserPageService(deps), calls, authorizer, listByCreator, recentBookmarks, likes, likedBy, deps };
};

describe('isViewableUserStatus', () => {
  it.each([
    [2, true],
    [3, true],
    [1, false],
    [4, false],
    [5, false],
    [0, false],
    [99, false],
    [undefined, false],
  ])('status %s is viewable: %s', (status, viewable) => {
    expect(isViewableUserStatus(status)).toBe(viewable);
  });
});

describe('user page service', () => {
  it.each([
    ['unknown', null],
    ['registered', profile(1)],
    ['deleted', profile(4)],
    ['invited', profile(5)],
    ['without a status', { id: OWNER, username: 'owner' }],
  ])('answers user-not-found for a %s user without authorizing, counting or reading', async (_name, user) => {
    const t = build({}, { user });
    expect(await t.service({ username: 'owner', actorId: VIEWER })).toEqual({ kind: 'user-not-found' });
    expect(t.calls).toEqual(['user']);
    expect(t.authorizer).not.toHaveBeenCalled();
  });

  it('shows a profile whose stored username is missing', async () => {
    const { service } = build({}, { user: { id: OWNER, status: 2 } });
    expect((await service({ username: 'owner', actorId: VIEWER })).kind).toBe('ok');
  });

  it('looks the user up once, issues one live scope for the viewer, and starts the four reads before awaiting any', async () => {
    const gates: (() => void)[] = [];
    const wait = () => new Promise<void>((resolve) => gates.push(resolve));
    const started: string[] = [];
    const t = build({
      pages: { listByCreator: jest.fn(async () => (started.push('created'), await wait(), { rows: [], total: 1 })) },
      bookmarks: { countByUserId: async () => (started.push('bookmarks'), await wait(), 1) },
      likes: {
        countByUserId: async () => (started.push('likes'), await wait(), 1),
        countByPageIds: async () => new Map(),
        findLikedPageIds: async () => new Set(),
      },
      comments: { countByCreatorId: async () => (started.push('comments'), await wait(), 1) },
    });
    const pending = t.service({ username: 'owner', actorId: VIEWER });
    await new Promise((resolve) => setImmediate(resolve));
    expect(started.sort()).toEqual(['bookmarks', 'comments', 'created', 'likes']);
    expect(t.recentBookmarks).not.toHaveBeenCalled();
    gates.forEach((open) => open());
    expect((await pending).kind).toBe('ok');
    expect(t.authorizer).toHaveBeenCalledTimes(1);
    expect(t.authorizer).toHaveBeenCalledWith({ actorId: VIEWER, lifecycle: 'live' });
  });

  it('counts for the owner, lists with the viewer scope and a window of ten, and reports the creator total', async () => {
    const t = build({}, { created: [row('c1')] });
    const result = await t.service({ username: 'owner', actorId: VIEWER });
    if (result.kind !== 'ok') throw new Error('expected ok');
    expect(t.listByCreator).toHaveBeenCalledWith(OWNER, expect.objectContaining({ actorId: VIEWER, lifecycle: 'live' }), { limit: 10, offset: 0 });
    expect(t.recentBookmarks).toHaveBeenCalledWith({ ownerId: OWNER, actorId: VIEWER, window: { limit: 10, offset: 0 } });
    expect(result).toMatchObject({ createdPagesCount: 42, bookmarksCount: 5, likesCount: 7, commentsCount: 9 });
  });

  it('reads the recent bookmarks only after every count and the creator list succeeded', async () => {
    const t = build({
      comments: {
        countByCreatorId: async () => {
          throw new Error('count failed');
        },
      },
    });
    await expect(t.service({ username: 'owner', actorId: VIEWER })).rejects.toThrow('count failed');
    expect(t.recentBookmarks).not.toHaveBeenCalled();
  });

  it('rejects a scope issued for another actor or lifecycle before any read', async () => {
    for (const scope of [scopeOf(U.carol), scopeOf(VIEWER, 'any')]) {
      const t = build({ authorizer: async () => scope });
      await expect(t.service({ username: 'owner', actorId: VIEWER })).rejects.toThrow();
      expect(t.listByCreator).not.toHaveBeenCalled();
      expect(t.calls).toEqual(['user']);
    }
  });

  it('keeps the other statistics and the bookmarks when the creator list is empty for the viewer', async () => {
    const t = build({}, { created: [], bookmarks: [bookmarkRow('b1', 'q1')] });
    const result = await t.service({ username: 'owner', actorId: VIEWER });
    if (result.kind !== 'ok') throw new Error('expected ok');
    expect(result.recentPages).toEqual([]);
    expect(result.recentBookmarks.map((entry) => entry.page.id)).toEqual(['q1']);
    expect(result).toMatchObject({ bookmarksCount: 5, likesCount: 7, commentsCount: 9 });
  });

  it('enriches both lists in one batch for the viewer, and a page in both lists is matched by id with each bookmark own metadata', async () => {
    const t = build(
      {},
      {
        created: [row('shared'), row('c2')],
        bookmarks: [bookmarkRow('b1', 'shared'), bookmarkRow('b2', 'shared', { createdAt: null }), bookmarkRow('b3', 'q1')],
      },
    );
    t.likedBy.add('shared');
    const result = await t.service({ username: 'owner', actorId: VIEWER });
    if (result.kind !== 'ok') throw new Error('expected ok');
    expect(t.likes.countByPageIds).toHaveBeenCalledTimes(1);
    expect(t.likes.findLikedPageIds).toHaveBeenCalledWith(['shared', 'c2', 'q1'], VIEWER);
    expect(result.recentPages.map((page) => page.id)).toEqual(['shared', 'c2']);
    expect(result.recentPages[0]).toMatchObject({ isLiked: true, likerCount: 2, seenUsersCount: 3 });
    expect(result.recentBookmarks.map((entry) => [entry.id, entry.page.id, entry.createdAt])).toEqual([
      ['b1', 'shared', new Date('2026-01-01T00:00:00Z')],
      ['b2', 'shared', null],
      ['b3', 'q1', new Date('2026-01-01T00:00:00Z')],
    ]);
    expect(result.recentBookmarks[0].page).toMatchObject({ isLiked: true });
    expect(result.recentBookmarks[2].page).toMatchObject({ isLiked: false });
  });

  it('reads no relations when both lists are empty, and the three reads at most otherwise', async () => {
    const empty = build();
    await empty.service({ username: 'owner', actorId: VIEWER });
    expect(empty.calls.filter((call) => ['like-counts', 'seen-counts', 'liked'].includes(call))).toEqual([]);
    const some = build({}, { created: [row('c1')] });
    await some.service({ username: 'owner', actorId: VIEWER });
    expect(some.calls.filter((call) => ['like-counts', 'seen-counts', 'liked'].includes(call)).sort()).toEqual(['like-counts', 'liked', 'seen-counts']);
  });

  it('keeps concurrent requests of different viewers apart', async () => {
    const t = build({}, { created: [row('c1')] });
    const [a, b] = await Promise.all([t.service({ username: 'owner', actorId: VIEWER }), t.service({ username: 'owner', actorId: U.carol })]);
    expect(a.kind === 'ok' && b.kind === 'ok').toBe(true);
    expect(t.listByCreator.mock.calls.map((call) => call[1].actorId).sort()).toEqual([VIEWER, U.carol].sort());
    expect(t.recentBookmarks.mock.calls.map((call) => call[0].actorId).sort()).toEqual([VIEWER, U.carol].sort());
  });
});
