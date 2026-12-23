import { Types } from 'mongoose';
import request from 'supertest';
import * as actorModel from 'src/models/user-authorization-state';
import { compareAndSetClaims, readUserAuthorizationState } from 'src/models/user-authorization-state';
import * as roleModel from 'src/models/role';
import * as opsModule from 'src/service/page-access/authorization-operations';
import { createAdminAuthorizationDispatcher } from 'src/service/page-access/admin-operations';
import { binding, clearCollections, collectionOf, hexOf, insertRawPage, makeUser, newId, publishPolicy } from 'src/test/authorization-fixtures';
import { expireLease } from 'src/test/authorization-operation-fixtures';
import { insertRoleMapping, useAuthDrivers } from 'src/test/role-sync-fixtures';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import { createHonoApp } from '../../app';
import { registerAdminUsersRoutes } from './users';
import { registerAdminRolesRoutes } from './roles';
import { ensureAccessPolicyBootstrap } from 'src/service/page-access/access-policy-bootstrap';
import { type AuthorizationInvalidationRuntime, createAuthorizationInvalidationRuntime } from 'src/service/page-access/realtime-invalidation';

/** The routes with a registered invalidation port: every mutation can finish. */
const finishing = () => {
  const hono = createHonoApp();
  registerAdminUsersRoutes(hono, crowi);
  registerAdminRolesRoutes(hono, crowi, createAdminAuthorizationDispatcher(crowi, { invalidationPublisher: async () => undefined }));
  return hono;
};

type Call = { status: number; body: Record<string, unknown> & { error?: { code: string; details?: Record<string, unknown> } } };

let seq = 0;
const key = () => `roles-test-${Date.now()}-${seq++}`;
const operations = () => collectionOf('authorizationoperations');
const audits = () => collectionOf('authorizationauditevents');
const roles = () => collectionOf('roles');

