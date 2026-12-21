/**
 * The bookmark serializer the add-bookmark response uses.
 */
import type { Types } from 'mongoose';

import type { BookmarkDocument } from 'src/models/bookmark';
import { type EnrichedPage, type PageLike, pageToListRowResponse } from 'src/util/page-response';
import { toBookmarkListRowResponse } from 'src/util/bookmark-list-response';
import { type PopulatedUser, toBookmarkListMetadata } from 'src/util/ts-rest-helpers';

export interface BookmarkLike {
  _id: Types.ObjectId | string;
  page?: PageLike | null;
  user: PopulatedUser | Types.ObjectId | string;
  createdAt?: Date;
  toObject?: () => BookmarkLike;
}

/**
 * Serialize a Bookmark document into the wire shape, with the page as a
 * body-less list row. `bookmark` supplies `_id` / `user` / `createdAt` only —
 * `page` is NEVER read off `bookmark.page` (or its `toObject()`
 * re-serialization, which drops the enrichment fields `Object.assign`-mutated
 * onto a populated Page document); it always comes from `enrichedPage`,
 * resolved by the caller via `populatePageRelationData` and matched to this
 * bookmark by page id.
 */
export const bookmarkToListRowResponse = (bookmark: BookmarkDocument | BookmarkLike, enrichedPage: EnrichedPage) => {
  const obj: BookmarkLike =
    typeof (bookmark as BookmarkDocument).toObject === 'function' ? (bookmark as BookmarkDocument).toObject() : (bookmark as BookmarkLike);
  return toBookmarkListRowResponse(toBookmarkListMetadata(obj), pageToListRowResponse(enrichedPage));
};
