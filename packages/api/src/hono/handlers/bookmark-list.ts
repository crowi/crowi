import type { ListMyBookmarksResponse, UserBookmarksResponse } from '@crowi/api-contract';

import type { BookmarkListResult, ListMyBookmarks, ListUserBookmarks, MyBookmarksInput, UserBookmarksInput } from 'src/service/bookmark-list';
import { toBookmarkListRowResponse } from 'src/util/bookmark-list-response';
import { toPageListRowResponse } from 'src/util/page-list-response';

import { USER_NOT_FOUND_BODY } from './user-page-list';

export type UserBookmarksHttpResult = { status: 200; body: UserBookmarksResponse } | { status: 404; body: typeof USER_NOT_FOUND_BODY };

export const toBookmarkListResponse = (result: BookmarkListResult): ListMyBookmarksResponse => ({
  bookmarks: result.rows.map(({ page, ...metadata }) => toBookmarkListRowResponse(metadata, toPageListRowResponse(page))),
  pager: result.pager,
  total: result.total,
});

// Failures are deliberately not caught here: the registration keeps one try/catch around this call and the
// `c.json` serialization, so a failure in either lands on the same 500.
export const handleMyBookmarks = async (input: MyBookmarksInput, list: ListMyBookmarks): Promise<ListMyBookmarksResponse> =>
  toBookmarkListResponse(await list(input));

export const handleUserBookmarks = async (input: UserBookmarksInput, list: ListUserBookmarks): Promise<UserBookmarksHttpResult> => {
  const result = await list(input);
  if (result.kind === 'user-not-found') return { status: 404, body: USER_NOT_FOUND_BODY };
  return { status: 200, body: toBookmarkListResponse(result) };
};
