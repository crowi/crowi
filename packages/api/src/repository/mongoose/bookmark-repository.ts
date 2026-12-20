import { Types } from 'mongoose';

import type { BookmarkModel } from 'src/models/bookmark';

import type { BookmarkRepository } from '../bookmark-repository';

export const createMongooseBookmarkRepository = (bookmarks: BookmarkModel): BookmarkRepository => ({
  countByUserId: async (userId) => bookmarks.countDocuments({ user: new Types.ObjectId(userId) }).exec(),
});
