import { Types } from 'mongoose';

import type { ActivityModel } from 'src/models/activity';
import ActivityDefine from 'src/util/activity-define';

import type { ActivityRepository } from '../activity-repository';

export const createMongooseActivityRepository = (activities: ActivityModel): ActivityRepository => ({
  listPageLikeTimestamps: async (pageId, userIds) => {
    const rows = await activities
      .find({
        target: new Types.ObjectId(pageId),
        targetModel: ActivityDefine.MODEL_PAGE,
        action: ActivityDefine.ACTION_LIKE,
        user: { $in: userIds.map((id) => new Types.ObjectId(id)) },
      })
      .select('user createdAt')
      .lean();
    // Legacy rows may hold `0` or an empty string; they carry no usable time.
    return rows.map((row) => ({ userId: String(row.user), createdAt: row.createdAt ? (row.createdAt as Date) : null }));
  },
});
