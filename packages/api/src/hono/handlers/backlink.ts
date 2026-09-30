/**
 * RFC-0006 Phase 4 Batch 3 — `backlink` resource Hono port.
 *
 * Replaces `packages/api/src/routes/ts-rest/backlink.ts`. Single endpoint:
 *
 *   GET /backlinks — list backlinks targeting a page
 *
 * Behind `createJwtAuth(crowi)` applied broadly to `/backlinks/*`.
 * `hasNext` is derived from an over-fetch of `limit + 1` readable rows.
 * Both the target `page_id` and each `fromPage` are authorized
 * (SEC-BACKLINK-LEAK): the target page must be readable by the caller (404
 * otherwise, mirroring the existence-hiding convention of other
 * page-scoped endpoints) and a `fromPage` the caller cannot read never
 * appears in the list.
 */
import { type Backlink as BacklinkResponse, getBacklinksRoute } from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import Debug from 'debug';

import type Crowi from 'src/crowi';
import type { ReadableBacklinkRow } from 'src/models/backlink';
import { readViewer } from 'src/service/page-authorization-read';
import { isPopulatedUser, isValidObjectId, loadGrantedPage, toISOStringOrNull, toStringId, toUserPublic } from 'src/util/ts-rest-helpers';

import type { CrowiHonoBindings } from '../app';
import { createJwtAuth } from '../middleware/auth';
import { applyScope } from '../middleware/require-scope';

import { INVALID_PAGE_ID_BODY, PAGE_NOT_FOUND_BODY } from './_helpers/errors';

const debug = Debug('crowi:hono:handlers:backlink');

const toBacklinkResponse = (row: ReadableBacklinkRow, pageId: string): BacklinkResponse => ({
  _id: toStringId(row._id),
  page: pageId,
  fromPage: { _id: toStringId(row.fromPage._id), path: row.fromPage.path },
  fromRevision: {
    _id: toStringId(row.fromRevision._id),
    author: isPopulatedUser(row.fromRevision.author) ? toUserPublic(row.fromRevision.author) : null,
  },
  updatedAt: toISOStringOrNull(row.updatedAt) ?? new Date(0).toISOString(),
});

export const registerBacklinkRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(app: E, crowi: Crowi) => {
  const Backlink = crowi.model('Backlink');
  const Page = crowi.model('Page');

  app.use('/backlinks/*', createJwtAuth(crowi));
  app.use('/backlinks', createJwtAuth(crowi));

  // RFC-0010 — backlinks are a page-graph read.
  applyScope(app, getBacklinksRoute, 'pages:read');

  return app.openapi(getBacklinksRoute, async (c) => {
    const user = c.get('user');
    const { page_id, limit, offset } = c.req.valid('query');

    debug('getBacklinks called with:', { page_id, limit, offset, viewerId: user._id.toString() });

    // Zod's regex already enforces 24-hex, but guard defensively for
    // call paths that bypass the contract validator (e.g. direct
    // handler invocation in unit tests).
    if (!isValidObjectId(page_id)) {
      return c.json(INVALID_PAGE_ID_BODY, 400);
    }

    // SEC-BACKLINK-LEAK: the target page must be granted to the caller,
    // or the endpoint would leak the existence / path of private pages
    // via their backlink graph. 404 collapses not-found and not-granted
    // (existence-hiding convention shared with the other page-scoped
    // endpoints, e.g. presence.ts / page-collab.ts).
    const loaded = await loadGrantedPage(Page, page_id, user);
    if ('error' in loaded) {
      return c.json(PAGE_NOT_FOUND_BODY, 404);
    }

    // The source Pages are authorized by the database join itself (SEC-BACKLINK-LEAK): a source the caller
    // cannot read — a foreign draft, a redirect stub, a page mid-transition — never occupies a row, so the
    // readable rows page cleanly and `hasNext` comes from fetching one past `limit`.
    const viewer = await readViewer(crowi, user._id, 'read', { lifecycle: 'any' });
    const rows = await Backlink.findByPageId(loaded.page._id, limit + 1, offset, viewer);

    const hasNext = rows.length > limit;
    const backlinks = rows.slice(0, limit).map((row) => toBacklinkResponse(row, page_id));

    return c.json({ backlinks, hasNext }, 200);
  });
};
