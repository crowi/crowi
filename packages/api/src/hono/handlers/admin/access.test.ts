import { Types } from 'mongoose';
import * as policyModel from 'src/models/page-access-policy';
import * as roleModel from 'src/models/role';
import { ensureAccessPolicyBootstrap } from 'src/service/page-access/access-policy-bootstrap';
import { createAdminAuthorizationDispatcher } from 'src/service/page-access/admin-operations';
import * as opsModule from 'src/service/page-access/authorization-operations';
import { CreationNotPublishedError } from 'src/service/page-access/hierarchy-creation';
import { setPageAccessTransition } from 'src/service/page-access/page-transition';
import { createAuthorizationInvalidationRuntime } from 'src/service/page-access/realtime-invalidation';
import { readVerifiedBindings } from 'src/service/page-access/verified-bindings-cache';
import { resolveModelAccessContext } from 'src/service/page-authorization-evaluator';
import {
  binding,
  captureNativeCalls,
  clearCollections,
  collectionOf,
  failQueriesOf,
  hexOf,
  insertRawPage,
  joinRole,
  makeRole,
  makeUser,
  newDriverFailure,
  newId,
  publishPolicy,
  withPointerGateHeld,
} from 'src/test/authorization-fixtures';
import { beginInput, created, expireLease } from 'src/test/authorization-operation-fixtures';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import request from 'supertest';
import { createHonoApp } from '../../app';
import { registerAdminAccessRoutes } from './access';
import { registerAdminRolesRoutes } from './roles';

type Call = { status: number; body: Record<string, unknown> & { error?: { code: string; message?: string; details?: Record<string, unknown> } } };

let seq = 0;
const key = () => `access-test-${Date.now()}-${seq++}`;
const operations = () => collectionOf('authorizationoperations');
const audits = () => collectionOf('authorizationauditevents');
const TARGET = 'a'.repeat(64);

/** The routes with a registered invalidation port. */
const finishing = () => {
  const hono = createHonoApp();
  const dispatcher = createAdminAuthorizationDispatcher(crowi, { invalidationPublisher: async () => undefined });
  registerAdminRolesRoutes(hono, crowi, dispatcher);
  registerAdminAccessRoutes(hono, crowi, dispatcher);
  return hono;
};