describe('Routes /api/admin/roles (Hono)', () => {
  let adminToken: string;
  let admin: { _id: Types.ObjectId };
  let userToken: string;
  let hono: ReturnType<typeof finishing>;

  /** Call the finishing routes as the admin (or `token`). */
  const call = async (method: string, path: string, options: { body?: unknown; idempotencyKey?: string | null; token?: string } = {}): Promise<Call> => {
    const headers: Record<string, string> = { ...authHeaders(options.token ?? adminToken) };
    if (options.idempotencyKey !== null) headers['idempotency-key'] = options.idempotencyKey ?? key();
    const res = await hono.request(path, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
    return { status: res.status, body: (await res.json()) as Call['body'] };
  };

  const createRole = async (displayName = `Role ${hexOf(newId())}`) => {
    const res = await call('POST', '/admin/roles', { body: { displayName } });
    expect(res.status).toBe(201);
    return (res.body.role as { id: string; normalizedName: string }).id;
  };

  beforeAll(async () => {
    const created = await createTestUser({ name: 'Roles Admin', username: 'rolesAdmin', email: 'roles-admin@example.com', admin: true });
    adminToken = created.accessToken;
    admin = created.user as unknown as { _id: Types.ObjectId };
    userToken = (await createTestUser({ name: 'Roles User', username: 'rolesUser', email: 'roles-user@example.com', admin: false })).accessToken;
    hono = finishing();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await clearCollections(
      'authorizationoperations',
      'authorizationauditevents',
      'roleexternalkeys',
      'roleexternalkeywritestates',
      'userauthorizationstates',
      'rolememberships',
      'pageaccesspolicies',
      'pageaccessgrants',
      'pageaccesssnapshotmanifests',
    );
    await roles().deleteMany({ normalizedName: { $ne: 'everyone' } });
    await ensureAccessPolicyBootstrap(crowi);
  });

  it('refuses an Idempotency-Key in the plan or role-sync namespace on every mutation and creates no operation', async () => {
    const roleId = await createRole();
    const before = await operations().countDocuments({});
    const user = hexOf(newId());
    for (const [method, path, body] of [
      ['POST', '/admin/roles', { displayName: 'Plan Key Role' }],
      ['PUT', `/admin/roles/${roleId}`, { order: 4 }],
      ['DELETE', `/admin/roles/${roleId}`, undefined],
      ['POST', `/admin/roles/${roleId}/members`, { userId: user }],
      ['DELETE', `/admin/roles/${roleId}/members/${user}`, {}],
      ['PUT', `/admin/roles/${roleId}/external-key`, { provider: 'okta', externalId: 'g' }],
      ['PATCH', `/admin/roles/${roleId}/external-key`, { provider: 'okta', externalId: 'g', label: null }],
      ['DELETE', `/admin/roles/${roleId}/external-key`, { provider: 'okta', externalId: 'g' }],
    ] as const) {
      for (const idempotencyKey of ['accessplan_0123456789abcdef01234567', `extsync_${'0'.repeat(64)}`]) {
        const res = await call(method, path, { body, idempotencyKey });
        expect([path, res.status, res.body.error?.code]).toEqual([path, 400, 'VALIDATION_ERROR']);
      }
    }
    expect(await operations().countDocuments({})).toBe(before);
    expect((await call('PUT', `/admin/roles/${roleId}`, { body: { order: 4 }, idempotencyKey: 'accessplanX0123456789abcdef01234567' })).status).toBe(200);
  });

  it('D-1 / C-3 / E-1 の CRUD、予約名、duplicate、cap、rename stale、全 mutation の key', async () => {
    const created = await call('POST', '/admin/roles', { body: { displayName: 'Editors', description: 'can edit', color: '#ff0000', order: 2 } });
    expect(created).toMatchObject({
      status: 201,
      body: {
        outcome: 'applied',
        role: { displayName: 'Editors', normalizedName: 'editors', description: 'can edit', color: '#ff0000', order: 2, status: 'active' },
      },
    });
    const roleId = (created.body.role as { id: string }).id;

    const listed = await call('GET', '/admin/roles?limit=200', { idempotencyKey: null });
    expect(listed.status).toBe(200);
    expect((listed.body.items as { id: string; memberCount: number }[]).find((r) => r.id === roleId)).toMatchObject({ memberCount: 0 });

    // Reserved names and duplicates are refused.
    for (const displayName of ['everyone', ' Everyone ', 'inactive:x', '']) {
      expect(await call('POST', '/admin/roles', { body: { displayName } })).toMatchObject({ status: 400, body: { error: { code: 'VALIDATION_ERROR' } } });
    }
    expect(await call('POST', '/admin/roles', { body: { displayName: 'EDITORS' } })).toMatchObject({
      status: 409,
      body: { error: { code: 'ROLE_NAME_TAKEN' } },
    });

    // Rename compares the identity read; a stale one is refused, a rename without it is a 400 before anything starts.
    const renamed = await call('PUT', `/admin/roles/${roleId}`, { body: { displayName: 'Writers', expectedNormalizedName: 'editors', order: 5 } });
    expect(renamed).toMatchObject({ status: 200, body: { role: { displayName: 'Writers', normalizedName: 'writers', order: 5, description: 'can edit' } } });
    expect(await call('PUT', `/admin/roles/${roleId}`, { body: { displayName: 'Again', expectedNormalizedName: 'editors' } })).toMatchObject({
      status: 409,
      body: { error: { code: 'ROLE_IDENTITY_STALE' } },
    });
    const before = await operations().countDocuments({});
    expect(await call('PUT', `/admin/roles/${roleId}`, { body: { displayName: 'No Identity' } })).toMatchObject({ status: 400 });
    expect(await operations().countDocuments({})).toBe(before);

    // The cap: at 1024 active Roles a create is refused.
    const active = await roles().countDocuments({ status: 'active' });
    await roles().insertMany(
      Array.from({ length: 1024 - active }, (_, i) => ({
        normalizedName: `cap-${i}`,
        displayName: `cap-${i}`,
        description: '',
        color: null,
        order: 0,
        membership: 'explicit',
        protected: false,
        status: 'active',
        createdAt: new Date(),
      })),
    );
    expect(await call('POST', '/admin/roles', { body: { displayName: 'One Too Many' } })).toMatchObject({
      status: 409,
      body: { error: { code: 'ROLE_LIMIT_EXCEEDED' } },
    });
    await roles().deleteMany({ normalizedName: /^cap-/ });

    // Delete.
    expect(await call('DELETE', `/admin/roles/${roleId}`)).toMatchObject({ status: 200, body: { outcome: 'applied', roleId, status: 'inactive' } });

    // Every mutation requires an Idempotency-Key: missing, empty, too long or with a control character is a 400 and begins nothing.
    const user = await makeUser(crowi);
    const other = await createRole();
    const mutations: [string, string, unknown][] = [
      ['POST', '/admin/roles', { displayName: 'Keyless' }],
      ['PUT', `/admin/roles/${other}`, { description: 'x' }],
      ['DELETE', `/admin/roles/${other}`, undefined],
      ['POST', `/admin/roles/${other}/members`, { userId: hexOf(user._id) }],
      ['DELETE', `/admin/roles/${other}/members/${hexOf(user._id)}`, {}],
      ['PUT', `/admin/roles/${other}/external-key`, { provider: 'okta', externalId: 'g' }],
      ['PATCH', `/admin/roles/${other}/external-key`, { provider: 'okta', externalId: 'g', label: 'Group' }],
      ['DELETE', `/admin/roles/${other}/external-key`, { provider: 'okta', externalId: 'g' }],
    ];
    const count = await operations().countDocuments({});
    for (const [method, path, body] of mutations) {
      for (const idempotencyKey of [null, '', 'x'.repeat(257), 'bad\u0001key']) {
        const res = await call(method, path, { body, idempotencyKey });
        expect([method, path, res.status, res.body.error?.code]).toEqual([method, path, 400, 'VALIDATION_ERROR']);
      }
    }
    expect(await operations().countDocuments({})).toBe(count);
  });

  it('roles 全経路の未認証・非管理者・管理者 PAT / OAuth 拒否', async () => {
    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    const { token: pat, tokenHash } = PersonalAccessToken.generateToken();
    await PersonalAccessToken.create({ tokenHash, userId: admin._id, name: 'roles-admin-pat', scopes: ['read', 'write'] });
    const oauth = createJwtUtil(crowi).signOauthAccessToken({
      apiCredentialVersion: 1,
      user: admin as never,
      scopes: ['read', 'write'],
      clientId: 'crowi-cli',
    });
    const id = hexOf(newId());
    const paths: [string, string][] = [
      ['get', '/api/admin/roles'],
      ['post', '/api/admin/roles'],
      ['put', `/api/admin/roles/${id}`],
      ['delete', `/api/admin/roles/${id}`],
      ['get', `/api/admin/roles/${id}/members`],
      ['post', `/api/admin/roles/${id}/members`],
      ['delete', `/api/admin/roles/${id}/members/${id}`],
      ['get', `/api/admin/roles/${id}/usage`],
      ['get', `/api/admin/roles/${id}/external-keys`],
      ['get', '/api/admin/roles/external-key?provider=okta&externalId=g'],
      ['put', `/api/admin/roles/${id}/external-key`],
      ['patch', `/api/admin/roles/${id}/external-key`],
      ['delete', `/api/admin/roles/${id}/external-key`],
    ];
    const verbs = request(app) as unknown as Record<string, (path: string) => request.Test>;
    for (const [method, path] of paths) {
      expect([method, path, (await verbs[method](path)).status]).toEqual([method, path, 401]);
      for (const [label, headers] of [
        ['non-admin', authHeaders(userToken)],
        ['admin PAT', { Authorization: `Bearer ${pat}` }],
        ['admin OAuth', { Authorization: `Bearer ${oauth}` }],
      ] as const) {
        const res = await verbs[method](path).set(headers);
        expect([method, path, label, res.status, res.body.error?.code]).toEqual([method, path, label, 403, 'ADMIN_REQUIRED']);
      }
    }
    await PersonalAccessToken.deleteMany({ userId: admin._id });
  });

  it('D-5 の一覧は policy read / usage field なし・破損 policy があっても成功、詳細は preflight を呼ばず everyone / 通常 Role の policy paging・health 行を返す。Page projection、missing / deny / redirect / status transition / accessPolicyTransition は null path、allow の同 snapshot だけ path。scope-mismatch はページ全体409、member pager は inactive も可', async () => {
    const roleId = await createRole('Usage Role');
    const everyone = (await roleModel.readEveryoneRole(crowi)) as { _id: Types.ObjectId };
    const role = newIdOf(roleId);

    // Anchor Pages in every state the usage read must not name.
    const readable = await insertRawPage({ status: 'published', grant: 1, redirectTo: null, creator: admin._id, grantedUsers: [] });
    const hidden = await insertRawPage({ status: 'published', grant: 4, redirectTo: null, creator: newId(), grantedUsers: [] });
    const redirect = await insertRawPage({ status: 'published', grant: 1, redirectTo: '/elsewhere', creator: admin._id });
    const moving = await insertRawPage({ status: 'renaming', grant: 1, redirectTo: null, creator: admin._id });
    const marked = await insertRawPage({
      status: 'published',
      grant: 1,
      redirectTo: null,
      creator: admin._id,
      accessPolicyTransition: { operationId: newId(), kind: 'pointer', fence: 'f', sourceDigestInputs: {} },
    });
    const anchors = [readable, hidden, redirect, moving, marked, newId()];
    const heads = [];
    for (const anchorPageId of anchors) {
      heads.push(await publishPolicy(crowi, [binding('role', role, 'edit'), binding('user', admin._id, 'manage')], { kind: 'page', anchorPageId }));
    }
    // A broken policy that also names the Role: the list is unaffected, the detail reports it unhealthy.
    const broken = await publishPolicy(crowi, [binding('role', role, 'read'), binding('user', admin._id, 'manage')]);
    await collectionOf('pageaccessgrants').deleteMany({ policyId: broken._id });

    const preflight = jest.spyOn(roleModel, 'preflightRoleDeactivation');
    const listed = await call('GET', '/admin/roles', { idempotencyKey: null });
    expect(listed.status).toBe(200);
    const entry = (listed.body.items as Record<string, unknown>[]).find((r) => r.id === roleId);
    expect(Object.keys(entry as object).sort()).toEqual([
      'color',
      'description',
      'displayName',
      'id',
      'memberCount',
      'membership',
      'normalizedName',
      'order',
      'ownership',
      'protected',
      'status',
    ]);

    const all: Record<string, unknown>[] = [];
    let after: string | null = null;
    do {
      const page: Call = await call('GET', `/admin/roles/${roleId}/usage?limit=3${after ? `&after=${after}` : ''}`, { idempotencyKey: null });
      expect(page.status).toBe(200);
      all.push(...(page.body.items as Record<string, unknown>[]));
      after = page.body.next as string | null;
    } while (after);
    expect(preflight).not.toHaveBeenCalled();
    expect(all).toHaveLength(anchors.length + 1);
    const byPolicy = new Map(all.map((item) => [item.policyId as string, item]));
    const pathOf = (i: number) => (byPolicy.get(hexOf(heads[i]._id)) as { scope: { path: string | null } }).scope.path;
    // Only the Page the admin may read, and that is a real, settled, unmarked Page, is named.
    expect(pathOf(0)).toMatch(/^\/authz-/);
    for (const i of [1, 2, 3, 4, 5]) expect(pathOf(i)).toBeNull();
    expect(byPolicy.get(hexOf(heads[0]._id))).toMatchObject({ health: 'healthy', level: 'edit', headRevision: heads[0].headRevision });
    expect(byPolicy.get(hexOf(broken._id))).toMatchObject({ health: 'unhealthy', level: null, code: 'count-mismatch', headRevision: broken.headRevision });

    // `everyone` has usage too (the root policy).
    const everyoneUsage = await call('GET', `/admin/roles/${hexOf(everyone._id)}/usage`, { idempotencyKey: null });
    expect(everyoneUsage.status).toBe(200);
    expect(everyoneUsage.body.items).toEqual(expect.arrayContaining([expect.objectContaining({ scope: 'root', health: 'healthy', level: 'manage' })]));
    expect(everyoneUsage.body.members).toBe(true);

    // A policy whose scope pair is corrupt fails the whole page.
    await collectionOf('pageaccesspolicies').updateOne({ _id: broken._id }, { $set: { scopeKey: 'root-ish' } });
    expect(await call('GET', `/admin/roles/${roleId}/usage`, { idempotencyKey: null })).toMatchObject({
      status: 409,
      body: { error: { code: 'POLICY_SCOPE_MISMATCH', details: { integrityCode: 'scope-mismatch', roleId } } },
    });
    await collectionOf('pageaccesspolicies').deleteOne({ _id: broken._id });

    // The member pager reads an inactive Role too; a missing one is a 404.
    const inactive = await createRole();
    expect((await call('DELETE', `/admin/roles/${inactive}`)).status).toBe(200);
    expect(await call('GET', `/admin/roles/${inactive}/members`, { idempotencyKey: null })).toMatchObject({ status: 200, body: { items: [], next: null } });
    expect((await call('GET', `/admin/roles/${hexOf(newId())}/members`, { idempotencyKey: null })).status).toBe(404);
  });

  it('E-1 の protected / in-use / missing / inactive と初回 policies / members、該当する全 failed code の保存と再送409 code-only（400 / 404由来も含む）', async () => {
    const everyone = (await roleModel.readEveryoneRole(crowi)) as { _id: Types.ObjectId };
    const expectReplay = async (method: string, path: string, body: unknown, first: { status: number; code: string }) => {
      const idempotencyKey = key();
      const initial = await call(method, path, { body, idempotencyKey });
      expect([path, initial.status, initial.body.error?.code]).toEqual([path, first.status, first.code]);
      const replay = await call(method, path, { body, idempotencyKey });
      expect(replay).toEqual({ status: 409, body: { error: { code: first.code, message: expect.any(String) } } });
      return initial;
    };

    // Protected: renaming `everyone`.
    await expectReplay(
      'PUT',
      `/admin/roles/${hexOf(everyone._id)}`,
      { displayName: 'All', expectedNormalizedName: 'everyone' },
      { status: 409, code: 'ROLE_PROTECTED' },
    );
    // In use: the first refusal names the policies and whether members remain; the replay does not.
    const inUse = await createRole();
    const member = await makeUser(crowi);
    expect((await call('POST', `/admin/roles/${inUse}/members`, { body: { userId: hexOf(member._id) } })).status).toBe(200);
    const head = await publishPolicy(crowi, [binding('role', newIdOf(inUse), 'read'), binding('user', admin._id, 'manage')]);
    const refused = await expectReplay('DELETE', `/admin/roles/${inUse}`, undefined, { status: 409, code: 'ROLE_IN_USE' });
    expect(refused.body.error?.details).toEqual({
      policies: [{ policyId: hexOf(head._id), anchorPageId: hexOf(head.anchorPageId as Types.ObjectId), level: 'read' }],
      members: true,
    });
    // Missing (404 at first, 409 on replay) and inactive.
    await expectReplay('DELETE', `/admin/roles/${hexOf(newId())}`, undefined, { status: 404, code: 'NOT_FOUND' });
    await expectReplay('POST', `/admin/roles/${inUse}/members`, { userId: hexOf(newId()) }, { status: 404, code: 'NOT_FOUND' });
    const gone = await createRole();
    expect((await call('DELETE', `/admin/roles/${gone}`)).status).toBe(200);
    await expectReplay('PUT', `/admin/roles/${gone}`, { description: 'x' }, { status: 409, code: 'ROLE_INACTIVE' });
    await expectReplay('POST', `/admin/roles/${gone}/members`, { userId: hexOf(member._id) }, { status: 409, code: 'ROLE_INACTIVE' });
    // Stored 400: a reserved name (a validation refusal of a begun operation).
    await expectReplay('POST', '/admin/roles', { displayName: 'everyone' }, { status: 400, code: 'VALIDATION_ERROR' });
    expect((await call('POST', '/admin/roles', { body: { displayName: 'Dup Name' } })).status).toBe(201);
    await expectReplay('POST', '/admin/roles', { displayName: 'dup name' }, { status: 409, code: 'ROLE_NAME_TAKEN' });
    // Implicit, already-a-member, not-a-member.
    await expectReplay('POST', `/admin/roles/${hexOf(everyone._id)}/members`, { userId: hexOf(member._id) }, { status: 409, code: 'ROLE_IMPLICIT' });
    await expectReplay('POST', `/admin/roles/${inUse}/members`, { userId: hexOf(member._id) }, { status: 409, code: 'ALREADY_A_MEMBER' });
    const outsider = await makeUser(crowi);
    await expectReplay('DELETE', `/admin/roles/${inUse}/members/${hexOf(outsider._id)}`, {}, { status: 409, code: 'NOT_A_MEMBER' });
    // Every refusal above was stored as a failed operation with a lowercase code.
    for (const row of await operations().find({ state: 'failed' }).toArray()) expect(row.result.failure.code).toMatch(/^[a-z0-9-]+$/);
  });

  it('C-3 の set / unset / lookup：欠落・null・数値・boolean・object・配列・空・space-only・1・64/65・256/257文字・内部空白・tab/LF/DEL・非ASCII・許可記号、trim 後の pair / fingerprint 一致・大小文字維持、不正時400 / beginなし。D-2a / D-2b / E-1 の pair 限定解除・read後の競合・per-Role paging・taken pair の対応先 roleId・missing / inactive Role read・raw set / unset', async () => {
    const roleId = await createRole();
    const other = await createRole();
    const count = await operations().countDocuments({});
    const invalid: [string, unknown][] = [
      ['missing', undefined],
      ['null', null],
      ['number', 7],
      ['boolean', true],
      ['object', { a: 1 }],
      ['array', ['a']],
      ['empty', ''],
      ['space-only', '   '],
      ['internal space', 'a b'],
      ['tab', 'a\tb'],
      ['LF', 'a\nb'],
      ['DEL', 'a\u007fb'],
      ['non-ASCII', 'グループ'],
    ];
    const pairs: Record<string, unknown>[] = [];
    for (const [, value] of invalid) {
      pairs.push({ provider: value, externalId: 'g' });
      pairs.push({ provider: 'okta', externalId: value });
    }
    pairs.push({ provider: 'o'.repeat(65), externalId: 'g' }, { provider: 'okta', externalId: 'g'.repeat(257) }, { provider: '-okta', externalId: 'g' });
    for (const body of pairs) {
      const clean = Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined));
      for (const method of ['PUT', 'DELETE']) {
        const res = await call(method, `/admin/roles/${roleId}/external-key`, { body: clean });
        expect([JSON.stringify(clean), res.status, res.body.error?.code]).toEqual([JSON.stringify(clean), 400, 'VALIDATION_ERROR']);
        // Only field names, never the value.
        const text = JSON.stringify(res.body);
        for (const value of Object.values(clean)) if (typeof value === 'string' && value.length > 1) expect(text).not.toContain(value);
      }
      if (typeof body.provider === 'string' && typeof body.externalId === 'string') {
        const res = await call(
          'GET',
          `/admin/roles/external-key?provider=${encodeURIComponent(body.provider)}&externalId=${encodeURIComponent(body.externalId)}`,
          { idempotencyKey: null },
        );
        expect(res.status).toBe(400);
      }
    }
    expect(await operations().countDocuments({})).toBe(count);

    // Boundary values are accepted: 1 and 64 characters of provider, 1 and 256 of external id, and the allowed symbols.
    for (const pair of [
      { provider: 'o', externalId: 'g' },
      { provider: 'o'.repeat(64), externalId: 'g'.repeat(256) },
      { provider: 'Ok.ta_1-x', externalId: '!#$%&()*+,-./:;<=>?@[]^_`{|}~' },
    ]) {
      expect((await call('PUT', `/admin/roles/${roleId}/external-key`, { body: pair })).status).toBe(200);
    }

    // Leading and trailing ASCII spaces are trimmed, case is kept, and the trimmed pair is the fingerprint: a resend with spaces is the same request.
    const idempotencyKey = key();
    const spaced = await call('PUT', `/admin/roles/${roleId}/external-key`, { body: { provider: '  Okta ', externalId: ' Group-A  ' }, idempotencyKey });
    expect(spaced).toMatchObject({ status: 200, body: { externalKey: { provider: 'Okta', externalId: 'Group-A', roleId, present: true } } });
    expect(await call('PUT', `/admin/roles/${roleId}/external-key`, { body: { provider: 'Okta', externalId: 'Group-A' }, idempotencyKey })).toEqual(spaced);
    expect(
      (await call('PUT', `/admin/roles/${roleId}/external-key`, { body: { provider: 'okta', externalId: 'group-a' }, idempotencyKey })).body.error?.code,
    ).toBe('IDEMPOTENCY_KEY_CONFLICT');

    // Per-Role paging and the pair lookup.
    const page1 = await call('GET', `/admin/roles/${roleId}/external-keys?limit=2`, { idempotencyKey: null });
    expect(page1.body.items).toHaveLength(2);
    const page2 = await call('GET', `/admin/roles/${roleId}/external-keys?limit=2&after=${page1.body.next}`, { idempotencyKey: null });
    expect([...(page1.body.items as unknown[]), ...(page2.body.items as unknown[])]).toHaveLength(4);
    expect(await call('GET', '/admin/roles/external-key?provider=Okta&externalId=Group-A', { idempotencyKey: null })).toMatchObject({
      status: 200,
      body: { item: { roleId, provider: 'Okta', externalId: 'Group-A' } },
    });

    // A pair another Role holds is taken, and the lookup names that Role; the refusal carries no value.
    const taken = await call('PUT', `/admin/roles/${other}/external-key`, { body: { provider: 'Okta', externalId: 'Group-A' } });
    expect(taken).toMatchObject({ status: 409, body: { error: { code: 'EXTERNAL_KEY_TAKEN' } } });
    expect(JSON.stringify(taken.body)).not.toContain('Group-A');
    expect((await call('GET', '/admin/roles/external-key?provider=Okta&externalId=Group-A', { idempotencyKey: null })).body.item).toMatchObject({ roleId });
    // Unset removes exactly that pair of that Role: another Role's unset of it is refused, and the owner's removes it.
    expect((await call('DELETE', `/admin/roles/${other}/external-key`, { body: { provider: 'Okta', externalId: 'Group-A' } })).body.error?.code).toBe(
      'EXTERNAL_KEY_TAKEN',
    );
    expect(await call('DELETE', `/admin/roles/${roleId}/external-key`, { body: { provider: 'Okta', externalId: 'Group-A' } })).toMatchObject({
      status: 200,
      body: { externalKey: { present: false } },
    });
    expect((await call('GET', '/admin/roles/external-key?provider=Okta&externalId=Group-A', { idempotencyKey: null })).body.item).toBeNull();
    // An unset of a pair already gone is stale, not a success.
    expect((await call('DELETE', `/admin/roles/${roleId}/external-key`, { body: { provider: 'Okta', externalId: 'Group-A' } })).body.error?.code).toBe(
      'EXTERNAL_KEY_STALE',
    );
    // A raw writer's mapping is only the current mapping: setting it again is stale.
    await collectionOf('roleexternalkeys').insertOne({ provider: 'raw', externalId: 'r', roleId: newIdOf(roleId), createdAt: new Date() });
    expect((await call('PUT', `/admin/roles/${roleId}/external-key`, { body: { provider: 'raw', externalId: 'r' } })).body.error?.code).toBe(
      'EXTERNAL_KEY_STALE',
    );

    // Reads of a missing Role are a 404; an inactive Role's mappings can still be read (its delete removed them).
    expect((await call('GET', `/admin/roles/${hexOf(newId())}/external-keys`, { idempotencyKey: null })).status).toBe(404);
    expect((await call('DELETE', `/admin/roles/${other}`)).status).toBe(200);
    expect(await call('GET', `/admin/roles/${other}/external-keys`, { idempotencyKey: null })).toMatchObject({ status: 200, body: { items: [] } });
  });

  it('C-4 R-3 の summary 欠落破損は usage / preflight の候補外、通常 head は検証される', async () => {
    const roleId = await createRole();
    const role = newIdOf(roleId);
    const normal = await publishPolicy(crowi, [binding('role', role, 'read'), binding('user', admin._id, 'manage')]);
    const damaged = await publishPolicy(crowi, [binding('role', role, 'edit'), binding('user', admin._id, 'manage')]);
    // The damaged head's principal summary no longer lists the Role: a principal search cannot find it.
    await collectionOf('pageaccesspolicies').updateOne({ _id: damaged._id }, { $set: { headPrincipals: [`user:${hexOf(admin._id)}`] } });
    const usage = await call('GET', `/admin/roles/${roleId}/usage`, { idempotencyKey: null });
    expect((usage.body.items as { policyId: string }[]).map((i) => i.policyId)).toEqual([hexOf(normal._id)]);
    expect(usage.body.items).toEqual([expect.objectContaining({ health: 'healthy', level: 'read' })]);
    const preflight = await roleModel.preflightRoleDeactivation(crowi, role);
    expect(preflight).toMatchObject({ kind: 'in-use', policies: [{ policyId: normal._id }] });
    // The normal head is still verified: corrupting it shows up.
    await collectionOf('pageaccessgrants').deleteMany({ policyId: normal._id });
    expect((await call('GET', `/admin/roles/${roleId}/usage`, { idempotencyKey: null })).body.items).toEqual([
      expect.objectContaining({ health: 'unhealthy' }),
    ]);
  });

  it('D-2 / E-1 の create・update・external-key set / unset・delete・membership add / remove は未登録で202（D-3 の inactive remove も含む）、後続 Role write / delete は tombstone を含め409 in-progress、同一 key 再送と port 登録後の終端結果', async () => {
    // The production routes: no invalidation port registered yet.
    const send = async (method: string, path: string, body?: unknown, idempotencyKey = key()) => {
      const verbs = request(app) as unknown as Record<string, (p: string) => request.Test>;
      const res = await verbs[method.toLowerCase()](`/api${path}`)
        .set({ ...authHeaders(adminToken), 'idempotency-key': idempotencyKey })
        .send(body as object);
      return { status: res.status, body: res.body as Record<string, unknown> & { error?: { code: string } }, idempotencyKey };
    };
    const expectPending = (res: { status: number; body: Record<string, unknown> }) => {
      expect(res).toMatchObject({ status: 202, body: { outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' } });
      return res.body.operationId as string;
    };
    const finishAll = async () => {
      for (const row of await operations().find({ state: 'pending' }).toArray()) await expireLease(operations(), row._id);
      await opsModule.sweepAuthorizationOperations(crowi, createAdminAuthorizationDispatcher(crowi, { invalidationPublisher: async () => undefined }));
    };

    const created = await send('POST', '/admin/roles', { displayName: 'Pending Role' });
    const createId = expectPending(created);
    const roleId = (await operations().findOne({ _id: newIdOf(createId) }))?.intent.roleWrite.roleId as string;
    // While the create is pending, a later write to the Role is refused as in progress, and the create's resend is still 202.
    const blocked = await send('PUT', `/admin/roles/${roleId}`, { description: 'x' });
    expect(blocked).toMatchObject({
      status: 409,
      body: { error: { code: 'AUTHORIZATION_OPERATION_IN_PROGRESS', operationId: expect.stringMatching(/^[0-9a-f]{24}$/) } },
    });
    expect(blocked.body.error).not.toHaveProperty('retryAt');
    // Its replay is the code alone.
    expect((await send('PUT', `/admin/roles/${roleId}`, { description: 'x' }, blocked.idempotencyKey)).body).toEqual({
      error: { code: 'AUTHORIZATION_OPERATION_IN_PROGRESS', message: expect.any(String) },
    });
    await expireLease(operations(), newIdOf(createId));
    expectPending(await send('POST', '/admin/roles', { displayName: 'Pending Role' }, created.idempotencyKey));
    await finishAll();
    // Once the port is there, the same key returns the terminal result.
    expect(await send('POST', '/admin/roles', { displayName: 'Pending Role' }, created.idempotencyKey)).toMatchObject({
      status: 201,
      body: { outcome: 'applied' },
    });

    const user = await makeUser(crowi);
    for (const [method, path, body] of [
      ['PUT', `/admin/roles/${roleId}`, { description: 'pending' }],
      ['PUT', `/admin/roles/${roleId}/external-key`, { provider: 'okta', externalId: 'pending' }],
      ['DELETE', `/admin/roles/${roleId}/external-key`, { provider: 'okta', externalId: 'pending' }],
      ['POST', `/admin/roles/${roleId}/members`, { userId: hexOf(user._id) }],
      ['DELETE', `/admin/roles/${roleId}/members/${hexOf(user._id)}`, {}],
    ] as const) {
      expectPending(await send(method, path, body));
      await finishAll();
    }
    // Delete: pending, and while it is pending even the tombstoned Role refuses later writes as in progress.
    const deleted = await send('DELETE', `/admin/roles/${roleId}`);
    expectPending(deleted);
    expect((await send('PUT', `/admin/roles/${roleId}`, { description: 'late' })).body.error?.code).toBe('AUTHORIZATION_OPERATION_IN_PROGRESS');
    expect((await send('DELETE', `/admin/roles/${roleId}`)).body.error?.code).toBe('AUTHORIZATION_OPERATION_IN_PROGRESS');
    await finishAll();
    expect(await send('DELETE', `/admin/roles/${roleId}`, undefined, deleted.idempotencyKey)).toMatchObject({ status: 200, body: { status: 'inactive' } });

    // The removal of an inactive Role's leftover id is pending too, until the port is there.
    await collectionOf('userauthorizationstates').updateOne({ userId: user._id }, { $set: { roleIds: [newIdOf(roleId)] } });
    expectPending(await send('DELETE', `/admin/roles/${roleId}/members/${hexOf(user._id)}`, {}));
    await finishAll();
    expect((await readUserAuthorizationState(crowi, user._id)).roleIds).toEqual([]);
    expect(await operations().countDocuments({ state: 'pending' })).toBe(0);
  });

  it('AC-3 の INVITED User 追加 → 既存 DELETE /admin/users/{id} による招待の物理削除 → D-5 の user:null 行と件数維持 → D-3 の assessment / operationId CAS / relation による所属 remove → Role delete の全列。remove は User 行を再作成せず、監査と D-2c の終端結果を保存。add は D-3 の5 status を受理し missing User は404、User 不在でも state に所属が無い remove は NOT_A_MEMBER', async () => {
    const roleId = await createRole('Invitees');
    // Every User status is accepted for a membership add.
    const statuses = [1, 2, 3, 4, 5];
    const users: Types.ObjectId[] = [];
    for (const status of statuses) {
      const u = await makeUser(crowi, { status });
      users.push(u._id);
      expect([status, (await call('POST', `/admin/roles/${roleId}/members`, { body: { userId: hexOf(u._id) } })).status]).toEqual([status, 200]);
    }
    expect((await call('POST', `/admin/roles/${roleId}/members`, { body: { userId: hexOf(newId()) } })).status).toBe(404);
    const invited = users[4];

    // The invited User is physically deleted through the existing admin route.
    expect((await call('DELETE', `/admin/users/${hexOf(invited)}`, { idempotencyKey: null })).status).toBe(200);
    expect(await collectionOf('users').countDocuments({ _id: invited })).toBe(0);
    const members = await call('GET', `/admin/roles/${roleId}/members`, { idempotencyKey: null });
    expect(members.body.items).toEqual(expect.arrayContaining([{ userId: hexOf(invited), actorGeneration: 1, user: null }]));
    expect(
      ((await call('GET', '/admin/roles', { idempotencyKey: null })).body.items as { id: string; memberCount: number }[]).find((r) => r.id === roleId)
        ?.memberCount,
    ).toBe(5);

    // The member without a User is removed through the ordinary path, without the User coming back.
    const assess = jest.spyOn(actorModel, 'assessManagerLoss');
    const removed = await call('DELETE', `/admin/roles/${roleId}/members/${hexOf(invited)}`, { body: {} });
    expect(removed).toMatchObject({ status: 200, body: { outcome: 'applied', roleIds: [], generation: 2 } });
    expect(assess).toHaveBeenCalledTimes(1);
    expect(await collectionOf('users').countDocuments({ _id: invited })).toBe(0);
    expect(await collectionOf('rolememberships').findOne({ roleId: newIdOf(roleId), userId: invited })).toMatchObject({ present: false });
    expect(await audits().countDocuments({ operationId: removed.body.operationId })).toBe(1);
    expect(await operations().findOne({ _id: newIdOf(removed.body.operationId as string) })).toMatchObject({ state: 'succeeded', result: { kind: 'applied' } });
    // A missing User with no membership in the state is simply not a member.
    expect((await call('DELETE', `/admin/roles/${roleId}/members/${hexOf(newId())}`, { body: {} })).body.error?.code).toBe('NOT_A_MEMBER');

    // Remove the rest, then the Role can be deleted.
    for (const u of users.slice(0, 4)) expect((await call('DELETE', `/admin/roles/${roleId}/members/${hexOf(u)}`, { body: {} })).status).toBe(200);
    expect(await call('DELETE', `/admin/roles/${roleId}`)).toMatchObject({ status: 200, body: { status: 'inactive' } });
  });

  describe('D-4: production publisher/runtimeのconfigured null・subscribe失敗・queue full・publish例外/5秒timeout・shutdownでmembership removeが適用されHTTP 202/operationId、publish-failed/non-terminal。同key再送も202で同ID、復旧sweep後成功replay、domain/audit重複ゼロ。role write/deleteも同写像', () => {
    /** A Redis double: the runtime's subscriber and publish surface, failing the way each case needs. */
    const fakeRedis = (behaviour: { subscribe?: 'reject' | 'ok'; publish?: 'reject' | 'hang' | 'ok' }) => {
      const client = {
        duplicate: () => client,
        on: () => client,
        connect: async () => undefined,
        subscribe: async () => {
          if (behaviour.subscribe === 'reject') throw new Error('redis://user:secret@10.0.0.9:6379 refused');
        },
        unsubscribe: async () => undefined,
        quit: async () => undefined,
        publish: (): Promise<unknown> => {
          if (behaviour.publish === 'reject') return Promise.reject(new Error('redis://user:secret@10.0.0.9:6379 broken pipe'));
          if (behaviour.publish === 'hang') return new Promise(() => undefined);
          return Promise.resolve(1);
        },
      };
      return client;
    };

    const cases: ReadonlyArray<[string, () => Promise<AuthorizationInvalidationRuntime>]> = [
      [
        'Redis configured but the client is missing',
        async () => {
          const runtime = createAuthorizationInvalidationRuntime({ redis: null, redisUrl: 'redis://configured' });
          await runtime.start();
          return runtime;
        },
      ],
      [
        'the subscription failed',
        async () => {
          const runtime = createAuthorizationInvalidationRuntime({ redis: fakeRedis({ subscribe: 'reject' }), redisUrl: 'redis://configured' });
          await runtime.start();
          return runtime;
        },
      ],
      [
        'the local queue is full',
        async () => {
          const runtime = createAuthorizationInvalidationRuntime({ redis: null, redisUrl: null }, { queueLimit: 0 });
          await runtime.start();
          return runtime;
        },
      ],
      [
        'PUBLISH failed',
        async () => {
          const runtime = createAuthorizationInvalidationRuntime({ redis: fakeRedis({ subscribe: 'ok', publish: 'reject' }), redisUrl: 'redis://configured' });
          await runtime.start();
          return runtime;
        },
      ],
      [
        'PUBLISH timed out',
        async () => {
          const runtime = createAuthorizationInvalidationRuntime(
            { redis: fakeRedis({ subscribe: 'ok', publish: 'hang' }), redisUrl: 'redis://configured' },
            { publishTimeoutMs: 50 },
          );
          await runtime.start();
          return runtime;
        },
      ],
      [
        'the runtime shut down',
        async () => {
          const runtime = createAuthorizationInvalidationRuntime({ redis: null, redisUrl: null });
          await runtime.start();
          await runtime.shutdown();
          return runtime;
        },
      ],
    ];

    const send = async (method: 'post' | 'delete' | 'put', path: string, body: object, idempotencyKey: string) => {
      const verbs = request(app) as unknown as Record<string, (p: string) => request.Test>;
      const res = await verbs[method](`/api${path}`)
        .set({ ...authHeaders(adminToken), 'idempotency-key': idempotencyKey })
        .send(body);
      return { status: res.status, body: res.body as Record<string, unknown> };
    };

    afterEach(async () => {
      await crowi.authorizationInvalidation?.shutdown();
      crowi.authorizationInvalidation = null;
    });

    it.each(
      cases,
    )('a membership remove answers 202 with its operation id when %s, keeps publish-failed pending, and the sweep finishes it once', async (_name, build) => {
      const logged: string[] = [];
      const capture = (...args: unknown[]) => logged.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
      jest.spyOn(console, 'warn').mockImplementation(capture);
      jest.spyOn(console, 'error').mockImplementation(capture);
      jest.spyOn(console, 'log').mockImplementation(capture);
      const roleId = await createRole();
      const member = await makeUser(crowi);
      expect((await call('POST', `/admin/roles/${roleId}/members`, { body: { userId: hexOf(member._id) } })).status).toBe(200);
      crowi.authorizationInvalidation = await build();

      const removeKey = key();
      const removed = await send('delete', `/admin/roles/${roleId}/members/${hexOf(member._id)}`, {}, removeKey);
      expect(removed).toMatchObject({
        status: 202,
        body: { outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING', operationId: expect.stringMatching(/^[0-9a-f]{24}$/) },
      });
      const operationId = newIdOf(removed.body.operationId as string);
      // The domain change applied; the operation is pending with a recorded, unaccepted publish.
      expect(await collectionOf('rolememberships').findOne({ roleId: newIdOf(roleId), userId: member._id })).toMatchObject({ present: false });
      expect(await operations().findOne({ _id: operationId })).toMatchObject({
        state: 'pending',
        progress: { invalidation: { accepted: false, lastFailureCode: 'publish-failed' } },
      });
      // The same key resends to the same operation and still answers 202.
      await expireLease(operations(), operationId);
      const resent = await send('delete', `/admin/roles/${roleId}/members/${hexOf(member._id)}`, {}, removeKey);
      expect(resent).toMatchObject({ status: 202, body: { operationId: hexOf(operationId) } });

      // Recovery: a ready runtime, then the existing sweep finishes it; one domain change and one audit row.
      await crowi.authorizationInvalidation?.shutdown();
      const ready = createAuthorizationInvalidationRuntime({ redis: null, redisUrl: null });
      await ready.start();
      crowi.authorizationInvalidation = ready;
      await expireLease(operations(), operationId);
      await opsModule.sweepAuthorizationOperations(crowi, createAdminAuthorizationDispatcher(crowi));
      expect(await operations().findOne({ _id: operationId })).toMatchObject({ state: 'succeeded' });
      expect(await audits().countDocuments({ operationId: hexOf(operationId) })).toBe(1);
      const replay = await send('delete', `/admin/roles/${roleId}/members/${hexOf(member._id)}`, {}, removeKey);
      expect(replay).toMatchObject({ status: 200, body: { outcome: 'applied', operationId: hexOf(operationId) } });
      expect((await readUserAuthorizationState(crowi, member._id)).generation).toBe(2);
      expect(logged.join('\n')).not.toMatch(/secret|10\.0\.0\.9|redis:\/\//);
    });

    it('a role write and a role delete map the same way', async () => {
      crowi.authorizationInvalidation = await cases[0][1]();
      const created = await send('post', '/admin/roles', { displayName: 'Runtime Pending Role' }, key());
      expect(created).toMatchObject({ status: 202, body: { outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' } });
      const roleId = (await operations().findOne({ _id: newIdOf(created.body.operationId as string) }))?.intent.roleWrite.roleId as string;
      expect(await roles().countDocuments({ _id: newIdOf(roleId) })).toBe(1);

      crowi.authorizationInvalidation = null;
      const finished = createAuthorizationInvalidationRuntime({ redis: null, redisUrl: null });
      await finished.start();
      crowi.authorizationInvalidation = finished;
      await expireLease(operations(), newIdOf(created.body.operationId as string));
      await opsModule.sweepAuthorizationOperations(crowi, createAdminAuthorizationDispatcher(crowi));

      await crowi.authorizationInvalidation?.shutdown();
      crowi.authorizationInvalidation = await cases[1][1]();
      const deleted = await send('delete', `/admin/roles/${roleId}`, {}, key());
      expect(deleted).toMatchObject({ status: 202, body: { outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' } });
      expect((await roles().findOne({ _id: newIdOf(roleId) }))?.status).toBe('inactive');
    });
  });

  it('D-5 の User 存在 / 欠損を混在させた members paging と count、欠損行を落とさず userId / actorGeneration / user:null を返し remove 後に消える', async () => {
    const roleId = await createRole();
    const ids: Types.ObjectId[] = [];
    for (let i = 0; i < 5; i++) {
      const u = await makeUser(crowi);
      ids.push(u._id);
      expect((await call('POST', `/admin/roles/${roleId}/members`, { body: { userId: hexOf(u._id) } })).status).toBe(200);
    }
    const gone = [ids[1], ids[3]];
    await collectionOf('users').deleteMany({ _id: { $in: gone } });
    const seen: Record<string, unknown>[] = [];
    let after: string | null = null;
    do {
      const page: Call = await call('GET', `/admin/roles/${roleId}/members?limit=2${after ? `&after=${after}` : ''}`, { idempotencyKey: null });
      seen.push(...(page.body.items as Record<string, unknown>[]));
      after = page.body.next as string | null;
    } while (after);
    expect(seen.map((m) => m.userId).sort()).toEqual(ids.map(hexOf).sort());
    for (const member of seen) {
      expect(member.actorGeneration).toBe(1);
      if (gone.some((id) => hexOf(id) === member.userId)) expect(member.user).toBeNull();
      else expect(member.user).toMatchObject({ _id: member.userId });
    }
    const countOf = async () =>
      ((await call('GET', '/admin/roles', { idempotencyKey: null })).body.items as { id: string; memberCount: number }[]).find((r) => r.id === roleId)
        ?.memberCount;
    expect(await countOf()).toBe(5);
    expect((await call('DELETE', `/admin/roles/${roleId}/members/${hexOf(gone[0])}`, { body: {} })).status).toBe(200);
    expect(await countOf()).toBe(4);
    const after2 = await call('GET', `/admin/roles/${roleId}/members`, { idempotencyKey: null });
    expect((after2.body.items as { userId: string }[]).map((m) => m.userId)).not.toContain(hexOf(gone[0]));
  });

  it('D-2c の create / update / set / unset / delete / add / remove の初回と同一 key 成功 replay の status / body、membership superseded snapshot、成功後に現在値・User 存在が変わっても保存結果を返し domain write / 監査を重複しない', async () => {
    const replayed = async (method: string, path: string, body: unknown, status: number) => {
      const idempotencyKey = key();
      const first = await call(method, path, { body, idempotencyKey });
      expect([path, first.status]).toEqual([path, status]);
      return { first, again: () => call(method, path, { body, idempotencyKey }) };
    };
    const create = await replayed('POST', '/admin/roles', { displayName: 'Replayed' }, 201);
    const roleId = (create.first.body.role as { id: string }).id;
    const update = await replayed('PUT', `/admin/roles/${roleId}`, { description: 'first' }, 200);
    const set = await replayed('PUT', `/admin/roles/${roleId}/external-key`, { provider: 'okta', externalId: 'r' }, 200);
    const unset = await replayed('DELETE', `/admin/roles/${roleId}/external-key`, { provider: 'okta', externalId: 'r' }, 200);
    const user = await makeUser(crowi);
    const add = await replayed('POST', `/admin/roles/${roleId}/members`, { userId: hexOf(user._id) }, 200);
    expect(add.first.body).toMatchObject({ outcome: 'applied', roleIds: [roleId], generation: 1 });

    // Everything changes afterwards: the Role's description, the actor's Roles, the User's existence.
    expect((await call('PUT', `/admin/roles/${roleId}`, { body: { description: 'second' } })).status).toBe(200);
    const writes = jest.spyOn(roleModel, 'applyRoleWrite');
    const auditsBefore = await audits().countDocuments({});
    for (const op of [create, update, set, unset, add]) expect(await op.again()).toEqual(op.first);
    expect(writes).not.toHaveBeenCalled();
    expect(await audits().countDocuments({})).toBe(auditsBefore);

    const remove = await replayed('DELETE', `/admin/roles/${roleId}/members/${hexOf(user._id)}`, {}, 200);
    await collectionOf('users').deleteOne({ _id: user._id });
    expect(await remove.again()).toEqual(remove.first);
    const del = await replayed('DELETE', `/admin/roles/${roleId}`, undefined, 200);
    expect(await del.again()).toEqual(del.first);

    // A membership change superseded before it finished reports the snapshot read after the later change.
    const other = await createRole();
    const member = await makeUser(crowi);
    const pendingAdd = await request(app)
      .post(`/api/admin/roles/${other}/members`)
      .set({ ...authHeaders(adminToken), 'idempotency-key': 'superseded-add' })
      .send({ userId: hexOf(member._id) });
    expect(pendingAdd.status).toBe(202);
    await compareAndSetClaims(crowi, { userId: member._id, expectedGeneration: 1, next: [{ pageId: newId() }] });
    await expireLease(operations(), newIdOf(pendingAdd.body.operationId));
    const superseded = await call('POST', `/admin/roles/${other}/members`, { body: { userId: hexOf(member._id) }, idempotencyKey: 'superseded-add' });
    expect(superseded).toMatchObject({ status: 200, body: { outcome: 'applied-then-superseded', roleIds: [other], generation: 2 } });
    expect(await call('POST', `/admin/roles/${other}/members`, { body: { userId: hexOf(member._id) }, idempotencyKey: 'superseded-add' })).toEqual(superseded);
  });

  it('C-3 / E-1 の confirmationDigest は 64 桁 lowercase hex 以外を 400 VALIDATION_ERROR とし operation を作らない', async () => {
    const roleId = await createRole();
    const user = await makeUser(crowi);
    expect((await call('POST', `/admin/roles/${roleId}/members`, { body: { userId: hexOf(user._id) } })).status).toBe(200);
    const before = await operations().countDocuments({});
    for (const confirmationDigest of ['x', 'A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 1]) {
      const res = await call('DELETE', `/admin/roles/${roleId}/members/${hexOf(user._id)}`, { body: { confirmDestructive: true, confirmationDigest } });
      expect([confirmationDigest, res.status, res.body.error?.code]).toEqual([confirmationDigest, 400, 'VALIDATION_ERROR']);
      expect(res.body.error?.details?.fieldErrors).toHaveProperty('confirmationDigest');
    }
    expect(await operations().countDocuments({})).toBe(before);
    // A well-formed digest is accepted at the boundary (and, not matching a loss, removes as usual).
    expect(
      await call('DELETE', `/admin/roles/${roleId}/members/${hexOf(user._id)}`, { body: { confirmDestructive: true, confirmationDigest: 'a'.repeat(64) } }),
    ).toMatchObject({ status: 200, body: { outcome: 'applied', roleIds: [] } });
  });

  it('C-4 R-5 の inactive Role usage は ROLE_INACTIVE で残存参照を列挙しない', async () => {
    const roleId = await createRole();
    expect((await call('DELETE', `/admin/roles/${roleId}`)).status).toBe(200);
    // A leftover grant naming the inactive Role, as the publish-after-delete window leaves it.
    await publishPolicy(crowi, [binding('user', admin._id, 'manage')]);
    await collectionOf('pageaccesspolicies').updateMany({}, { $addToSet: { headPrincipals: `role:${roleId}` } });
    const usage = await call('GET', `/admin/roles/${roleId}/usage`, { idempotencyKey: null });
    expect(usage).toEqual({ status: 409, body: { error: { code: 'ROLE_INACTIVE', message: expect.any(String) } } });
    expect((await call('GET', `/admin/roles/${hexOf(newId())}/usage`, { idempotencyKey: null })).status).toBe(404);
  });

  describe('Roles mapped to a role-syncing provider', () => {
    const generationOf = async (userId: Types.ObjectId) => (await readUserAuthorizationState(crowi, userId)).generation;
    const setKey = (roleId: string, body: Record<string, unknown>, idempotencyKey?: string) =>
      call('PUT', `/admin/roles/${roleId}/external-key`, { body, idempotencyKey });
    const addMember = (roleId: string, userId: Types.ObjectId) => call('POST', `/admin/roles/${roleId}/members`, { body: { userId: hexOf(userId) } });
    const removeMember = (roleId: string, userId: Types.ObjectId) => call('DELETE', `/admin/roles/${roleId}/members/${hexOf(userId)}`, { body: {} });

    it('refuses to add or remove a member of an owned or conflicted Role, leaving only the failed operation', async () => {
      const roleId = await createRole();
      const [member, outsider] = [await makeUser(crowi), await makeUser(crowi)];
      expect((await addMember(roleId, member._id)).status).toBe(200);
      await insertRoleMapping(new Types.ObjectId(roleId), 'fake');
      useAuthDrivers(crowi, { syncing: ['fake', 'other'] });
      const audited = await audits().countDocuments({});
      const generations = [await generationOf(member._id), await generationOf(outsider._id)];

      const expectRefused = async (res: Call, code: string, details: Record<string, unknown>, failureCode: string) => {
        expect(res).toMatchObject({ status: 409, body: { error: { code, details } } });
        const [operation] = await operations().find({ kind: 'membership-change' }).sort({ _id: -1 }).limit(1).toArray();
        expect(operation).toMatchObject({ state: 'failed', result: { failure: { code: failureCode } } });
      };
      await expectRefused(await addMember(roleId, outsider._id), 'ROLE_OWNED', { provider: 'fake' }, 'role-owned');
      await expectRefused(await removeMember(roleId, member._id), 'ROLE_OWNED', { provider: 'fake' }, 'role-owned');
      // The sync mark is not something a request body can carry.
      const marked = await call('POST', `/admin/roles/${roleId}/members`, { body: { userId: hexOf(outsider._id), externalSyncProvider: 'fake' } });
      expect(marked.body.error?.code).toBe('ROLE_OWNED');

      await insertRoleMapping(new Types.ObjectId(roleId), 'other');
      const conflict = { providers: ['fake', 'other'] };
      await expectRefused(await addMember(roleId, outsider._id), 'ROLE_OWNERSHIP_CONFLICT', conflict, 'role-ownership-conflict');
      await expectRefused(await removeMember(roleId, member._id), 'ROLE_OWNERSHIP_CONFLICT', conflict, 'role-ownership-conflict');

      expect(await audits().countDocuments({})).toBe(audited);
      expect([await generationOf(member._id), await generationOf(outsider._id)]).toEqual(generations);

      const unowned = await createRole();
      expect((await addMember(unowned, outsider._id)).status).toBe(200);
      expect((await removeMember(unowned, outsider._id)).status).toBe(200);
    });

    it('refuses to map an implicit-all Role to a role-syncing provider', async () => {
      useAuthDrivers(crowi, { syncing: ['fake'], plain: ['plain'] });
      const everyone = hexOf(((await roleModel.readEveryoneRole(crowi)) as { _id: Types.ObjectId })._id);
      expect(await setKey(everyone, { provider: 'fake', externalId: 'g' })).toMatchObject({ status: 409, body: { error: { code: 'ROLE_IMPLICIT' } } });
      expect(await collectionOf('roleexternalkeys').countDocuments({})).toBe(0);
      expect((await setKey(await createRole(), { provider: 'plain', externalId: 'g' })).status).toBe(200);
    });

    it('lets one role-syncing provider own a Role', async () => {
      useAuthDrivers(crowi, { syncing: ['fake', 'other'], plain: ['plain'] });
      const roleId = await createRole();
      const confirmation = { memberCount: 0, managesPolicy: false };
      expect((await setKey(roleId, { provider: 'fake', externalId: 'a', confirmation })).status).toBe(200);
      expect(await setKey(roleId, { provider: 'other', externalId: 'b', confirmation })).toMatchObject({
        status: 409,
        body: { error: { code: 'EXTERNAL_KEY_OWNER_CONFLICT', details: { provider: 'fake' } } },
      });
      expect((await setKey(roleId, { provider: 'fake', externalId: 'c' })).status).toBe(200);
      expect((await setKey(roleId, { provider: 'plain', externalId: 'd' })).status).toBe(200);
      expect(await collectionOf('roleexternalkeys').countDocuments({ provider: 'other' })).toBe(0);
    });

    it('asks for a confirmation of the member count and manage flag before the first mapping only', async () => {
      useAuthDrivers(crowi, { syncing: ['fake'] });
      const roleId = await createRole();
      const member = await makeUser(crowi);
      expect((await addMember(roleId, member._id)).status).toBe(200);
      await publishPolicy(crowi, [binding('role', new Types.ObjectId(roleId), 'manage')]);
      const pair = { provider: 'fake', externalId: 'a' };
      const facts = { memberCount: 1, managesPolicy: true };

      const unconfirmedKey = key();
      expect(await setKey(roleId, pair, unconfirmedKey)).toMatchObject({
        status: 409,
        body: { error: { code: 'MAPPING_CONFIRMATION_REQUIRED', details: facts } },
      });
      for (const stale of [
        { ...facts, memberCount: 0 },
        { ...facts, managesPolicy: false },
      ]) {
        expect(await setKey(roleId, { ...pair, confirmation: stale })).toMatchObject({
          status: 409,
          body: { error: { code: 'MAPPING_CONFIRMATION_STALE', details: facts } },
        });
      }
      expect((await setKey(roleId, { ...pair, confirmation: facts }, unconfirmedKey)).body.error?.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
      expect((await setKey(roleId, { ...pair, confirmation: { memberCount: -1, managesPolicy: true } })).status).toBe(400);
      expect(await collectionOf('roleexternalkeys').countDocuments({})).toBe(0);

      expect(await setKey(roleId, { ...pair, confirmation: facts })).toMatchObject({ status: 200, body: { externalKey: { present: true, label: null } } });
      expect((await setKey(roleId, { provider: 'fake', externalId: 'b' })).status).toBe(200);
    });

    it('stores a trimmed label, changes it through PATCH and returns it in the list and the lookup', async () => {
      const roleId = await createRole();
      const pair = { provider: 'okta', externalId: 'g' };
      const path = `/admin/roles/${roleId}/external-key`;
      expect(await setKey(roleId, { ...pair, label: '  Editors  ' })).toMatchObject({ status: 200, body: { externalKey: { label: 'Editors' } } });
      const listed = async () => ({
        list: (await call('GET', `/admin/roles/${roleId}/external-keys`, { idempotencyKey: null })).body.items,
        lookup: (await call('GET', '/admin/roles/external-key?provider=okta&externalId=g', { idempotencyKey: null })).body.item,
      });
      expect(await listed()).toMatchObject({ list: [{ label: 'Editors' }], lookup: { label: 'Editors' } });

      const before = await operations().countDocuments({});
      for (const label of ['', '   ', 'x'.repeat(65), 'a\nb', 'a\u0085b', 'a\u202eb', 'a\u2066b']) {
        for (const res of [await call('PATCH', path, { body: { ...pair, label } }), await setKey(roleId, { ...pair, externalId: 'h', label })]) {
          expect([label, res.status, res.body.error?.code]).toEqual([label, 400, 'VALIDATION_ERROR']);
        }
      }
      expect((await call('PATCH', path, { body: pair })).status).toBe(400);
      expect(await operations().countDocuments({})).toBe(before);

      expect(await call('PATCH', path, { body: { ...pair, label: 'x'.repeat(64) } })).toMatchObject({
        status: 200,
        body: { externalKey: { ...pair, roleId, present: true, label: 'x'.repeat(64) } },
      });
      expect(await call('PATCH', path, { body: { ...pair, label: null } })).toMatchObject({ status: 200, body: { externalKey: { label: null } } });
      expect(await listed()).toMatchObject({ list: [{ label: null }], lookup: { label: null } });
    });

    it('with no role-syncing driver, an existing mapping owns nothing and the responses only gain the set label', async () => {
      const roleId = await createRole();
      const user = await makeUser(crowi);
      await insertRoleMapping(new Types.ObjectId(roleId), 'fake');
      expect((await addMember(roleId, user._id)).status).toBe(200);
      expect((await removeMember(roleId, user._id)).status).toBe(200);

      const pair = { provider: 'fake', externalId: 'second' };
      const set = await setKey(roleId, pair);
      expect(set.status).toBe(200);
      expect(set.body.externalKey).toEqual({ ...pair, roleId, present: true, label: null });
      const unset = await call('DELETE', `/admin/roles/${roleId}/external-key`, { body: pair });
      expect(unset.body.externalKey).toEqual({ ...pair, roleId, present: false });
    });
  });
});

function newIdOf(hex: string): Types.ObjectId {
  return new Types.ObjectId(hex);
}
