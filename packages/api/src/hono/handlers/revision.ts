/**
 * RFC-0006 Phase 4 Batch 3 — `revision` resource Hono port.
 *
 * Replaces `packages/api/src/routes/ts-rest/revision.ts`. Three endpoints,
 * all behind `createJwtAuth(crowi)` applied broadly to `/pages/*`. This file
 * owns the shared JWT / scope registration and the by-ids / detail handlers;
 * the list endpoint's work lives in `revision-list.ts` behind the injected
 * `listRevisions` service:
 *
 *   GET /pages/:page_id/revisions   — list page revisions (meta only)
 *   GET /pages/revisions            — fetch many revisions by ids
 *   GET /pages/revisions/:id        — fetch a single revision
 *
 * Wire-format parity with the ts-rest era is preserved. Notable points:
 *
 *  - The broad `app.use('/pages/*', ...)` overlaps with the `page`
 *    resource (Batch 4). Hono does **not** dedupe by middleware
 *    reference, so Batch 4's `register*PageRoutes` must NOT re-install
 *    `createJwtAuth(crowi)` on the same prefix — re-installing would
 *    run JWT verify + `User.findById` twice per `/pages/...` request.
 *  - `getRevision` performs the on-the-fly meta / renderedAst fallback
 *    for legacy revisions via `computeRevisionRenderArtifactsAsync`.
 *  - `getRevisions` (list-by-ids) answers ids that do not all belong to
 *    one Page with the same 404 as a missing one, so a single
 *    authorization decision covers the whole answer.
 */
