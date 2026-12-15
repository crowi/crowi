import { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import type { RevisionReadScope } from 'src/repository/revision-repository';
import { authorizeRevisionPage } from 'src/service/page-authorization-read';
import type { PageRevisionReadAuthorizer } from 'src/service/page-revision-read-authorizer';

export const createPageRevisionReadAuthorizer =
  (crowi: Crowi): PageRevisionReadAuthorizer =>
  async ({ pageId, actorId }) => {
    const authorized = await authorizeRevisionPage(crowi, new Types.ObjectId(pageId), new Types.ObjectId(actorId), 'read', { lifecycle: 'any' });
    if (authorized.decision !== 'allow') return { kind: 'hidden' };
    const { evidence } = authorized;
    const scope: RevisionReadScope = {
      pageId: evidence.pageId.toHexString(),
      canonicalRevisionIds: [evidence.revision, evidence.currentRevision].flatMap((id) => (id === null ? [] : [id.toHexString()])),
    };
    return { kind: 'allowed', scope };
  };
