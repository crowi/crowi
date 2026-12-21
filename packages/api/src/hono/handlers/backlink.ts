/**
 * `backlink` resource — single endpoint:
 *
 *   GET /backlinks — list backlinks targeting a page
 *
 * Behind `createJwtAuth(crowi)` applied broadly to `/backlinks/*`. The target page and every listed source page
 * are authorized inside the injected service (SEC-BACKLINK-LEAK): a target the caller cannot read answers 404, and
 * a source the caller cannot read never occupies a row, so `hasNext` comes from fetching one past `limit`.
 */
import { getBacklinksRoute } from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import Debug from 'debug';

import type Crowi from 'src/crowi';
import type { ListBacklinks } from 'src/service/backlink-list';
import { toBacklinkResponse } from 'src/util/backlink-list-response';
import { isValidObjectId } from 'src/util/object-id';

import type { CrowiHonoBindings } from '../app';
import { createJwtAuth } from '../middleware/auth';
import { applyScope } from '../middleware/require-scope';

import { INVALID_PAGE_ID_BODY, PAGE_NOT_FOUND_BODY } from './_helpers/errors';

const debug = Debug('crowi:hono:handlers:backlink');

export const registerBacklinkRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(app: E, crowi: Crowi, listBacklinks: ListBacklinks) => {
  app.use('/backlinks/*', createJwtAuth(crowi));
  app.use('/backlinks', createJwtAuth(crowi));

  // RFC-0010 — backlinks are a page-graph read.
  applyScope(app, getBacklinksRoute, 'pages:read');

  return app.openapi(getBacklinksRoute, async (c) => {
    const actorId = c.get('user')._id.toString();
    const { page_id, limit, offset } = c.req.valid('query');

    debug('getBacklinks called with:', { page_id, limit, offset, viewerId: actorId });

    // Zod's regex already enforces 24-hex, but guard defensively for call paths that bypass the contract validator.
    if (!isValidObjectId(page_id)) {
      return c.json(INVALID_PAGE_ID_BODY, 400);
    }

    const result = await listBacklinks({ actorId, pageId: page_id, limit, offset });
    if (result.kind === 'hidden') {
      return c.json(PAGE_NOT_FOUND_BODY, 404);
    }

    return c.json({ backlinks: result.rows.map((row) => toBacklinkResponse(row, page_id)), hasNext: result.hasNext }, 200);
  });
};
