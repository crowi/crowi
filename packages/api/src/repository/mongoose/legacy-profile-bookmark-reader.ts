import { Types } from 'mongoose';

import type { BookmarkModel } from 'src/models/bookmark';
import type { LegacyProfileBookmarkReader } from 'src/service/legacy-profile-bookmark-reader';
import { toPageListRowSource } from 'src/util/page-response';
import { toBookmarkListMetadata } from 'src/util/ts-rest-helpers';

export const createMongooseLegacyProfileBookmarkReader =
  (bookmarks: BookmarkModel): LegacyProfileBookmarkReader =>
  async ({ ownerId, actorId, window }) => {
    const { data } = await bookmarks.findByUserId(new Types.ObjectId(ownerId), window, { _id: new Types.ObjectId(actorId) });
    return data.flatMap((bookmark) => {
      if (!bookmark.page) return [];
      const stored = bookmark.toObject() as { _id: Types.ObjectId; user: unknown; createdAt?: Date | null };
      // The model populated this Page; a bare reference here would break the contract, so it fails instead of being listed.
      if (bookmark.page instanceof Types.ObjectId) throw new Error('a bookmark Page was not populated');
      return [{ ...toBookmarkListMetadata(stored), page: toPageListRowSource(bookmark.page) }];
    });
  };
