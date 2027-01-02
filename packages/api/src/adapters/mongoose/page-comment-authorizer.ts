import { PAGE_OPERATION_REQUIREMENTS } from '@crowi/api-contract';
import { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import { findReachableRevisionRef } from 'src/service/page-access/revision-reachability';
import type { PageDocument } from 'src/models/page';
import { authorizeRevisionPage } from 'src/service/page-authorization-read';
import { authorizePageMutation } from 'src/service/page-authorization-write';
import type { AuthorizePageComment, AuthorizePageCommentDelete, PageCommentDeleteScope } from 'src/service/page-comment-authorizer';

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

const NOT_GRANTED_MESSAGE = 'Page is not granted for the user';
const NOT_FOUND_MESSAGE = 'Page not found';

/**
 * The read is the Page model's direct read, and the decision on the removal is made on that same Page document and actor.
 * Only the two refusal messages the route used to map are `hidden`; any other failure (including a rejection with no
 * value to read a message from) is thrown as it came.
 */
export const createPageCommentDeleteAuthorizer = (crowi: Crowi): AuthorizePageCommentDelete => {
  const Page = crowi.model('Page');
  const issued = new WeakMap<PageCommentDeleteScope, { page: PageDocument; actor: Types.ObjectId }>();
  return {
    read: async ({ pageId, actorId }) => {
      const actor = new Types.ObjectId(actorId);
      let page: PageDocument;
      try {
        page = (await Page.findPageByIdAndGrantedUser(pageId, { _id: actor })) as PageDocument;
      } catch (err) {
        const message = (err as { message?: unknown } | null | undefined)?.message;
        if (message === NOT_FOUND_MESSAGE || message === NOT_GRANTED_MESSAGE) return { kind: 'hidden' };
        throw err;
      }
      const scope: PageCommentDeleteScope = Object.freeze({ kind: 'allowed' as const, pageId: page._id.toHexString(), purpose: 'comment-delete' as const });
      issued.set(scope, { page, actor });
      return scope;
    },
    authorizeRemoval: async (scope, level) => {
      const record = issued.get(scope);
      if (!record) throw new Error('Unknown comment delete scope');
      const decision = await authorizePageMutation(crowi, record.page, record.actor, level, { lifecycle: 'any' });
      if (decision === 'allow') return 'allow';
      return decision === 'deny-forbidden' ? 'forbidden' : 'hidden';
    },
  };
};
