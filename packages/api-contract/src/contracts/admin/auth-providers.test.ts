import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { adminAuthProvidersRoutes } from './auth-providers';

describe('admin.auth-providers contract', () => {
  it('keeps every path under /admin/auth/providers, where the admin guard is installed', () => {
    const routes = Object.entries(adminAuthProvidersRoutes);
    assert.equal(routes.length, 3);
    for (const [name, route] of routes) {
      assert.ok(/^\/admin\/auth\/providers(\/|$)/.test(route.path), `Route ${name} has path "${route.path}"`);
    }
  });
});
