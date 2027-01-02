import { Types } from 'mongoose';

import type { FeedDeliveryDocument, FeedDeliveryModel } from 'src/models/feed-delivery';
import { FEED_DELIVERY_LEASE_MS, FEED_DELIVERY_MAX_ATTEMPTS } from 'src/service/feed-delivery-constants';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';
import { isValidObjectId } from 'src/util/object-id';

import type { FeedDeliveryClaim, FeedDeliveryRecord, FeedDeliveryRepository } from '../feed-delivery-repository';

type Row = Omit<FeedDeliveryDocument, keyof import('mongoose').Document> & { _id: Types.ObjectId };

const toRecord = (row: Row): FeedDeliveryRecord => ({
  id: row._id.toHexString(),
  feedId: row.feed.toHexString(),
  target: row.target,
  slotKey: row.slotKey,
  attempts: row.attempts,
});

export const createMongooseFeedDeliveryRepository = (model: FeedDeliveryModel): FeedDeliveryRepository => {
  const claim = async (filter: Record<string, unknown>, sort: Record<string, 1>, leaseOwner: string, now: Date): Promise<FeedDeliveryRecord | null> => {
    const row = await model
      .findOneAndUpdate(
        filter,
        { $set: { state: 'claimed', leaseOwner, leaseExpiresAt: new Date(now.getTime() + FEED_DELIVERY_LEASE_MS) }, $inc: { attempts: 1 } },
        { sort, returnDocument: 'after' },
      )
      .lean()
      .exec();
    return row ? toRecord(row as unknown as Row) : null;
  };

  /** Writes only while this claim still holds the row. */
  const close = async ({ id, leaseOwner, attempts }: FeedDeliveryClaim, set: Record<string, unknown>): Promise<boolean> =>
    (await model.updateOne({ _id: new Types.ObjectId(id), state: 'claimed', leaseOwner, attempts }, { $set: set }).exec()).matchedCount > 0;

  return {
    ensurePending: async ({ feedId, target, slotKey, runAt }) => {
      try {
        await model
          .updateOne(
            { feed: new Types.ObjectId(feedId), target, slotKey },
            { $setOnInsert: { state: 'pending', runAt, attempts: 0, itemCount: 0 } },
            { upsert: true },
          )
          .exec();
      } catch (err) {
        if (!isDuplicateKeyError(err)) throw err;
      }
    },
    claimNext: async ({ leaseOwner, now }) =>
      (await claim({ state: 'pending', runAt: { $lte: now } }, { runAt: 1 }, leaseOwner, now)) ??
      claim({ state: 'claimed', leaseExpiresAt: { $lt: now }, attempts: { $lt: FEED_DELIVERY_MAX_ATTEMPTS } }, { leaseExpiresAt: 1 }, leaseOwner, now),
    sweepExhausted: async ({ now, limit }) => {
      const swept: FeedDeliveryRecord[] = [];
      while (swept.length < limit) {
        const row = await model
          .findOneAndUpdate(
            { state: 'claimed', leaseExpiresAt: { $lt: now }, attempts: { $gte: FEED_DELIVERY_MAX_ATTEMPTS } },
            { $set: { state: 'failed', reason: 'attempts-exhausted', finishedAt: now } },
            { returnDocument: 'after' },
          )
          .lean()
          .exec();
        if (!row) break;
        swept.push(toRecord(row as unknown as Row));
      }
      return swept;
    },
    markSent: (input) => close(input, { state: 'sent', itemCount: input.itemCount, finishedAt: input.now }),
    markSkipped: (input) => close(input, { state: 'skipped', reason: input.reason, finishedAt: input.now }),
    markRetry: (input) => close(input, { state: 'pending', runAt: input.runAt }),
    markFailed: (input) => close(input, { state: 'failed', reason: input.reason, finishedAt: input.now }),
    removeByFeed: async (feedId) => {
      if (isValidObjectId(feedId)) await model.deleteMany({ feed: new Types.ObjectId(feedId) }).exec();
    },
  };
};
