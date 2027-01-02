import type { BookmarkCandidate, BookmarkListRowSource } from 'src/repository/bookmark-repository';
import type { PageListRowSource } from 'src/repository/page-repository';
import type { EnrichedPageListRow } from 'src/service/page-list-relations';
import type { PageCandidateReadAuthorizer } from 'src/service/page-candidate-read-authorizer';
import { PAGE_LIST_USERS as U } from 'src/test/page-list-repository-contract';

import { type BookmarkListDependencies, createBookmarkListServices, matchEnrichedBookmarks, readReadableBookmarks } from './bookmark-list';

const OWNER = U.alice;
const VIEWER = U.bob;
const WINDOW = { limit: 10, offset: 20 } as const;
const page = (id: string): PageListRowSource => ({ id, path: `/p/${id}`, creator: null, lastUpdateUser: null });
const bookmark = (id: string, pageId: string): BookmarkListRowSource => ({
  id,
  user: { kind: 'reference', value: OWNER },
  createdAt: new Date('2026-01-01T00:00:00Z'),
  page: page(pageId),
});

type State = { stored?: BookmarkListRowSource[]; allowed?: (pageId: string) => boolean; total?: number; user?: { id: string; status?: number } | null };

const build = (state: State = {}) => {
  const calls: string[] = [];
  const stored = state.stored ?? [];
  const candidates: BookmarkCandidate[] = stored.map(({ page: { id } }) => ({ pageId: id }));
  const locateWindowByUser = jest.fn(async (_input: { ownerId: string; window: { limit: number; offset: number } }) => (calls.push('locate'), candidates));
  const authorizeCandidates = jest.fn<Promise<readonly BookmarkCandidate[]>, [string, readonly BookmarkCandidate[]]>(async (_actor, given) => {
    calls.push('authorize');
    return given.filter(({ pageId }) => state.allowed?.(pageId) ?? true);
  });
  const completeReadable = jest.fn(async (authorized: readonly BookmarkCandidate[]) => {
    calls.push('complete');
    return stored.filter(({ page: { id } }) => authorized.some(({ pageId }) => pageId === id));
  });
  const countByUserId = jest.fn(async (_userId: string) => (calls.push('count'), state.total ?? stored.length));
  const findByUsername = jest.fn(
    async (_username: string) => (calls.push('user'), state.user === undefined ? { id: OWNER, username: 'owner', status: 2 } : state.user),
  );
  const likes = {
    countByPageIds: jest.fn(async (ids: readonly string[]) => new Map(ids.map((id) => [id, 2]))),
    findLikedPageIds: jest.fn(async (ids: readonly string[]) => new Set(ids.filter((id) => id === 'liked'))),
  };
  const seen = { countByPageIds: jest.fn(async (ids: readonly string[]) => new Map(ids.map((id) => [id, 3]))) };
  const bookmarkAuthorizer: PageCandidateReadAuthorizer<BookmarkCandidate> = { authorizeCandidates };
  const deps: BookmarkListDependencies = {
    users: { findByUsername },
    bookmarks: { countByUserId, locateWindowByUser, completeReadable },
    bookmarkAuthorizer,
    likes,
    seen,
  };
  return {
    deps,
    calls,
    candidates,
    locateWindowByUser,
    authorizeCandidates,
    completeReadable,
    countByUserId,
    findByUsername,
    likes,
    seen,
    services: createBookmarkListServices(deps),
  };
};

describe('readReadableBookmarks', () => {
  it('locates for the owner, authorizes the very candidates for the actor, and completes what was allowed, in that order', async () => {
    const t = build({ stored: [bookmark('b1', 'p1'), bookmark('b2', 'p2')], allowed: (id) => id === 'p2' });
    const rows = await readReadableBookmarks(t.deps, { ownerId: OWNER, actorId: VIEWER, window: WINDOW });
    expect(t.calls).toEqual(['locate', 'authorize', 'complete']);
    expect(t.locateWindowByUser).toHaveBeenCalledWith({ ownerId: OWNER, window: WINDOW });
    expect(t.authorizeCandidates.mock.calls[0][0]).toBe(VIEWER);
    expect(t.authorizeCandidates.mock.calls[0][1]).toBe(t.candidates);
    expect(t.completeReadable.mock.calls[0][0][0]).toBe(t.candidates[1]);
    expect(rows.map(({ id }) => id)).toEqual(['b2']);
  });

  it('authorizes and completes nothing for no candidates, and completes nothing when none is allowed', async () => {
    const none = build();
    expect(await readReadableBookmarks(none.deps, { ownerId: OWNER, actorId: VIEWER, window: WINDOW })).toEqual([]);
    expect(none.calls).toEqual(['locate']);
    const denied = build({ stored: [bookmark('b1', 'p1')], allowed: () => false });
    expect(await readReadableBookmarks(denied.deps, { ownerId: OWNER, actorId: VIEWER, window: WINDOW })).toEqual([]);
    expect(denied.calls).toEqual(['locate', 'authorize']);
  });

  it('lets an authorization failure through', async () => {
    const t = build({ stored: [bookmark('b1', 'p1')] });
    t.authorizeCandidates.mockRejectedValueOnce(new Error('unstable'));
    await expect(readReadableBookmarks(t.deps, { ownerId: OWNER, actorId: VIEWER, window: WINDOW })).rejects.toThrow('unstable');
    expect(t.completeReadable).not.toHaveBeenCalled();
  });
});

