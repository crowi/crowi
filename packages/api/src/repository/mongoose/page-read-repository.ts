import { Types } from 'mongoose';

import type { PageReadDocument, PageReadModel } from 'src/models/page-read';
import type { PageReadBaselineModel } from 'src/models/page-read-baseline';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';

import type { PageReadRepository, PageReadRow } from '../page-read-repository';

/** An unordered bulk write attempts every operation, so a lost upsert race leaves the other rows written. */
const onlyDuplicateKeys = (err: unknown): boolean => {
  const writeErrors = (err as { writeErrors?: unknown }).writeErrors;
  return Array.isArray(writeErrors) && writeErrors.length > 0 && writeErrors.every(isDuplicateKeyError);
};

const toRow = (row: Pick<PageReadDocument, 'page' | 'lastReadRevisionId' | 'readAt'>): PageReadRow => ({
  pageId: row.page.toString(),
  lastReadRevisionId: row.lastReadRevisionId?.toString() ?? null,
  readAt: row.readAt ?? null,
});

const stateOf = (lastReadRevisionId: string | null, readAt: Date | null) => ({
  lastReadRevisionId: lastReadRevisionId === null ? null : new Types.ObjectId(lastReadRevisionId),
  readAt,
});

export const createMongoosePageReadRepository = (reads: PageReadModel, baselines: PageReadBaselineModel): PageReadRepository => ({
  findByUserAndPageIds: async (userId, pageIds) => {
    if (pageIds.length === 0) return new Map();
    const rows = await reads.findByUserAndPageIds(
      new Types.ObjectId(userId),
      pageIds.map((id) => new Types.ObjectId(id)),
    );
    return new Map(rows.map((row) => [row.page.toString(), toRow(row)]));
  },
  setReadState: async ({ userId, pageId, lastReadRevisionId, readAt }) => {
    const before = await reads.writeState(new Types.ObjectId(userId), new Types.ObjectId(pageId), stateOf(lastReadRevisionId, readAt));
    return before ? toRow(before) : null;
  },
  setReadStates: async ({ userId, rows }) => {
    if (rows.length === 0) return;
    const user = new Types.ObjectId(userId);
    try {
      await reads.bulkWrite(
        rows.map(({ pageId, lastReadRevisionId, readAt }) => ({
          updateOne: {
            filter: { user, page: new Types.ObjectId(pageId) },
            update: { $set: stateOf(lastReadRevisionId, readAt) },
            upsert: true,
          },
        })),
        { ordered: false },
      );
    } catch (err) {
      if (!onlyDuplicateKeys(err)) throw err;
    }
  },
  findOrCreateBaseline: async ({ userId, baselineAt }) => {
    const user = new Types.ObjectId(userId);
    try {
      const row = await baselines.findOneAndUpdate({ user }, { $setOnInsert: { user, baselineAt } }, { upsert: true, returnDocument: 'after' }).exec();
      if (row) return row.baselineAt;
    } catch (err) {
      if (!isDuplicateKeyError(err)) throw err;
    }
    const winner = await baselines.findOne({ user }).read('primary').exec();
    if (!winner) throw new Error('the read baseline disappeared while being created');
    return winner.baselineAt;
  },
  removeByPageId: (pageId) => reads.removeByPageId(new Types.ObjectId(pageId)),
});