import { getRevisionRoute, getRevisionsRoute, type ListRevisionsResponse, listRevisionsRoute } from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import Debug from 'debug';
import { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import type { RevisionDocument, RevisionMetaContent } from 'src/models/revision';
import { findReachableRevision, findReachableRevisions, findRevisionOwnerRef, findRevisionOwnerRefs } from 'src/service/page-access/revision-reachability';
import { authorizeRevisionPage } from 'src/service/page-authorization-read';
import type { ListRevisions } from 'src/service/revision-list';
import type { UserDocument } from 'src/models/user';
import { computeRevisionRenderArtifactsAsync, type PopulatedRevision, toRevisionResponse } from 'src/util/page-response';
import { pickRenderedAstShape, varyOnAstVersion } from 'src/util/rendered-ast-negotiation';
import { actorFromUser, isValidObjectId } from 'src/util/ts-rest-helpers';

import type { CrowiHonoBindings } from '../app';
import { createJwtAuth } from '../middleware/auth';
import { applyScope } from '../middleware/require-scope';

import { invalidRequestBody, PAGE_NOT_FOUND_BODY } from './_helpers/errors';
import { handleRevisionList, type RevisionListHttpResult, revisionListFailure } from './revision-list';

const debug = Debug('crowi:hono:handlers:revision');

const MAX_REVISION_IDS = 10;

/**
 * Delegate to the shared `toRevisionResponse(PopulatedRevision, …)` and
 * widen the return type to `meta` / `renderedAst` mutable, because the
 * detail endpoint overwrites them after `computeRevisionRenderArtifacts`.
 */
type FullRevisionResponse = ReturnType<typeof toRevisionResponse> & {
  meta?: ReturnType<typeof toRevisionResponse>['meta'];
  renderedAst?: ReturnType<typeof toRevisionResponse>['renderedAst'];
  renderedAstArtifactKey?: string;
};

const revisionToFullResponse = (revision: RevisionDocument, options: { withMeta?: boolean; withRenderedAst?: boolean } = {}): FullRevisionResponse =>
  toRevisionResponse(revision.toObject() as PopulatedRevision, options) as FullRevisionResponse;

export const registerRevisionRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(app: E, crowi: Crowi, listRevisions: ListRevisions) => {
  /**
   * R-A1: authorize the Page that owns the named Revision(s) and hand back the evidence that was authorized.
   * A Revision reader's owner is decided at `read` over every lifecycle a reader reaches; anything but allow is
   * the route's 404.
   */
  const authorizeOwner = (pageId: Types.ObjectId | null, user: UserDocument) =>
    pageId === null ? Promise.resolve({ decision: 'deny-hidden' } as const) : authorizeRevisionPage(crowi, pageId, user._id, 'read', { lifecycle: 'any' });

  // `/pages/*` covers all three routes; the broad apply is idempotent if
  // the page handler (Batch 4) registers it again with the same middleware
  // factory output.
  app.use('/pages/*', createJwtAuth(crowi));
  app.use('/pages', createJwtAuth(crowi));

  // RFC-0010 — revision reads are page reads.
  applyScope(app, listRevisionsRoute, 'pages:read');
  applyScope(app, getRevisionsRoute, 'pages:read');
  applyScope(app, getRevisionRoute, 'pages:read');

  return (
    app
      .openapi(listRevisionsRoute, async (c) => {
        const user = c.get('user');
        const { page_id } = c.req.valid('param');
        const { limit, offset } = c.req.valid('query');
        const actorId = user._id.toString();

        // `c.json` serializes on the spot, so it stays inside the try: a serialization failure maps to the same 400.
        const send = (result: RevisionListHttpResult) =>
          result.status === 200
            ? c.json(result.body as ListRevisionsResponse, 200)
            : result.status === 404
              ? c.json(result.body, 404)
              : c.json(result.body, 400);

        try {
          return send(await handleRevisionList({ pageId: page_id, actorId, limit, offset }, listRevisions));
        } catch (err) {
          return send(revisionListFailure(err));
        }
      })
      // `/pages/revisions` (list-by-ids) MUST register BEFORE
      // `/pages/revisions/{id}` so the literal-path route wins over
      // the `{id}` template — see the contract file header for the
      // ordering rationale.
      .openapi(getRevisionsRoute, async (c) => {
        const user = c.get('user');
        const { ids } = c.req.valid('query');

        debug('getRevisions called with:', { ids, userId: user._id });

        const idList = ids
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0);

        if (idList.length === 0) {
          return c.json(invalidRequestBody('ids is required'), 400);
        }
        if (idList.length > MAX_REVISION_IDS) {
          return c.json(invalidRequestBody(`ids must contain at most ${MAX_REVISION_IDS} entries`), 400);
        }
        if (!idList.every(isValidObjectId)) {
          return c.json(invalidRequestBody('ids contains an invalid revision id'), 400);
        }

        try {
          const objectIds = idList.map((id) => new Types.ObjectId(id));
          // R-A: owners first (ids and Page only), then the one common owner is authorized, then every requested
          // Revision is read under that very evidence — all of them or none. A missing id, ids of more than one
          // Page, an unreadable owner or an unreachable Revision are all the same 404.
          const owners = await findRevisionOwnerRefs(crowi, objectIds);
          if (owners.kind !== 'ok') {
            return c.json(PAGE_NOT_FOUND_BODY, 404);
          }
          const authorized = await authorizeOwner(owners.pageId, user);
          if (authorized.decision !== 'allow') {
            return c.json(PAGE_NOT_FOUND_BODY, 404);
          }
          const revisions = await findReachableRevisions(crowi, objectIds, authorized.evidence);
          if (!revisions) {
            return c.json(PAGE_NOT_FOUND_BODY, 404);
          }

          return c.json({ revisions: revisions.map((r) => revisionToFullResponse(r)) }, 200);
        } catch (err) {
          const error = err as Error;
          debug('Error fetching revisions:', error.message);
          return c.json(invalidRequestBody(error.message || 'Failed to fetch revisions'), 400);
        }
      })
      .openapi(getRevisionRoute, async (c) => {
        const user = c.get('user');
        const { id } = c.req.valid('param');

        debug('getRevision called with:', { id, userId: user._id });

        if (!isValidObjectId(id)) {
          return c.json(invalidRequestBody('Invalid revision id'), 400);
        }

        try {
          // R-A: the owner (id and Page only) → the owner's authorization, evidence and all → the body, read only
          // when it is reachable under that evidence.
          const owner = await findRevisionOwnerRef(crowi, new Types.ObjectId(id));
          if (owner.kind !== 'ok') {
            return c.json(PAGE_NOT_FOUND_BODY, 404);
          }
          const authorized = await authorizeOwner(owner.ref.page, user);
          if (authorized.decision !== 'allow') {
            return c.json(PAGE_NOT_FOUND_BODY, 404);
          }
          const revision = await findReachableRevision(crowi, owner.ref._id, authorized.evidence);
          if (!revision) {
            return c.json(PAGE_NOT_FOUND_BODY, 404);
          }

          const response = revisionToFullResponse(revision, { withMeta: false, withRenderedAst: false });
          // RFC-0020 §1 — artifact HTML must never reach the Markdown
          // renderer; single-revision detail returns just the saved body
          // + kind for an artifact Revision, with no meta/AST fields.
          if ((revision.contentType ?? 'markdown') === 'markdown') {
            const obj = revision.toObject() as { meta?: RevisionMetaContent; renderedAst?: unknown; rendererVersion?: string };
            const { meta, renderedAst, renderedAstArtifactKey } = await computeRevisionRenderArtifactsAsync(
              crowi,
              obj.meta,
              obj.renderedAst,
              revision.body,
              actorFromUser(user),
              obj.rendererVersion,
              authorized.evidence.pageId.toString(),
            );
            response.meta = meta;
            // RFC-0023 §9 — envelope for `X-Crowi-Ast-Version: 1`
            // declarants, verbatim bare Root for everyone else.
            response.renderedAst = pickRenderedAstShape(c.get('astVersion'), renderedAst) as FullRevisionResponse['renderedAst'];
            response.renderedAstArtifactKey = renderedAstArtifactKey;
          }
          varyOnAstVersion(c);
          return c.json({ revision: response }, 200);
        } catch (err) {
          const error = err as Error;
          debug('Error fetching revision:', error.message);
          return c.json(invalidRequestBody(error.message || 'Failed to fetch revision'), 400);
        }
      })
  );
};
