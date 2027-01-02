import type { UserPageResponse } from '@crowi/api-contract';

import type { GetUserPage, UserPageInput, UserPageResult } from 'src/service/user-page';
import { toBookmarkListRowResponse } from 'src/util/bookmark-list-response';
import { toPageListRowResponse } from 'src/util/page-list-response';
import { toUserPublicResponse } from 'src/util/user-public-response';

import { USER_NOT_FOUND_BODY } from './user-page-list';

export type UserPageHttpResult = { status: 200; body: UserPageResponse } | { status: 404; body: typeof USER_NOT_FOUND_BODY };

export const toUserPageResponse = (result: Extract<UserPageResult, { kind: 'ok' }>): UserPageResponse => ({
  user: toUserPublicResponse(result.user),
  createdPagesCount: result.createdPagesCount,
  bookmarksCount: result.bookmarksCount,
  likesCount: result.likesCount,
  commentsCount: result.commentsCount,
  recentPages: result.recentPages.map(toPageListRowResponse),
  recentBookmarks: result.recentBookmarks.map(({ page, ...metadata }) => toBookmarkListRowResponse(metadata, toPageListRowResponse(page))),
});

// Failures are deliberately not caught here: the registration keeps one try/catch around this call and the
// `c.json` serialization, so a failure in either lands on the same 500.
export const handleUserPage = async (input: UserPageInput, get: GetUserPage): Promise<UserPageHttpResult> => {
  const result = await get(input);
  if (result.kind === 'user-not-found') return { status: 404, body: USER_NOT_FOUND_BODY };
  return { status: 200, body: toUserPageResponse(result) };
};
