/**
 * The read-only Role routes and the effective-level check: route shapes, strict query / param schemas, and the
 * typed client surface. Pure data, no server.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { AccessCursorQuerySchema, AccessRoleIdParamSchema, AccessUserIdParamSchema } from '../schemas/access-roles';
import { PageAccessCheckQuerySchema, PageAccessCheckSchema } from '../schemas/page-access';
import type { CrowiApiClient } from '../client';
import { accessRoleRoutes } from './access-roles';
import { pageAccessRoutes } from './page-access';
import { selfAccessRoutes } from './self-access';
import { SelfAccessQuerySchema, SelfAccessResponseSchema } from '../schemas/self-access';
import { TokenMeResponseSchema } from './token-auth';

const ID = 'a'.repeat(24);

describe('access-roles routes', () => {
  it('are GET routes under /access-roles with the documented statuses', () => {
    const expected: Record<string, string> = {
      listAccessRolesRoute: '/access-roles',
      getAccessUserRolesRoute: '/access-roles/users/{userId}',
      getAccessRoleRoute: '/access-roles/{roleId}',
      getAccessRoleUsageRoute: '/access-roles/{roleId}/usage',
      listAccessRoleMembersRoute: '/access-roles/{roleId}/members',
    };
    assert.deepEqual(Object.keys(accessRoleRoutes).sort(), Object.keys(expected).sort());
    for (const [name, route] of Object.entries(accessRoleRoutes)) {
      assert.equal(route.method, 'get', name);
      assert.equal(route.path, expected[name], name);
      for (const status of [200, 400, 401, 403, 500]) {
        assert.ok(status in route.responses, `${name} documents ${status}`);
      }
    }
    for (const name of ['getAccessRoleRoute', 'getAccessRoleUsageRoute', 'listAccessRoleMembersRoute'] as const) {
      assert.ok(404 in accessRoleRoutes[name].responses && 409 in accessRoleRoutes[name].responses, name);
    }
    assert.ok(404 in accessRoleRoutes.getAccessUserRolesRoute.responses);
  });

  it('keeps the literal users path distinct from the role id path', () => {
    assert.equal(AccessRoleIdParamSchema.safeParse({ roleId: 'users' }).success, false);
  });
});

describe('AccessCursorQuerySchema', () => {
  it('accepts an empty query, a lowercase hex after and limit 1..200', () => {
    assert.ok(AccessCursorQuerySchema.safeParse({}).success);
    assert.ok(AccessCursorQuerySchema.safeParse({ after: ID, limit: '1' }).success);
    assert.deepEqual(AccessCursorQuerySchema.parse({ limit: '200' }), { limit: 200 });
  });

  it('rejects an unknown key, a malformed after and a limit outside 1..200', () => {
    assert.equal(AccessCursorQuerySchema.safeParse({ extra: '1' }).success, false);
    assert.equal(AccessCursorQuerySchema.safeParse({ after: 'A'.repeat(24) }).success, false);
    assert.equal(AccessCursorQuerySchema.safeParse({ after: '..' }).success, false);
    assert.equal(AccessCursorQuerySchema.safeParse({ limit: '0' }).success, false);
    assert.equal(AccessCursorQuerySchema.safeParse({ limit: '201' }).success, false);
    assert.equal(AccessCursorQuerySchema.safeParse({ limit: '1.5' }).success, false);
  });
});

describe('param schemas', () => {
  it('require lowercase 24-hex ids', () => {
    assert.ok(AccessRoleIdParamSchema.safeParse({ roleId: ID }).success);
    assert.ok(AccessUserIdParamSchema.safeParse({ userId: ID }).success);
    assert.equal(AccessUserIdParamSchema.safeParse({ userId: ID.toUpperCase() }).success, false);
    assert.equal(AccessUserIdParamSchema.safeParse({ userId: '../x' }).success, false);
  });
});

describe('check route', () => {
  it('is GET /pages/{pageId}/access/check and documents 200 / 403 / 404 / 409', () => {
    const route = pageAccessRoutes.checkPageAccessRoute;
    assert.equal(route.method, 'get');
    assert.equal(route.path, '/pages/{pageId}/access/check');
    for (const status of [200, 400, 401, 403, 404, 409, 500]) {
      assert.ok(status in route.responses, `documents ${status}`);
    }
  });

  it('has a strict query with an optional lowercase-hex userId', () => {
    assert.ok(PageAccessCheckQuerySchema.safeParse({}).success);
    assert.ok(PageAccessCheckQuerySchema.safeParse({ userId: ID }).success);
    assert.equal(PageAccessCheckQuerySchema.safeParse({ userId: 'XYZ' }).success, false);
    assert.equal(PageAccessCheckQuerySchema.safeParse({ userId: ID, other: '1' }).success, false);
  });

  it('answers none as a valid level', () => {
    const ok = PageAccessCheckSchema.safeParse({
      pageId: ID,
      userId: ID,
      policyState: 'inherited',
      inheritedFrom: { kind: 'page', path: null },
      evaluation: 'target-account',
      accountLevel: 'none',
      effectiveLevel: 'none',
      operations: null,
      canManage: false,
    });
    assert.ok(ok.success);
  });
});

describe('typed client', () => {
  it('exposes the new routes', () => {
    const typeOnly = (client: CrowiApiClient) => {
      void client['access-roles'].$get;
      void client['access-roles'].users[':userId'].$get;
      void client['access-roles'][':roleId'].usage.$get;
      void client.pages[':pageId'].access.check.$get;
      void client.access.me.$get;
    };
    assert.equal(typeof typeOnly, 'function');
  });
});

describe('self access route', () => {
  const route = selfAccessRoutes.getMyAccessRoute;
  const level = { accountLevel: 'read', effectiveLevel: 'read' };
  const ok = {
    authorityMode: 'model',
    roles: [{ id: ID, name: 'a' }],
    implicitRoles: [],
    root: { scope: 'root', bindings: [{ principalType: 'role', principalId: ID, bindingLevel: 'none' }], ...level, operations: { createPage: false } },
    policies: [],
    next: null,
  };

  it('is GET /access/me documenting 200/400/401/403/409/500/503', () => {
    assert.equal(route.method, 'get');
    assert.equal(route.path, '/access/me');
    for (const status of [200, 400, 401, 403, 409, 500, 503]) assert.ok(status in route.responses, `documents ${status}`);
  });

  it('has a strict query', () => {
    assert.ok(SelfAccessQuerySchema.safeParse({ after: ID, limit: '200' }).success);
    assert.equal(SelfAccessQuerySchema.safeParse({ userId: ID }).success, false);
    assert.equal(SelfAccessQuerySchema.safeParse({ limit: '0' }).success, false);
    assert.equal(SelfAccessQuerySchema.safeParse({ limit: '201' }).success, false);
    assert.equal(SelfAccessQuerySchema.safeParse({ limit: '1.5' }).success, false);
    assert.equal(SelfAccessQuerySchema.safeParse({ after: 'X' }).success, false);
  });

  it('has a strict response that accepts root none and refuses other principals', () => {
    assert.ok(SelfAccessResponseSchema.safeParse({ ...ok, root: { ...ok.root, accountLevel: 'none', effectiveLevel: 'none' } }).success);
    assert.equal(SelfAccessResponseSchema.safeParse({ ...ok, extra: 1 }).success, false);
    const linkClaimant = { ...ok.root, bindings: [{ principalType: 'linkClaimant', principalId: ID, bindingLevel: 'read' }] };
    assert.equal(SelfAccessResponseSchema.safeParse({ ...ok, root: linkClaimant }).success, false);
  });
});

describe('TokenMeResponseSchema', () => {
  const user = { id: ID, username: 'u', email: 'u@example.com', name: 'u', status: 1, createdAt: '' };

  it('requires the credential', () => {
    assert.ok(TokenMeResponseSchema.safeParse({ user, credential: { kind: 'pat', scopes: [] } }).success);
    assert.equal(TokenMeResponseSchema.safeParse({ user }).success, false);
    assert.equal(TokenMeResponseSchema.safeParse({ user, credential: { kind: 'x', scopes: [] } }).success, false);
  });
});
