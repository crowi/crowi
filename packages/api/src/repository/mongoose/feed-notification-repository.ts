import { Types } from 'mongoose';

import type { FeedNotificationDocument, FeedNotificationModel } from 'src/models/feed-notification';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';
import { isValidObjectId } from 'src/util/object-id';

import type { FeedNotificationRecord, FeedNotificationRepository, FeedNotificationSettingsWrite } from '../feed-notification-repository';
import { cursorFields, cursorOf } from './feed-cursor-fields';

type Row = Omit<FeedNotificationDocument, keyof import('mongoose').Document> & { _id: Types.ObjectId };

const toRecord = (row: Row): FeedNotificationRecord => ({
  id: row._id.toHexString(),
  feedId: row.feed.toHexString(),
  enabled: row.enabled,
  // Rows written without `isPrivate` hold a public channel.
  channel: row.channel ? { ...row.channel, isPrivate: row.channel.isPrivate === true } : null,
  timing: row.timing,
  timeOfDay: row.timeOfDay,
  timeZone: row.timeZone,
  content: row.content,
  pageScope: row.pageScope,
  enabledAt: row.enabledAt ?? null,
  scheduleChangedAt: row.scheduleChangedAt ?? null,
  cursor: cursorOf(row),
  lastSentAt: row.lastSentAt ?? null,
  paused: row.paused ?? null,
  consecutiveFailures: row.consecutiveFailures ?? 0,
  consecutivePermanentFailures: row.consecutivePermanentFailures ?? 0,
  retryNotBefore: row.retryNotBefore ?? null,
  lastFailure: (row.lastFailure as FeedNotificationRecord['lastFailure']) ?? null,
  lastTestAt: row.lastTestAt ?? null,
});

const toSet = ({ cursor, ...set }: FeedNotificationSettingsWrite): Record<string, unknown> => ({
  ...set,
  ...(cursor !== undefined ? cursorFields(cursor) : {}),
});

export const createMongooseFeedNotificationRepository = (model: FeedNotificationModel): FeedNotificationRepository => {
  const feedFilter = (feedId: string) => ({ feed: new Types.ObjectId(feedId) });
  const update = async (filter: Record<string, unknown>, change: Record<string, unknown>): Promise<boolean> =>
    (await model.updateOne(filter, change).exec()).matchedCount > 0;

  return {
    findByFeed: async (feedId) => {
      if (!isValidObjectId(feedId)) return null;
      const row = await model.findOne(feedFilter(feedId)).lean().exec();
      return row ? toRecord(row as unknown as Row) : null;
    },
    findByFeeds: async (feedIds) => {
      const ids = feedIds.filter(isValidObjectId).map((id) => new Types.ObjectId(id));
      if (ids.length === 0) return [];
      const rows = await model
        .find({ feed: { $in: ids } })
        .lean()
        .exec();
      return rows.map((row) => toRecord(row as unknown as Row));
    },
    saveSettings: async ({ feedId, expectedEnabled, set }) => {
      try {
        const row = await model
          .findOneAndUpdate({ ...feedFilter(feedId), enabled: expectedEnabled }, { $set: toSet(set) }, { upsert: true, returnDocument: 'after' })
          .lean()
          .exec();
        return row ? toRecord(row as unknown as Row) : null;
      } catch (err) {
        if (isDuplicateKeyError(err)) return null;
        throw err;
      }
    },
    updateChannelPrivacy: ({ feedId, channelId, isPrivate, name }) =>
      update(
        { ...feedFilter(feedId), 'channel.id': channelId },
        { $set: { 'channel.isPrivate': isPrivate, ...(name !== undefined ? { 'channel.name': name } : {}) } },
      ),
    findEnabled: async ({ afterId, limit }) => {
      const rows = await model
        .find({ enabled: true, paused: null, ...(afterId ? { _id: { $gt: new Types.ObjectId(afterId) } } : {}) })
        .sort({ _id: 1 })
        .limit(limit)
        .lean()
        .exec();
      return rows.map((row) => toRecord(row as unknown as Row));
    },
    advanceCursor: ({ feedId, from, to }) => update({ ...feedFilter(feedId), ...cursorFields(from) }, { $set: cursorFields(to) }),
    recordFailure: async ({ feedId, code, at, permanent, pauseAfter, retryNotBeforeFor }) => {
      const row = await model
        .findOneAndUpdate(
          feedFilter(feedId),
          { $inc: { consecutiveFailures: 1, ...(permanent ? { consecutivePermanentFailures: 1 } : {}) }, $set: { lastFailure: { at, code } } },
          { returnDocument: 'after' },
        )
        .lean()
        .exec();
      if (!row) return { pausedNow: false };
      const record = toRecord(row as unknown as Row);
      await update(feedFilter(feedId), { $set: { retryNotBefore: retryNotBeforeFor(record.consecutiveFailures) } });
      if (!permanent || record.consecutivePermanentFailures < pauseAfter) return { pausedNow: false };
      const pausedNow = await update({ ...feedFilter(feedId), enabled: true, paused: null }, { $set: { paused: { reason: 'failed', at } } });
      return { pausedNow };
    },
    recordProblem: async ({ feedId, code, at }) => {
      await update(feedFilter(feedId), { $set: { lastFailure: { at, code } } });
    },
    clearFailure: async ({ feedId, sentAt }) => {
      await update(feedFilter(feedId), {
        $set: { consecutiveFailures: 0, consecutivePermanentFailures: 0, lastFailure: null, retryNotBefore: null, lastSentAt: sentAt },
      });
    },
    claimTestSend: ({ feedId, now, cooldownMs }) =>
      update(
        { ...feedFilter(feedId), $or: [{ lastTestAt: null }, { lastTestAt: { $lte: new Date(now.getTime() - cooldownMs) } }] },
        { $set: { lastTestAt: now } },
      ),
    resume: async ({ feedId, now }) => {
      const row = await model
        .findOneAndUpdate(
          feedFilter(feedId),
          {
            $set: {
              paused: null,
              consecutiveFailures: 0,
              consecutivePermanentFailures: 0,
              lastFailure: null,
              retryNotBefore: null,
              scheduleChangedAt: now,
            },
          },
          { returnDocument: 'after' },
        )
        .lean()
        .exec();
      return row ? toRecord(row as unknown as Row) : null;
    },
    removeByFeed: async (feedId) => {
      if (isValidObjectId(feedId)) await model.deleteMany(feedFilter(feedId)).exec();
    },
  };
};