describe('matchEnrichedBookmarks', () => {
  const enriched = (id: string, likerCount: number): EnrichedPageListRow => ({ ...page(id), likerCount, seenUsersCount: 0, isLiked: false });

  it('matches each bookmark to its Page by id, keeps the stored order and each own metadata, and drops one without an entry', () => {
    const rows = [bookmark('b1', 'a'), bookmark('b2', 'a'), bookmark('b3', 'gone'), bookmark('b4', 'c')];
    const result = matchEnrichedBookmarks(rows, [enriched('c', 3), enriched('a', 1), enriched('a', 2)]);
    expect(result.map((r) => [r.id, r.page.id, r.page.likerCount])).toEqual([
      ['b1', 'a', 2],
      ['b2', 'a', 2],
      ['b4', 'c', 3],
    ]);
    expect(rows[0].page).not.toHaveProperty('likerCount');
  });
});

describe('bookmark list services', () => {
  it('lists my bookmarks for the actor as owner without looking a user up, and reports the stored total and pager', async () => {
    const t = build({ stored: [bookmark('b1', 'p1')], total: 55 });
    const result = await t.services.listMyBookmarks({ actorId: VIEWER, window: WINDOW });
    expect(t.findByUsername).not.toHaveBeenCalled();
    expect(t.locateWindowByUser).toHaveBeenCalledWith({ ownerId: VIEWER, window: WINDOW });
    expect(t.countByUserId).toHaveBeenCalledWith(VIEWER);
    expect(t.authorizeCandidates.mock.calls[0][0]).toBe(VIEWER);
    expect(result.total).toBe(55);
    expect(result.pager).toEqual({ prev: 10, next: 30, offset: 20 });
    expect(result.rows[0]).toMatchObject({ id: 'b1', page: { id: 'p1', likerCount: 2, seenUsersCount: 3, isLiked: false } });
  });

  it('keeps the owner and the actor apart for another user, and answers user-not-found without reading', async () => {
    const t = build({ stored: [bookmark('b1', 'liked')] });
    const result = await t.services.listUserBookmarks({ actorId: VIEWER, username: 'owner', window: WINDOW });
    expect(result).toMatchObject({ kind: 'ok', rows: [{ page: { isLiked: true } }] });
    expect(t.locateWindowByUser).toHaveBeenCalledWith({ ownerId: OWNER, window: WINDOW });
    expect(t.countByUserId).toHaveBeenCalledWith(OWNER);
    expect(t.likes.findLikedPageIds).toHaveBeenCalledWith(['liked'], VIEWER);
    for (const user of [null, { id: OWNER, status: 1 }, { id: OWNER }]) {
      const missing = build({ stored: [bookmark('b1', 'p1')], user });
      expect(await missing.services.listUserBookmarks({ actorId: VIEWER, username: 'owner', window: WINDOW })).toEqual({ kind: 'user-not-found' });
      expect(missing.calls).toEqual(['user']);
    }
  });

  it('starts the count and the read together, and enriches once with no relation read for no rows', async () => {
    const gates: (() => void)[] = [];
    const started: string[] = [];
    const t = build({ stored: [bookmark('b1', 'p1'), bookmark('b2', 'p1')] });
    t.countByUserId.mockImplementation(async () => (started.push('count'), await new Promise<void>((r) => gates.push(r)), 2));
    t.locateWindowByUser.mockImplementation(async () => (started.push('locate'), await new Promise<void>((r) => gates.push(r)), t.candidates));
    const pending = t.services.listMyBookmarks({ actorId: VIEWER, window: WINDOW });
    await new Promise((resolve) => setImmediate(resolve));
    expect(started.sort()).toEqual(['count', 'locate']);
    gates.forEach((open) => open());
    expect((await pending).rows).toHaveLength(2);
    expect(t.likes.countByPageIds).toHaveBeenCalledTimes(1);
    expect(t.likes.countByPageIds).toHaveBeenCalledWith(['p1']);

    const empty = build({ total: 3 });
    expect((await empty.services.listMyBookmarks({ actorId: VIEWER, window: WINDOW })).total).toBe(3);
    expect(empty.likes.countByPageIds).not.toHaveBeenCalled();
    expect(empty.seen.countByPageIds).not.toHaveBeenCalled();
  });

  it('fails the list when the authorization fails', async () => {
    const t = build({ stored: [bookmark('b1', 'p1')] });
    t.authorizeCandidates.mockRejectedValueOnce(new Error('unstable'));
    await expect(t.services.listMyBookmarks({ actorId: VIEWER, window: WINDOW })).rejects.toThrow('unstable');
  });
});
