import { type Document, type Model, model, Schema, type Types } from 'mongoose';

import type Crowi from 'src/crowi';

/** Pages updated at or before this time count as read for this user. Written once, never changed. */
export interface PageReadBaselineDocument extends Document {
  _id: Types.ObjectId;
  user: Types.ObjectId;
  baselineAt: Date;
}
export type PageReadBaselineModel = Model<PageReadBaselineDocument>;

export const createPageReadBaselineModel = (_crowi: Crowi): PageReadBaselineModel => {
  const schema = new Schema<PageReadBaselineDocument, PageReadBaselineModel>({
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    baselineAt: { type: Date, required: true },
  });
  schema.index({ user: 1 }, { unique: true });

  return model<PageReadBaselineDocument, PageReadBaselineModel>('PageReadBaseline', schema);
};

export default createPageReadBaselineModel;
