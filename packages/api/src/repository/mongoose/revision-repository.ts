import { Types } from 'mongoose';

import type { RevisionDocument, RevisionModel } from 'src/models/revision';
import { guarded, isObjectId } from 'src/models/authorization-model-support';
import { revisionReachabilityClauseFor } from 'src/service/page-access/revision-reachability';
import {
  DELETED_USER_PROFILE,
  isDeletedUserStatus,
  isPopulatedUser,
  isPopulatedUserRef,
  type PopulatedUserRef,
  toPlainPageUserSource,
} from 'src/util/ts-rest-helpers';

import type {
  RevisionDetailRow,
  RevisionListPage,
  RevisionListRow,
  RevisionListUser,
  RevisionListWindow,
  RevisionReadScope,
  RevisionRepository,
  RevisionRenderMeta,
} from '../revision-repository';

const toRevisionListUser = (value: unknown): RevisionListUser | undefined => {
  if (isPopulatedUserRef(value) && isDeletedUserStatus(value.status)) {
    const { name, username, email, image, deleted } = DELETED_USER_PROFILE;
    return { id: value._id.toString(), username, name, email, image, createdAt: value.createdAt, deleted };
  }
  if (!isPopulatedUser(value)) return undefined;
  return {
    id: value._id.toString(),
    username: value.username,
    ...('name' in value ? { name: value.name } : {}),
    email: value.email,
    image: value.image,
    createdAt: value.createdAt,
  };
};

const toRevisionListRow = (revision: RevisionDocument): RevisionListRow => {
  const obj = revision.toObject() as {
    author?: unknown;
    savedBy?: unknown;
    contributors?: unknown[];
  };
  const savedBy = toRevisionListUser(obj.savedBy);
  const contributors = Array.isArray(obj.contributors)
    ? obj.contributors.map(toRevisionListUser).filter((user): user is RevisionListUser => user !== undefined)
    : undefined;
  return {
    id: revision._id.toString(),
    path: revision.path,
    author: toRevisionListUser(obj.author) ?? null,
    ...(savedBy !== undefined ? { savedBy } : {}),
    ...(contributors !== undefined ? { contributors } : {}),
    ...(revision.editVia !== undefined ? { editVia: revision.editVia } : {}),
    createdAt: revision.createdAt,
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
    .select('_id path author savedBy contributors editVia createdAt contentType')
    .sort({ createdAt: -1, _id: -1 })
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
  const found = await guarded('revision', () => revisionModel.find(filter).read('primary').sort({ createdAt: -1, _id: -1 }).populate('author').exec());
  return found.length === unique.length ? found.map(toRevisionDetailRow) : null;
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
});
