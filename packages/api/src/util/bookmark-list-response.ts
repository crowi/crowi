import type { BookmarkListRow, PageListRow } from '@crowi/api-contract';

import type { BookmarkListMetadata } from 'src/repository/bookmark-repository';
import { toISOStringOrNull, toNormalizedPageUser } from 'src/util/response-fields';

/** A stored bookmark's id, user and time as response fields. A bookmark without a time is stamped now. */
export const toBookmarkMetadataResponse = (metadata: BookmarkListMetadata): Pick<BookmarkListRow, '_id' | 'user' | 'createdAt'> => ({
  _id: metadata.id,
  user: metadata.user.kind === 'user' ? toNormalizedPageUser(metadata.user.user) : metadata.user.value,
  createdAt: toISOStringOrNull(metadata.createdAt) || new Date().toISOString(),
});

/** A stored bookmark and its already-projected Page as a list row. */
export const toBookmarkListRowResponse = (metadata: BookmarkListMetadata, page: PageListRow): BookmarkListRow => ({
  ...toBookmarkMetadataResponse(metadata),
  page,
});
