import { Types } from 'mongoose';

import type { LikeModel } from 'src/models/like';

import type { LikeRepository } from '../like-repository';

export const createMongooseLikeRepository = (like: LikeModel): LikeRepository => ({
  listByPageId: async (pageId) =>
    (await like.findByPageId(new Types.ObjectId(pageId))).map((row) => ({ userId: row.user.toString(), createdAt: row.createdAt ?? null })),
});
