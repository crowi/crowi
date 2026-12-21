import { type QueryFilter, Types } from 'mongoose';

import type { BacklinkModel, ReadableBacklinkRow } from 'src/models/backlink';
import type { PageDocument, PageModel } from 'src/models/page';
import { assertAuthorizationFragmentWithinBudget, buildPageListReadFilter } from 'src/models/page-list-read-filter';
import type { RevisionModel } from 'src/models/revision';
import type { UserDocument, UserModel } from 'src/models/user';
import { resolveUserPublicSource, toStringId } from 'src/util/ts-rest-helpers';

import type { BacklinkReadRow, BacklinkReadWindow, BacklinkRepository } from '../backlink-repository';

/** The reachability rule as an aggregation expression over the `$$sourcePage` / `$$sourceRevision` / `$$sourceCurrent` variables. */
export const reachableFromSourceExpr = {
  $and: [
    { $eq: ['$page', '$$sourcePage'] },
    {
      $or: [
        { $eq: [{ $type: '$authorizationStage' }, 'missing'] },
        {
          $and: [
            { $in: ['$_id', [{ $ifNull: ['$$sourceRevision', null] }, { $ifNull: ['$$sourceCurrent', null] }]] },
            { $eq: [{ $type: '$authorizationStage.id' }, 'objectId'] },
            { $eq: ['$authorizationStage.pageId', '$$sourcePage'] },
            { $eq: [{ $type: '$authorizationStage.accessVectorDigest' }, 'string'] },
          ],
        },
      ],
    },
  ],
};

/**
 * The backlinks of `targetId` whose source Page `readFilter` admits, newest first (ties broken by id), with the
 * window applied to the readable rows only. The source Page is joined under the filter and the source Revision must
 * exist and be reachable from that Page, both inside the database before paging, so a hidden or dangling row never
 * takes a slot a readable one should have had. Only the returned rows have their author resolved.
 */
export const listReadableBacklinks = async (
  backlinkModel: BacklinkModel,
  pageModel: PageModel,
  revisionModel: RevisionModel,
  userModel: UserModel,
  targetId: Types.ObjectId,
  readFilter: QueryFilter<PageDocument>,
  window: BacklinkReadWindow,
): Promise<ReadableBacklinkRow[]> => {
  const rows: Array<Omit<ReadableBacklinkRow, 'fromRevision'> & { fromRevision: { _id: Types.ObjectId; author?: unknown } }> = await backlinkModel
    .aggregate([
      { $match: { page: new Types.ObjectId(targetId) } },
      { $sort: { updatedAt: -1, _id: -1 } },
      {
        $lookup: {
          from: pageModel.collection.name,
          localField: 'fromPage',
          foreignField: '_id',
          pipeline: [
            { $match: { $and: [readFilter, { $expr: { $eq: [{ $type: '$path' }, 'string'] } }] } },
            { $project: { _id: 1, path: 1, revision: 1, currentRevision: 1 } },
          ],
          as: 'fromPage',
        },
      },
      { $unwind: '$fromPage' },
      {
        // The recorded Revision must belong to that Page and be reachable in that snapshot (committed, or the
        // staged row that is its canonical pointer).
        $lookup: {
          from: revisionModel.collection.name,
          localField: 'fromRevision',
          foreignField: '_id',
          let: { sourcePage: '$fromPage._id', sourceRevision: '$fromPage.revision', sourceCurrent: '$fromPage.currentRevision' },
          pipeline: [{ $match: { $expr: reachableFromSourceExpr } }, { $project: { _id: 1, author: 1 } }],
          as: 'fromRevision',
        },
      },
      { $unwind: '$fromRevision' },
      { $project: { 'fromPage.revision': 0, 'fromPage.currentRevision': 0 } },
      { $skip: window.offset },
      { $limit: window.fetchLimit },
      { $project: { _id: 1, fromPage: 1, fromRevision: 1, updatedAt: 1 } },
    ])
    .exec();

  const authorIds = [
    ...new Set(
      rows
        .map((row) => row.fromRevision.author)
        .filter((id): id is Types.ObjectId => id instanceof Types.ObjectId)
        .map(String),
    ),
  ];
  const authors =
    authorIds.length > 0
      ? ((await userModel
          .find({ _id: { $in: authorIds } })
          .select({ username: 1, name: 1, image: 1, status: 1 })
          .exec()) as UserDocument[])
      : [];
  const authorById = new Map(authors.map((author) => [String(author._id), author]));

  return rows.map((row) => ({
    _id: row._id,
    fromPage: row.fromPage,
    fromRevision: {
      _id: row.fromRevision._id,
      author: row.fromRevision.author instanceof Types.ObjectId ? (authorById.get(String(row.fromRevision.author)) ?? null) : null,
    },
    updatedAt: row.updatedAt,
  }));
};

// One stored row as plain values; a row whose ids cannot be stringified keeps its place as `invalid-id`.
const toBacklinkReadRow = (row: ReadableBacklinkRow): BacklinkReadRow => {
  try {
    return {
      kind: 'row',
      id: toStringId(row._id),
      fromPage: { id: toStringId(row.fromPage._id), path: row.fromPage.path },
      fromRevision: { id: toStringId(row.fromRevision._id), author: resolveUserPublicSource(row.fromRevision.author) },
      storedUpdatedAt: row.updatedAt,
    };
  } catch {
    return { kind: 'invalid-id' };
  }
};

export const createMongooseBacklinkRepository = (
  backlinkModel: BacklinkModel,
  pageModel: PageModel,
  revisionModel: RevisionModel,
  userModel: UserModel,
): BacklinkRepository => ({
  listReadableByTarget: async (targetId, scope, window) => {
    // Checked before the scope's kind so a denied scope of another lifecycle is refused too.
    if (scope.lifecycle !== 'any') throw new Error('backlinks are listed under an any-lifecycle scope');
    if (scope.kind === 'denied') return [];
    const readFilter = buildPageListReadFilter(scope);
    assertAuthorizationFragmentWithinBudget(readFilter);
    const rows = await listReadableBacklinks(backlinkModel, pageModel, revisionModel, userModel, new Types.ObjectId(targetId), readFilter, window);
    return rows.map(toBacklinkReadRow);
  },
});
