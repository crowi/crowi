import { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import { authorizeRevisionPage } from 'src/service/page-authorization-read';
import type { PageChangeViewAuthorizer } from 'src/service/page-change-view';

import { revisionReadScope } from './revision-list-authorizer';

/** The same decision as the other Revision reads, plus the current pointer of the evidence that was authorized. */
export const createPageChangeViewAuthorizer =
  (crowi: Crowi): PageChangeViewAuthorizer =>
  async ({ pageId, actorId }) => {
    const authorized = await authorizeRevisionPage(crowi, new Types.ObjectId(pageId), new Types.ObjectId(actorId), 'read', { lifecycle: 'any' });
    if (authorized.decision !== 'allow') return { kind: 'hidden' };
    const { evidence } = authorized;
    if (evidence.revision === null) return { kind: 'hidden' };
    return { kind: 'allowed', currentRevisionId: evidence.revision.toHexString(), scope: revisionReadScope(evidence) };
  };
