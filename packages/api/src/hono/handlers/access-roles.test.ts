import type { Types } from 'mongoose';
import * as roleModel from 'src/models/role';
import { ensureAccessPolicyBootstrap } from 'src/service/page-access/access-policy-bootstrap';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import {
  binding,
  clearCollections,
  collectionOf,
  deactivateRoleAs,
  hexOf,
  insertBulkPolicies,
  joinRole,
  makeRole,
  newId,
  pageUnder,
  publishPolicy,
} from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import { createHonoApp } from '../app';
import { registerAccessRoleRoutes } from './access-roles';

type Call = { status: number; headers: Headers; body: Record<string, unknown> & { error?: { code: string; details?: Record<string, unknown> } } };

const roles = () => collectionOf('roles');

describe('Routes /api/access-roles (Hono)', () => {
  let hono: ReturnType<typeof createHonoApp>;
  let admin: { _id: Types.ObjectId; token: string };
  let plain: { _id: Types.ObjectId; token: string };

  const oauthToken = (user: { _id: Types.ObjectId }, scopes: string[]) =>
    createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user: user as never, scopes: scopes as never, clientId: 'crowi-cli' });

  const get = async (path: string, token: string | null = admin.token): Promise<Call> => {
    const res = await hono.request(path, { method: 'GET', headers: token === null ? {} : authHeaders(token) });
    const text = await res.text();
    let body: Call['body'] = {};
    try {
      body = JSON.parse(text) as Call['body'];
    } catch {
      body = {};
    }
    return { status: res.status, headers: res.headers, body };
  };

  beforeAll(async () => {
    const a = await createTestUser({ name: 'AR Admin', username: 'arAdmin', email: 'ar-admin@example.com', admin: true });
    admin = { _id: a.user._id as Types.ObjectId, token: oauthToken(a.user, ['roles:read', 'pages:read']) };
    const p = await createTestUser({ name: 'AR Plain', username: 'arPlain', email: 'ar-plain@example.com', admin: false });
    plain = { _id: p.user._id as Types.ObjectId, token: oauthToken(p.user, ['roles:read']) };
    hono = createHonoApp();
    registerAccessRoleRoutes(hono, crowi);
  });

  beforeEach(() => setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 }));

  afterEach(async () => {
    jest.restoreAllMocks();
    setRequestAuthorityForTests(crowi, null);
    await clearCollections(
      'authorizationoperations',
      'userauthorizationstates',
      'rolememberships',
      'pageaccesspolicies',
      'pageaccessgrants',
      'pageaccesssnapshotmanifests',
    );
    await roles().deleteMany({ normalizedName: { $ne: 'everyone' } });
    await ensureAccessPolicyBootstrap(crowi);
    await collectionOf('pages').deleteMany({ path: /^\/authz-/ });
  });

  describe('gates', () => {
    it('answers 401 without a token, INSUFFICIENT_SCOPE without roles:read (umbrella read does not imply it) and ADMIN_REQUIRED to a non-admin', async () => {
      const roleId = hexOf(await makeRole(crowi, 'gate'));
      const paths = [
        '/access-roles',
        `/access-roles/${roleId}`,
        `/access-roles/${roleId}/usage`,
        `/access-roles/${roleId}/members`,
        `/access-roles/users/${hexOf(plain._id)}`,
      ];
      const adminDoc = (await collectionOf('users').findOne({ _id: admin._id })) as { _id: Types.ObjectId };
      for (const path of paths) {
        expect((await get(path, null)).status).toBe(401);
        for (const scopes of [['pages:read'], ['read']]) {
          const res = await get(path, oauthToken(adminDoc, scopes));
          expect([res.status, res.body.error?.code, res.body.error?.details]).toEqual([403, 'INSUFFICIENT_SCOPE', { requiredScope: 'roles:read' }]);
          expect(res.headers.get('www-authenticate')).toContain('insufficient_scope');
        }
        const nonAdmin = await get(path, plain.token);
        expect([nonAdmin.status, nonAdmin.body.error?.code]).toEqual([403, 'ADMIN_REQUIRED']);
        expect((await get(path)).status).toBe(200);
      }
    });

    it('answers 409 POLICY_MODEL_REQUIRED under legacy authority on every route, after the scope and admin gates', async () => {
      const roleId = hexOf(await makeRole(crowi, 'legacy'));
      setRequestAuthorityForTests(crowi, null);
      const reader = jest.spyOn(roleModel, 'readActiveRoles');
      for (const path of [
        '/access-roles',
        `/access-roles/${roleId}`,
        `/access-roles/${roleId}/usage`,
        `/access-roles/${roleId}/members`,
        `/access-roles/users/${hexOf(plain._id)}`,
      ]) {
        const res = await get(path);
        expect([res.status, res.body.error?.code]).toEqual([409, 'POLICY_MODEL_REQUIRED']);
        expect((await get(path, plain.token)).body.error?.code).toBe('ADMIN_REQUIRED');
      }
      expect(reader).not.toHaveBeenCalled();
    });

    it('rejects malformed ids, out-of-range limits and unknown query keys with a 400', async () => {
      const roleId = hexOf(await makeRole(crowi, 'val'));
      for (const path of [
        '/access-roles/not-an-id',
        `/access-roles/${roleId.toUpperCase()}`,
        `/access-roles/${roleId}/usage?limit=0`,
        `/access-roles/${roleId}/usage?limit=201`,
        `/access-roles/${roleId}/members?after=zzz`,
        '/access-roles?foo=1',
        '/access-roles?limit=1.5',
      ]) {
        expect([path, (await get(path)).status]).toEqual([path, 400]);
      }
      for (const path of ['/access-roles?limit=1', '/access-roles?limit=200']) expect((await get(path)).status).toBe(200);
    });
  });

  describe('reads', () => {
    it('returns one Role without its external keys, 404 for a missing one and 409 ROLE_INACTIVE for an inactive one', async () => {
      const roleId = await makeRole(crowi, 'detail');
      const res = await get(`/access-roles/${hexOf(roleId)}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ role: expect.objectContaining({ id: hexOf(roleId), status: 'active', memberCount: 0, ownership: { kind: 'unowned' } }) });
      expect(JSON.stringify(res.body)).not.toMatch(/external/i);

      expect([(await get(`/access-roles/${hexOf(newId())}`)).status, (await get(`/access-roles/${hexOf(newId())}/usage`)).status]).toEqual([404, 404]);
      expect((await get(`/access-roles/${hexOf(newId())}/members`)).status).toBe(404);
      await deactivateRoleAs(crowi, roleId);
      for (const suffix of ['', '/usage', '/members']) {
        const inactive = await get(`/access-roles/${hexOf(roleId)}${suffix}`);
        expect([inactive.status, inactive.body.error?.code]).toEqual([409, 'ROLE_INACTIVE']);
      }
    });

    it("returns a user's explicit Roles and the implicit everyone Role without an email, and 404 for a missing or inactive user", async () => {
      const roleId = await makeRole(crowi, 'mine');
      await joinRole(crowi, roleId, plain._id);
      const res = await get(`/access-roles/users/${hexOf(plain._id)}`);
      expect(res.status).toBe(200);
      const everyone = (await roleModel.readEveryoneRole(crowi)) as { _id: Types.ObjectId; displayName: string };
      expect(res.body).toEqual({
        userId: hexOf(plain._id),
        roles: [{ id: hexOf(roleId), name: expect.stringContaining('mine') }],
        implicitRoles: [{ id: hexOf(everyone._id), name: everyone.displayName }],
      });
      expect(JSON.stringify(res.body)).not.toContain('@example.com');

      const missing = await get(`/access-roles/users/${hexOf(newId())}`);
      expect([missing.status, missing.body.error?.code]).toEqual([404, 'USER_NOT_FOUND']);
      await collectionOf('users').updateOne({ _id: plain._id }, { $set: { status: 3 } });
      expect((await get(`/access-roles/users/${hexOf(plain._id)}`)).status).toBe(404);
      await collectionOf('users').updateOne({ _id: plain._id }, { $set: { status: 1 } });
    });

    it('names a usage anchor path only when the caller may read the Page, and pages usage past 100 with next / after', async () => {
      const roleId = await makeRole(crowi, 'usage');
      const readableId = newId();
      const hiddenId = newId();
      const readableHead = await publishPolicy(crowi, [binding('role', roleId, 'edit'), binding('user', admin._id, 'manage')], {
        kind: 'page',
        anchorPageId: readableId,
      });
      await pageUnder(readableHead, { _id: readableId, path: `/authz-readable-${hexOf(readableId)}` });
      const hiddenHead = await publishPolicy(crowi, [binding('role', roleId, 'edit')], { kind: 'page', anchorPageId: hiddenId });
      await pageUnder(hiddenHead, { _id: hiddenId, path: `/authz-hidden-${hexOf(hiddenId)}` });
      const policies = [readableHead, hiddenHead];
      await insertBulkPolicies(99, [{ principalType: 'role', principalId: hexOf(roleId), level: 'read' }]);

      const first = await get(`/access-roles/${hexOf(roleId)}/usage`);
      expect(first.status).toBe(200);
      const firstItems = first.body.items as { policyId: string; scope: { path: string | null } }[];
      expect(firstItems).toHaveLength(100);
      expect(first.body.next).toEqual(expect.any(String));
      const second = await get(`/access-roles/${hexOf(roleId)}/usage?after=${first.body.next as string}`);
      expect((second.body.items as unknown[]).length).toBe(1);
      expect(second.body.next).toBeNull();

      const all = [...firstItems, ...(second.body.items as typeof firstItems)];
      const byPolicy = new Map(all.map((item) => [item.policyId, item]));
      expect(byPolicy.get(hexOf(policies[0]._id))?.scope.path).toMatch(/^\/authz-/);
      expect(byPolicy.get(hexOf(policies[1]._id))?.scope.path).toBeNull();

      const capped = await get(`/access-roles/${hexOf(roleId)}/usage?limit=200`);
      expect((capped.body.items as unknown[]).length).toBe(101);
      expect(capped.body.next).toBeNull();
    });

    it('answers 409 POLICY_SCOPE_MISMATCH for a corrupt scope pair', async () => {
      const roleId = await makeRole(crowi, 'mismatch');
      const head = await publishPolicy(crowi, [binding('role', roleId, 'read'), binding('user', admin._id, 'manage')]);
      await collectionOf('pageaccesspolicies').updateOne({ _id: head._id }, { $set: { scopeKey: `page:${hexOf(newId())}` } });
      const res = await get(`/access-roles/${hexOf(roleId)}/usage`);
      expect([res.status, res.body.error?.code, res.body.error?.details]).toEqual([
        409,
        'POLICY_SCOPE_MISMATCH',
        { integrityCode: 'scope-mismatch', roleId: hexOf(roleId) },
      ]);
    });

    it('pages the Role list and the member list past 100 with next / after', async () => {
      const roleId = await makeRole(crowi, 'paging');
      await roles().insertMany(
        Array.from({ length: 100 }, (_, i) => ({
          normalizedName: `ar-bulk-${i}`,
          displayName: `ar-bulk-${i}`,
          description: '',
          color: null,
          order: 0,
          membership: 'explicit',
          protected: false,
          status: 'active',
          createdAt: new Date(),
        })),
      );
      const seen = new Set<string>();
      let after: string | null = null;
      let pages = 0;
      do {
        const page: Call = await get(`/access-roles${after ? `?after=${after}` : ''}`);
        expect(page.status).toBe(200);
        for (const item of page.body.items as { id: string }[]) seen.add(item.id);
        after = page.body.next as string | null;
        pages++;
      } while (after);
      expect(pages).toBeGreaterThanOrEqual(2);
      expect(seen.has(hexOf(roleId))).toBe(true);
      expect(seen.size).toBe(await roles().countDocuments({ status: 'active' }));

      await collectionOf('rolememberships').insertMany(
        Array.from({ length: 101 }, () => ({ roleId, userId: newId(), present: true, actorGeneration: 1, createdAt: new Date() })),
      );
      const first = await get(`/access-roles/${hexOf(roleId)}/members`);
      expect((first.body.items as unknown[]).length).toBe(100);
      const second = await get(`/access-roles/${hexOf(roleId)}/members?after=${first.body.next as string}`);
      expect((second.body.items as unknown[]).length).toBe(1);
      expect(second.body.next).toBeNull();
      expect((first.body.items as { user: unknown }[])[0].user).toBeNull();
      expect((await get(`/access-roles/${hexOf(roleId)}/members?limit=200`)).body.items).toHaveLength(101);
    });
  });
});
