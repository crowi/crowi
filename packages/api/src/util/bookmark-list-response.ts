import type { BookmarkListRow, PageListRow } from '@crowi/api-contract';

import type { BookmarkListMetadata } from 'src/repository/bookmark-repository';
import { toISOStringOrNull, toNormalizedPageUser } from 'src/util/response-fields';

/** A stored bookmark and its already-projected Page as a list row. A bookmark without a time is stamped now. */
export const toBookmarkListRowResponse = (metadata: BookmarkListMetadata, page: PageListRow): BookmarkListRow => ({
  _id: metadata.id,
  user: metadata.user.kind === 'user' ? toNormalizedPageUser(metadata.user.user) : metadata.user.value,
  createdAt: toISOStringOrNull(metadata.createdAt) || new Date().toISOString(),
  page,
});
