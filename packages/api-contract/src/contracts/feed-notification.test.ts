import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { feedNotificationRoutes } from './feed-notification';

const bearer = [{ bearerAuth: [] }];

describe('feed notification route contract', () => {
  it('lists the five routes', () => {
    assert.deepEqual(
      Object.values(feedNotificationRoutes).map((route) => ({
        method: route.method,
        path: route.path,
        security: route.security,
        statuses: Object.keys(route.responses).map(Number).sort(),
      })),
      [
        { method: 'get', path: '/feeds/{id}/notify', security: bearer, statuses: [200, 401, 403, 404, 500] },
        { method: 'patch', path: '/feeds/{id}/notify/slack', security: bearer, statuses: [200, 400, 401, 403, 404, 500, 503] },
        { method: 'patch', path: '/feeds/{id}/notify/crowi', security: bearer, statuses: [200, 400, 401, 403, 404, 500] },
        { method: 'post', path: '/feeds/{id}/notify/slack/test', security: bearer, statuses: [200, 400, 401, 403, 404, 429, 500, 502, 503] },
        { method: 'post', path: '/feeds/{id}/notify/slack/resume', security: bearer, statuses: [200, 401, 403, 404, 500] },
      ],
    );
  });
});
