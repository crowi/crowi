import { type Document, Types } from 'mongoose';

import type { FeedDocument, FeedModel } from 'src/models/feed';
import { isValidObjectId } from 'src/util/object-id';

import type { FeedRecord, FeedRepository, FeedSummaryRecord } from '../feed-repository';
import { positionBoundFilter } from './position-bound';

type FeedRow = Omit<FeedDocument, keyof Document | 'definition'> & { _id: Types.ObjectId };
type FeedRowWithDefinition = FeedRow & Pick<FeedDocument, 'definition'>;

const toSummaryRecord = (row: FeedRow): FeedSummaryRecord => ({
  id: row._id.toHexString(),
  ownerId: row.ownerId.toHexString(),
  name: row.name,
  description: row.description ?? null,
  visibility: row.visibility,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

const toRecord = (row: FeedRowWithDefinition): FeedRecord => ({ ...toSummaryRecord(row), definition: row.definition });

const ownedBy = (id: string, ownerId: string) =>
  isValidObjectId(id) && isValidObjectId(ownerId) ? { _id: new Types.ObjectId(id), ownerId: new Types.ObjectId(ownerId) } : null;

export const createMongooseFeedRepository = (feeds: FeedModel): FeedRepository => ({
  create: async (input) => {
    const created = await feeds.create({ ...input, ownerId: new Types.ObjectId(input.ownerId) });
    return toRecord(created.toObject() as unknown as FeedRowWithDefinition);
  },
  findById: async (id) => {
    if (!isValidObjectId(id)) return null;
    const row = await feeds.findById(new Types.ObjectId(id)).lean().exec();
    return row ? toRecord(row as unknown as FeedRowWithDefinition) : null;
  },
  updateByOwner: async (id, ownerId, patch) => {
    const filter = ownedBy(id, ownerId);
    if (!filter) return null;
    const row = await feeds.findOneAndUpdate(filter, { $set: patch }, { returnDocument: 'after' }).lean().exec();
    return row ? toRecord(row as unknown as FeedRowWithDefinition) : null;
  },
  deleteByOwner: async (id, ownerId) => {
    const filter = ownedBy(id, ownerId);
    return filter ? (await feeds.deleteOne(filter).exec()).deletedCount > 0 : false;
  },
  deleteWorkspaceById: async (id) => {
    if (!isValidObjectId(id)) return false;
    return (await feeds.deleteOne({ _id: new Types.ObjectId(id), visibility: 'workspace' }).exec()).deletedCount > 0;
  },
  countByOwner: async (ownerId) => (isValidObjectId(ownerId) ? feeds.countDocuments({ ownerId: new Types.ObjectId(ownerId) }).exec() : 0),
  listVisible: async ({ actorId, scope, position, limit }) => {
    const mine = { ownerId: new Types.ObjectId(actorId) };
    const shared = { visibility: 'workspace' };
    const clauses: Record<string, unknown>[] = [scope === 'mine' ? mine : scope === 'shared' ? shared : { $or: [mine, shared] }];
    if (position) clauses.push(positionBoundFilter(position, 'older'));
    const rows = await feeds
      .find({ $and: clauses })
      .select('-definition')
      .sort({ updatedAt: -1, _id: -1 })
      .limit(limit + 1)
      .lean()
      .exec();
    return { rows: rows.slice(0, limit).map((row) => toSummaryRecord(row as unknown as FeedRow)), hasMore: rows.length > limit };
  },
});
