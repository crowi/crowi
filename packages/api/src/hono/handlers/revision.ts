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
 *  - The three reads are injected services (`reads`); this file only
 *    registers the routes and sends what the pure HTTP handlers in
 *    `revision-list.ts` / `revision-detail.ts` decide.
 *  - A single revision gets the on-the-fly meta / renderedAst fallback for
 *    legacy revisions; list-by-ids answers ids that do not all belong to
 *    one Page with the same 404 as a missing one, so a single
 *    authorization decision covers the whole answer.
 */
import {
  type GetRevisionResponse,
  type GetRevisionsResponse,
  getRevisionRoute,
  getRevisionsRoute,
  type ListRevisionsResponse,
  listRevisionsRoute,
} from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';

import type Crowi from 'src/crowi';
import type { GetRevision, GetRevisionsByIds } from 'src/service/revision-detail';
import type { ListRevisions } from 'src/service/revision-list';
import { pickRenderedAstShape, varyOnAstVersion } from 'src/util/rendered-ast-negotiation';

import type { CrowiHonoBindings } from '../app';
import { createJwtAuth } from '../middleware/auth';
import { applyScope } from '../middleware/require-scope';

import { handleRevisionDetail, handleRevisionsByIds, revisionDetailFailure, revisionsByIdsFailure } from './revision-detail';
import { handleRevisionList, type RevisionListHttpResult, revisionListFailure } from './revision-list';

export type RevisionReads = Readonly<{ listRevisions: ListRevisions; getRevision: GetRevision; getRevisionsByIds: GetRevisionsByIds }>;

export const registerRevisionRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(app: E, crowi: Crowi, reads: RevisionReads) => {
  const { listRevisions, getRevision, getRevisionsByIds } = reads;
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

        const send = (result: Awaited<ReturnType<typeof handleRevisionsByIds>>) =>
          result.status === 200
            ? c.json(result.body as GetRevisionsResponse, 200)
            : result.status === 404
              ? c.json(result.body, 404)
              : c.json(result.body, 400);

        try {
          return send(await handleRevisionsByIds({ ids, actorId: user._id.toString() }, getRevisionsByIds));
        } catch (err) {
          return send(revisionsByIdsFailure(err));
        }
      })
      .openapi(getRevisionRoute, async (c) => {
        const user = c.get('user');
        const { id } = c.req.valid('param');

        const send = (result: Awaited<ReturnType<typeof handleRevisionDetail>>) => {
          if (result.status !== 200) return result.status === 404 ? c.json(result.body, 404) : c.json(result.body, 400);
          varyOnAstVersion(c);
          return c.json(result.body as GetRevisionResponse, 200);
        };

        try {
          return send(await handleRevisionDetail({ id, actorId: user._id.toString(), astVersion: c.get('astVersion') }, getRevision, pickRenderedAstShape));
        } catch (err) {
          return send(revisionDetailFailure(err));
        }
      })
  );
};
