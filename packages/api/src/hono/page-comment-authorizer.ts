import { PAGE_OPERATION_REQUIREMENTS } from '@crowi/api-contract';
import { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import { findReachableRevisionRef } from 'src/service/page-access/revision-reachability';
import type { AuthorizePageComment } from 'src/service/page-comment-authorizer';
import { authorizeRevisionPage } from 'src/service/page-authorization-read';

/**
 * Commenting needs `comment` on the Page, and the Revision the comment is pinned to must be one the very snapshot that
 * allowed it can reach. Either refusal is `hidden`; an error of the lookups is not caught here.
 */
export const createPageCommentAuthorizer =
  (crowi: Crowi): AuthorizePageComment =>
  async ({ pageId, revisionId, actorId }) => {
    const page = new Types.ObjectId(pageId);
    const authorized = await authorizeRevisionPage(crowi, page, new Types.ObjectId(actorId), PAGE_OPERATION_REQUIREMENTS.addComment.level, {
      lifecycle: 'any',
    });
    if (authorized.decision !== 'allow' || !(await findReachableRevisionRef(crowi, new Types.ObjectId(revisionId), page, authorized.evidence))) {
      return { kind: 'hidden' };
    }
    return { kind: 'allowed', pageId, revisionId, snapshot: { status: authorized.evidence.status, path: authorized.evidence.path } };
  };
