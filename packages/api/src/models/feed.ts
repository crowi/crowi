import type { FeedDefinition, FeedVisibility } from '@crowi/api-contract';
import { type Document, type Model, model, Schema, type Types } from 'mongoose';

import type Crowi from 'src/crowi';

export interface FeedDocument extends Document {
  _id: Types.ObjectId;
  ownerId: Types.ObjectId;
  name: string;
  description: string | null;
  visibility: FeedVisibility;
  definition: FeedDefinition;
  /** Goes up by one on each update. Rows written before the field existed lack it and read as 0. */
  version: number;
  createdAt: Date;
  updatedAt: Date;
}
export type FeedModel = Model<FeedDocument>;

export const createFeedModel = (_crowi: Crowi): FeedModel => {
  const feedSchema = new Schema<FeedDocument, FeedModel>(
    {
      ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
      name: { type: String, required: true },
      description: { type: String, default: null },
      visibility: { type: String, enum: ['private', 'workspace'], required: true },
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
