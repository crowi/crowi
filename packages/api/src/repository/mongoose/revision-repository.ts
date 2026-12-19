import { Types } from 'mongoose';

import type { RevisionDocument, RevisionModel } from 'src/models/revision';
import { revisionReachabilityClauseFor } from 'src/service/page-access/revision-reachability';
import { DELETED_USER_PROFILE, isDeletedUserStatus, isPopulatedUser, isPopulatedUserRef } from 'src/util/ts-rest-helpers';

import type { RevisionListPage, RevisionListRow, RevisionListUser, RevisionListWindow, RevisionReadScope, RevisionRepository } from '../revision-repository';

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

export const createMongooseRevisionRepository = (revisionModel: RevisionModel, requireReaderSnapshot: () => void): RevisionRepository => ({
  listReachable: async (scope, window) => {
    requireReaderSnapshot();
    return listReachableRevisions(revisionModel, scope, window);
  },
});
