import { Types } from 'mongoose';

import type { RevisionDocument, RevisionModel } from 'src/models/revision';
import { guarded, isObjectId } from 'src/models/authorization-model-support';
import { revisionReachabilityClauseFor } from 'src/service/page-access/revision-reachability';
import { FEED_EXCERPT_MAX_AST_BYTES } from 'src/util/page-excerpt';
import { REVISION_HISTORY_SORT } from 'src/util/revision-order';
import { isPopulatedUserRef, type PopulatedUserRef, resolvePageUserSource, toPlainPageUserSource } from 'src/util/ts-rest-helpers';

import type {
  RevisionDetailRow,
  RevisionListPage,
  RevisionListRow,
  RevisionUser,
  RevisionListWindow,
  RevisionReadScope,
  RevisionRenderSource,
  RevisionRepository,
  RevisionRenderMeta,
} from '../revision-repository';
import { RevisionQueryTimeoutError } from '../revision-repository';
import { FEED_QUERY_MAX_TIME_MS, MAX_TIME_MS_EXPIRED } from './feed-query-filter';

const toRevisionUser = (value: unknown): RevisionUser | undefined => resolvePageUserSource(value) ?? undefined;

const toRevisionListRow = (revision: RevisionDocument): RevisionListRow => {
  const obj = revision.toObject() as {
    author?: unknown;
    savedBy?: unknown;
    contributors?: unknown[];
  };
  const savedBy = toRevisionUser(obj.savedBy);
  const contributors = Array.isArray(obj.contributors)
    ? obj.contributors.map(toRevisionUser).filter((user): user is RevisionUser => user !== undefined)
    : undefined;
  return {
    id: revision._id.toString(),
    path: revision.path,
    author: toRevisionUser(obj.author) ?? null,
    ...(savedBy !== undefined ? { savedBy } : {}),
    ...(contributors !== undefined ? { contributors } : {}),
    ...(revision.editVia !== undefined ? { editVia: revision.editVia } : {}),
    createdAt: revision.createdAt,
    ...(revision.dateKnown === false ? { dateKnown: false as const } : {}),
    contentType: revision.contentType,
  };
};

// The query itself carries reachability, so a staged candidate that did not win never takes a slot in the window,
// the count or `hasNext`. The extra row only decides `hasNext`; each populate() issues its own query per referenced
// collection, and the lookahead row's users are populated too.
const listReachableRevisions = async (revisionModel: RevisionModel, scope: RevisionReadScope, window: RevisionListWindow): Promise<RevisionListPage> => {
  const page = new Types.ObjectId(scope.pageId);
  const canonical = scope.canonicalRevisionIds.map((id) => new Types.ObjectId(id));
  const found = await revisionModel
    .find({ $and: [{ page }, revisionReachabilityClauseFor(page, canonical)] })
    .select('_id path author savedBy contributors editVia createdAt dateKnown contentType')
    .sort(REVISION_HISTORY_SORT)
    .read('primary')
    .skip(window.offset)
    .limit(window.limit + 1)
    .populate('author')
    .populate('savedBy')
    .populate('contributors')
    .exec();
  const hasNext = found.length > window.limit;
  const shown = hasNext ? found.slice(0, window.limit) : found;
  return { rows: shown.map(toRevisionListRow), hasNext };
};

const uniqueIds = (ids: readonly string[]): string[] => [...new Set(ids)];

const readReachableFilter = (scope: RevisionReadScope, idClause: Record<string, unknown>) => {
  const page = new Types.ObjectId(scope.pageId);
  const canonical = scope.canonicalRevisionIds.map((id) => new Types.ObjectId(id));
  return { $and: [{ ...idClause, page }, revisionReachabilityClauseFor(page, canonical)] };
};

// Owner rows carry only `_id/page/authorizationStage`; a body is never read before the owner is authorized.
const readRevisionOwnerPageId = async (revisionModel: RevisionModel, ids: readonly string[]): Promise<string | null> => {
  const unique = uniqueIds(ids);
  if (unique.length === 0) return null;
  const rows = (await guarded('revision', () =>
    revisionModel.collection
      .find({ _id: { $in: unique.map((id) => new Types.ObjectId(id)) } }, { projection: { _id: 1, page: 1, authorizationStage: 1 }, readPreference: 'primary' })
      .toArray(),
  )) as { _id: Types.ObjectId; page?: unknown }[];
  if (rows.length !== unique.length) return null;
  const [first] = rows;
  if (!isObjectId(first.page)) return null;
  const owner = first.page;
  return rows.every((row) => isObjectId(row.page) && row.page.equals(owner)) ? owner.toHexString() : null;
};

