import { type Document, type Model, model, Schema, type Types } from 'mongoose';

import type Crowi from 'src/crowi';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';

/** One reader's read state of one Page. A row with both fields null says the reader marked the Page unread. */
export interface PageReadDocument extends Document {
  _id: Types.ObjectId;
  user: Types.ObjectId;
  page: Types.ObjectId;
  lastReadRevisionId: Types.ObjectId | null;
  readAt: Date | null;
}

export interface PageReadModel extends Model<PageReadDocument> {
  findByUserAndPageIds(userId: Types.ObjectId, pageIds: Types.ObjectId[]): Promise<PageReadDocument[]>;
  removeByPageId(pageId: Types.ObjectId): Promise<void>;
  /** Writes the state of one reader and page, and returns the row as it was before, or null when there was none. */
  writeState(userId: Types.ObjectId, pageId: Types.ObjectId, state: PageReadState): Promise<PageReadDocument | null>;
}

export type PageReadState = Readonly<{ lastReadRevisionId: Types.ObjectId | null; readAt: Date | null }>;

export const createPageReadModel = (_crowi: Crowi): PageReadModel => {
  const schema = new Schema<PageReadDocument, PageReadModel>({
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    page: { type: Schema.Types.ObjectId, ref: 'Page', required: true },
    lastReadRevisionId: { type: Schema.Types.ObjectId, default: null },
    readAt: { type: Date, default: null },
  });
  // Looked up by reader first; the page-only index serves the cleanup of a deleted Page.
  schema.index({ user: 1, page: 1 }, { unique: true });
  schema.index({ page: 1 });

  schema.statics.findByUserAndPageIds = async function (userId, pageIds) {
    return this.find({ user: userId, page: { $in: pageIds } }).exec();
  };

  schema.statics.removeByPageId = async function (pageId) {
    await this.deleteMany({ page: pageId }).exec();
  };

  schema.statics.writeState = async function (userId, pageId, state) {
    const write = (upsert: boolean) => this.findOneAndUpdate({ user: userId, page: pageId }, { $set: state }, { upsert, returnDocument: 'before' }).exec();
    try {
      return await write(true);
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
      // A concurrent first write inserted the row; this write applies to it.
      return write(false);
    }
  };

  return model<PageReadDocument, PageReadModel>('PageRead', schema);
};

export default createPageReadModel;
