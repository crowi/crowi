import type { FeedDefinition, FeedVisibility } from '@crowi/api-contract';
import { type Document, type Model, model, Schema, type Types } from 'mongoose';

import type Crowi from 'src/crowi';

export interface FeedDocument extends Document {
  _id: Types.ObjectId;
  ownerId: Types.ObjectId;
  name: string;
  description: string | null;
  visibility: FeedVisibility;
  /** Who a restricted feed is shared with. Rows written before the field existed lack it and read as empty. */
  sharedWith?: { userIds: Types.ObjectId[]; roleIds: Types.ObjectId[] };
  definition: FeedDefinition;
  /** Goes up by one on each update. Rows written before the field existed lack it and read as 0. */
  version: number;
  createdAt: Date;
  updatedAt: Date;
}
export type FeedModel = Model<FeedDocument>;

export const createFeedModel = (_crowi: Crowi): FeedModel => {
  const sharedWithSchema = new Schema(
    {
      userIds: [{ type: Schema.Types.ObjectId, ref: 'User' }],
      roleIds: [{ type: Schema.Types.ObjectId }],
    },
    { _id: false },
  );
  const feedSchema = new Schema<FeedDocument, FeedModel>(
    {
      ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
      name: { type: String, required: true },
      description: { type: String, default: null },
      visibility: { type: String, enum: ['private', 'restricted', 'workspace'], required: true },
      sharedWith: { type: sharedWithSchema, default: undefined },
      // Validated by the service against the contract grammar; stored as one JSON value.
      definition: { type: Schema.Types.Mixed, required: true },
      version: { type: Number, default: 0 },
    },
    { timestamps: true },
  );
  feedSchema.index({ ownerId: 1, updatedAt: -1 });
  feedSchema.index({ visibility: 1, updatedAt: -1 });

  return model<FeedDocument, FeedModel>('Feed', feedSchema);
};

export default createFeedModel;
