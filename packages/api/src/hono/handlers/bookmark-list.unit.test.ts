import type { BookmarkListResult, ListMyBookmarks, ListUserBookmarks } from 'src/service/bookmark-list';

import { handleMyBookmarks, handleUserBookmarks, toBookmarkListResponse } from './bookmark-list';
import { USER_NOT_FOUND_BODY } from './user-page-list';

const input = { actorId: 'a'.repeat(24), window: { limit: 10, offset: 0 } } as const;
const pager = { prev: null, next: null, offset: 0 };
const result = (rows: BookmarkListResult['rows'], total = rows.length): BookmarkListResult => ({ rows, total, pager });
const page = { id: 'p'.repeat(24), path: '/p', creator: null, lastUpdateUser: null, likerCount: 1, seenUsersCount: 2, isLiked: true };

describe('toBookmarkListResponse', () => {
  it('keeps the stored total and the pager, projects each row, and states no access', () => {
    const response = toBookmarkListResponse(
      result(
        [
          { id: 'b1', user: { kind: 'reference', value: 'u'.repeat(24) }, createdAt: new Date('2026-01-01T00:00:00Z'), page },
          { id: 'b2', user: { kind: 'reference', value: 'u'.repeat(24) }, createdAt: null, page },
        ],
        40,
      ),
    );
    expect(response.total).toBe(40);
    expect(response.pager).toBe(pager);
    expect(response.bookmarks[0]).toMatchObject({ _id: 'b1', user: 'u'.repeat(24), createdAt: '2026-01-01T00:00:00.000Z', page: { _id: page.id, path: '/p' } });
    expect(Number.isNaN(Date.parse(response.bookmarks[1].createdAt))).toBe(false);
    expect(response.bookmarks[0].page).not.toHaveProperty('access');
  });

  it('answers an empty list', () => {
    expect(toBookmarkListResponse(result([], 0))).toEqual({ bookmarks: [], pager, total: 0 });
  });
});

describe('handleMyBookmarks / handleUserBookmarks', () => {
  it('passes the input on unchanged and lets a failure through', async () => {
    const list = jest.fn<ReturnType<ListMyBookmarks>, Parameters<ListMyBookmarks>>(async () => result([]));
    await handleMyBookmarks(input, list);
    expect(list).toHaveBeenCalledWith(input);
    await expect(handleMyBookmarks(input, async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
  });

  it('answers 404 with the fixed body, or 200 with the list', async () => {
    const userInput = { ...input, username: 'alice' };
    const missing: ListUserBookmarks = async () => ({ kind: 'user-not-found' });
    expect(await handleUserBookmarks(userInput, missing)).toEqual({ status: 404, body: USER_NOT_FOUND_BODY });
    const found: ListUserBookmarks = async () => ({ kind: 'ok', ...result([]) });
    expect(await handleUserBookmarks(userInput, found)).toEqual({ status: 200, body: { bookmarks: [], pager, total: 0 } });
    await expect(handleUserBookmarks(userInput, async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
  });
});
