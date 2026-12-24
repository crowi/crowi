import { adminFeedRoutes } from '@crowi/api-contract';

import type Crowi from 'src/crowi';
import type { FeedServices } from 'src/service/feed';

import type { CrowiRouteApp } from '../../app';
import { createJwtAdminRequired } from '../../middleware/admin';
import { FEED_NOT_FOUND_BODY } from '../_helpers/errors';

export const registerAdminFeedDeletionRoutes = (app: CrowiRouteApp, crowi: Crowi, services: FeedServices) => {
  app.use('/admin/feeds/*', createJwtAdminRequired(crowi));

  return app.openapi(adminFeedRoutes.adminDeleteFeedRoute, async (c) => {
    const result = await services.deleteWorkspaceFeed({ feedId: c.req.valid('param').id });
    return result.kind === 'ok' ? c.json({ ok: true as const }, 200) : c.json(FEED_NOT_FOUND_BODY, 404);
  });
};
