import type { FeedNotificationContent, FeedNotificationPageScope, FeedNotificationTiming, FeedSlackChannel } from '@crowi/api-contract';
import { type Document, type Model, model, Schema, type Types } from 'mongoose';

import type Crowi from 'src/crowi';

export interface FeedNotificationDocument extends Document {
  _id: Types.ObjectId;
  feed: Types.ObjectId;
  enabled: boolean;
  channel: FeedSlackChannel | null;
  timing: FeedNotificationTiming;
  timeOfDay: string;
  timeZone: string;
  content: FeedNotificationContent;
  pageScope: FeedNotificationPageScope;
  enabledAt: Date | null;
  scheduleChangedAt: Date | null;
  cursorUpdatedAt: Date | null;
  cursorId: Types.ObjectId | null;
  lastSentAt: Date | null;
  paused: { reason: 'failed'; at: Date } | null;
  consecutiveFailures: number;
  consecutivePermanentFailures: number;
  retryNotBefore: Date | null;
  lastFailure: { at: Date; code: string } | null;
  lastTestAt: Date | null;
}
export type FeedNotificationModel = Model<FeedNotificationDocument>;

export const createFeedNotificationModel = (_crowi: Crowi): FeedNotificationModel => {
  const schema = new Schema<FeedNotificationDocument, FeedNotificationModel>(
    {
      feed: { type: Schema.Types.ObjectId, ref: 'Feed', required: true },
      enabled: { type: Boolean, default: false },
      channel: { type: Schema.Types.Mixed, default: null },
      timing: { type: String, enum: ['daily', 'weekly', 'on_update'], default: 'daily' },
      timeOfDay: { type: String, default: '09:00' },
      timeZone: { type: String, default: 'UTC' },
      content: { type: String, enum: ['title_and_excerpt', 'title_only'], default: 'title_and_excerpt' },
      pageScope: { type: String, enum: ['everyone', 'owner_readable'], default: 'everyone' },
      enabledAt: { type: Date, default: null },
      scheduleChangedAt: { type: Date, default: null },
      cursorUpdatedAt: { type: Date, default: null },
      cursorId: { type: Schema.Types.ObjectId, default: null },
      lastSentAt: { type: Date, default: null },
      paused: { type: Schema.Types.Mixed, default: null },
      consecutiveFailures: { type: Number, default: 0 },
      consecutivePermanentFailures: { type: Number, default: 0 },
      retryNotBefore: { type: Date, default: null },
      lastFailure: { type: Schema.Types.Mixed, default: null },
      lastTestAt: { type: Date, default: null },
    },
    { timestamps: true },
  );
  schema.index({ feed: 1 }, { unique: true });
  schema.index({ enabled: 1 });

  return model<FeedNotificationDocument, FeedNotificationModel>('FeedNotification', schema);
};

export default createFeedNotificationModel;
