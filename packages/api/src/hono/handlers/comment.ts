/**
 * RFC-0006 Phase 4 Batch 3 — `comment` resource Hono port.
 *
 * Replaces `packages/api/src/routes/ts-rest/comment.ts`. Three endpoints,
 * all behind `createJwtAuth(crowi)` applied broadly to `/comments/*`:
 *
 *   GET    /comments — list comments by page_id or revision_id
 *   POST   /comments — add a comment to a page revision
 *   DELETE /comments — delete a comment by id
 *
 * Wire-format parity with the ts-rest era is preserved. Notable points:
 *
 *  - `addComment` hands the post to the injected `page-comment-write` service
 *    (authorization, insert, compensation and effects) and answers every
 *    refusal with the same 404 (existence-leak guard).
 *  - `deleteComment` answers an unreadable page like a missing one
 *    (404 COMMENT_NOT_FOUND); 403 PAGE_NOT_GRANTED is only for a caller
 *    who can read the page but lacks the level the removal needs.
 *  - The post's commentCount / Activity / live-sync effects are started by
 *    that service; the Comment post-save hook starts the same effects only
 *    for a Comment saved directly through the model.
 */
import { addCommentRoute, deleteCommentRoute, listCommentsRoute, PAGE_OPERATION_REQUIREMENTS } from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import Debug from 'debug';
import { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import type { CommentDocument } from 'src/models/comment';
import type { PageDocument } from 'src/models/page';
import type { PageCommentRow } from 'src/repository/comment-repository';
import { findReachableRevisionRef, findRevisionOwnerRef } from 'src/service/page-access/revision-reachability';
import { authorizeRevisionPage } from 'src/service/page-authorization-read';
import { authorizePageMutation } from 'src/service/page-authorization-write';
import type { ListPageComments } from 'src/service/page-comments-read';
import type { AddPageComment } from 'src/service/page-comment-write';
import { toCommentResponse } from 'src/util/comment-response';
import { isValidObjectId } from 'src/util/ts-rest-helpers';

import type { CrowiHonoBindings } from '../app';
import { createJwtAuth } from '../middleware/auth';
import { applyScope } from '../middleware/require-scope';

import { invalidRequestBody, PAGE_NOT_FOUND_BODY } from './_helpers/errors';
import { handleAddPageComment, parseAddPageComment, toAddCommentError } from './page-comment-write';
import { handlePageComments } from './page-comments';

const debug = Debug('crowi:hono:handlers:comment');

const PAGE_NOT_GRANTED_BODY = {
  error: { code: 'PAGE_NOT_GRANTED' as const, message: 'Page is not granted for the user' as const },
};

const COMMENT_NOT_FOUND_BODY = {
  error: { code: 'COMMENT_NOT_FOUND' as const, message: 'Comment not found' as const },
};

export const registerCommentRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(
  app: E,
  crowi: Crowi,
  reads: Readonly<{ listPageComments: ListPageComments; toCommentRow: (comment: CommentDocument) => PageCommentRow }>,
  writes: Readonly<{ addPageComment: AddPageComment }>,
) => {
  /** A Comment document (creator populated) as the API response; the revision branch still reads the document directly. */
  const commentToResponse = (comment: CommentDocument) => toCommentResponse(reads.toCommentRow(comment));

  const Comment = crowi.model('Comment');
  const Page = crowi.model('Page');

  app.use('/comments/*', createJwtAuth(crowi));
  app.use('/comments', createJwtAuth(crowi));

  // RFC-0010 — comment scopes.
  applyScope(app, listCommentsRoute, 'comments:read');
  applyScope(app, addCommentRoute, PAGE_OPERATION_REQUIREMENTS.addComment.scope);
  applyScope(app, deleteCommentRoute, 'comments:write');

  return app
    .openapi(listCommentsRoute, async (c) => {
      const user = c.get('user');
      const { page_id, revision_id } = c.req.valid('query');

      debug('listComments called with:', { page_id, revision_id, userId: user._id });

      if (!page_id && !revision_id) {
        return c.json(invalidRequestBody('page_id or revision_id is required'), 400);
      }

      try {
        if (revision_id) {
          if (!isValidObjectId(revision_id)) {
            return c.json(invalidRequestBody('Invalid revision_id'), 400);
          }
          // Grant boundary (crowi-review CLS-003): comment bodies must not
          // be readable by callers who cannot read the owning page. Resolved
          // via the revision's immutable `page` id (DC-5 — see
          // `RevisionDocument.page` for why a `path` reverse-lookup would
          // leak through a reused path); the fail-closed semantics live once
          // in `resolveGrantedRevisionOwner` (`ts-rest-helpers.ts`). 404
          // hides page existence, matching GET /pages/revisions/:id.
          // R-A, metadata only: the owner → its authorization (evidence and all) → the Revision must be reachable
          // under that evidence. A missing, foreign or unreachable revision is the same 404 as an unreadable Page.
          const revisionId = new Types.ObjectId(revision_id);
          const owner = await findRevisionOwnerRef(crowi, revisionId);
          const authorized =
            owner.kind === 'ok' && owner.ref.page ? await authorizeRevisionPage(crowi, owner.ref.page, user._id, 'read', { lifecycle: 'any' }) : null;
          if (
            !authorized ||
            authorized.decision !== 'allow' ||
            !(await findReachableRevisionRef(crowi, revisionId, authorized.evidence.pageId, authorized.evidence))
          ) {
            return c.json(PAGE_NOT_FOUND_BODY, 404);
          }
          const comments = await Comment.getCommentsByRevisionId(revisionId);
          return c.json({ comments: comments.map(commentToResponse) }, 200);
        }
        // Every refusal collapses to 404 so neither a draft's nor a private page's existence is leaked.
        const result = await handlePageComments({ pageId: page_id!, actorId: user._id.toString() }, reads.listPageComments);
        if (result.status === 400) return c.json(result.body, 400);
        if (result.status === 404) return c.json(result.body, 404);
        return c.json(result.body, 200);
      } catch (err) {
        const error = err as Error;
        debug('Error listing comments:', error.message);
        return c.json(invalidRequestBody(error.message || 'Failed to list comments'), 400);
      }
    })
    .openapi(addCommentRoute, async (c) => {
      const user = c.get('user');
      const { page_id, revision_id, comment, comment_position } = c.req.valid('json');

      debug('addComment called with:', { page_id, revision_id, userId: user._id });

      const parsed = parseAddPageComment({
        pageId: page_id,
        revisionId: revision_id,
        actorId: user._id.toString(),
        comment,
        commentPosition: comment_position,
      });
      if (parsed.kind === 'invalid') return c.json(parsed.body, 400);

      try {
        const result = await handleAddPageComment(parsed.input, writes.addPageComment);
        if (result.status === 404) return c.json(result.body, 404);
        return c.json(result.body, 200);
      } catch (err) {
        const result = toAddCommentError(err);
        if (result.status === 404) return c.json(result.body, 404);
        return c.json(result.body, 400);
      }
    })
    .openapi(deleteCommentRoute, async (c) => {
      const user = c.get('user');
      const { comment_id, page_id } = c.req.valid('json');

      debug('deleteComment called with:', { comment_id, page_id, userId: user._id });

      if (!isValidObjectId(comment_id) || !isValidObjectId(page_id)) {
        return c.json(invalidRequestBody('Invalid comment_id or page_id'), 400);
      }

      try {
        // A hidden page (a foreign draft, a page mid-move or mid-transition) throws not-found, not the grant
        // error: to the caller it does not exist, and a "not granted" reply would confirm that it does.
        const pageData = (await Page.findPageByIdAndGrantedUser(page_id, user)) as PageDocument;

        // Scope the lookup to the authorized page (crowi-review CLS-002):
        // grant is checked against the caller-supplied page_id, so the
        // comment must actually belong to that page — otherwise a caller
        // granted on ANY page could delete a comment on a private page by id.
        const existing = await Comment.findOne({ _id: new Types.ObjectId(comment_id), page: new Types.ObjectId(page_id) }).exec();
        if (!existing) {
          return c.json(COMMENT_NOT_FOUND_BODY, 404);
        }

        // M-5: removing your own comment needs `comment`; removing someone else's needs `manage`.
        const ownComment = existing.creator != null && String(existing.creator) === String(user._id);
        const removal = await authorizePageMutation(crowi, pageData, user._id, ownComment ? 'comment' : 'manage', { lifecycle: 'any' });
        if (removal === 'deny-forbidden') {
          return c.json(PAGE_NOT_GRANTED_BODY, 403);
        }
        if (removal !== 'allow') {
          return c.json(COMMENT_NOT_FOUND_BODY, 404);
        }

        await Comment.removeCommentById(new Types.ObjectId(comment_id));

        return c.json({ ok: true as const }, 200);
      } catch (err) {
        const error = err as Error;
        debug('Error deleting comment:', error.message);

        // An unreadable Page answers as a missing one, so the reply does not confirm that it exists.
        if (error.message === 'Page not found' || error.message === 'Page is not granted for the user') {
          return c.json(COMMENT_NOT_FOUND_BODY, 404);
        }

        return c.json(invalidRequestBody(error.message || 'Failed to delete comment'), 400);
      }
    });
};
