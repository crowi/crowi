import { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import type { RevisionReadScope } from 'src/repository/revision-repository';
import { authorizeRevisionPage } from 'src/service/page-authorization-read';
import type { PageRevisionReadAuthorizer } from 'src/service/page-revision-read-authorizer';

export const revisionReadScope = (evidence: {
  pageId: Types.ObjectId;
  revision: Types.ObjectId | null;
  currentRevision: Types.ObjectId | null;
}): RevisionReadScope => ({
  pageId: evidence.pageId.toHexString(),
  canonicalRevisionIds: [evidence.revision, evidence.currentRevision].flatMap((id) => (id === null ? [] : [id.toHexString()])),
});

export const createPageRevisionReadAuthorizer =
  (crowi: Crowi): PageRevisionReadAuthorizer =>
  async ({ pageId, actorId }) => {
    const authorized = await authorizeRevisionPage(crowi, new Types.ObjectId(pageId), new Types.ObjectId(actorId), 'read', { lifecycle: 'any' });
    if (authorized.decision !== 'allow') return { kind: 'hidden' };
    return { kind: 'allowed', scope: revisionReadScope(authorized.evidence) };
  };
