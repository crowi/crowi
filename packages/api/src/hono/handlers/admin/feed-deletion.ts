import { adminFeedRoutes } from '@crowi/api-contract';
import Debug from 'debug';

import type Crowi from 'src/crowi';
import type { FeedServices } from 'src/service/feed';
import type { FeedNotificationServices } from 'src/service/feed-notification';

import type { CrowiRouteApp } from '../../app';
import { createJwtAdminRequired } from '../../middleware/admin';
import { FEED_NOT_FOUND_BODY } from '../_helpers/errors';

const debug = Debug('crowi:hono:handlers:admin:feed-deletion');

export const registerAdminFeedDeletionRoutes = (
  app: CrowiRouteApp,
  crowi: Crowi,
  services: FeedServices,
  notifications: Pick<FeedNotificationServices, 'removeByFeed'>,
) => {
  app.use('/admin/feeds/*', createJwtAdminRequired(crowi));

  return app.openapi(adminFeedRoutes.adminDeleteFeedRoute, async (c) => {
    const { id } = c.req.valid('param');
    const result = await services.deleteFeedAsAdmin({ actorId: c.get('user')._id.toString(), feedId: id });
    if (result.kind !== 'ok') return c.json(FEED_NOT_FOUND_BODY, 404);
    crowi.trackSideEffect(
      Promise.resolve()
        .then(() => notifications.removeByFeed(id))
        .catch(() => debug('notification cleanup failed %s', id)),
    );
    return c.json({ ok: true as const }, 200);
  });
};
