import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { adminAuthTestSignInRoutes } from './auth-test-sign-in';

describe('admin test sign-in contract', () => {
  // The web-session admin guard is installed on `/admin/auth/*`; a route outside it would be public.
  it('keeps every route under /admin/auth/providers', () => {
    for (const route of Object.values(adminAuthTestSignInRoutes)) {
      assert.ok(route.path.startsWith('/admin/auth/providers'), route.path);
    }
  });
});
