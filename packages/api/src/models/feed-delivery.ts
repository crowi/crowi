import { type Document, type Model, model, Schema, type Types } from 'mongoose';

import type Crowi from 'src/crowi';
import { FEED_DELIVERY_RETENTION_DAYS } from 'src/service/feed-delivery-constants';

export const FEED_DELIVERY_STATES = ['pending', 'claimed', 'sent', 'failed', 'skipped'] as const;
export type FeedDeliveryState = (typeof FEED_DELIVERY_STATES)[number];

export const FEED_DELIVERY_REASONS = [
  'no-new-pages',
  'page-scope-filtered',
  'disabled',
  'paused',
  'schedule-changed',
  'feed-missing',
  'feed-not-visible',
  'owner-inactive',
  'recipient-inactive',
  'driver-unavailable',
  'definition-invalid',
  'evaluation-unavailable',
  'send-failed',
  'attempts-exhausted',
] as const;
export type FeedDeliveryReason = (typeof FEED_DELIVERY_REASONS)[number];

export interface FeedDeliveryDocument extends Document {
  _id: Types.ObjectId;
  feed: Types.ObjectId;
  target: 'slack' | 'crowi';
  slotKey: string;
  state: FeedDeliveryState;
  attempts: number;
  runAt: Date;
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
  finishedAt: Date | null;
  reason: FeedDeliveryReason | null;
  itemCount: number;
}
export type FeedDeliveryModel = Model<FeedDeliveryDocument>;

export const createFeedDeliveryModel = (_crowi: Crowi): FeedDeliveryModel => {
  const schema = new Schema<FeedDeliveryDocument, FeedDeliveryModel>(
    {
      feed: { type: Schema.Types.ObjectId, ref: 'Feed', required: true },
      target: { type: String, enum: ['slack', 'crowi'], required: true },
      slotKey: { type: String, required: true },
      state: { type: String, enum: [...FEED_DELIVERY_STATES], required: true },
      attempts: { type: Number, default: 0 },
      runAt: { type: Date, required: true },
      leaseOwner: { type: String, default: null },
      leaseExpiresAt: { type: Date, default: null },
      finishedAt: { type: Date, default: null },
      reason: { type: String, enum: [...FEED_DELIVERY_REASONS, null], default: null },
      itemCount: { type: Number, default: 0 },
    },
    { timestamps: true },
  );
  schema.index({ feed: 1, target: 1, slotKey: 1 }, { unique: true });
  // One unfinished delivery per feed and target, so a slow queue does not pile up slots.
  schema.index({ feed: 1, target: 1 }, { unique: true, partialFilterExpression: { state: { $in: ['pending', 'claimed'] } } });
  schema.index({ finishedAt: 1 }, { expireAfterSeconds: FEED_DELIVERY_RETENTION_DAYS * 86_400 });
  schema.index({ state: 1, runAt: 1 });
  schema.index({ state: 1, leaseExpiresAt: 1 });
  schema.index({ feed: 1, state: 1 });

  return model<FeedDeliveryDocument, FeedDeliveryModel>('FeedDelivery', schema);
};

export default createFeedDeliveryModel;
