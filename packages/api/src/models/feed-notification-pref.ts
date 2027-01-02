import { type Document, type Model, model, Schema, type Types } from 'mongoose';

import type Crowi from 'src/crowi';

export interface FeedNotificationPrefDocument extends Document {
  _id: Types.ObjectId;
  user: Types.ObjectId;
  feed: Types.ObjectId;
  enabled: boolean;
  enabledAt: Date | null;
  cursorUpdatedAt: Date | null;
  cursorId: Types.ObjectId | null;
  lastNotifiedAt: Date | null;
}
export type FeedNotificationPrefModel = Model<FeedNotificationPrefDocument>;

export const createFeedNotificationPrefModel = (_crowi: Crowi): FeedNotificationPrefModel => {
  const schema = new Schema<FeedNotificationPrefDocument, FeedNotificationPrefModel>(
    {
      user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
      feed: { type: Schema.Types.ObjectId, ref: 'Feed', required: true },
      enabled: { type: Boolean, default: false },
      enabledAt: { type: Date, default: null },
      cursorUpdatedAt: { type: Date, default: null },
      cursorId: { type: Schema.Types.ObjectId, default: null },
      lastNotifiedAt: { type: Date, default: null },
    },
    { timestamps: true },
  );
  schema.index({ user: 1, feed: 1 }, { unique: true });
  schema.index({ feed: 1, enabled: 1 });
  schema.index({ enabled: 1, feed: 1 });

  return model<FeedNotificationPrefDocument, FeedNotificationPrefModel>('FeedNotificationPref', schema);
};

export default createFeedNotificationPrefModel;
