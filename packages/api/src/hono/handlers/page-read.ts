/** `/pages/read` and `/pages/unread`: a reader's own read state of one page. */
import { markPageReadRoute, markPageUnreadRoute } from '@crowi/api-contract';
import Debug from 'debug';
import type Crowi from 'src/crowi';
import type { PageReadServices } from 'src/service/page-read';
import { isValidObjectId } from 'src/util/object-id';

import type { CrowiRouteApp } from '../app';
import { applyScope } from '../middleware/require-scope';
import { INVALID_PAGE_ID_BODY } from './_helpers/errors';
import { handleRelatedPageRead } from './_helpers/related-page-read';

const debug = Debug('crowi:hono:handlers:page-read');

/** Rides on the `/pages/*` JWT apply of the revision routes. */
export const registerPageReadRoutes = (app: CrowiRouteApp, _crowi: Crowi, services: PageReadServices) => {
  applyScope(app, markPageReadRoute, 'pages:read');
  applyScope(app, markPageUnreadRoute, 'pages:read');

  return app
    .openapi(markPageReadRoute, async (c) => {
      const { page_id, revision_id } = c.req.valid('json');
      if (revision_id !== undefined && !isValidObjectId(revision_id)) return c.json(INVALID_PAGE_ID_BODY, 400);
      const now = new Date();
      const result = await handleRelatedPageRead(
        { pageId: page_id, actorId: c.get('user')._id.toString() },
        ({ pageId, actorId }) => services.markPageRead({ pageId, actorId, now, ...(revision_id ? { revisionId: revision_id } : {}) }),
        INVALID_PAGE_ID_BODY,
        ({ kind: _kind, ...body }) => body,
      );
      debug('markPageRead %s %d', page_id, result.status);
      if (result.status === 400) return c.json(result.body, 400);
      if (result.status === 404) return c.json(result.body, 404);
      return c.json(result.body, 200);
    })
    .openapi(markPageUnreadRoute, async (c) => {
      const { page_id } = c.req.valid('json');
      const result = await handleRelatedPageRead(
        { pageId: page_id, actorId: c.get('user')._id.toString() },
        services.markPageUnread,
        INVALID_PAGE_ID_BODY,
        ({ kind: _kind, ...body }) => body,
      );
      debug('markPageUnread %s %d', page_id, result.status);
      if (result.status === 400) return c.json(result.body, 400);
      if (result.status === 404) return c.json(result.body, 404);
      return c.json(result.body, 200);
    });
};
