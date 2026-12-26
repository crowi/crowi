import { Types } from 'mongoose';

import type { LikeModel } from 'src/models/like';

import type { LikeRepository } from '../like-repository';

export const createMongooseLikeRepository = (like: LikeModel): LikeRepository => ({
  listByPageId: async (pageId) =>
    (await like.findByPageId(new Types.ObjectId(pageId))).map((row) => ({ userId: row.user.toString(), createdAt: row.createdAt ?? null })),
  add: async (pageId, actorId) => {
    const { document, inserted } = await like.add(new Types.ObjectId(pageId), new Types.ObjectId(actorId));
    return { inserted, rowPresent: document != null };
  },
  remove: (pageId, actorId) => like.remove(new Types.ObjectId(pageId), new Types.ObjectId(actorId)),
  existsByPageAndUser: (pageId, actorId) => like.existsByPageAndUser(new Types.ObjectId(pageId), new Types.ObjectId(actorId), { readPreference: 'primary' }),
  // Unlike `listByPageId` above (the connection's default preference), the list responses read these from the primary so a
  // like or unlike the same client just made is already counted.
  countByPageIds: (pageIds) => like.getCountsByPageIds([...pageIds], { readPreference: 'primary' }),
  countByUserId: async (userId) => like.countByUserId(new Types.ObjectId(userId)),
  findLikedPageIds: (pageIds, actorId) => like.getLikedPageIdsByUser([...pageIds], new Types.ObjectId(actorId), { readPreference: 'primary' }),
});
