import { type Document, Types } from 'mongoose';

import type { FeedDocument, FeedModel } from 'src/models/feed';
import { isValidObjectId } from 'src/util/object-id';

import type { FeedListReadInput, FeedRecord, FeedRepository, FeedSummaryRecord, FeedViewer } from '../feed-repository';
import { positionBoundFilter } from './position-bound';

type FeedRow = Omit<FeedDocument, keyof Document | 'definition'> & { _id: Types.ObjectId };
type FeedRowWithDefinition = FeedRow & Pick<FeedDocument, 'definition'>;

const toSummaryRecord = (row: FeedRow): FeedSummaryRecord => ({
  id: row._id.toHexString(),
  ownerId: row.ownerId.toHexString(),
  name: row.name,
  description: row.description ?? null,
  visibility: row.visibility,
  sharedWith: {
    userIds: row.sharedWith?.userIds?.map((id) => id.toHexString()) ?? [],
    roleIds: row.sharedWith?.roleIds?.map((id) => id.toHexString()) ?? [],
  },
  version: row.version ?? 0,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

const toRecord = (row: FeedRowWithDefinition): FeedRecord => ({ ...toSummaryRecord(row), definition: row.definition });

const ownedBy = (id: string, ownerId: string) =>
  isValidObjectId(id) && isValidObjectId(ownerId) ? { _id: new Types.ObjectId(id), ownerId: new Types.ObjectId(ownerId) } : null;

/** A row without `version` is at version 0. */
const atVersion = (expected: number | undefined) =>
  expected === undefined ? {} : expected === 0 ? { $or: [{ version: 0 }, { version: { $exists: false } }] } : { version: expected };

/** The clauses of a restricted feed that name `viewer`, directly or through a Role. */
const sharedWithClauses = ({ userId, roleIds }: FeedViewer): Record<string, unknown>[] => [
  { 'sharedWith.userIds': new Types.ObjectId(userId) },
  ...(roleIds.length > 0 ? [{ 'sharedWith.roleIds': { $in: roleIds.map((id) => new Types.ObjectId(id)) } }] : []),
];

/** One more than `limit` is read, to know whether there are more. The same decision as `canViewFeed`, as a query. */
const visibleFeeds = (feeds: FeedModel, { actorId, scope, position, limit, roleIds }: FeedListReadInput) => {
  const mine = { ownerId: new Types.ObjectId(actorId) };
  const shared = {
    $or: [{ visibility: 'workspace' }, { visibility: 'restricted', $or: [mine, ...sharedWithClauses({ userId: actorId, roleIds })] }],
  };
  const clauses: Record<string, unknown>[] = [scope === 'mine' ? mine : scope === 'shared' ? shared : { $or: [mine, shared] }];
  if (position) clauses.push(positionBoundFilter(position, 'older'));
  return feeds
    .find({ $and: clauses })
    .sort({ updatedAt: -1, _id: -1 })
    .limit(limit + 1);
};

export const createMongooseFeedRepository = (feeds: FeedModel): FeedRepository => ({
  create: async ({ sharedWith, ...input }) => {
    const created = await feeds.create({
      ...input,
      ownerId: new Types.ObjectId(input.ownerId),
      ...(sharedWith ? { sharedWith: { userIds: [...sharedWith.userIds], roleIds: [...sharedWith.roleIds] } } : {}),
    });
    return toRecord(created.toObject() as unknown as FeedRowWithDefinition);
  },
  findById: async (id) => {
    if (!isValidObjectId(id)) return null;
    const row = await feeds.findById(new Types.ObjectId(id)).lean().exec();
    return row ? toRecord(row as unknown as FeedRowWithDefinition) : null;
  },
  updateByOwner: async (id, ownerId, patch, options) => {
    const filter = ownedBy(id, ownerId);
    if (!filter) return { kind: 'not-found' };
    const expected = options?.expectedVersion;
    const row = await feeds
      .findOneAndUpdate({ ...filter, ...atVersion(expected) }, { $set: patch, $inc: { version: 1 } }, { returnDocument: 'after' })
      .lean()
      .exec();
    if (row) return { kind: 'updated', record: toRecord(row as unknown as FeedRowWithDefinition) };
    if (expected === undefined) return { kind: 'not-found' };
    // Only tells a deleted feed from one at another version; the write above has already decided.
    const current = await feeds.findOne(filter).lean().exec();
    return current ? { kind: 'conflict', record: toRecord(current as unknown as FeedRowWithDefinition) } : { kind: 'not-found' };
  },
  deleteByOwner: async (id, ownerId) => {
    const filter = ownedBy(id, ownerId);
    return filter ? (await feeds.deleteOne(filter).exec()).deletedCount > 0 : false;
  },
  deleteVisibleAsAdmin: async (id, viewer) => {
    if (!isValidObjectId(id)) return null;
    const row = await feeds
      .findOneAndDelete({
        _id: new Types.ObjectId(id),
        $or: [{ visibility: 'workspace' }, { visibility: 'restricted', $or: sharedWithClauses(viewer) }],
      })
      .select('ownerId')
      .lean<{ ownerId: Types.ObjectId }>()
      .exec();
    return row ? { ownerId: row.ownerId.toHexString() } : null;
  },
  countByOwner: async (ownerId) => (isValidObjectId(ownerId) ? feeds.countDocuments({ ownerId: new Types.ObjectId(ownerId) }).exec() : 0),
  listVisible: async (input) => {
    const rows = await visibleFeeds(feeds, input).select('-definition').lean().exec();
    return { rows: rows.slice(0, input.limit).map((row) => toSummaryRecord(row as unknown as FeedRow)), hasMore: rows.length > input.limit };
  },
  listVisibleWithDefinition: async (input) => {
    const rows = await visibleFeeds(feeds, input).lean().exec();
    return { rows: rows.slice(0, input.limit).map((row) => toRecord(row as unknown as FeedRowWithDefinition)), hasMore: rows.length > input.limit };
  },
});
