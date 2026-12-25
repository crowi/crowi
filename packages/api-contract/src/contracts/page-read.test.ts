import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { pageReadRoutes } from './page-read';

describe('page read route contract', () => {
  it('fixes method, path, security and statuses of both routes', () => {
    const shape = Object.values(pageReadRoutes).map((route) => ({
      method: route.method,
      path: route.path,
      security: route.security,
      statuses: Object.keys(route.responses).map(Number).sort(),
    }));
    assert.deepEqual(shape, [
      { method: 'post', path: '/pages/read', security: [{ bearerAuth: [] }], statuses: [200, 400, 401, 403, 404, 500] },
      { method: 'post', path: '/pages/unread', security: [{ bearerAuth: [] }], statuses: [200, 400, 401, 403, 404, 500] },
    ]);
  });
});
