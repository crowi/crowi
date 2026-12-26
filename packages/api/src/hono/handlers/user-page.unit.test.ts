import type { PageListRowSource } from 'src/repository/page-repository';
import type { EnrichedPageListRow } from 'src/service/page-list-relations';
import type { GetUserPage, UserPageResult } from 'src/service/user-page';
import { toBookmarkListRowResponse } from 'src/util/bookmark-list-response';
import { toPageListRowResponse } from 'src/util/page-list-response';
import { toUserPublicResponse } from 'src/util/user-public-response';

import { handleUserPage, toUserPageResponse } from './user-page';
import { USER_NOT_FOUND_BODY } from './user-page-list';

const input = { username: 'alice', actorId: 'a'.repeat(24) } as const;
const getOver =
  (result: UserPageResult): GetUserPage =>
  async () =>
    result;
type Ok = Extract<UserPageResult, { kind: 'ok' }>;

const author = {
  id: 'c'.repeat(24),
  username: 'alice',
  name: 'Alice',
  email: 'alice@example.test',
  image: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  status: 2,
};
const row = (id: string, overrides: Partial<PageListRowSource> = {}): EnrichedPageListRow => ({
  id,
  path: `/user/alice/${id}`,
  creator: author,
  lastUpdateUser: null,
  commentCount: 0,
  createdAt: new Date('2026-01-02T00:00:00Z'),
  likerCount: 1,
  seenUsersCount: 2,
  isLiked: true,
  ...overrides,
});
const ok = (extra: Partial<Ok> = {}): Ok => ({
  kind: 'ok',
  user: { id: author.id, username: 'alice', name: 'Alice', email: 'alice@example.test', status: 2, createdAt: author.createdAt },
  createdPagesCount: 3,
  bookmarksCount: 2,
  likesCount: 1,
  commentsCount: 0,
  recentPages: [],
  recentBookmarks: [],
  ...extra,
});

describe('handleUserPage', () => {
  it('answers 404 with the fixed user-not-found body', async () => {
    expect(await handleUserPage(input, getOver({ kind: 'user-not-found' }))).toEqual({ status: 404, body: USER_NOT_FOUND_BODY });
  });

  it('passes the input on unchanged and answers 200 with every key, arrays included when empty', async () => {
    const get = jest.fn<ReturnType<GetUserPage>, Parameters<GetUserPage>>(async () => ok());
    const result = await handleUserPage(input, get);
    expect(get).toHaveBeenCalledWith(input);
    expect(result.status).toBe(200);
    if (result.status !== 200) return;
    expect(Object.keys(result.body).sort()).toEqual([
      'bookmarksCount',
      'commentsCount',
      'createdPagesCount',
      'likesCount',
      'recentBookmarks',
      'recentPages',
      'user',
    ]);
    expect(result.body).toMatchObject({ createdPagesCount: 3, bookmarksCount: 2, likesCount: 1, commentsCount: 0, recentPages: [], recentBookmarks: [] });
  });

  it('projects the user, the page rows without access, and each bookmark with its own id, user and time', async () => {
    const page = row('b'.repeat(24));
    const stamp = new Date('2026-03-01T00:00:00Z');
    const result = toUserPageResponse(
      ok({
        recentPages: [page],
        recentBookmarks: [
          { id: 'd'.repeat(24), user: { kind: 'user', user: author }, createdAt: stamp, page },
          { id: 'e'.repeat(24), user: { kind: 'reference', value: 'f'.repeat(24) }, createdAt: stamp, page: { ...page, isLiked: false } },
        ],
      }),
    );
    expect(result.user).toEqual(toUserPublicResponse(ok().user));
    expect(result.recentPages).toEqual([toPageListRowResponse(page)]);
    expect(Object.hasOwn(result.recentPages?.[0] as object, 'access')).toBe(false);
    expect(
      result.recentBookmarks?.map((bookmark) => [bookmark._id, typeof bookmark.user === 'string' ? bookmark.user : bookmark.user._id, bookmark.createdAt]),
    ).toEqual([
      ['d'.repeat(24), author.id, stamp.toISOString()],
      ['e'.repeat(24), 'f'.repeat(24), stamp.toISOString()],
    ]);
    expect(result.recentBookmarks?.[0]).toEqual(
      toBookmarkListRowResponse({ id: 'd'.repeat(24), user: { kind: 'user', user: author }, createdAt: stamp }, toPageListRowResponse(page)),
    );
    expect(result.recentBookmarks?.[1].page.isLiked).toBe(false);
  });

  it('keeps a missing user email, revision and timestamps as the projection defaults them, and a deleted author blanked', async () => {
    const page = row('b'.repeat(24), { creator: { ...author, status: 4 }, createdAt: null, revision: undefined });
    const result = toUserPageResponse(ok({ recentPages: [page], user: { id: author.id, status: 2 } }));
    expect(result.user.username).toBe('');
    expect(result.recentPages?.[0].creator).toMatchObject({ deleted: true, username: '' });
    expect(result.recentPages?.[0].revision).toBeUndefined();
    expect(typeof result.recentPages?.[0].createdAt).toBe('string');
  });

  it('lets a service failure and a projection failure reach the route', async () => {
    await expect(handleUserPage(input, async () => Promise.reject(new Error('service down')))).rejects.toThrow('service down');
    const broken = ok({ recentPages: [null as unknown as EnrichedPageListRow] });
    await expect(handleUserPage(input, getOver(broken))).rejects.toThrow();
  });
});
