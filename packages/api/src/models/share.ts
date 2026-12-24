import Crowi from 'src/crowi';
import { Types, Document, Schema, model } from 'mongoose';
import type { Model } from 'mongoose';

export interface ShareDocument extends Document {
  _id: Types.ObjectId;
  uuid: string;
  page: Types.ObjectId;
  status: string;
  creator: Types.ObjectId;
  secretKeyword: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface ShareModel extends Model<ShareDocument> {
  deleteByPageId(pageId): Promise<ShareDocument | null>;
}

// Nothing creates or reads these rows any more; the model exists so that deleting a page still retires
// the rows an upgraded wiki carries.
export default (crowi: Crowi) => {
  const shareSchema = new Schema<ShareDocument, ShareModel>({
    uuid: { type: String, required: true, index: true, unique: true },
    page: { type: Schema.Types.ObjectId, ref: 'Page', required: true, index: true },
    status: { type: String, default: 'active', index: true },
    creator: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    secretKeyword: String,
    createdAt: { type: Date, default: Date.now },
    updatedAt: Date,
  });

  shareSchema.statics.deleteByPageId = async function (pageId) {
    return this.findOneAndUpdate({ page: pageId, status: 'active' }, { status: 'inactive' }, { returnDocument: 'after' }).exec();
  };

  return model<ShareDocument, ShareModel>('Share', shareSchema);
};