const toRevisionDetailRow = (revision: RevisionDocument): RevisionDetailRow => {
  const obj = revision.toObject() as {
    author?: unknown;
    format?: string | null;
    editVia?: string | null;
    createdAt?: Date | string | null;
    contentType?: string | null;
    meta?: RevisionRenderMeta;
    renderedAst?: unknown;
    rendererVersion?: string;
  };
  return {
    id: revision._id.toString(),
    path: revision.path,
    body: revision.body,
    format: obj.format,
    author: isPopulatedUserRef(obj.author) ? toPlainPageUserSource(obj.author as PopulatedUserRef) : null,
    editVia: obj.editVia,
    createdAt: obj.createdAt,
    ...(revision.dateKnown === false ? { dateKnown: false as const } : {}),
    contentType: obj.contentType,
    meta: obj.meta,
    renderedAst: obj.renderedAst,
    rendererVersion: obj.rendererVersion,
  };
};

const readReachableRevision = async (revisionModel: RevisionModel, scope: RevisionReadScope, id: string): Promise<RevisionDetailRow | null> => {
  const filter = readReachableFilter(scope, { _id: new Types.ObjectId(id) });
  const found = await guarded('revision', () => revisionModel.findOne(filter).read('primary').populate('author').exec());
  return found ? toRevisionDetailRow(found) : null;
};

const readReachableRevisions = async (
  revisionModel: RevisionModel,
  scope: RevisionReadScope,
  ids: readonly string[],
): Promise<readonly RevisionDetailRow[] | null> => {
  const unique = uniqueIds(ids);
  if (unique.length === 0) return [];
  const filter = readReachableFilter(scope, { _id: { $in: unique.map((id) => new Types.ObjectId(id)) } });
  const found = await guarded('revision', () => revisionModel.find(filter).read('primary').sort(REVISION_HISTORY_SORT).populate('author').exec());
  return found.length === unique.length ? found.map(toRevisionDetailRow) : null;
};

// A missing or non-object AST counts as oversized, so it is filtered out before `$bsonSize` sees it.
const renderSourceSizeFilter = {
  $lte: [
    { $cond: [{ $eq: [{ $type: '$renderedAst' }, 'object'] }, { $bsonSize: '$renderedAst' }, FEED_EXCERPT_MAX_AST_BYTES + 1] },
    FEED_EXCERPT_MAX_AST_BYTES,
  ],
};

const readRenderSources = async (revisionModel: RevisionModel, ids: readonly string[]): Promise<readonly RevisionRenderSource[]> => {
  const unique = uniqueIds(ids);
  if (unique.length === 0) return [];
  try {
    const found = await revisionModel
      .find({ _id: { $in: unique.map((id) => new Types.ObjectId(id)) }, $expr: renderSourceSizeFilter })
      .select('_id contentType rendererVersion renderedAst')
      .maxTimeMS(FEED_QUERY_MAX_TIME_MS)
      .lean<{ _id: Types.ObjectId; contentType?: string | null; rendererVersion?: string; renderedAst?: unknown }[]>()
      .exec();
    return found.map(({ _id, contentType, rendererVersion, renderedAst }) => ({ id: _id.toString(), contentType, rendererVersion, renderedAst }));
  } catch (err) {
    if ((err as { code?: unknown }).code === MAX_TIME_MS_EXPIRED) throw new RevisionQueryTimeoutError('the revision query timed out');
    throw err;
  }
};

export const createMongooseRevisionRepository = (revisionModel: RevisionModel, requireReaderSnapshot: () => void): RevisionRepository => ({
  listReachable: async (scope, window) => {
    requireReaderSnapshot();
    return listReachableRevisions(revisionModel, scope, window);
  },
  findOwnerPageId: async (ids) => {
    requireReaderSnapshot();
    return readRevisionOwnerPageId(revisionModel, ids);
  },
  findReachable: async (scope, id) => {
    requireReaderSnapshot();
    return readReachableRevision(revisionModel, scope, id);
  },
  findManyReachable: async (scope, ids) => {
    requireReaderSnapshot();
    return readReachableRevisions(revisionModel, scope, ids);
  },
  findRenderSources: async (ids) => {
    requireReaderSnapshot();
    return readRenderSources(revisionModel, ids);
  },
});