describe('Routes /api/admin/access (Hono)', () => {
  let adminToken: string;
  let admin: { _id: Types.ObjectId };
  let userToken: string;
  let hono: ReturnType<typeof finishing>;

  const call = async (method: string, path: string, options: { body?: unknown; idempotencyKey?: string | null } = {}): Promise<Call> => {
    const headers: Record<string, string> = { ...authHeaders(adminToken) };
    if (options.idempotencyKey !== null && options.idempotencyKey !== undefined) headers['idempotency-key'] = options.idempotencyKey;
    const res = await hono.request(path, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
    return { status: res.status, body: (await res.json()) as Call['body'] };
  };
  const rootGet = () => call('GET', '/admin/access/root-policy');
  const rootPut = (body: Record<string, unknown>, idempotencyKey = key()) => call('PUT', '/admin/access/root-policy', { body, idempotencyKey });
  const recovery = () => call('GET', '/admin/access/recovery');
  const everyoneHex = async () => hexOf(((await roleModel.readEveryoneRole(crowi)) as { _id: Types.ObjectId })._id);
  const rootRevision = async () => (await rootGet()).body.headRevision as string;

  beforeAll(async () => {
    const created = await createTestUser({ name: 'Access Admin', username: 'accessAdmin', email: 'access-admin@example.com', admin: true });
    adminToken = created.accessToken;
    admin = created.user as unknown as { _id: Types.ObjectId };
    userToken = (await createTestUser({ name: 'Access User', username: 'accessUser', email: 'access-user@example.com', admin: false })).accessToken;
    hono = finishing();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await clearCollections(
      'authorizationoperations',
      'authorizationauditevents',
      'userauthorizationstates',
      'rolememberships',
      'pageaccesspolicies',
      'pageaccessgrants',
      'pageaccesssnapshotmanifests',
    );
    await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
    await collectionOf('pages').deleteMany({ path: /^\/authz-/ });
    await ensureAccessPolicyBootstrap(crowi);
  });

  it('access 全経路と sweep の認証 matrix', async () => {
    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    const { token: pat, tokenHash } = PersonalAccessToken.generateToken();
    await PersonalAccessToken.create({ tokenHash, userId: admin._id, name: 'access-admin-pat', scopes: ['read', 'write'] });
    const oauth = createJwtUtil(crowi).signOauthAccessToken({
      apiCredentialVersion: 1,
      user: admin as never,
      scopes: ['read', 'write'],
      clientId: 'crowi-cli',
    });
    const verbs = request(app) as unknown as Record<string, (path: string) => request.Test>;
    for (const [method, path] of [
      ['get', '/api/admin/access/root-policy'],
      ['put', '/api/admin/access/root-policy'],
      ['get', '/api/admin/access/audit'],
      ['get', '/api/admin/access/recovery'],
      ['post', '/api/admin/access/recovery/sweep'],
      ['post', `/api/admin/access/creations/${newId().toHexString()}/resume`],
      ['delete', `/api/admin/access/creations/${newId().toHexString()}`],
    ]) {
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
    // The sweep ran for none of them.
    expect(await operations().countDocuments({})).toBe(0);
    await PersonalAccessToken.deleteMany({ userId: admin._id });
  });

  it('D-6 の health / headRevision・null head・scope-mismatch、PUT 確認 / stale / snapshot 拒否、E-1 の各 failed code 保存と同一 key 再送409 code-only・付帯データなし', async () => {
    const healthy = await rootGet();
    expect(healthy).toMatchObject({
      status: 200,
      body: {
        health: 'healthy',
        headRevision: expect.stringMatching(/^[0-9a-f]{24}$/),
        authorizationEpoch: 1,
        everyoneRoleId: await everyoneHex(),
        roleNames: {},
        userNames: {},
      },
    });
    expect(healthy.body.bindings).toEqual([{ principalType: 'role', principalId: await everyoneHex(), level: 'manage' }]);

    // A replacement that lowers everyone needs a confirmation of exactly this digest and reason.
    const lowered = [binding('role', newIdFrom(await everyoneHex()), 'read'), binding('user', admin._id, 'manage')];
    const confirmKey = key();
    const asked = await rootPut({ expectedRevision: healthy.body.headRevision, bindings: lowered }, confirmKey);
    expect(asked).toMatchObject({
      status: 409,
      body: { error: { code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED', details: { reason: 'root-everyone-lowered', digest: expect.any(String) } } },
    });
    // The same key replays the refusal, code only.
    expect(await rootPut({ expectedRevision: healthy.body.headRevision, bindings: lowered }, confirmKey)).toEqual({
      status: 409,
      body: { error: { code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED', message: expect.any(String) } },
    });
    const confirmed = await rootPut({
      expectedRevision: healthy.body.headRevision,
      bindings: lowered,
      confirmDestructive: true,
      confirmationDigest: asked.body.error?.details?.digest,
      confirmationReason: 'root-everyone-lowered',
    });
    expect(confirmed).toMatchObject({ status: 200, body: { outcome: 'applied' } });
    expect(await rootRevision()).toBe(confirmed.body.policyRevision);
    // A bound user is named for the editor; everyone is named by its id, not in the map.
    expect((await rootGet()).body).toMatchObject({ roleNames: {}, userNames: { [hexOf(admin._id)]: { name: 'Access Admin', username: 'accessAdmin' } } });

    // A stale expected revision fails, and replays as a code-only 409.
    const staleKey = key();
    const staleBody = { expectedRevision: healthy.body.headRevision, bindings: [binding('role', newId(), 'read'), ...lowered] };
    // (an inactive principal is a validation refusal before anything is begun)
    expect(await rootPut(staleBody, staleKey)).toMatchObject({
      status: 400,
      body: { error: { code: 'VALIDATION_ERROR', details: { bindingErrors: [{ index: 0, code: 'inactive-principal' }] } } },
    });
    expect(await operations().countDocuments({ idempotencyKey: staleKey })).toBe(0);
    const staleKey2 = key();
    const stale = {
      expectedRevision: healthy.body.headRevision,
      bindings: [binding('role', newIdFrom(await everyoneHex()), 'manage'), binding('user', admin._id, 'manage')],
    };
    expect(await rootPut(stale, staleKey2)).toMatchObject({ status: 409, body: { error: { code: 'POLICY_REVISION_STALE' } } });
    expect(await rootPut(stale, staleKey2)).toEqual({ status: 409, body: { error: { code: 'POLICY_REVISION_STALE', message: expect.any(String) } } });

    // A snapshot the publication refuses is a stored failure too.
    jest.spyOn(policyModel, 'swapHead').mockResolvedValueOnce('invalid-snapshot');
    const invalidKey = key();
    const invalid = {
      expectedRevision: await rootRevision(),
      bindings: [binding('role', newIdFrom(await everyoneHex()), 'manage'), binding('user', admin._id, 'manage')],
    };
    expect(await rootPut(invalid, invalidKey)).toMatchObject({ status: 409, body: { error: { code: 'POLICY_SNAPSHOT_INVALID' } } });
    expect(await rootPut(invalid, invalidKey)).toEqual({ status: 409, body: { error: { code: 'POLICY_SNAPSHOT_INVALID', message: expect.any(String) } } });
    expect(await operations().findOne({ idempotencyKey: invalidKey })).toMatchObject({
      state: 'failed',
      result: { failure: { code: 'policy-snapshot-invalid' } },
    });

    // Health: a null head is unhealthy with its captured (null) revision; a corrupt scope fails the read.
    const root = (await policyModel.readPolicyByScope(crowi, { kind: 'root' })) as NonNullable<Awaited<ReturnType<typeof policyModel.readPolicyByScope>>>;
    await collectionOf('pageaccessgrants').deleteMany({ policyId: root._id, policyRevision: root.headRevision });
    expect(await rootGet()).toMatchObject({
      status: 200,
      body: {
        health: 'unhealthy',
        code: 'count-mismatch',
        headRevision: root.headRevision,
        bindings: null,
        everyoneRoleId: await everyoneHex(),
        roleNames: {},
        userNames: {},
      },
    });
    await collectionOf('pageaccesspolicies').updateOne({ _id: root._id }, { $set: { headRevision: null } });
    expect(await rootGet()).toMatchObject({ status: 200, body: { health: 'unhealthy', code: 'null-head', headRevision: null, bindings: null } });
    await collectionOf('pageaccesspolicies').updateOne({ _id: root._id }, { $set: { anchorPageId: newId() } });
    expect(await rootGet()).toEqual({
      status: 409,
      body: { error: { code: 'POLICY_SCOPE_MISMATCH', message: expect.any(String), details: { integrityCode: 'scope-mismatch', scope: 'root' } } },
    });
    // Without a root at all, the read is a 404.
    await collectionOf('pageaccesspolicies').deleteOne({ _id: root._id });
    expect((await rootGet()).status).toBe(404);
  });

  it('F-4 の sweep が再開した domain operation ID ごとの監査、sweep envelope を作らない', async () => {
    // Three admin changes left pending by the production routes (no invalidation port).
    const role = await makeRole(crowi);
    const user = await makeUser(crowi);
    const pendingIds: string[] = [];
    for (const [method, path, body] of [
      ['post', '/api/admin/roles', { displayName: 'Swept By Admin' }],
      ['put', `/api/admin/roles/${hexOf(role)}`, { description: 'swept' }],
      ['post', `/api/admin/roles/${hexOf(role)}/members`, { userId: hexOf(user._id) }],
    ] as const) {
      const verbs = request(app) as unknown as Record<string, (p: string) => request.Test>;
      const res = await verbs[method](path)
        .set({ ...authHeaders(adminToken), 'idempotency-key': key() })
        .send(body);
      expect(res.status).toBe(202);
      pendingIds.push(res.body.operationId);
      await expireLease(operations(), new Types.ObjectId(res.body.operationId));
    }
    const before = await operations().countDocuments({});
    const swept = await call('POST', '/admin/access/recovery/sweep', { body: {} });
    expect(swept).toMatchObject({ status: 200, body: { counts: { resumed: 3, completed: 3 }, nextCursor: null } });
    // The sweep made no operation of its own, and each resumed operation has exactly its one audit row.
    expect(await operations().countDocuments({})).toBe(before);
    for (const id of pendingIds) {
      expect((await operations().findOne({ _id: new Types.ObjectId(id) }))?.state).toBe('succeeded');
      expect(await audits().countDocuments({ operationId: id })).toBe(1);
    }
    expect(await audits().countDocuments({})).toBe(3);
  });

  it('D-2 / C-2 / E-1 の audit cursor・400 validation・認証・raw error redaction', async () => {
    const roleIds = [await makeRole(crowi), await makeRole(crowi)];
    for (const role of roleIds) {
      for (let i = 0; i < 3; i++) expect((await call('PUT', `/admin/roles/${hexOf(role)}`, { body: { order: i }, idempotencyKey: key() })).status).toBe(200);
    }
    // Paging over everything, newest first, with an opaque cursor.
    const seen: string[] = [];
    let after: string | null = null;
    do {
      const page: Call = await call('GET', `/admin/access/audit?limit=4${after ? `&after=${after}` : ''}`);
      expect(page.status).toBe(200);
      seen.push(...(page.body.items as { id: string }[]).map((e) => e.id));
      after = page.body.next as string | null;
    } while (after);
    expect(seen).toHaveLength(6);
    expect(new Set(seen).size).toBe(6);
    // A Role filter, and its cursor only fits that filter.
    const filtered = await call('GET', `/admin/access/audit?limit=2&roleId=${hexOf(roleIds[0])}`);
    expect((filtered.body.items as { target: { roleId: string } }[]).every((e) => e.target.roleId === hexOf(roleIds[0]))).toBe(true);
    expect(filtered.body.items).toHaveLength(2);
    expect(filtered.body.items).toEqual([
      expect.objectContaining({ kind: 'role.update', outcome: 'succeeded', actorId: hexOf(admin._id), detail: null, at: expect.any(String) }),
      expect.anything(),
    ]);
    const next = filtered.body.next as string;
    expect((await call('GET', `/admin/access/audit?roleId=${hexOf(roleIds[0])}&after=${next}`)).status).toBe(200);
    for (const query of [
      `roleId=${hexOf(roleIds[1])}&after=${next}`,
      `after=${next}`,
      'after=not-a-cursor',
      'limit=0',
      'limit=201',
      'limit=abc',
      'roleId=XYZ',
    ]) {
      const res = await call('GET', `/admin/access/audit?${query}`);
      expect([query, res.status, res.body.error?.code]).toEqual([query, 400, 'VALIDATION_ERROR']);
    }
    // A driver failure is a plain 500: nothing of the driver's text reaches the response.
    const failing = failQueriesOf('AuthorizationAuditEvent', newDriverFailure());
    const failed = await call('GET', '/admin/access/audit');
    failing.restore();
    expect(failed).toEqual({ status: 500, body: { error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } } });
    expect(JSON.stringify(failed.body)).not.toMatch(/not authorized|crowi_test|0123456789abcdef/);
  });

  it('names the actor and the target user of each audit row, without an email, and leaves out a deleted user', async () => {
    const roleId = hexOf(await makeRole(crowi));
    const member = await makeUser(crowi);
    const gone = await makeUser(crowi);
    for (const userId of [member._id, gone._id]) {
      expect((await call('POST', `/admin/roles/${roleId}/members`, { body: { userId: hexOf(userId) }, idempotencyKey: key() })).status).toBe(200);
    }
    await collectionOf('users').deleteOne({ _id: gone._id });

    const page = await call('GET', '/admin/access/audit');

    expect(page.status).toBe(200);
    const targets = (page.body.items as { target: { userId?: string } }[]).map((item) => item.target.userId).filter(Boolean);
    expect(targets).toEqual(expect.arrayContaining([hexOf(member._id), hexOf(gone._id)]));
    const memberRow = (await collectionOf('users').findOne({ _id: member._id })) as { name: string; username: string };
    expect(page.body.userNames).toEqual({
      [hexOf(admin._id)]: { name: 'Access Admin', username: 'accessAdmin' },
      [hexOf(member._id)]: { name: memberRow.name, username: memberRow.username },
    });
    expect(JSON.stringify(page.body.userNames)).not.toContain('@');
  });

  it('the audit listing returns the new kinds', async () => {
    const { appendAdminActionAudit } = await import('src/service/admin-action-audit');
    const kinds = ['user.password-reset', 'user.identity-unlink', 'user.email-change', 'page-creation.cancel'] as const;
    for (const kind of kinds) {
      const target = kind === 'page-creation.cancel' ? { pageId: newId() } : { userId: newId() };
      await appendAdminActionAudit(crowi, { actorId: admin._id, kind, target });
    }

    const page = await call('GET', '/admin/access/audit');

    expect(page.status).toBe(200);
    expect((page.body.items as { kind: string }[]).map((item) => item.kind)).toEqual(expect.arrayContaining([...kinds]));
  });

  it('AC-10: returns the plan an audited change executed as a proposal block, with no credential secret, and leaves a raw change without one', async () => {
    const { appendAuthorizationAuditEvent } = await import('src/models/authorization-audit-event');
    const roleId = await makeRole(crowi);
    const proposal = {
      planId: hexOf(newId()),
      digest: 'c'.repeat(64),
      proposerId: hexOf(newId()),
      approverId: hexOf(admin._id),
      credentialKind: 'pat' as const,
      tokenId: hexOf(newId()),
    };
    const planned = hexOf(newId());
    const raw = hexOf(newId());
    for (const [operationId, withProposal] of [
      [planned, true],
      [raw, false],
    ] as const) {
      await appendAuthorizationAuditEvent(crowi, {
        operationId,
        at: new Date(),
        actorId: admin._id,
        kind: 'role.update',
        target: { roleId },
        outcome: 'succeeded',
        ...(withProposal ? { proposal } : {}),
      });
    }
    await expect(
      appendAuthorizationAuditEvent(crowi, {
        operationId: hexOf(newId()),
        at: new Date(),
        actorId: admin._id,
        kind: 'role.update',
        target: { roleId },
        outcome: 'succeeded',
        proposal: { ...proposal, token: 'crowi_pat_secret' } as never,
      }),
    ).rejects.toThrow();

    const page = await call('GET', '/admin/access/audit');
    expect(page.status).toBe(200);
    const items = page.body.items as { operationId: string; proposal?: Record<string, unknown> }[];
    expect(items.find((item) => item.operationId === planned)?.proposal).toEqual(proposal);
    expect(items.find((item) => item.operationId === raw)).not.toHaveProperty('proposal');
    expect(JSON.stringify(page.body)).not.toMatch(/crowi_pat_|cookie|verifier/i);
  });

  it('evaluator が検証して持っている revision でも、recovery の一覧は DB を読み直して壊れた snapshot を報告する', async () => {
    const policy = await publishPolicy(crowi, [binding('user', admin._id, 'manage')]);
    expect((await resolveModelAccessContext(crowi, admin._id, { kind: 'query' })).kind).toBe('ok');
    expect(readVerifiedBindings(crowi, policy)).not.toBeNull();
    await collectionOf('pageaccessgrants').deleteMany({ policyId: policy._id });

    const listed = await recovery();
    expect(listed.status).toBe(200);
    expect((listed.body.healthIssues as { items: unknown[] }).items).toEqual([
      expect.objectContaining({ policyId: hexOf(policy._id), headRevision: policy.headRevision, code: 'count-mismatch' }),
    ]);
  });

  it('D-7 の全カテゴリ・grant / manifest healthIssues と headRevision、scope-mismatch で一覧全体が E-1 の409となり部分結果なし、orphan / unknown / source mismatch / non-page kind の回復待ち、GET write 0回', async () => {
    const reader = await makeUser(crowi);
    // dangling-pointer
    const dangling = newId();
    const pointerPage = await insertRawPage({ status: 'published', grant: 1, redirectTo: null, effectiveAccessPolicyId: dangling });
    // head-without-rows (also a count-mismatch health issue) and a manifest-missing health issue
    const noRows = await publishPolicy(crowi, [binding('user', admin._id, 'manage')]);
    await collectionOf('pageaccessgrants').deleteMany({ policyId: noRows._id });
    const noManifest = await publishPolicy(crowi, [binding('user', admin._id, 'manage')]);
    await collectionOf('pageaccesssnapshotmanifests').deleteMany({ policyId: noManifest._id });
    // manager-less
    const emptyRole = await makeRole(crowi);
    const managerLess = await publishPolicy(crowi, [binding('role', emptyRole, 'manage'), binding('user', reader._id, 'read')]);
    // stale markers: the operation is gone, is another kind, or is finished
    const orphanPage = await insertRawPage({ status: 'published', grant: 1, redirectTo: null, accessGeneration: 1 });
    expect((await setPageAccessTransition(crowi, { operationId: newId(), kind: 'pointer', targetDigest: TARGET, pageId: orphanPage })).kind).toBe('set');
    const transitionIntent = (pageIds: Types.ObjectId[]) => ({
      audit: { action: 'page-transition' },
      invalidation: { kind: 'page-transition-operation', operationId: hexOf(newId()) },
      transition: { kind: 'pointer', targetDigest: TARGET, region: { kind: 'pages', pageIds: pageIds.map(hexOf) } },
    });
    const finishedPage = await insertRawPage({ status: 'published', grant: 1, redirectTo: null, accessGeneration: 1 });
    const finished = created(
      await opsModule.beginAuthorizationOperation(crowi, beginInput({ kind: 'page-transition', intent: transitionIntent([finishedPage]) })),
    );
    await setPageAccessTransition(crowi, { operationId: finished.operation._id, kind: 'pointer', targetDigest: TARGET, pageId: finishedPage });
    await operations().updateOne(
      { _id: finished.operation._id },
      { $set: { state: 'failed', result: { kind: 'failed', failure: { kind: 'conflict', code: 'x' } }, lease: null } },
    );
    // marker-value-diverged, and the recovery-required listing of every kind
    const divergedPage = await insertRawPage({ status: 'published', grant: 1, redirectTo: null, accessGeneration: 1 });
    const diverged = created(
      await opsModule.beginAuthorizationOperation(crowi, beginInput({ kind: 'page-transition', intent: transitionIntent([divergedPage]) })),
    );
    await setPageAccessTransition(crowi, { operationId: diverged.operation._id, kind: 'pointer', targetDigest: TARGET, pageId: divergedPage });
    await operations().updateOne(
      { _id: diverged.operation._id },
      { $set: { progress: { firstDurableStep: true, recovery: 'required', recoveryCode: 'marker-value-diverged', recoveryPageId: hexOf(divergedPage) } } },
    );
    const sourceMismatch = created(await opsModule.beginAuthorizationOperation(crowi, beginInput({ kind: 'page-transition', intent: transitionIntent([]) })));
    await operations().updateOne(
      { _id: sourceMismatch.operation._id },
      { $set: { progress: { recovery: 'required', recoveryCode: 'marker-source-mismatch' } } },
    );
    const membershipOp = created(
      await opsModule.beginAuthorizationOperation(
        crowi,
        beginInput({
          kind: 'membership-change',
          intent: {
            membership: { userId: hexOf(reader._id), roleId: hexOf(emptyRole) },
            audit: null,
            invalidation: { kind: 'actor', userId: hexOf(reader._id) },
          },
        }),
      ),
    );
    await operations().updateOne(
      { _id: membershipOp.operation._id },
      { $set: { progress: { recovery: 'required', recoveryCode: 'actor-generation-advanced' } } },
    );
    const unknownId = newId();
    await operations().insertOne({
      _id: unknownId,
      kind: 'a-future-kind',
      state: 'pending',
      actorKey: 'a',
      command: 'c',
      idempotencyKey: 'future',
      requestFingerprint: 'f'.repeat(64),
      intent: { secret: 'must not leak' },
      progress: { recovery: 'required', recoveryCode: 'Weird Code!' },
      lease: { owner: 'o', until: new Date(Date.now() - 60_000), token: 't' },
    });
    const unknownMarkerPage = await insertRawPage({ status: 'published', grant: 1, redirectTo: null, accessGeneration: 1 });
    await setPageAccessTransition(crowi, { operationId: unknownId, kind: 'pointer', targetDigest: TARGET, pageId: unknownMarkerPage });

    const writes = captureNativeCalls([
      'insertOne',
      'insertMany',
      'updateOne',
      'updateMany',
      'deleteOne',
      'deleteMany',
      'replaceOne',
      'findOneAndUpdate',
      'bulkWrite',
    ]);
    const listed = await recovery();
    writes.restore();
    expect(writes.calls).toEqual([]);
    expect(listed.status).toBe(200);
    const categories = listed.body.categories as Record<string, { items: Record<string, unknown>[]; total: number; truncated: boolean }>;
    expect(categories['dangling-pointer'].items).toEqual([expect.objectContaining({ pageId: hexOf(pointerPage), policyId: hexOf(dangling) })]);
    expect(categories['head-without-rows'].items).toEqual([
      expect.objectContaining({ policyId: hexOf(noRows._id), headRevision: noRows.headRevision, anchorPageId: hexOf(noRows.anchorPageId as Types.ObjectId) }),
    ]);
    expect(categories['manager-less'].items).toEqual([expect.objectContaining({ policyId: hexOf(managerLess._id), headRevision: managerLess.headRevision })]);
    const staleCodes = Object.fromEntries(categories['stale-marker'].items.map((i) => [i.pageId, i.code]));
    expect(staleCodes).toEqual({
      [hexOf(orphanPage)]: 'operation-missing',
      [hexOf(finishedPage)]: 'terminal-operation',
      [hexOf(divergedPage)]: 'recovery-required',
      [hexOf(unknownMarkerPage)]: 'unknown-kind',
    });
    expect(categories['expired-operation'].items).toEqual(
      expect.arrayContaining([expect.objectContaining({ operationId: hexOf(unknownId), kind: 'unknown', code: 'lease-expired' })]),
    );
    expect(categories['marker-value-diverged'].items).toEqual([
      expect.objectContaining({ operationId: hexOf(diverged.operation._id), pageId: hexOf(divergedPage) }),
    ]);
    const required = Object.fromEntries(categories['recovery-required-operation'].items.map((i) => [i.operationId, i]));
    expect(required[hexOf(diverged.operation._id)]).toMatchObject({ kind: 'page-transition', code: 'marker-value-diverged', pageId: hexOf(divergedPage) });
    expect(required[hexOf(sourceMismatch.operation._id)]).toMatchObject({ kind: 'page-transition', code: 'marker-source-mismatch' });
    expect(required[hexOf(membershipOp.operation._id)]).toMatchObject({
      kind: 'membership-change',
      code: 'actor-generation-advanced',
      userId: hexOf(reader._id),
      roleId: hexOf(emptyRole),
    });
    expect(required[hexOf(unknownId)]).toEqual(expect.objectContaining({ kind: 'unknown', code: 'unspecified' }));
    expect(JSON.stringify(listed.body)).not.toContain('must not leak');
    const health = (listed.body.healthIssues as { items: Record<string, unknown>[] }).items;
    expect(health).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ policyId: hexOf(noRows._id), headRevision: noRows.headRevision, code: 'count-mismatch' }),
        expect.objectContaining({ policyId: hexOf(noManifest._id), headRevision: noManifest.headRevision, code: 'manifest-missing' }),
      ]),
    );

    // A policy whose scope pair cannot be captured fails the listing as a whole.
    await collectionOf('pageaccesspolicies').updateOne({ _id: managerLess._id }, { $set: { scopeKey: 'page:broken' } });
    expect(await recovery()).toEqual({
      status: 409,
      body: { error: { code: 'POLICY_SCOPE_MISMATCH', message: expect.any(String), details: { integrityCode: 'scope-mismatch', scope: 'inventory' } } },
    });
  });

  it('D-7 の exact-user none / inactive Role / 空 Role、C-6 の200件と total、全行の owner / available', async () => {
    const member = await makeUser(crowi);
    // A Role with a member whose exact override is none: no manager through it.
    const overridden = await makeRole(crowi);
    await joinRole(crowi, overridden, member._id);
    const noneOverride = await publishPolicy(crowi, [binding('role', overridden, 'manage'), binding('user', member._id, 'none')]);
    // An inactive Role (as the publish-after-delete window leaves it) and an empty Role.
    const inactive = await makeRole(crowi);
    await joinRole(crowi, inactive, member._id);
    const inactivePolicy = await publishPolicy(crowi, [binding('role', inactive, 'manage'), binding('user', member._id, 'read')]);
    await collectionOf('roles').updateOne({ _id: inactive }, { $set: { status: 'inactive', normalizedName: `inactive:${hexOf(inactive)}` } });
    const empty = await makeRole(crowi);
    const emptyPolicy = await publishPolicy(crowi, [binding('role', empty, 'manage'), binding('user', member._id, 'read')]);
    // 205 dangling pointers: 200 listed, all counted.
    await collectionOf('pages').insertMany(
      Array.from({ length: 205 }, (_, i) => ({
        path: `/authz-dangling-${i}`,
        status: 'published',
        grant: 1,
        redirectTo: null,
        effectiveAccessPolicyId: newId(),
      })),
    );
    const listed = await recovery();
    const categories = listed.body.categories as Record<string, { items: Record<string, unknown>[]; total: number; truncated: boolean }>;
    expect(categories['manager-less'].items.map((i) => i.policyId).sort()).toEqual([noneOverride._id, inactivePolicy._id, emptyPolicy._id].map(hexOf).sort());
    expect(categories['dangling-pointer']).toMatchObject({ total: 205, truncated: true });
    expect(categories['dangling-pointer'].items).toHaveLength(200);
    const rows = [...Object.values(categories).flatMap((c) => c.items), ...(listed.body.healthIssues as { items: Record<string, unknown>[] }).items];
    expect(rows.length).toBeGreaterThan(200);
    for (const row of rows) {
      expect(row).toMatchObject({ repairOwner: 'feature-rbac-phase5-recovery-repair' });
      // Available exactly when one of its actions is: a guide to the maintenance CLI, never a permission.
      const actions = row.repairActions as { available: boolean }[];
      expect(row.repairAvailable).toBe(actions.some((action) => action.available));
    }
  });

  it('D-1 / F-4 の sweep 専用経路と400 mapping、一覧に修復 action なし', async () => {
    expect(await call('POST', '/admin/access/recovery/sweep', { body: {} })).toMatchObject({ status: 200, body: { counts: { resumed: 0 }, nextCursor: null } });
    const invalid = [
      { cursor: { version: 2, operations: { done: true }, markers: { done: true }, revisions: { done: true } } },
      {
        cursor: {
          version: 1,
          operations: { done: false, after: { until: 'yesterday', id: hexOf(newId()) } },
          markers: { done: true },
          revisions: { done: true },
        },
      },
      {
        cursor: {
          version: 1,
          operations: { done: true },
          markers: { done: false, after: { operationId: 'ABC', pageId: hexOf(newId()) } },
          revisions: { done: true },
        },
      },
      { batchSize: 0 },
      { batchSize: 101 },
      { batchSize: 1.5 },
    ];
    for (const body of invalid) {
      const res = await call('POST', '/admin/access/recovery/sweep', { body });
      expect([JSON.stringify(body), res.status, res.body.error?.code]).toEqual([JSON.stringify(body), 400, 'VALIDATION_ERROR']);
    }
    // A continuation cursor round-trips.
    const cursor = { version: 1, operations: { done: true }, markers: { done: false, after: null }, revisions: { done: true } };
    expect((await call('POST', '/admin/access/recovery/sweep', { body: { cursor, batchSize: 5 } })).status).toBe(200);
    // An empty listing names nothing to do, and no HTTP route applies a repair.
    const listed = await recovery();
    expect(JSON.stringify(listed.body)).not.toMatch(/"repairAvailable":true|repairUrl/);
    const repair = await hono.request('/admin/access/recovery/repair', { method: 'POST', headers: authHeaders(adminToken), body: '{}' });
    expect(repair.status).toBe(404);
  });

  it('C-3 / E-1 の root PUT は confirmationDigest の形式不正と Idempotency-Key 欠落を 400 VALIDATION_ERROR とし operation を作らない', async () => {
    const everyone = await everyoneHex();
    const bindings = [{ principalType: 'role', principalId: everyone, level: 'read' }];
    const before = await operations().countDocuments({});
    for (const confirmationDigest of ['x', 'A'.repeat(64), 'a'.repeat(63)]) {
      const res = await rootPut({
        expectedRevision: await rootRevision(),
        bindings,
        confirmDestructive: true,
        confirmationDigest,
        confirmationReason: 'root-everyone-lowered',
      });
      expect([confirmationDigest, res.status, res.body.error?.code]).toEqual([confirmationDigest, 400, 'VALIDATION_ERROR']);
    }
    for (const idempotencyKey of [null, '', 'x'.repeat(257)]) {
      const res = await call('PUT', '/admin/access/root-policy', { body: { expectedRevision: await rootRevision(), bindings }, idempotencyKey });
      expect(res).toMatchObject({ status: 400, body: { error: { code: 'VALIDATION_ERROR' } } });
    }
    expect(await operations().countDocuments({})).toBe(before);
  });

  describe('root の everyone は外せない: everyone を含まない root 置換は確認の有無によらず everyone-required、operation/snapshot 増分ゼロで root head 不変', () => {
    it('refuses a root replacement without everyone, confirmed or not, and writes nothing', async () => {
      const bindings = [binding('user', admin._id, 'manage')];
      const revision = await rootRevision();
      const counts = async () => ({
        operations: await operations().countDocuments({}),
        manifests: await collectionOf('pageaccesssnapshotmanifests').countDocuments({}),
        grants: await collectionOf('pageaccessgrants').countDocuments({}),
      });
      const before = await counts();
      for (const extra of [{}, { confirmDestructive: true, confirmationDigest: TARGET, confirmationReason: 'root-everyone-lowered' }]) {
        const res = await rootPut({ expectedRevision: revision, bindings, ...extra });
        expect(res.status).toBe(400);
        expect(res.body.error?.code).toBe('VALIDATION_ERROR');
        expect(res.body.error?.details?.bindingErrors).toEqual([{ index: 0, code: 'everyone-required' }]);
      }
      expect(await counts()).toEqual(before);
      expect(await rootRevision()).toBe(revision);
    });

    it('accepts a root replacement that keeps everyone and only changes the others', async () => {
      const everyone = newIdFrom(await everyoneHex());
      const res = await rootPut({
        expectedRevision: await rootRevision(),
        bindings: [binding('role', everyone, 'manage'), binding('user', admin._id, 'manage')],
      });
      expect(res).toMatchObject({ status: 200, body: { outcome: 'applied' } });
      expect((await rootGet()).body.bindings).toEqual(expect.arrayContaining([{ principalType: 'role', principalId: await everyoneHex(), level: 'manage' }]));
    });
  });

  describe('R-5: rootPut に linkClaimant:manage を送ると確認の有無によらず bindingErrors の index/code、operation/snapshot/marker 増分ゼロで root head 不変', () => {
    it('refuses a manage link holder on the root with its index and code, confirmed or not, and writes nothing', async () => {
      const everyone = newIdFrom(await everyoneHex());
      const bindings = [binding('role', everyone, 'manage'), binding('linkClaimant', '*', 'manage')];
      const revision = await rootRevision();
      const counts = async () => ({
        operations: await operations().countDocuments({}),
        manifests: await collectionOf('pageaccesssnapshotmanifests').countDocuments({}),
        markers: await collectionOf('pages').countDocuments({ accessPolicyTransition: { $ne: null } }),
      });
      const before = await counts();
      for (const extra of [{}, { confirmDestructive: true, confirmationDigest: TARGET, confirmationReason: 'root-everyone-lowered' }]) {
        const res = await rootPut({ expectedRevision: revision, bindings, ...extra });
        expect(res.status).toBe(400);
        expect(res.body.error?.code).toBe('VALIDATION_ERROR');
        expect(res.body.error?.details?.bindingErrors).toEqual([{ index: 1, code: 'link-claimant-manage-not-allowed' }]);
      }
      expect(await counts()).toEqual(before);
      expect(await rootRevision()).toBe(revision);
    });
  });

  it('D-2 / E-1 の root PUT は未登録で202、port 登録後の sweep が既存 pending を完了し二重監査なし', async () => {
    const res = await request(app)
      .put('/api/admin/access/root-policy')
      .set({ ...authHeaders(adminToken), 'idempotency-key': key() })
      .send({
        expectedRevision: await rootRevision(),
        bindings: [binding('role', newIdFrom(await everyoneHex()), 'manage'), binding('user', admin._id, 'manage')],
      });
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ operationId: expect.stringMatching(/^[0-9a-f]{24}$/), outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' });
    // The head already moved; the operation is not finished.
    const pending = await operations().findOne({ _id: new Types.ObjectId(res.body.operationId) });
    expect(pending).toMatchObject({ state: 'pending', progress: { audit: { appended: true } } });
    expect(await rootRevision()).toBe(pending?.intent.policy.policyRevision);
    await expireLease(operations(), new Types.ObjectId(res.body.operationId));
    const swept = await call('POST', '/admin/access/recovery/sweep', { body: {} });
    expect(swept.body.counts).toMatchObject({ resumed: 1, completed: 1 });
    expect(await operations().findOne({ _id: new Types.ObjectId(res.body.operationId) })).toMatchObject({ state: 'succeeded', result: { kind: 'applied' } });
    expect(await audits().countDocuments({ operationId: res.body.operationId })).toBe(1);
  });

  describe('D-4: policy-editのdomain適用後にproduction publisherがrejectしても202/operationId、復旧sweepで同operationを完了し監査を重複しない', () => {
    it('D-4: a root policy edit whose production publisher rejects after the head moved answers 202, and the recovery sweep completes the same operation once', async () => {
      // A configured Redis whose client is missing: the runtime stays unready and rejects every publish.
      const unready = createAuthorizationInvalidationRuntime({ redis: null, redisUrl: 'redis://configured' });
      await unready.start();
      crowi.authorizationInvalidation = unready;
      try {
        const res = await request(app)
          .put('/api/admin/access/root-policy')
          .set({ ...authHeaders(adminToken), 'idempotency-key': key() })
          .send({
            expectedRevision: await rootRevision(),
            bindings: [binding('role', newIdFrom(await everyoneHex()), 'manage'), binding('user', admin._id, 'manage')],
          });
        expect(res.status).toBe(202);
        expect(res.body).toEqual({ operationId: expect.stringMatching(/^[0-9a-f]{24}$/), outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' });
        const operationId = new Types.ObjectId(res.body.operationId);
        const pending = await operations().findOne({ _id: operationId });
        expect(pending).toMatchObject({
          state: 'pending',
          progress: { audit: { appended: true }, invalidation: { accepted: false, lastFailureCode: 'publish-failed' } },
        });
        expect(await rootRevision()).toBe(pending?.intent.policy.policyRevision);

        // Recovery: the runtime becomes ready; the sweep finishes the very same operation with its one audit row.
        await unready.shutdown();
        const ready = createAuthorizationInvalidationRuntime({ redis: null, redisUrl: null });
        await ready.start();
        crowi.authorizationInvalidation = ready;
        await expireLease(operations(), operationId);
        await opsModule.sweepAuthorizationOperations(crowi, createAdminAuthorizationDispatcher(crowi));
        expect(await operations().findOne({ _id: operationId })).toMatchObject({ state: 'succeeded', result: { kind: 'applied' } });
        expect(await audits().countDocuments({ operationId: res.body.operationId })).toBe(1);
      } finally {
        await crowi.authorizationInvalidation?.shutdown();
        crowi.authorizationInvalidation = null;
      }
    });
  });

  it('D-2c の root replace の applied / applied-then-superseded で実 terminalize 後の初回・同一 key 成功 replay が同じ status / body、自操作 revision を返し後続 head の値を混ぜない', async () => {
    const everyone = newIdFrom(await everyoneHex());
    const withAdmin = [binding('role', everyone, 'manage'), binding('user', admin._id, 'manage')];
    const appliedKey = key();
    const appliedBody = { expectedRevision: await rootRevision(), bindings: withAdmin };
    const applied = await rootPut(appliedBody, appliedKey);
    expect(applied).toMatchObject({ status: 200, body: { outcome: 'applied', policyRevision: await rootRevision() } });
    // The same request under the same key replays the stored result, even after the head moved on.
    expect((await rootPut({ expectedRevision: await rootRevision(), bindings: [binding('role', everyone, 'manage')] })).status).toBe(200);
    expect(await rootPut(appliedBody, appliedKey)).toEqual(applied);

    // Superseded: published by a pending request, replaced by a later one, then finished.
    const supersededKey = key();
    const firstBody = { expectedRevision: await rootRevision(), bindings: withAdmin };
    const pendingRes = await request(app)
      .put('/api/admin/access/root-policy')
      .set({ ...authHeaders(adminToken), 'idempotency-key': supersededKey })
      .send(firstBody);
    expect(pendingRes.status).toBe(202);
    const ownRevision = (await operations().findOne({ _id: new Types.ObjectId(pendingRes.body.operationId) }))?.intent.policy.policyRevision;
    const later = await rootPut({ expectedRevision: await rootRevision(), bindings: [binding('role', everyone, 'manage')] });
    expect(later.status).toBe(200);
    await expireLease(operations(), new Types.ObjectId(pendingRes.body.operationId));
    const finished = await rootPut(firstBody, supersededKey);
    expect(finished).toEqual({
      status: 200,
      body: { operationId: pendingRes.body.operationId, outcome: 'applied-then-superseded', policyId: applied.body.policyId, policyRevision: ownRevision },
    });
    expect(finished.body.policyRevision).not.toBe(later.body.policyRevision);
    expect(await rootPut(firstBody, supersededKey)).toEqual(finished);
    // The first request's replay is still its own applied result, not the later head.
    expect(await rootPut(appliedBody, appliedKey)).toEqual(applied);
  });

  it('C-4 R-5 の root GET は snapshot 整合性の healthy / 残存 binding を返し、recovery は他の actionable manager 有無に応じ manager-less にだけ現れる。inactive 参照単独を healthIssues として列挙しない', async () => {
    const everyone = newIdFrom(await everyoneHex());
    const role = await makeRole(crowi);
    // The root edit validates the Role while active; the Role is deleted before the edit publishes (no reference in the old head).
    const realStep = opsModule.runPolicyHeadStep;
    jest.spyOn(opsModule, 'runPolicyHeadStep').mockImplementationOnce(async (handle, step) => {
      expect((await call('DELETE', `/admin/roles/${hexOf(role)}`, { idempotencyKey: key() })).status).toBe(200);
      return realStep(handle, step);
    });
    const published = await rootPut({
      expectedRevision: await rootRevision(),
      bindings: [binding('role', everyone, 'manage'), binding('role', role, 'manage')],
    });
    expect(published.status).toBe(200);
    jest.restoreAllMocks();

    // The root reads healthy (its snapshot verifies) and still lists the inactive Role's binding.
    const root = await rootGet();
    expect(root).toMatchObject({ status: 200, body: { health: 'healthy' } });
    expect(root.body.bindings).toEqual(expect.arrayContaining([{ principalType: 'role', principalId: hexOf(role), level: 'manage' }]));
    // Other managers remain on the root, so it is listed nowhere.
    let listed = await recovery();
    const listedIds = (body: Call['body']) =>
      JSON.stringify([
        ...Object.values(body.categories as Record<string, { items: unknown[] }>).flatMap((c) => c.items),
        ...(body.healthIssues as { items: unknown[] }).items,
      ]);
    expect(listedIds(listed.body)).not.toContain(published.body.policyId as string);

    // A policy whose only manager is the inactive Role appears as manager-less, and not as a health issue.
    const member = await makeUser(crowi);
    const other = await makeRole(crowi);
    await joinRole(crowi, other, member._id);
    const only = await publishPolicy(crowi, [binding('role', other, 'manage'), binding('user', member._id, 'read')]);
    await collectionOf('roles').updateOne({ _id: other }, { $set: { status: 'inactive', normalizedName: `inactive:${hexOf(other)}` } });
    listed = await recovery();
    const categories = listed.body.categories as Record<string, { items: Record<string, unknown>[] }>;
    expect(categories['manager-less'].items.map((i) => i.policyId)).toEqual([hexOf(only._id)]);
    expect((listed.body.healthIssues as { items: unknown[] }).items).toEqual([]);
  });
});

function newIdFrom(hex: string): Types.ObjectId {
  return new Types.ObjectId(hex);
}

describe('Routes /api/admin/access/creations (RFC-0026 C-4a, AC-12)', () => {
  let adminToken: string;
  let author: { _id: Types.ObjectId };
  let hono: ReturnType<typeof finishing>;

  beforeAll(async () => {
    adminToken = (await createTestUser({ name: 'Creation Admin', username: 'creationAdmin', email: 'creation-admin@example.com', admin: true })).accessToken;
    author = (await createTestUser({ name: 'Creation Author', username: 'creationAuthor', email: 'creation-author@example.com' })).user as unknown as {
      _id: Types.ObjectId;
    };
    hono = finishing();
  });

  beforeEach(async () => {
    await enableArmsForTest('page-marker-producers');
  });

  afterEach(async () => {
    await resetArmsForTest();
    await collectionOf('pages').deleteMany({ $or: [{ path: /^\/authz-creation/ }, { 'creationReceipt.requestedPath': /^\/authz-creation/ }] });
  });

  const call = async (method: string, path: string): Promise<Call> => {
    const res = await hono.request(path, { method, headers: authHeaders(adminToken) });
    return { status: res.status, body: (await res.json()) as Call['body'] };
  };

  async function pending(path: string): Promise<string> {
    const user = await crowi.model('User').findById(author._id);
    try {
      await withPointerGateHeld(crowi, () => crowi.model('Page').createPage(path, 'body', user, { creation: { kind: 'user', actorId: author._id } }));
    } catch (err) {
      if (err instanceof CreationNotPublishedError) return String(err.pageId);
      throw err;
    }
    throw new Error('expected a pending creation');
  }

  it('resumes a creation under its author, not the administrator: published once, then replayed as created', async () => {
    const pageId = await pending('/authz-creation/resume');
    expect(await call('POST', `/admin/access/creations/${pageId}/resume`)).toEqual({ status: 200, body: { outcome: 'created', pageId } });
    expect(await call('POST', `/admin/access/creations/${pageId}/resume`)).toEqual({ status: 200, body: { outcome: 'created', pageId } });
    expect((await collectionOf('pages').findOne({ _id: new Types.ObjectId(pageId) }))?.path).toBe('/authz-creation/resume');
  });

  it('answers 202 while a topology holds the gate, and refuses with the author authority that no longer holds', async () => {
    const pageId = await pending('/authz-creation/held');
    expect(await withPointerGateHeld(crowi, () => call('POST', `/admin/access/creations/${pageId}/resume`))).toEqual({
      status: 202,
      body: { outcome: 'pending', pageId },
    });

    // The author is suspended: an administrator's resume cannot publish on the administrator's own authority.
    await crowi.model('User').updateOne({ _id: author._id }, { $set: { status: crowi.model('User').STATUS_SUSPENDED } });
    try {
      const refused = await call('POST', `/admin/access/creations/${pageId}/resume`);
      expect(refused.status).not.toBe(200);
      expect((await collectionOf('pages').findOne({ _id: new Types.ObjectId(pageId) }))?.creationReceipt?.state).toBe('prepared');
    } finally {
      await crowi.model('User').updateOne({ _id: author._id }, { $set: { status: crowi.model('User').STATUS_ACTIVE } });
    }
  });

  it('cancels a prepared creation, answers an unknown id 404, and never cancels a published one', async () => {
    const pageId = await pending('/authz-creation/cancel');
    expect(await call('DELETE', `/admin/access/creations/${pageId}`)).toEqual({ status: 200, body: { outcome: 'cancelled', pageId } });
    expect((await call('DELETE', `/admin/access/creations/${hexOf(newId())}`)).status).toBe(404);
    const published = await pending('/authz-creation/published');
    await call('POST', `/admin/access/creations/${published}/resume`);
    const refused = await call('DELETE', `/admin/access/creations/${published}`);
    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe('CREATION_NOT_CANCELLABLE');
  });

  it('an admin cancel appends a page-creation.cancel row once', async () => {
    const pageId = await pending('/authz-creation/audited-cancel');
    const rows = () =>
      audits()
        .find({ 'target.pageId': new Types.ObjectId(pageId) })
        .toArray();

    expect((await call('DELETE', `/admin/access/creations/${pageId}`)).status).toBe(200);
    // Already cancelled: the replay is not this request's doing.
    expect((await call('DELETE', `/admin/access/creations/${pageId}`)).status).toBe(200);

    expect((await rows()).map((row) => row.kind)).toEqual(['page-creation.cancel']);
  });

  it('is refused to a non-admin', async () => {
    const pageId = await pending('/authz-creation/non-admin');
    const userToken = (await createTestUser({ name: 'Creation Plain', username: 'creationPlain', email: 'creation-plain@example.com' })).accessToken;
    const res = await hono.request(`/admin/access/creations/${pageId}/resume`, { method: 'POST', headers: authHeaders(userToken) });
    expect(res.status).toBe(403);
  });
});

describe('Routes /api/admin/access/recovery/operations (RFC-0026 §9 recovery repair)', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const maintenance = require('src/service/page-access/recovery-repair-maintenance') as typeof import('src/service/page-access/recovery-repair-maintenance');
  const repairModule = require('src/service/page-access/recovery-repair') as typeof import('src/service/page-access/recovery-repair');
  const inventory = require('src/service/page-access/recovery-inventory') as typeof import('src/service/page-access/recovery-inventory');
  const loggerModule = require('src/util/logger') as typeof import('src/util/logger');
  /* eslint-enable @typescript-eslint/no-require-imports */
  let adminToken: string;
  let admin: { _id: Types.ObjectId };
  let userToken: string;
  const pages = () => collectionOf('pages');
  const capability = () => maintenance.openRecoveryMaintenance({ maintenance: true, confirmQuiesced: true });

  beforeAll(async () => {
    const created = await createTestUser({ name: 'Repair Admin', username: 'repairAdmin', email: 'repair-admin@example.com', admin: true });
    adminToken = created.accessToken;
    admin = created.user as unknown as { _id: Types.ObjectId };
    userToken = (await createTestUser({ name: 'Repair User', username: 'repairUser', email: 'repair-user@example.com', admin: false })).accessToken;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await resetArmsForTest();
    await clearCollections('authorizationoperations', 'authorizationauditevents', 'pageaccesspolicies', 'pageaccessgrants', 'pageaccesssnapshotmanifests');
    await collectionOf('pages').deleteMany({});
    await collectionOf('pointeroperationgates' as never).deleteMany({});
    await ensureAccessPolicyBootstrap(crowi);
  });

  const route = (id: Types.ObjectId | string) => `/api/admin/access/recovery/operations/${String(id)}`;

  /** A repair whose outcome the maintenance run stored while no invalidation port existed: it owes its notification. */
  async function owingRepair(): Promise<Types.ObjectId> {
    const head = await publishPolicy(crowi, [binding('user', admin._id, 'read')]);
    const command = { kind: 'add-manager' as const, policyId: hexOf(head._id), principalType: 'user' as const, principalId: hexOf(admin._id) };
    const preview = await repairModule.previewRecoveryRepair(crowi, command);
    const outcome = await maintenance.runMaintenanceRecoveryRepair(
      crowi,
      {
        actorId: admin._id,
        idempotencyKey: key(),
        // The CLI process has no invalidation runtime, whatever this test process holds.
        dispatcher: createAdminAuthorizationDispatcher(crowi, {
          invalidationPublisher: async () => {
            throw new opsModule.PortNotRegisteredError('invalidation');
          },
        }),
      },
      { command, expected: preview.expected, confirmationDigest: preview.confirmationDigest, confirm: true },
      capability(),
    );
    if (outcome.kind !== 'result' || outcome.result.outcome !== 'pending') throw new Error(`setup: ${JSON.stringify(outcome)}`);
    const id = new Types.ObjectId(outcome.result.operationId);
    await expireLease(operations(), id);
    return id;
  }

  describe('status/義務resumeの2 route、HTTP apply/preview不存在、command body拒否', () => {
    it('reads a repair by id and retries its obligations, and has no route that applies or previews a repair', async () => {
      const id = await owingRepair();
      const status = await request(app).get(route(id)).set(authHeaders(adminToken));
      expect([status.status, status.body]).toEqual([202, { operationId: hexOf(id), outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' }]);
      expect((await request(app).get(route(newId())).set(authHeaders(adminToken))).status).toBe(404);
      expect((await request(app).get(route('not-an-id')).set(authHeaders(adminToken))).status).toBe(400);
      // Only the strict empty body: a command, a mode or anything else is refused before anything runs.
      for (const body of [{ command: { kind: 'resume-operation', operationId: hexOf(newId()) } }, { mode: 'maintenance' }, { confirm: true }]) {
        const res = await request(app)
          .post(`${route(id)}/resume`)
          .set(authHeaders(adminToken))
          .send(body);
        expect([JSON.stringify(body), res.status]).toEqual([JSON.stringify(body), 400]);
      }
      for (const path of [
        '/api/admin/access/recovery/repair',
        '/api/admin/access/recovery/preview',
        '/api/admin/access/recovery/apply',
        `${route(id)}/apply`,
      ]) {
        expect([path, (await request(app).post(path).set(authHeaders(adminToken)).send({})).status]).toEqual([path, 404]);
      }
    });
  });

  describe('未認証/非admin/PAT/OAuth、管理者の不可読Page、payload/logに秘密sentinel無し', () => {
    it('refuses every caller but a web-session admin, and never echoes a stored value', async () => {
      const id = await owingRepair();
      const PersonalAccessToken = crowi.model('PersonalAccessToken');
      const { token: pat, tokenHash } = PersonalAccessToken.generateToken();
      await PersonalAccessToken.create({ tokenHash, userId: admin._id, name: 'repair-pat', scopes: ['read', 'write'] });
      const oauth = createJwtUtil(crowi).signOauthAccessToken({
        apiCredentialVersion: 1,
        user: admin as never,
        scopes: ['read', 'write'],
        clientId: 'crowi-cli',
      });
      for (const [method, path] of [
        ['get', route(id)],
        ['post', `${route(id)}/resume`],
      ] as const) {
        expect((await request(app)[method](path).send({})).status).toBe(401);
        for (const headers of [authHeaders(userToken), { Authorization: `Bearer ${pat}` }, { Authorization: `Bearer ${oauth}` }]) {
          const res = await request(app)[method](path).set(headers).send({});
          expect([path, res.status, res.body.error?.code]).toEqual([path, 403, 'ADMIN_REQUIRED']);
        }
      }
      // A stored intent's secret-looking value never reaches a response or a log line.
      const sentinel = 'repair-secret-sentinel-0123';
      await operations().updateOne({ _id: id }, { $set: { 'intent.repair.secret': sentinel, 'progress.note': sentinel } });
      const warn = jest.fn();
      jest.spyOn(loggerModule, 'createLogger').mockReturnValue({ warn, info: jest.fn(), error: jest.fn(), debug: jest.fn() } as never);
      const read = await request(app).get(route(id)).set(authHeaders(adminToken));
      const retried = await request(app)
        .post(`${route(id)}/resume`)
        .set(authHeaders(adminToken))
        .send({});
      expect(JSON.stringify([read.body, retried.body, warn.mock.calls])).not.toContain(sentinel);
      // The repair never reads a Page the administrator cannot read: a hidden Page's id is all the listing shows.
      await enableArmsForTest('page-marker-producers');
      const hidden = await insertRawPage({
        status: 'published',
        grant: 4,
        creator: newId(),
        redirectTo: null,
        effectiveAccessPolicyId: newId(),
        path: '/authz-hidden-body',
      });
      const listed = await request(app).get('/api/admin/access/recovery').set(authHeaders(adminToken));
      expect(JSON.stringify(listed.body)).toContain(hexOf(hidden));
      expect(JSON.stringify(listed.body)).not.toContain('/authz-hidden-body');
    });
  });

  describe('11カテゴリ/healthIssues/creation/search、status/grant/redirectTo/generation破損でもPage ID表示、不正/欠落operationId、Y marker、重複/200行truncation', () => {
    it("lists a malformed Page by id with its restore code, never twice, and points a repair's own marker at that repair", async () => {
      await enableArmsForTest('page-marker-producers');
      const marker = (operationId: unknown) => ({
        operationId,
        kind: 'pointer',
        fence: 'f'.repeat(64),
        sourceDigestInputs: { sourceGeneration: 0, path: '/x' },
      });
      const broken: Types.ObjectId[] = [];
      for (const fields of [{ status: 'unknown-status' }, { grant: 99 }, { redirectTo: 42 }, { accessGeneration: -3 }]) {
        broken.push(
          await insertRawPage({ status: 'published', grant: 1, redirectTo: null, accessGeneration: 1, ...fields, accessPolicyTransition: marker(newId()) }),
        );
      }
      const badId = await insertRawPage({ status: 'published', grant: 1, redirectTo: null, accessGeneration: 1, accessPolicyTransition: marker('not-an-id') });
      const noId = await insertRawPage({ status: 'published', grant: 1, redirectTo: null, accessGeneration: 1, accessPolicyTransition: { kind: 'pointer' } });
      const malformedMarker = await insertRawPage({
        status: 'published',
        grant: 1,
        redirectTo: null,
        accessGeneration: 1,
        accessPolicyTransition: { operationId: newId(), kind: 7 },
      });
      const report = await inventory.buildRecoveryReport(crowi);
      expect(Object.keys(report.categories)).toHaveLength(11);
      const malformed = report.categories['malformed-marker-evidence'].items;
      for (const pageId of [...broken, badId, noId]) {
        const rows = malformed.filter((row) => row.pageId === hexOf(pageId));
        expect([hexOf(pageId), rows.length]).toEqual([hexOf(pageId), 1]);
        expect(rows[0]).toMatchObject({ code: 'RESTORE_METADATA_REQUIRED', repairAvailable: false, repairActions: [] });
      }
      // An unreadable operation id is never shown or looked up; a readable one is.
      expect(malformed.find((row) => row.pageId === hexOf(badId))?.operationId).toBeUndefined();
      expect(malformed.find((row) => row.pageId === hexOf(broken[0]))?.operationId).toMatch(/^[0-9a-f]{24}$/);
      // A marker broken on its own is a stale marker the adoption takes, not a restore.
      expect(report.categories['stale-marker'].items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            pageId: hexOf(malformedMarker),
            code: 'marker-malformed',
            repairActions: [{ kind: 'adopt-marker', mode: 'maintenance', available: true }],
          }),
        ]),
      );
      expect(report.categories['stale-marker'].items.some((row) => broken.map(hexOf).includes(row.pageId))).toBe(false);

      // A repair's own marker points at that repair, never at another command.
      const repairId = newId();
      const target = await insertRawPage({ status: 'published', grant: 1, redirectTo: null, accessGeneration: 1 });
      const digest = 'r'.repeat(64);
      await operations().insertOne({
        _id: repairId,
        kind: 'recovery-repair',
        state: 'pending',
        actorKey: hexOf(admin._id),
        command: 'recovery.adopt-marker',
        idempotencyKey: `y-${hexOf(repairId)}`,
        requestFingerprint: 'f'.repeat(64),
        intent: {
          repair: {},
          audit: null,
          invalidation: { kind: 'page', pageId: hexOf(target) },
          transition: { kind: 'pointer', targetDigest: digest, region: { kind: 'pages', pageIds: [hexOf(target)] } },
        },
        progress: { firstDurableStep: true },
        result: null,
        lease: { owner: 'w', until: new Date(Date.now() - 1000), token: 't' },
      });
      await setPageAccessTransition(crowi, { operationId: repairId, kind: 'pointer', targetDigest: digest, pageId: target });
      const second = await inventory.buildRecoveryReport(crowi);
      const own = second.categories['stale-marker'].items.find((row) => row.pageId === hexOf(target));
      expect(own).toMatchObject({ code: 'repair-owned' });
      expect(own?.repairActions.map((action) => action.kind)).toEqual(['resume-repair', 'retry-obligations']);
      expect(own?.repairActions.every((action) => action.repairOperationId === hexOf(repairId))).toBe(true);
    });

    it('keeps its first 200 rows of a category and counts the rest', async () => {
      await enableArmsForTest('page-marker-producers');
      const rows = Array.from({ length: 205 }, () => ({
        _id: newId(),
        path: `/authz-many-${hexOf(newId())}`,
        status: 'published',
        grant: 1,
        redirectTo: null,
        accessGeneration: 1,
        accessPolicyTransition: { operationId: newId(), kind: 'pointer', fence: 'f', sourceDigestInputs: { sourceGeneration: 0, path: '/x' } },
      }));
      await collectionOf('pages').insertMany(rows);
      const report = await inventory.buildRecoveryReport(crowi);
      expect(report.categories['stale-marker']).toMatchObject({ total: 205, truncated: true });
      expect(report.categories['stale-marker'].items).toHaveLength(200);
    });
  });

  describe('`buildHonoApp` の共有instanceからY resumeとsweepを呼び、production invalidation portへ到達、`recovery-repair` slotが登録済みで既存admin/visibility/claim/hierarchy slotを保持', () => {
    it("finishes a repair's obligations through the production port from the HTTP route and from the sweep", async () => {
      const ready = createAuthorizationInvalidationRuntime({ redis: null, redisUrl: null });
      await ready.start();
      const published = jest.spyOn(ready, 'publish');
      crowi.authorizationInvalidation = ready;
      try {
        const viaHttp = await owingRepair();
        const res = await request(app)
          .post(`${route(viaHttp)}/resume`)
          .set(authHeaders(adminToken))
          .send({});
        expect([res.status, res.body]).toEqual([200, { operationId: hexOf(viaHttp), outcome: 'repaired', resolution: 'applied' }]);
        expect(published).toHaveBeenCalled();

        const viaSweep = await owingRepair();
        const swept = await request(app).post('/api/admin/access/recovery/sweep').set(authHeaders(adminToken)).send({});
        expect(swept.status).toBe(200);
        expect(await operations().findOne({ _id: viaSweep })).toMatchObject({ state: 'succeeded', result: { kind: 'repaired' } });
      } finally {
        await crowi.authorizationInvalidation?.shutdown();
        crowi.authorizationInvalidation = null;
      }
      const dispatcher = createAdminAuthorizationDispatcher(crowi);
      for (const kind of ['role-write', 'role-delete', 'membership-change', 'policy-edit', 'page-transition', 'claim-change', 'recovery-repair']) {
        expect([kind, dispatcher.isRegistered(kind)]).toEqual([kind, true]);
      }
    });
  });

  describe('mode/command body拒否、domain未完YのHTTP/sweepはdomain write/claim/X terminalゼロ、保存候補付きXは義務のみ', () => {
    it("reaches no domain from the HTTP retry or the sweep while the repair is undecided, and finishes only the candidate's obligations", async () => {
      // An undecided repair: its target holds a fixed candidate this repair stored, and the maintenance run is still owed.
      const target = newId();
      const repairId = newId();
      const pageId = await insertRawPage({ status: 'published', grant: 1, redirectTo: null, accessGeneration: 1 });
      const expired = { owner: 'w', until: new Date(Date.now() - 1000), token: 't' };
      await operations().insertMany([
        {
          _id: repairId,
          kind: 'recovery-repair',
          state: 'pending',
          actorKey: hexOf(admin._id),
          command: 'recovery.resume-operation',
          idempotencyKey: `y-${hexOf(repairId)}`,
          requestFingerprint: 'f'.repeat(64),
          intent: { repair: {}, audit: null, invalidation: { kind: 'page-transition-operation', operationId: hexOf(target) } },
          progress: { firstDurableStep: true, targetOperationId: hexOf(target) },
          result: null,
          lease: expired,
        },
        {
          _id: target,
          kind: 'page-transition',
          state: 'pending',
          actorKey: 'a',
          command: 'test.lifecycle',
          idempotencyKey: `x-${hexOf(target)}`,
          requestFingerprint: 'f'.repeat(64),
          intent: {
            transition: { kind: 'lifecycle', status: 'deprecated', targetDigest: TARGET, region: { kind: 'pages', pageIds: [hexOf(pageId)] } },
            audit: null,
            invalidation: { kind: 'page', pageId: hexOf(pageId) },
          },
          progress: {
            firstDurableStep: true,
            repairOperationId: repairId,
            repairMode: 'maintenance',
            repairObligationCandidate: {
              version: 1,
              repairOperationId: hexOf(repairId),
              result: { kind: 'applied' },
              audit: null,
              invalidation: { kind: 'page', pageId: hexOf(pageId) },
            },
          },
          result: null,
          lease: expired,
        },
      ]);
      const pageBefore = await pages().findOne({ _id: pageId });
      const hono = finishing();
      const res = await hono.request(`/admin/access/recovery/operations/${hexOf(repairId)}/resume`, {
        method: 'POST',
        headers: authHeaders(adminToken),
        body: '{}',
      });
      expect([res.status, await res.json()]).toEqual([202, { operationId: hexOf(repairId), outcome: 'pending', code: 'REPAIR_MAINTENANCE_REQUIRED' }]);
      // The candidate's invalidation went out; the target stays pending, uncorrelated from nothing, its domain untouched.
      const after = await operations().findOne({ _id: target });
      expect(after).toMatchObject({ state: 'pending', progress: { repairOperationId: repairId, invalidation: { accepted: true } } });
      expect(await pages().findOne({ _id: pageId })).toEqual(pageBefore);
      // The sweep reaches the same driver and still ends nothing.
      await expireLease(operations(), repairId);
      await expireLease(operations(), target);
      await opsModule.sweepAuthorizationOperations(crowi, createAdminAuthorizationDispatcher(crowi, { invalidationPublisher: async () => undefined }));
      expect(await operations().findOne({ _id: target })).toMatchObject({ state: 'pending' });
      expect(await operations().findOne({ _id: repairId })).toMatchObject({ state: 'pending' });
      expect(await pages().findOne({ _id: pageId })).toEqual(pageBefore);
    });
  });
});
