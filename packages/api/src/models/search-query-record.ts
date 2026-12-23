import { type Document, type Model, Schema, type Types, model } from 'mongoose';
import type Crowi from 'src/crowi';

export type SearchQuerySource = 'web' | 'mcp' | 'cli' | 'api';

/**
 * One recorded search. Deliberately holds nothing about who searched or what
 * was found: no user id, IP address, page or filter.
 */
export interface SearchQueryRecordDocument extends Document {
  _id: Types.ObjectId;
  query: string;
  normalized: string;
  resultCount: number;
  source: SearchQuerySource;
  createdAt: Date;
  expiresAt: Date;
}

export type SearchQueryRecordModel = Model<SearchQueryRecordDocument>;

export default (_crowi: Crowi) => {
  const SearchQueryRecordSchema = new Schema<SearchQueryRecordDocument, SearchQueryRecordModel>(
    {
      query: { type: String, required: true },
      normalized: { type: String, required: true },
      resultCount: { type: Number, required: true },
      source: { type: String, required: true, enum: ['web', 'mcp', 'cli', 'api'] },
      createdAt: { type: Date, required: true },
      expiresAt: { type: Date, required: true },
    },
    { timestamps: false, versionKey: false },
  );

  // MongoDB removes rows once `expiresAt` has passed.
  SearchQueryRecordSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'searchQueryRecord_ttl' });
  SearchQueryRecordSchema.index({ createdAt: 1 });
  SearchQueryRecordSchema.index({ normalized: 1, createdAt: -1 });

  return model<SearchQueryRecordDocument, SearchQueryRecordModel>('SearchQueryRecord', SearchQueryRecordSchema);
};
