import { Types } from 'mongoose';

import type { FeedNotificationPrefDocument, FeedNotificationPrefModel } from 'src/models/feed-notification-pref';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';
import { isValidObjectId } from 'src/util/object-id';

import type { FeedNotificationPrefRecord, FeedNotificationPrefRepository } from '../feed-notification-pref-repository';
import { cursorFields, cursorOf } from './feed-cursor-fields';

type Row = Omit<FeedNotificationPrefDocument, keyof import('mongoose').Document> & { _id: Types.ObjectId };

const toRecord = (row: Row): FeedNotificationPrefRecord => ({
  id: row._id.toHexString(),
  userId: row.user.toHexString(),
  feedId: row.feed.toHexString(),
  enabled: row.enabled,
  enabledAt: row.enabledAt ?? null,
  cursor: cursorOf(row),
  lastNotifiedAt: row.lastNotifiedAt ?? null,
});

export const createMongooseFeedNotificationPrefRepository = (model: FeedNotificationPrefModel): FeedNotificationPrefRepository => {
  const rowFilter = (userId: string, feedId: string) => ({ user: new Types.ObjectId(userId), feed: new Types.ObjectId(feedId) });
  return {
    findByUserAndFeed: async (userId, feedId) => {
      if (!isValidObjectId(userId) || !isValidObjectId(feedId)) return null;
      const row = await model.findOne(rowFilter(userId, feedId)).lean().exec();
      return row ? toRecord(row as unknown as Row) : null;
    },
    setEnabled: async ({ userId, feedId, enabled, now }) => {
      const change = { $set: { enabled, enabledAt: enabled ? now : null, ...cursorFields(null) } };
      try {
        // Matching only a row in the other state keeps a repeated value from moving `enabledAt`; turning off needs no row.
        await model.updateOne({ ...rowFilter(userId, feedId), enabled: { $ne: enabled } }, change, { upsert: enabled }).exec();
      } catch (err) {
        if (!isDuplicateKeyError(err)) throw err;
      }
    },
    findEnabledByFeed: async (feedId) => {
      const rows = await model
        .find({ feed: new Types.ObjectId(feedId), enabled: true })
        .sort({ _id: 1 })
        .lean()
        .exec();
      return rows.map((row) => toRecord(row as unknown as Row));
    },
    listEnabledFeedIds: async () => (await model.distinct('feed', { enabled: true }).exec()).map(String),
    advanceCursor: async ({ userId, feedId, from, to }) =>
      (await model.updateOne({ ...rowFilter(userId, feedId), ...cursorFields(from) }, { $set: cursorFields(to) }).exec()).matchedCount > 0,
    markNotified: async ({ userId, feedId, at }) => {
      await model.updateOne(rowFilter(userId, feedId), { $set: { lastNotifiedAt: at } }).exec();
    },
    removeByFeed: async (feedId) => {
      if (isValidObjectId(feedId)) await model.deleteMany({ feed: new Types.ObjectId(feedId) }).exec();
    },
  };
};
