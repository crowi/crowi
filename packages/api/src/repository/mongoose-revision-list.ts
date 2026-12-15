import { Types } from 'mongoose';

import type { RevisionDocument, RevisionModel } from 'src/models/revision';
import type { PageVersionEvidence } from 'src/service/page-authorization-evaluator';
import type { AuthorizedRevisionPage } from 'src/service/page-authorization-read';
import { revisionReachabilityClause } from 'src/service/page-access/revision-reachability';
import type { AuthorizeRevisionList, RevisionListPage, RevisionListRow, RevisionListUser, RevisionListWindow } from 'src/service/revision-list';
import { isPopulatedUser } from 'src/util/ts-rest-helpers';

export const toRevisionListUser = (value: unknown): RevisionListUser | undefined => {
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

export const toRevisionListRow = (revision: RevisionDocument): RevisionListRow => {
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
// the count or `hasNext`. One round-trip: chained populate() calls collapse into a single `$lookup`; the extra
// row only decides `hasNext`.
export const listReachableRevisions = async (
  revisionModel: RevisionModel,
  evidence: Readonly<PageVersionEvidence>,
  window: RevisionListWindow,
): Promise<RevisionListPage> => {
  const found = await revisionModel
    .find({ $and: [{ page: evidence.pageId }, revisionReachabilityClause(evidence)] })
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

export const createMongooseRevisionListRepository =
  (
    revisionModel: RevisionModel,
    authorizePage: (pageId: Types.ObjectId, actorId: Types.ObjectId) => Promise<AuthorizedRevisionPage>,
    requireReaderSnapshot: () => void,
  ): AuthorizeRevisionList =>
  async ({ pageId, actorId }) => {
    const authorized = await authorizePage(new Types.ObjectId(pageId), new Types.ObjectId(actorId));
    if (authorized.decision !== 'allow') return { kind: 'hidden' };
    const { evidence } = authorized;
    return {
      kind: 'allowed',
      repository: {
        listReachableRevisions: async (window) => {
          requireReaderSnapshot();
          return listReachableRevisions(revisionModel, evidence, window);
        },
      },
    };
  };
