import type { PageListRowSource } from 'src/repository/page-repository';
import type { UserProfileRow } from 'src/repository/user-repository';
import type { BookmarkCandidate, BookmarkListRowSource } from 'src/repository/bookmark-repository';
import type { PageCandidateReadAuthorizer } from 'src/service/page-candidate-read-authorizer';
import type { PageListReadAuthorizer } from 'src/service/page-list-read-authorizer';
import type { PageListReadScope } from 'src/service/page-list-read-scope';
import { PAGE_LIST_USERS as U } from 'src/test/page-list-repository-contract';

import { createUserPageService, type UserPageDependencies } from './user-page';
import { isViewableUserStatus } from 'src/service/user-profile-status';

const OWNER = U.alice;
const VIEWER = U.bob;
const row = (id: string): PageListRowSource => ({ id, path: `/p/${id}`, creator: null, lastUpdateUser: null });
const scopeOf = (actorId: string, lifecycle: 'live' | 'any' = 'live'): PageListReadScope => ({ kind: 'legacy', authority: 'legacy', actorId, lifecycle });
const bookmarkRow = (id: string, pageId: string, extra: Partial<BookmarkListRowSource> = {}): BookmarkListRowSource => ({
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
  state: { created?: PageListRowSource[]; bookmarks?: BookmarkListRowSource[]; user?: UserProfileRow | null } = {},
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
  // The stored window: one candidate per row, authorized as a whole and completed to the rows given.
  const candidates: BookmarkCandidate[] = (state.bookmarks ?? []).map(({ page }) => ({ pageId: page.id }));
  const recentBookmarks = jest.fn(async (_input: { ownerId: string; window: { limit: number; offset: number } }) => (calls.push('bookmarks'), candidates));
  const authorizeCandidates = jest.fn<Promise<readonly BookmarkCandidate[]>, [string, readonly BookmarkCandidate[]]>(
    async (_actorId, given) => (calls.push('bookmarks-authorize'), given),
  );
  const completeReadable = jest.fn(async (_authorized: readonly BookmarkCandidate[]) => (calls.push('bookmarks-complete'), state.bookmarks ?? []));
  const bookmarkAuthorizer: PageCandidateReadAuthorizer<BookmarkCandidate> = { authorizeCandidates };
  const likes: UserPageDependencies['likes'] = {
    countByUserId: async () => (calls.push('likes-count'), 7),
    countByPageIds: jest.fn(async (ids: readonly string[]) => (calls.push('like-counts'), new Map(ids.map((id) => [id, 2])))),
    findLikedPageIds: jest.fn(async (ids: readonly string[]) => (calls.push('liked'), new Set(ids.filter((id) => likedBy.has(id))))),
  };
  const deps: UserPageDependencies = {
    users: { findByUsername: jest.fn(async () => (calls.push('user'), state.user === undefined ? profile() : state.user)) },
    authorizer,
    pages: { listByCreator },
    bookmarks: { countByUserId: async () => (calls.push('bookmarks-count'), 5), locateWindowByUser: recentBookmarks, completeReadable },
    bookmarkAuthorizer,
    likes,
    seen: { countByPageIds: jest.fn(async (ids: readonly string[]) => (calls.push('seen-counts'), new Map(ids.map((id) => [id, 3])))) },
    comments: { countByCreatorId: async () => (calls.push('comments-count'), 9) },
    ...overrides,
  };
  return {
    service: createUserPageService(deps),
    calls,
    authorizer,
    listByCreator,
    recentBookmarks,
    authorizeCandidates,
    completeReadable,
    candidates,
    likes,
    likedBy,
    deps,
  };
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

  it('looks the user up once, issues one live scope for the viewer, and starts the five reads before awaiting any', async () => {
    const gates: (() => void)[] = [];
    const wait = () => new Promise<void>((resolve) => gates.push(resolve));
    const started: string[] = [];
    const t = build({
      pages: { listByCreator: jest.fn(async () => (started.push('created'), await wait(), { rows: [], total: 1 })) },
      bookmarks: {
        countByUserId: async () => (started.push('bookmarks'), await wait(), 1),
        locateWindowByUser: async () => (started.push('recent'), await wait(), []),
        completeReadable: async () => [],
      },
      likes: {
        countByUserId: async () => (started.push('likes'), await wait(), 1),
        countByPageIds: async () => new Map(),
        findLikedPageIds: async () => new Set(),
      },
      comments: { countByCreatorId: async () => (started.push('comments'), await wait(), 1) },
    });
    const pending = t.service({ username: 'owner', actorId: VIEWER });
    await new Promise((resolve) => setImmediate(resolve));
    expect(started.sort()).toEqual(['bookmarks', 'comments', 'created', 'likes', 'recent']);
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
    expect(t.recentBookmarks).toHaveBeenCalledWith({ ownerId: OWNER, window: { limit: 10, offset: 0 } });
    expect(result).toMatchObject({ createdPagesCount: 42, bookmarksCount: 5, likesCount: 7, commentsCount: 9 });
  });

  it('authorizes the bookmark candidates for the viewer on their own, not through the creator list scope', async () => {
    const t = build({}, { bookmarks: [bookmarkRow('b1', 'q1')] });
    await t.service({ username: 'owner', actorId: VIEWER });
    expect(t.authorizeCandidates).toHaveBeenCalledTimes(1);
    expect(t.authorizeCandidates).toHaveBeenCalledWith(VIEWER, t.candidates);
    expect(t.authorizeCandidates.mock.calls[0][1][0]).toBe(t.candidates[0]);
    expect(t.completeReadable.mock.calls[0][0][0]).toBe(t.candidates[0]);
  });

  it('keeps the profile failing when a read fails', async () => {
    const t = build({
      comments: {
        countByCreatorId: async () => {
          throw new Error('count failed');
        },
      },
    });
    await expect(t.service({ username: 'owner', actorId: VIEWER })).rejects.toThrow('count failed');
  });

  it('rejects a scope issued for another actor or lifecycle before any read', async () => {
    for (const scope of [scopeOf(U.carol), scopeOf(VIEWER, 'any')]) {
      const t = build({ authorizer: async () => scope });
      await expect(t.service({ username: 'owner', actorId: VIEWER })).rejects.toThrow();
      expect(t.listByCreator).not.toHaveBeenCalled();
      expect(t.recentBookmarks).not.toHaveBeenCalled();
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
    expect(t.recentBookmarks).toHaveBeenCalledTimes(2);
  });
});
