import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PageAccessOperationProgressSchema } from '@crowi/api-contract';
import type { SearchDriver } from '@crowi/plugin-api';
import { Types } from 'mongoose';
import { canonicalizeBindings } from 'src/models/page-access-canonical';
import { type PolicySnapshotHead, readCurrentPolicy, readPolicyByScope } from 'src/models/page-access-policy';
import * as roleModel from 'src/models/role';
import { readUserAuthorizationState } from 'src/models/user-authorization-state';
import { ensureAccessPolicyBootstrap } from 'src/service/page-access/access-policy-bootstrap';
import * as anchorOps from 'src/service/page-access/anchor-ops';
import * as anchorResolver from 'src/service/page-access/anchor-resolver';
import * as operationsModule from 'src/service/page-access/authorization-operations';
import { runPagePolicyResumeTick } from 'src/service/page-access/page-policy-resume-timer';
import * as transitionModule from 'src/service/page-access/page-transition';
import { ensureUserHomeAccess } from 'src/service/page-access/user-home-access';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import * as authorizationRead from 'src/service/page-authorization-read';
import { openSearchMaintenanceContext, repairPageSearchWork } from 'src/service/page-search-work';
import {
  binding,
  claimPageFor,
  clearCollections,
  collectionOf,
  hexOf,
  joinRole,
  makeRole,
  makeUser,
  newDriverFailure,
  newId,
  pageUnder,
  publishPolicy,
  withPointerGateHeld,
} from 'src/test/authorization-fixtures';
import { createRecordingPorts, expireLease, type RecordingPorts } from 'src/test/authorization-operation-fixtures';
import { captureWarnings } from 'src/test/capture-warnings';
import { withCutoverSnapshot } from 'src/test/cutover-fixtures';
import { confirmationOf as moveConfirmationOf, hierarchyKey, planFor, readyPage, runHierarchyCommand } from 'src/test/hierarchy-fixtures';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import request from 'supertest';
import { createHonoApp } from '../app';
import { createJwtAuth } from '../middleware/auth';
import { readPageAccessViewOutcome, registerPageAccessRoutes } from './page-access';

type Body = Record<string, unknown> & { error?: { code: string; message?: string; details?: Record<string, unknown>; operationId?: string; retryAt?: string } };
type Call = { status: number; body: Body };
type Actor = { _id: Types.ObjectId; token: string };

const NOT_FOUND = { error: { code: 'PAGE_NOT_FOUND', message: 'Page not found' } };
const NOT_GRANTED = { error: { code: 'PAGE_NOT_GRANTED', message: 'Page is not granted for the user' } };

let seq = 0;
const nextKey = () => `page-access-${Date.now()}-${seq++}`;
const PREFIX = '/pa-';
const operations = () => collectionOf('authorizationoperations');
const manifests = () => collectionOf('pageaccesssnapshotmanifests');
const pages = () => collectionOf('pages');

const durableCounts = async () => ({
  operations: await operations().countDocuments({}),
  manifests: await manifests().countDocuments({}),
  markers: await pages().countDocuments({ accessPolicyTransition: { $ne: null } }),
});

const pointerOf = async (pageId: Types.ObjectId): Promise<string | null> => {
  const row = await pages().findOne({ _id: pageId });
  return row?.effectiveAccessPolicyId ? String(row.effectiveAccessPolicyId) : null;
};

const headOf = async (policyId: Types.ObjectId | string): Promise<PolicySnapshotHead> => {
  const head = await readCurrentPolicy(crowi, typeof policyId === 'string' ? new Types.ObjectId(policyId) : policyId);
  if (!head) throw new Error('policy missing');
  return head;
};

const suspend = async (userId: Types.ObjectId) => {
  await collectionOf('users').updateOne({ _id: userId }, { $set: { status: 3 } });
};

const sourceOf = (head: PolicySnapshotHead) => ({ policyId: hexOf(head._id), headRevision: head.headRevision as string });

/** The confirmation fields a `link-claims-retired` refusal asks for. */
const confirmLinkClaims = (refusal: Call) => ({
  confirmDestructive: true,
  confirmationReason: 'link-claims-retired',
  confirmationDigest: refusal.body.error?.details?.digest as string,
});

async function makeActor(tag: string): Promise<Actor> {
  const n = seq++;
  const created = await createTestUser({
    name: `PA ${tag} ${n}`,
    username: `pa${tag}${n}${Date.now().toString(36)}`,
    email: `pa-${tag}-${n}-${Date.now()}@example.com`,
  });
  return { _id: created.user._id as Types.ObjectId, token: created.accessToken };
}

/** A user's name and username as the policy read names them. */
async function userNameOf(id: Types.ObjectId): Promise<{ name: string; username: string }> {
  const user = (await collectionOf('users').findOne({ _id: id })) as { name: string; username: string };
  return { name: user.name, username: user.username };
}

/** Make a Page an anchor of its own policy directly, as a fixture (no operation, no marker). */
async function anchorFixture(path: string, bindings: ReturnType<typeof binding>[], under: PolicySnapshotHead | null = null) {
  const pageId = newId();
  const head = await publishPolicy(crowi, bindings, { kind: 'page', anchorPageId: pageId });
  await pageUnder(head, { _id: pageId, path });
  return { pageId, head, under };
}

describe('Routes /api/pages/{pageId}/access (Hono)', () => {
  let hono: ReturnType<typeof createHonoApp>;
  let ports: RecordingPorts;
  let root: PolicySnapshotHead;

  const call = async (actor: Actor | string | null, method: string, path: string, options: { body?: unknown; key?: string | null } = {}): Promise<Call> => {
    const headers: Record<string, string> =
      actor === null ? { 'Content-Type': 'application/json' } : authHeaders(typeof actor === 'string' ? actor : actor.token);
    if (options.key !== null && options.key !== undefined) headers['idempotency-key'] = options.key;
    const res = await hono.request(path, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
    let body: Body = {};
    try {
      body = (await res.json()) as Body;
    } catch {
      body = {};
    }
    return { status: res.status, body };
  };
  const summary = (actor: Actor | string | null, pageId: Types.ObjectId | string) => call(actor, 'GET', `/pages/${String(pageId)}/access/summary`);
  const policy = (actor: Actor | string | null, pageId: Types.ObjectId | string) => call(actor, 'GET', `/pages/${String(pageId)}/access/policy`);
  const put = (actor: Actor | string | null, pageId: Types.ObjectId | string, body: unknown, key: string | null = nextKey()) =>
    call(actor, 'PUT', `/pages/${String(pageId)}/access/policy`, { body, key });
  const del = (actor: Actor | string | null, pageId: Types.ObjectId | string, body: unknown, key: string | null = nextKey()) =>
    call(actor, 'DELETE', `/pages/${String(pageId)}/access/policy`, { body, key });

  /** PUT an own policy onto an inherited Page from the source it inherits now. */
  const install = async (actor: Actor, pageId: Types.ObjectId, bindings: unknown[], extra: Record<string, unknown> = {}, key?: string) => {
    const state = await anchorOps.readPageAccessPolicyState(crowi, pageId);
    if (!state || state.kind !== 'inherited') throw new Error('not inherited');
    return put(actor, pageId, { expectedRevision: null, expectedInheritedSource: sourceOf(state.effective), bindings, ...extra }, key);
  };
  /** DELETE a Page's own policy onto the source it would land on now. */
  const remove = async (actor: Actor, pageId: Types.ObjectId, extra: Record<string, unknown> = {}, key?: string) => {
    const state = await anchorOps.readPageAccessPolicyState(crowi, pageId);
    if (!state || state.kind !== 'explicit' || !state.inherited) throw new Error('not explicit');
    return del(actor, pageId, { expectedRevision: state.own.headRevision, expectedInheritedSource: sourceOf(state.inherited.policy), ...extra }, key);
  };
  const ownRevision = async (pageId: Types.ObjectId) => {
    const state = await anchorOps.readPageAccessPolicyState(crowi, pageId);
    if (!state || state.kind !== 'explicit') throw new Error('not explicit');
    return state.own.headRevision as string;
  };

  beforeAll(() => {
    hono = createHonoApp();
    hono.use('/pages/*', createJwtAuth(crowi));
    registerPageAccessRoutes(hono, crowi);
  });

  beforeEach(async () => {
    ports = createRecordingPorts();
    jest.spyOn(operationsModule, 'createDefaultAuthorizationPorts').mockReturnValue(ports.ports);
    await enableArmsForTest('page-marker-producers');
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    root = (await readPolicyByScope(crowi, { kind: 'root' })) as PolicySnapshotHead;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
    await clearCollections(
      'authorizationoperations',
      'authorizationauditevents',
      'userauthorizationstates',
      'rolememberships',
      'pageaccesspolicies',
      'pageaccessgrants',
      'pageaccesssnapshotmanifests',
    );
    await collectionOf('pagehistoryevents' as never).deleteMany({});
    await collectionOf('pointeroperationgates' as never).deleteMany({});
    await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
    await pages().deleteMany({ path: /^\/pa-/ });
    await ensureAccessPolicyBootstrap(crowi);
  });

  describe('R-2〜R-4 の JWT/scope、model 認可、hidden/forbidden/pending、DB 例外', () => {
    it('answers 401 without a JWT and 403 WEB_APPROVAL_REQUIRED to every token on the writes, before the scope and the body are looked at', async () => {
      const alice = await makeActor('scope');
      const page = await pageUnder(root, { path: `${PREFIX}scope` });
      for (const res of [await summary(null, page), await policy(null, page), await put(null, page, {}), await del(null, page, {})]) {
        expect(res.status).toBe(401);
      }
      const tokenOf = (scopes: string[]) =>
        createJwtUtil(crowi).signOauthAccessToken({
          apiCredentialVersion: 1,
          user: { _id: alice._id } as never,
          scopes: scopes as never,
          clientId: 'crowi-cli',
        });
      const readOnly = tokenOf(['pages:read']);
      expect((await summary(readOnly, page)).status).toBe(200);
      expect((await policy(readOnly, page)).status).toBe(200);
      const before = await durableCounts();
      const writes = {
        expectedRevision: null,
        expectedInheritedSource: sourceOf(root),
        bindings: [binding('user', alice._id, 'manage')],
      };
      for (const scopes of [['pages:read'], ['pages:write'], ['write'], ['read', 'write'], ['page-access:propose', 'pages:read']]) {
        const token = tokenOf(scopes);
        const putRes = await put(token, page, writes);
        const delRes = await del(token, page, { expectedRevision: hexOf(newId()), expectedInheritedSource: sourceOf(root) });
        const malformed = await put(token, page, { nonsense: true });
        for (const res of [putRes, delRes, malformed]) expect([res.status, res.body.error?.code]).toEqual([403, 'WEB_APPROVAL_REQUIRED']);
      }
      expect(await durableCounts()).toEqual(before);
    });

    it('keeps the Web session write working for a Page manager who is not an admin', async () => {
      const alice = await makeActor('web-write');
      const page = await pageUnder(root, { path: `${PREFIX}web-write` });
      const res = await install(alice, page, [binding('user', alice._id, 'manage')]);
      expect([res.status, res.body.outcome]).toEqual([200, 'applied']);
    });

    it('refuses an Idempotency-Key in the permission-change plan namespace on PUT and DELETE, creating no operation', async () => {
      const alice = await makeActor('plan-key');
      const page = await pageUnder(root, { path: `${PREFIX}plan-key` });
      const writes = { expectedRevision: null, expectedInheritedSource: sourceOf(root), bindings: [binding('user', alice._id, 'manage')] };
      const before = await durableCounts();
      for (const res of [
        await put(alice, page, writes, 'accessplan_0123456789abcdef01234567'),
        await put(alice, page, writes, 'accessplan_'),
        await del(alice, page, { expectedRevision: hexOf(newId()), expectedInheritedSource: sourceOf(root) }, 'accessplan_x'),
      ]) {
        expect([res.status, res.body.error?.code]).toEqual([400, 'VALIDATION_ERROR']);
        expect(JSON.stringify(res.body)).toContain('idempotency-key');
      }
      expect(await durableCounts()).toEqual(before);
      // A key of the same length that does not start with the namespace works as before.
      const ok = await put(alice, page, writes, 'accessplanX0123456789abcdef01234567');
      expect([ok.status, ok.body.outcome]).toEqual([200, 'applied']);
    });

    it('answers a model summary with the level, the inherited source and nothing that names a principal', async () => {
      const alice = await makeActor('model');
      const page = await pageUnder(root, { path: `${PREFIX}model` });
      const res = await summary(alice, page);
      expect(res).toEqual({
        status: 200,
        body: {
          authorityMode: 'model',
          accountLevel: 'manage',
          effectiveLevel: 'manage',
          operations: { readContent: true, addComment: true, editContent: true, revertRevision: true, writeAttachments: true, changePolicy: true },
          canManage: true,
          policyState: 'inherited',
          inheritedFrom: { kind: 'root', path: null },
          linkClaimantEnabled: false,
          ownPolicyAllowed: true,
        },
      });
    });

    it('hides a Page the actor cannot read or that is in transition, and shows the policy to a reader who cannot manage', async () => {
      const alice = await makeActor('hidden');
      const bob = await makeActor('hidden');
      const carol = await makeActor('hidden');
      const restricted = await publishPolicy(crowi, [binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);
      const page = await pageUnder(restricted, { path: `${PREFIX}hidden` });
      expect(await summary(carol, page)).toEqual({ status: 404, body: NOT_FOUND });
      expect(await policy(carol, page)).toEqual({ status: 404, body: NOT_FOUND });
      expect((await summary(bob, page)).body).toMatchObject({ effectiveLevel: 'read', canManage: false });
      expect((await policy(bob, page)).status).toBe(200);
      await pages().updateOne(
        { _id: page },
        { $set: { accessPolicyTransition: { operationId: newId(), kind: 'visibility', fence: 'x', sourceDigestInputs: { sourceGeneration: 0 } } } },
      );
      expect(await summary(alice, page)).toEqual({ status: 404, body: NOT_FOUND });
      expect(await policy(alice, page)).toEqual({ status: 404, body: NOT_FOUND });
    });

    it('reports a hidden Page as a value, a readable one with whether the actor manages it, and leaves the routes answering the same', async () => {
      const alice = await makeActor('outcome');
      const bob = await makeActor('outcome');
      const carol = await makeActor('outcome');
      const restricted = await publishPolicy(crowi, [binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);
      const page = await pageUnder(restricted, { path: `${PREFIX}outcome` });
      expect(await readPageAccessViewOutcome(crowi, page, carol._id)).toBe('hidden');
      expect(await readPageAccessViewOutcome(crowi, newId(), alice._id)).toBe('hidden');
      expect(await readPageAccessViewOutcome(crowi, page, bob._id)).toMatchObject({ kind: 'allowed', canManage: false });
      expect(await readPageAccessViewOutcome(crowi, page, alice._id)).toMatchObject({ kind: 'allowed', canManage: true });
      await pages().updateOne(
        { _id: page },
        { $set: { accessPolicyTransition: { operationId: newId(), kind: 'visibility', fence: 'x', sourceDigestInputs: { sourceGeneration: 0 } } } },
      );
      expect(await readPageAccessViewOutcome(crowi, page, alice._id)).toBe('hidden');
      expect(await summary(carol, page)).toEqual({ status: 404, body: NOT_FOUND });
    });

    it('turns a database failure into a redacted 500, never a 404', async () => {
      const alice = await makeActor('db');
      const page = await pageUnder(root, { path: `${PREFIX}db` });
      jest.spyOn(anchorOps, 'readPageAccessPolicyState').mockRejectedValue(newDriverFailure());
      for (const res of [await summary(alice, page), await policy(alice, page)]) {
        expect(res).toEqual({ status: 500, body: { error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } } });
      }
    });
  });

  describe('R-4: legacy の public reader と admin でも policy GET/PUT/DELETE は POLICY_MODEL_REQUIRED、principal 読取/command 呼出しなし。model でのみ到達', () => {
    it('refuses every policy route under legacy authority before reading a principal or calling the command', async () => {
      setRequestAuthorityForTests(crowi, null);
      const reader = await makeActor('legacy');
      const admin = await createTestUser({
        name: 'PA Legacy Admin',
        username: `paLegacyAdmin${seq++}`,
        email: `pa-legacy-admin-${seq++}@example.com`,
        admin: true,
      });
      const page = await pageUnder(root, { path: `${PREFIX}legacy`, grant: 1 });
      const command = jest.spyOn(anchorOps, 'writePageAccessPolicyCommand');
      const everyone = jest.spyOn(roleModel, 'readEveryoneRole');
      for (const token of [reader.token, admin.accessToken]) {
        expect((await policy(token, page)).body.error?.code).toBe('POLICY_MODEL_REQUIRED');
        const putRes = await put(token, page, {
          expectedRevision: null,
          expectedInheritedSource: sourceOf(root),
          bindings: [binding('user', reader._id, 'manage')],
        });
        expect([putRes.status, putRes.body.error?.code]).toEqual([409, 'POLICY_MODEL_REQUIRED']);
        const delRes = await del(token, page, { expectedRevision: hexOf(newId()), expectedInheritedSource: sourceOf(root) });
        expect([delRes.status, delRes.body.error?.code]).toEqual([409, 'POLICY_MODEL_REQUIRED']);
        // The summary stays readable and says only that the legacy visibility applies.
        expect(await summary(token, page)).toEqual({
          status: 200,
          body: {
            authorityMode: 'legacy',
            accountLevel: null,
            operations: null,
            effectiveLevel: null,
            canManage: false,
            policyState: null,
            inheritedFrom: null,
            linkClaimantEnabled: null,
          },
        });
      }
      expect(command).not.toHaveBeenCalled();
      expect(everyone).not.toHaveBeenCalled();
      expect(await operations().countDocuments({})).toBe(0);

      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      expect((await policy(reader, page)).status).toBe(200);
    });
  });

  describe('I-4/I-5/E-1: PUT/DELETE の不存在・redirect・hidden・marker pending・不正 policy は status/body が同一 404、READ 可/MANAGE 不可は 403。拒否前後の operation/snapshot/marker 増分ゼロ、権限取得後の同じ key は新規成功', () => {
    it('answers every hidden case with the same 404 and a read-only actor with 403, writing nothing, and treats a later request under the same key as new', async () => {
      const alice = await makeActor('i4');
      const bob = await makeActor('i4');
      const carol = await makeActor('i4');
      const restricted = await publishPolicy(crowi, [binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);
      const page = await pageUnder(restricted, { path: `${PREFIX}i4` });
      const stub = await pageUnder(restricted, { path: `${PREFIX}i4-stub`, redirectTo: `${PREFIX}i4` });
      const marked = await pageUnder(restricted, {
        path: `${PREFIX}i4-marked`,
        accessPolicyTransition: { operationId: newId(), kind: 'visibility', fence: 'x', sourceDigestInputs: { sourceGeneration: 0 } },
      });
      const dangling = await pageUnder(null, { path: `${PREFIX}i4-dangling`, effectiveAccessPolicyId: newId(), accessGeneration: 1 });
      const body = { expectedRevision: null, expectedInheritedSource: sourceOf(restricted), bindings: [binding('user', alice._id, 'manage')] };
      const delBody = { expectedRevision: hexOf(newId()), expectedInheritedSource: sourceOf(root) };
      const before = await durableCounts();

      for (const [actor, target] of [
        [alice, newId()],
        [alice, stub],
        [carol, page],
        [alice, marked],
        [alice, dangling],
      ] as const) {
        expect(await put(actor, target, body)).toEqual({ status: 404, body: NOT_FOUND });
        expect(await del(actor, target, delBody)).toEqual({ status: 404, body: NOT_FOUND });
      }
      const key = nextKey();
      expect(await put(bob, page, body, key)).toEqual({ status: 403, body: NOT_GRANTED });
      expect(await del(bob, page, delBody)).toEqual({ status: 403, body: NOT_GRANTED });
      expect(await durableCounts()).toEqual(before);

      // Bob gains MANAGE: the same key is a new request, authorized now.
      const managed = await publishPolicy(crowi, [binding('user', bob._id, 'manage')]);
      await pages().updateOne({ _id: page }, { $set: { effectiveAccessPolicyId: managed._id, accessGeneration: 2 } });
      const again = await put(bob, page, { ...body, expectedInheritedSource: sourceOf(managed), bindings: [binding('user', bob._id, 'manage')] }, key);
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ outcome: 'applied', action: 'put' });
    });
  });

  describe('E-1: spy で返した pending/busy（他 operation の ID を含む）/idempotency-conflict/policy-snapshot-conflict/internal-error が admin と同じ wire の 202/409/500 になり、busy の operationId 以外の ID を付けない', () => {
    it('maps each command outcome to the admin wire', async () => {
      const alice = await makeActor('e1');
      const page = await pageUnder(root, { path: `${PREFIX}e1` });
      const command = jest.spyOn(anchorOps, 'writePageAccessPolicyCommand');
      const body = { expectedRevision: hexOf(newId()), bindings: [binding('user', alice._id, 'manage')] };
      const opId = hexOf(newId());
      const other = hexOf(newId());

      command.mockResolvedValueOnce({ outcome: 'pending', operationId: opId });
      expect(await put(alice, page, body)).toEqual({
        status: 202,
        body: { operationId: opId, outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' },
      });

      command.mockResolvedValueOnce({ outcome: 'busy', operationId: other, retryAt: '2030-01-01T00:00:00.000Z' });
      const busy = await put(alice, page, body);
      expect(busy).toEqual({
        status: 409,
        body: { error: { code: 'AUTHORIZATION_OPERATION_IN_PROGRESS', message: expect.any(String), operationId: other, retryAt: '2030-01-01T00:00:00.000Z' } },
      });
      command.mockResolvedValueOnce({ outcome: 'busy', operationId: other });
      expect((await put(alice, page, body)).body).toEqual({
        error: { code: 'AUTHORIZATION_OPERATION_IN_PROGRESS', message: expect.any(String), operationId: other },
      });
      command.mockResolvedValueOnce({ outcome: 'busy' });
      expect((await put(alice, page, body)).body).toEqual({ error: { code: 'AUTHORIZATION_OPERATION_IN_PROGRESS', message: expect.any(String) } });

      command.mockResolvedValueOnce({ outcome: 'idempotency-conflict' });
      expect(await put(alice, page, body)).toEqual({ status: 409, body: { error: { code: 'IDEMPOTENCY_KEY_CONFLICT', message: expect.any(String) } } });

      command.mockResolvedValueOnce({ outcome: 'failed', code: 'policy-snapshot-conflict', replay: false });
      expect(await put(alice, page, body)).toEqual({ status: 409, body: { error: { code: 'POLICY_SNAPSHOT_CONFLICT', message: expect.any(String) } } });

      command.mockResolvedValueOnce({ outcome: 'failed', code: 'policy-model-required', replay: true });
      expect((await put(alice, page, body)).body.error?.code).toBe('POLICY_MODEL_REQUIRED');

      command.mockResolvedValueOnce({ outcome: 'internal-error' });
      expect(await del(alice, page, { expectedRevision: hexOf(newId()), expectedInheritedSource: sourceOf(root) })).toEqual({
        status: 500,
        body: { error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } },
      });

      command.mockRejectedValueOnce(newDriverFailure());
      const thrown = await put(alice, page, body);
      expect(thrown.status).toBe(500);
      expect(JSON.stringify(thrown.body)).not.toMatch(/MongoServerError|not authorized/);
    });
  });

  describe('R-2: 複数行の未知 principalType/未知 level/不正 ID が command に元の順序で到達し bindingErrors の index/code を返す。非文字列だけは構造エラー', () => {
    it('passes the bindings through in order and reports the command errors by index', async () => {
      const alice = await makeActor('r2');
      const page = await pageUnder(root, { path: `${PREFIX}r2` });
      const command = jest.spyOn(anchorOps, 'writePageAccessPolicyCommand');
      const bindings = [
        binding('user', alice._id, 'manage'),
        { principalType: 'group', principalId: hexOf(alice._id), level: 'read' },
        { principalType: 'user', principalId: hexOf(alice._id), level: 'owner' },
        { principalType: 'role', principalId: 'not-an-id', level: 'read' },
      ];
      const res = await install(alice, page, bindings);
      expect(res.status).toBe(400);
      expect(res.body.error?.code).toBe('VALIDATION_ERROR');
      const errors = res.body.error?.details?.bindingErrors as { index: number; code: string }[];
      expect(errors.map((e) => e.index)).toEqual([1, 2, 3]);
      expect(errors.every((e) => typeof e.code === 'string' && e.code.length > 0)).toBe(true);
      expect((command.mock.calls[0][1].action as { bindings: unknown[] }).bindings).toEqual(bindings);

      command.mockClear();
      const structural = await put(alice, page, {
        expectedRevision: null,
        expectedInheritedSource: sourceOf(root),
        bindings: [{ principalType: 'user', principalId: 1, level: 'read' }],
      });
      expect([structural.status, structural.body.error?.code]).toEqual([400, 'VALIDATION_ERROR']);
      expect(command).not.toHaveBeenCalled();
    });
  });

  describe('R-2 の重複/空/257 件/inactive/none 不正と I-5 の limit-exceeded（index 256）の変換', () => {
    it('reports every semantic refusal as a binding error, writing nothing', async () => {
      const alice = await makeActor('r2b');
      const suspended = await makeUser(crowi, { status: 3 });
      const inactiveRole = await makeRole(crowi, 'pa-inactive');
      await collectionOf('roles').updateOne({ _id: inactiveRole }, { $set: { status: 'inactive' } });
      const everyone = (await roleModel.readEveryoneRole(crowi)) as { _id: Types.ObjectId };
      const page = await pageUnder(root, { path: `${PREFIX}r2b` });
      const manage = binding('user', alice._id, 'manage');
      const before = await durableCounts();
      const cases: { bindings: unknown[]; index: number }[] = [
        { bindings: [manage, manage], index: 1 },
        { bindings: [manage, { principalType: 'user', principalId: '', level: 'read' }], index: 1 },
        { bindings: [manage, binding('user', suspended._id, 'read')], index: 1 },
        { bindings: [manage, binding('role', inactiveRole, 'read')], index: 1 },
        { bindings: [manage, binding('role', everyone._id, 'none')], index: 1 },
      ];
      for (const entry of cases) {
        const res = await install(alice, page, entry.bindings);
        expect([res.status, res.body.error?.code]).toEqual([400, 'VALIDATION_ERROR']);
        expect((res.body.error?.details?.bindingErrors as { index: number }[]).map((e) => e.index)).toContain(entry.index);
      }
      const empty = await install(alice, page, []);
      expect([empty.status, empty.body.error?.code]).toEqual([400, 'VALIDATION_ERROR']);

      const many = Array.from({ length: 257 }, () => binding('user', newId(), 'read'));
      const tooMany = await install(alice, page, many);
      expect(tooMany.status).toBe(400);
      expect(tooMany.body.error?.details?.bindingErrors).toEqual([{ index: 256, code: 'limit-exceeded' }]);
      expect(await durableCounts()).toEqual(before);
    });
  });

  describe('R-2/U-3 の linkClaimant * の変更/除去と不正 principalId', () => {
    it('enables, changes and removes the link holder row, and refuses a link holder that is not *', async () => {
      const alice = await makeActor('lc');
      const page = await pageUnder(root, { path: `${PREFIX}lc` });
      const manage = binding('user', alice._id, 'manage');
      expect((await install(alice, page, [manage, binding('linkClaimant', '*', 'read')])).status).toBe(200);
      expect((await summary(alice, page)).body).toMatchObject({ policyState: 'explicit', linkClaimantEnabled: true });
      expect((await put(alice, page, { expectedRevision: await ownRevision(page), bindings: [manage, binding('linkClaimant', '*', 'edit')] })).status).toBe(
        200,
      );
      expect(((await policy(alice, page)).body.bindings as unknown[]).map((b) => b)).toContainEqual({
        principalType: 'linkClaimant',
        principalId: '*',
        level: 'edit',
      });
      expect((await put(alice, page, { expectedRevision: await ownRevision(page), bindings: [manage] })).status).toBe(200);
      expect((await summary(alice, page)).body).toMatchObject({ linkClaimantEnabled: false });

      const invalid = await put(alice, page, {
        expectedRevision: await ownRevision(page),
        bindings: [manage, { principalType: 'linkClaimant', principalId: hexOf(alice._id), level: 'read' }],
      });
      expect(invalid.status).toBe(400);
      expect((invalid.body.error?.details?.bindingErrors as { index: number }[])[0].index).toBe(1);
    });
  });

  describe('R-5/I-4: install/reinstall/replace に linkClaimant:manage を送ると 400 の bindingErrors、確認付きでも拒否。operation/snapshot/marker 増分ゼロ、head/pointer/子孫不変', () => {
    it('refuses a manage link holder on install, reinstall and replace, even confirmed, and changes nothing', async () => {
      const alice = await makeActor('r5');
      const page = await pageUnder(root, { path: `${PREFIX}r5` });
      const child = await pageUnder(root, { path: `${PREFIX}r5/child` });
      const bad = [binding('user', alice._id, 'manage'), binding('linkClaimant', '*', 'manage')];
      const confirmed = { confirmDestructive: true, confirmationDigest: 'a'.repeat(64), confirmationReason: 'no-actionable-manager' };
      const expectRefused = async (res: Call) => {
        expect(res.status).toBe(400);
        expect(res.body.error?.details?.bindingErrors).toEqual([{ index: 1, code: 'link-claimant-manage-not-allowed' }]);
      };

      let before = await durableCounts();
      await expectRefused(await install(alice, page, bad));
      await expectRefused(await install(alice, page, bad, confirmed));
      expect(await durableCounts()).toEqual(before);
      expect(await pointerOf(page)).toBe(hexOf(root._id));
      expect(await pointerOf(child)).toBe(hexOf(root._id));

      const installed = await install(alice, page, [binding('user', alice._id, 'manage')]);
      const own = await headOf(installed.body.policyId as string);
      before = await durableCounts();
      await expectRefused(await put(alice, page, { expectedRevision: own.headRevision, bindings: bad, ...confirmed }));
      expect(await durableCounts()).toEqual(before);
      expect((await headOf(own._id)).headRevision).toBe(own.headRevision);

      expect((await remove(alice, page)).status).toBe(200);
      before = await durableCounts();
      await expectRefused(await install(alice, page, bad, confirmed));
      expect(await durableCounts()).toEqual(before);
      expect(await pointerOf(child)).toBe(hexOf(root._id));
    });
  });

  describe('R-5/I-4: page/root 由来の linkClaimant:edit だけを持つ actor は policy GET が読者向け、PUT install/replace/DELETE が 403、operation/snapshot/marker 増分ゼロで子孫不変。別の Role/user MANAGE を持つ actor は通常の管理可能', () => {
    it('refuses a link holder from a page policy and from the root, while another manager of the same Page proceeds', async () => {
      const alice = await makeActor('lcedit');
      const carol = await makeActor('lcedit');
      const anchor = await anchorFixture(`${PREFIX}lcedit`, [binding('user', alice._id, 'manage'), binding('linkClaimant', '*', 'edit')]);
      const child = await pageUnder(anchor.head, { path: `${PREFIX}lcedit/child` });
      await claimPageFor(crowi, carol._id, anchor.pageId);
      await claimPageFor(crowi, carol._id, child);
      expect((await summary(carol, anchor.pageId)).body).toMatchObject({ effectiveLevel: 'edit', canManage: false });

      const before = await durableCounts();
      const read = (await policy(carol, anchor.pageId)).body;
      expect(read).toMatchObject({ view: 'reader', policyState: 'explicit' });
      expect(read).not.toHaveProperty('expectedRevision');
      expect(read).not.toHaveProperty('inheritedPolicy');
      expect(await put(carol, anchor.pageId, { expectedRevision: anchor.head.headRevision, bindings: [binding('user', carol._id, 'manage')] })).toEqual({
        status: 403,
        body: NOT_GRANTED,
      });
      expect(await del(carol, anchor.pageId, { expectedRevision: anchor.head.headRevision, expectedInheritedSource: sourceOf(root) })).toEqual({
        status: 403,
        body: NOT_GRANTED,
      });
      expect(
        await put(carol, child, { expectedRevision: null, expectedInheritedSource: sourceOf(anchor.head), bindings: [binding('user', carol._id, 'manage')] }),
      ).toEqual({
        status: 403,
        body: NOT_GRANTED,
      });
      expect(await durableCounts()).toEqual(before);
      expect(await pointerOf(child)).toBe(hexOf(anchor.head._id));

      // A manager through a user binding manages the same Page normally, after confirming the link holder loses it.
      const closing = { expectedRevision: anchor.head.headRevision, bindings: [binding('user', alice._id, 'manage')] };
      const warned = await put(alice, anchor.pageId, closing);
      expect(warned.status).toBe(409);
      expect((await put(alice, anchor.pageId, { ...closing, ...confirmLinkClaims(warned) })).status).toBe(200);

      // The root's link holder grants no more than the page one.
      await clearCollections('pageaccesspolicies', 'pageaccessgrants', 'pageaccesssnapshotmanifests');
      const dave = await makeActor('lcedit');
      const managerRole = await makeRole(crowi, 'pa-root-managers');
      await joinRole(crowi, managerRole, dave._id);
      const rootHead = await publishPolicy(crowi, [binding('role', managerRole, 'manage'), binding('linkClaimant', '*', 'edit')], { kind: 'root' });
      const underRoot = await pageUnder(rootHead, { path: `${PREFIX}lcroot` });
      await claimPageFor(crowi, carol._id, underRoot);
      const rootBefore = await durableCounts();
      expect((await policy(carol, underRoot)).status).toBe(200);
      expect(
        await put(carol, underRoot, { expectedRevision: null, expectedInheritedSource: sourceOf(rootHead), bindings: [binding('user', carol._id, 'manage')] }),
      ).toEqual({
        status: 403,
        body: NOT_GRANTED,
      });
      expect(await durableCounts()).toEqual(rootBefore);
      // A Role manager installs there, after confirming the link holder loses it.
      const installation = { expectedRevision: null, expectedInheritedSource: sourceOf(rootHead), bindings: [binding('role', managerRole, 'manage')] };
      const asked = await put(dave, underRoot, installation);
      expect(asked.status).toBe(409);
      expect((await put(dave, underRoot, { ...installation, ...confirmLinkClaims(asked) })).status).toBe(200);
    });
  });

  describe('link claim confirmation (AC-03)', () => {
    const sharingOf = (actor: Actor) => [binding('user', actor._id, 'manage'), binding('linkClaimant', '*', 'read')];
    const closedOf = (actor: Actor) => [binding('user', actor._id, 'manage')];
    const claimOf = async (userId: Types.ObjectId, pageId: Types.ObjectId) =>
      (await readUserAuthorizationState(crowi, userId)).claims.some((claim) => claim.pageId.equals(pageId));
    const holderOn = async (pageId: Types.ObjectId) => {
      const user = await makeUser(crowi);
      await claimPageFor(crowi, user._id, pageId);
      return user._id;
    };
    const warning = (res: Call) => res.body.error?.details;

    it('asks before an install, a replacement and a removal, changing nothing until the digest is sent back', async () => {
      const alice = await makeActor('lcw');
      const anchor = await anchorFixture(`${PREFIX}lcw`, sharingOf(alice));
      const child = await pageUnder(anchor.head, { path: `${PREFIX}lcw/child` });
      const holder = await holderOn(child);
      const before = await durableCounts();

      const installed = await install(alice, child, closedOf(alice));
      expect([installed.status, installed.body.error?.code]).toEqual([409, 'DESTRUCTIVE_CONFIRMATION_REQUIRED']);
      expect(warning(installed)).toEqual({
        reason: 'link-claims-retired',
        digest: expect.stringMatching(/^[0-9a-f]{64}$/),
        linkClaimantCount: 1,
        linkShareRevoked: false,
      });
      expect(await durableCounts()).toEqual(before);
      expect(await pointerOf(child)).toBe(hexOf(anchor.head._id));
      expect(await claimOf(holder, child)).toBe(true);

      const source = sourceOf(anchor.head);
      const action = { expectedRevision: null, expectedInheritedSource: source, bindings: closedOf(alice) };
      const key = nextKey();
      const confirmed = { ...action, ...confirmLinkClaims(installed) };
      expect((await put(alice, child, confirmed, key)).status).toBe(200);
      expect(await claimOf(holder, child)).toBe(false);
      // A resend of the accepted request is answered from its operation.
      expect((await put(alice, child, confirmed, key)).status).toBe(200);

      // A replacement that keeps no link share asks about the claims the Page itself holds.
      const shared = await anchorFixture(`${PREFIX}lcw-replace`, sharingOf(alice));
      const replaceHolder = await holderOn(shared.pageId);
      const replacement = { expectedRevision: shared.head.headRevision, bindings: closedOf(alice) };
      const replaced = await put(alice, shared.pageId, replacement);
      expect([replaced.status, warning(replaced)?.linkClaimantCount]).toEqual([409, 1]);
      expect((await readCurrentPolicy(crowi, shared.head._id))?.headRevision).toBe(shared.head.headRevision);
      expect((await put(alice, shared.pageId, { ...replacement, ...confirmLinkClaims(replaced) })).status).toBe(200);
      expect(await claimOf(replaceHolder, shared.pageId)).toBe(false);

      // Removing the Page's own policy lands on a source without the link holder.
      const own = await anchorFixture(`${PREFIX}lcw-remove`, sharingOf(alice));
      const removeHolder = await holderOn(own.pageId);
      const removed = await remove(alice, own.pageId);
      expect([removed.status, warning(removed)?.linkClaimantCount]).toEqual([409, 1]);
      expect((await remove(alice, own.pageId, confirmLinkClaims(removed))).status).toBe(200);
      expect(await claimOf(removeHolder, own.pageId)).toBe(false);
    });

    it('binds a digest to the body it was given for, and validates its form', async () => {
      const alice = await makeActor('lcd');
      const shared = await anchorFixture(`${PREFIX}lcd`, sharingOf(alice));
      const holder = await holderOn(shared.pageId);
      const body = { expectedRevision: shared.head.headRevision, bindings: closedOf(alice) };
      const asked = await put(alice, shared.pageId, body);
      const other = await put(alice, shared.pageId, {
        expectedRevision: shared.head.headRevision,
        bindings: [binding('user', alice._id, 'manage'), binding('user', newId(), 'read')],
        ...confirmLinkClaims(asked),
      });
      // An unknown user in the other body is refused on its own; a valid other body is asked again.
      expect(other.status).not.toBe(200);
      const bob = await makeUser(crowi);
      const second = await put(alice, shared.pageId, {
        expectedRevision: shared.head.headRevision,
        bindings: [binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')],
        ...confirmLinkClaims(asked),
      });
      expect([second.status, warning(second)?.reason]).toEqual([409, 'link-claims-retired']);
      expect(warning(second)?.digest).not.toBe(warning(asked)?.digest);
      expect(await claimOf(holder, shared.pageId)).toBe(true);

      for (const extra of [
        { linkClaimConfirmationDigest: 'zz' },
        { confirmDestructive: true, confirmationReason: 'link-claims-retired', confirmationDigest: 'A'.repeat(64) },
      ]) {
        expect((await put(alice, shared.pageId, { ...body, ...extra })).status).toBe(400);
      }
      expect((await readCurrentPolicy(crowi, shared.head._id))?.headRevision).toBe(shared.head.headRevision);
    });

    it('tells nothing to a caller who cannot manage the Page or writes with a token', async () => {
      const alice = await makeActor('lcn');
      const carol = await makeActor('lcn');
      const shared = await anchorFixture(`${PREFIX}lcn`, sharingOf(alice));
      await claimPageFor(crowi, carol._id, shared.pageId);
      const body = { expectedRevision: shared.head.headRevision, bindings: closedOf(carol) };
      const refused = await put(carol, shared.pageId, body);
      expect([refused.status, refused.body]).toEqual([403, NOT_GRANTED]);
      const token = createJwtUtil(crowi).signOauthAccessToken({
        apiCredentialVersion: 1,
        user: { _id: alice._id } as never,
        scopes: ['write', 'read'] as never,
        clientId: 'crowi-cli',
      });
      expect((await put(token, shared.pageId, body)).body.error?.code).toBe('WEB_APPROVAL_REQUIRED');
    });
  });

  describe('I-2 の null / stale / retained policy の再設置、再送・pending・superseded、handler に直接 DB writer がない', () => {
    it('installs, refuses a stale source, reinstalls the retained policy and replays a resend', async () => {
      const alice = await makeActor('i2');
      const page = await pageUnder(root, { path: `${PREFIX}i2` });
      const bindings = [binding('user', alice._id, 'manage')];
      const stale = await put(alice, page, {
        expectedRevision: null,
        expectedInheritedSource: { policyId: hexOf(root._id), headRevision: hexOf(newId()) },
        bindings,
      });
      expect(stale).toEqual({ status: 409, body: { error: { code: 'POLICY_REVISION_STALE', message: expect.any(String) } } });

      const key = nextKey();
      const first = await install(alice, page, bindings, {}, key);
      expect(first).toEqual({
        status: 200,
        body: { operationId: expect.any(String), outcome: 'applied', action: 'put', policyId: expect.any(String), policyRevision: expect.any(String) },
      });
      expect(await put(alice, page, { expectedRevision: null, expectedInheritedSource: sourceOf(root), bindings }, key)).toEqual(first);

      const removed = await remove(alice, page);
      expect(removed.body).toMatchObject({ outcome: 'applied', action: 'delete', policyId: hexOf(root._id), policyRevision: root.headRevision });
      const reinstalled = await install(alice, page, bindings);
      expect(reinstalled.body).toMatchObject({ outcome: 'applied', policyId: first.body.policyId });
    });

    it('answers 202 while the invalidation is not accepted, then resolves the same key, superseded when a later edit replaced it', async () => {
      const alice = await makeActor('i2p');
      const page = await pageUnder(root, { path: `${PREFIX}i2p` });
      const installed = await install(alice, page, [binding('user', alice._id, 'manage')]);
      const revision = await ownRevision(page);
      ports.failInvalidations(1);
      const key = nextKey();
      const firstBody = { expectedRevision: revision, bindings: [binding('user', alice._id, 'manage'), binding('linkClaimant', '*', 'read')] };
      const pending = await put(alice, page, firstBody, key);
      expect(pending).toEqual({ status: 202, body: { operationId: expect.any(String), outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' } });
      const later = await put(alice, page, { expectedRevision: await ownRevision(page), bindings: [binding('user', alice._id, 'manage')] });
      expect(later.status).toBe(200);
      await expireLease(operations(), new Types.ObjectId(pending.body.operationId as string));
      const finished = await put(alice, page, firstBody, key);
      expect(finished).toEqual({
        status: 200,
        body: {
          operationId: pending.body.operationId,
          outcome: 'applied-then-superseded',
          action: 'put',
          policyId: installed.body.policyId,
          policyRevision: expect.any(String),
        },
      });
      expect(finished.body.policyRevision).not.toBe(later.body.policyRevision);
    });

    it('holds no database writer of its own', () => {
      const source = readFileSync(join(__dirname, 'page-access.ts'), 'utf8');
      expect(source).not.toMatch(/\.(updateOne|updateMany|insertOne|insertMany|deleteOne|deleteMany|findOneAndUpdate|bulkWrite|create)\(/);
      expect(source).not.toMatch(
        /runPolicyHeadStep|createSnapshot|beginAuthorizationOperation|setPageAccessTransition|runRootPolicyEdit|installAnchorCommand|removeAnchorCommand/,
      );
    });
  });

  describe('I-2/I-4: inherited DTO 取得後の祖先 head 更新と policyId 変更を別々に起こし null PUT が stale、head/pointer 不変。source 一致で成功、source だけ異なる同 key は idempotency-conflict', () => {
    it('refuses a source whose head or policy moved after the DTO was read, and conflicts a key reused with another source', async () => {
      const alice = await makeActor('src');
      const outer = await anchorFixture(`${PREFIX}src`, [binding('user', alice._id, 'manage')]);
      const page = await pageUnder(outer.head, { path: `${PREFIX}src/page` });
      const dto = (await policy(alice, page)).body;
      expect(dto).toMatchObject({ policyState: 'inherited', policyId: hexOf(outer.head._id), expectedRevision: null, inheritedPolicy: null });
      const bindings = [binding('user', alice._id, 'manage')];
      const fromDto = { policyId: dto.policyId as string, headRevision: dto.headRevision as string };

      // The ancestor head moves.
      expect(
        (await put(alice, outer.pageId, { expectedRevision: outer.head.headRevision, bindings: [...bindings, binding('linkClaimant', '*', 'read')] })).status,
      ).toBe(200);
      const before = await durableCounts();
      const staleHead = await put(alice, page, { expectedRevision: null, expectedInheritedSource: fromDto, bindings });
      expect([staleHead.status, staleHead.body.error?.code]).toEqual([409, 'POLICY_REVISION_STALE']);
      expect(await durableCounts()).toEqual(before);
      expect(await pointerOf(page)).toBe(hexOf(outer.head._id));

      // The Page moves to another policy.
      const fresh = (await policy(alice, page)).body;
      const other = await publishPolicy(crowi, bindings);
      await pages().updateOne({ _id: page }, { $set: { effectiveAccessPolicyId: other._id, accessGeneration: 5 } });
      const stalePolicy = await put(alice, page, {
        expectedRevision: null,
        expectedInheritedSource: { policyId: fresh.policyId, headRevision: fresh.headRevision },
        bindings,
      });
      expect([stalePolicy.status, stalePolicy.body.error?.code]).toEqual([409, 'POLICY_REVISION_STALE']);
      expect(await pointerOf(page)).toBe(hexOf(other._id));

      const key = nextKey();
      expect((await put(alice, page, { expectedRevision: null, expectedInheritedSource: sourceOf(other), bindings }, key)).status).toBe(200);
      const conflict = await put(
        alice,
        page,
        { expectedRevision: null, expectedInheritedSource: { policyId: hexOf(other._id), headRevision: hexOf(newId()) }, bindings },
        key,
      );
      expect([conflict.status, conflict.body.error?.code]).toEqual([409, 'IDEMPOTENCY_KEY_CONFLICT']);
    });
  });

  describe('I-2/I-4: DELETE の source 欠落は構造400。preview 後に current explicit head・継承先 head・継承先 policyId を個別変更すると stale、確認付きでも head/pointer 不変。一致で成功、同 key で source/digest/reason だけの変更は idempotency-conflict', () => {
    it('refuses a removal whose own head, source head or source policy moved, and conflicts a reused key', async () => {
      const alice = await makeActor('rm');
      const outer = await anchorFixture(`${PREFIX}rm`, [binding('user', alice._id, 'manage')]);
      const page = await pageUnder(outer.head, { path: `${PREFIX}rm/page` });
      expect((await install(alice, page, [binding('user', alice._id, 'manage')])).status).toBe(200);

      const missing = await del(alice, page, { expectedRevision: await ownRevision(page) });
      expect([missing.status, missing.body.error?.code]).toEqual([400, 'VALIDATION_ERROR']);

      const confirmed = { confirmDestructive: true, confirmationDigest: 'b'.repeat(64), confirmationReason: 'no-actionable-manager' };
      const preview = (await policy(alice, page)).body as { expectedRevision: string; inheritedPolicy: { policyId: string; headRevision: string } };
      const reviewed = {
        expectedRevision: preview.expectedRevision,
        expectedInheritedSource: { policyId: preview.inheritedPolicy.policyId, headRevision: preview.inheritedPolicy.headRevision },
      };

      // The Page's own head moves.
      expect(
        (
          await put(alice, page, {
            expectedRevision: preview.expectedRevision,
            bindings: [binding('user', alice._id, 'manage'), binding('linkClaimant', '*', 'read')],
          })
        ).status,
      ).toBe(200);
      const ownMoved = await del(alice, page, { ...reviewed, ...confirmed });
      expect(ownMoved.body.error?.code).toBe('POLICY_REVISION_STALE');

      // The source head moves.
      const preview2 = (await policy(alice, page)).body as typeof preview;
      expect(
        (
          await put(alice, outer.pageId, {
            expectedRevision: outer.head.headRevision,
            bindings: [binding('user', alice._id, 'manage'), binding('linkClaimant', '*', 'read')],
          })
        ).status,
      ).toBe(200);
      const sourceMoved = await del(alice, page, {
        expectedRevision: preview2.expectedRevision,
        expectedInheritedSource: { policyId: preview2.inheritedPolicy.policyId, headRevision: preview2.inheritedPolicy.headRevision },
      });
      expect(sourceMoved.body.error?.code).toBe('POLICY_REVISION_STALE');

      // The source policy is another one.
      const preview3 = (await policy(alice, page)).body as typeof preview;
      const before = await durableCounts();
      const otherPolicy = await del(alice, page, {
        expectedRevision: preview3.expectedRevision,
        expectedInheritedSource: { policyId: hexOf(root._id), headRevision: root.headRevision },
        ...confirmed,
      });
      expect(otherPolicy.body.error?.code).toBe('POLICY_REVISION_STALE');
      expect(await durableCounts()).toEqual(before);
      expect(await pointerOf(page)).not.toBe(hexOf(outer.head._id));

      const key = nextKey();
      const exact = {
        expectedRevision: preview3.expectedRevision,
        expectedInheritedSource: { policyId: preview3.inheritedPolicy.policyId, headRevision: preview3.inheritedPolicy.headRevision },
      };
      expect((await del(alice, page, exact, key)).body).toMatchObject({ outcome: 'applied', action: 'delete', policyId: preview3.inheritedPolicy.policyId });
      for (const changed of [
        { ...exact, expectedInheritedSource: { ...exact.expectedInheritedSource, headRevision: hexOf(newId()) } },
        { ...exact, ...confirmed },
        { ...exact, confirmationReason: 'predecessor-unreadable' },
      ]) {
        expect((await del(alice, page, changed, key)).body.error?.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
      }
    });
  });

  describe('C-1/C-2 の空 Role、user override、linkClaimant:edit だけでは manager 不在、boolean のみ/別 digest/別 reason 拒否', () => {
    it('asks to confirm when no actionable manager remains and accepts only the exact digest and reason', async () => {
      const alice = await makeActor('c1');
      const emptyRole = await makeRole(crowi, 'pa-empty');
      const overriddenRole = await makeRole(crowi, 'pa-overridden');
      await joinRole(crowi, overriddenRole, alice._id);
      const page = await pageUnder(root, { path: `${PREFIX}c1` });
      for (const bindings of [
        [binding('role', emptyRole, 'manage'), binding('user', alice._id, 'read')],
        [binding('role', overriddenRole, 'manage'), binding('user', alice._id, 'read')],
        [binding('linkClaimant', '*', 'edit'), binding('user', alice._id, 'read')],
      ]) {
        const refused = await install(alice, page, bindings);
        expect(refused.status).toBe(409);
        expect(refused.body.error).toMatchObject({
          code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED',
          details: { digest: expect.stringMatching(/^[0-9a-f]{64}$/), reason: 'no-actionable-manager' },
        });
        const { digest } = refused.body.error?.details as { digest: string };
        for (const wrong of [
          { confirmDestructive: true },
          { confirmDestructive: true, confirmationDigest: 'c'.repeat(64), confirmationReason: 'no-actionable-manager' },
          { confirmDestructive: true, confirmationDigest: digest, confirmationReason: 'predecessor-unreadable' },
        ]) {
          expect((await install(alice, page, bindings, wrong)).body.error?.code).toBe('DESTRUCTIVE_CONFIRMATION_REQUIRED');
        }
        expect(await pointerOf(page)).toBe(hexOf(root._id));
      }
    });
  });

  describe('caller-loses-manage: a PUT that leaves only someone else able to manage the Page is 409 with that reason, and goes through once confirmed', () => {
    it('asks a caller who would drop below MANAGE, and asks nothing of one who keeps it through a Role', async () => {
      const alice = await makeActor('clm');
      const bob = await makeActor('clm');
      const others = await makeRole(crowi, 'pa-clm-others');
      await joinRole(crowi, others, bob._id);
      const page = await pageUnder(root, { path: `${PREFIX}clm` });
      const bindings = [binding('role', others, 'manage'), binding('user', alice._id, 'read')];
      const refused = await install(alice, page, bindings);
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatchObject({
        code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED',
        details: { digest: expect.stringMatching(/^[0-9a-f]{64}$/), reason: 'caller-loses-manage' },
      });
      expect(await pointerOf(page)).toBe(hexOf(root._id));
      const { digest } = refused.body.error?.details as { digest: string };
      const done = await install(alice, page, bindings, { confirmDestructive: true, confirmationDigest: digest, confirmationReason: 'caller-loses-manage' });
      expect(done.status).toBe(200);
      expect(done.body).toMatchObject({ outcome: 'applied', action: 'put' });

      const mine = await makeRole(crowi, 'pa-clm-mine');
      await joinRole(crowi, mine, alice._id);
      const kept = await pageUnder(root, { path: `${PREFIX}clm-kept` });
      expect((await install(alice, kept, [binding('role', mine, 'manage')])).status).toBe(200);
    });
  });

  describe('I-4/C-2: install/reinstall/replace の zero-manager 未確認 PUT が最初の marker 前に 409 と digest/reason、marker/head/pointer 不変、pending なし。同じ key の再送は code のみ。正しい確認と新 key で完了', () => {
    it('refuses before any marker on install, replace and reinstall, replays the code alone, and completes under a new key with the exact confirmation', async () => {
      const alice = await makeActor('c2');
      const bob = await makeActor('c2');
      const page = await pageUnder(root, { path: `${PREFIX}c2` });
      const zero = [binding('user', bob._id, 'read')];
      const confirmFlow = async (send: (extra: Record<string, unknown>, key: string) => Promise<Call>) => {
        const key = nextKey();
        const markers = await pages().countDocuments({ accessPolicyTransition: { $ne: null } });
        const refused = await send({}, key);
        expect(refused.status).toBe(409);
        expect(refused.body.error?.details).toEqual({ digest: expect.any(String), reason: 'no-actionable-manager' });
        expect(await pages().countDocuments({ accessPolicyTransition: { $ne: null } })).toBe(markers);
        expect(await operations().countDocuments({ state: 'pending' })).toBe(0);
        expect(await send({}, key)).toEqual({ status: 409, body: { error: { code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED', message: expect.any(String) } } });
        const { digest, reason } = refused.body.error?.details as { digest: string; reason: string };
        return send({ confirmDestructive: true, confirmationDigest: digest, confirmationReason: reason }, nextKey());
      };

      // replace
      const installed = await install(alice, page, [binding('user', alice._id, 'manage')]);
      const revision = await ownRevision(page);
      const replaced = await confirmFlow((extra, key) => put(alice, page, { expectedRevision: revision, bindings: zero, ...extra }, key));
      expect(replaced.body).toMatchObject({ outcome: 'applied', action: 'put', policyId: installed.body.policyId });

      // install on another Page
      const other = await pageUnder(root, { path: `${PREFIX}c2-other` });
      expect(await pointerOf(other)).toBe(hexOf(root._id));
      const freshInstall = await confirmFlow((extra, key) => install(alice, other, zero, extra, key));
      expect(freshInstall.status).toBe(200);

      // reinstall a retained policy
      const third = await pageUnder(root, { path: `${PREFIX}c2-third` });
      expect((await install(alice, third, [binding('user', alice._id, 'manage')])).status).toBe(200);
      expect((await remove(alice, third)).status).toBe(200);
      const reinstalled = await confirmFlow((extra, key) => install(alice, third, zero, extra, key));
      expect(reinstalled.status).toBe(200);
    });
  });

  describe('C-5/I-4: DELETE の継承先が空 Role/停止 user/user override で manager 不在なら marker 前の終端409と digest/no-actionable-manager、snapshot/marker 増分ゼロで head/pointer 不変、pending なし。boolean のみ/別 digest/別 reason は拒否、正しい確認と新 key は成功。root 継承先も同じ判定、manager ありは破壊的確認不要', () => {
    it('confirms a removal onto a source without an actionable manager against that source digest', async () => {
      const alice = await makeActor('c5');
      const emptyRole = await makeRole(crowi, 'pa-c5-empty');
      const suspended = await makeUser(crowi);
      const overriddenRole = await makeRole(crowi, 'pa-c5-override');
      const carol = await makeActor('c5');
      await joinRole(crowi, overriddenRole, carol._id);
      const sources = [
        [binding('role', emptyRole, 'manage'), binding('user', alice._id, 'read')],
        [binding('user', suspended._id, 'manage'), binding('user', alice._id, 'read')],
        [binding('role', overriddenRole, 'manage'), binding('user', carol._id, 'read'), binding('user', alice._id, 'read')],
      ];
      for (const [i, sourceBindings] of sources.entries()) {
        const outerId = newId();
        const outer = await publishPolicy(crowi, sourceBindings, { kind: 'page', anchorPageId: outerId });
        if (i === 1) await suspend(suspended._id);
        await pageUnder(outer, { _id: outerId, path: `${PREFIX}c5-${i}` });
        const inner = await anchorFixture(`${PREFIX}c5-${i}/inner`, [binding('user', alice._id, 'manage')]);
        const expectedDigest = canonicalizeBindings((await anchorResolver.readVerifiedBindings(crowi, outer)) as never).digest;
        const before = await durableCounts();
        const body = { expectedRevision: inner.head.headRevision, expectedInheritedSource: sourceOf(outer) };
        const key = nextKey();
        const refused = await del(alice, inner.pageId, body, key);
        expect(refused).toEqual({
          status: 409,
          body: {
            error: {
              code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED',
              message: expect.any(String),
              details: { digest: expectedDigest, reason: 'no-actionable-manager' },
            },
          },
        });
        expect((await durableCounts()).manifests).toBe(before.manifests);
        expect((await durableCounts()).markers).toBe(before.markers);
        expect(await operations().countDocuments({ state: 'pending' })).toBe(0);
        expect(await pointerOf(inner.pageId)).toBe(hexOf(inner.head._id));
        expect((await del(alice, inner.pageId, body, key)).body.error).toEqual({ code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED', message: expect.any(String) });
        for (const wrong of [
          { confirmDestructive: true },
          { confirmDestructive: true, confirmationDigest: 'd'.repeat(64), confirmationReason: 'no-actionable-manager' },
          { confirmDestructive: true, confirmationDigest: expectedDigest, confirmationReason: 'root-everyone-lowered' },
        ]) {
          expect((await del(alice, inner.pageId, { ...body, ...wrong })).body.error?.code).toBe('DESTRUCTIVE_CONFIRMATION_REQUIRED');
        }
        const done = await del(alice, inner.pageId, {
          ...body,
          confirmDestructive: true,
          confirmationDigest: expectedDigest,
          confirmationReason: 'no-actionable-manager',
        });
        expect(done.body).toMatchObject({ outcome: 'applied', action: 'delete', policyId: hexOf(outer._id) });
      }
    });

    it('applies the same rule when the source is the root, and needs no confirmation while a manager remains', async () => {
      const alice = await makeActor('c5root');
      const plain = await anchorFixture(`${PREFIX}c5-plain`, [binding('user', alice._id, 'manage')]);
      expect((await remove(alice, plain.pageId)).body).toMatchObject({ outcome: 'applied', policyId: hexOf(root._id) });

      await clearCollections('pageaccesspolicies', 'pageaccessgrants', 'pageaccesssnapshotmanifests');
      const keeper = await makeUser(crowi);
      const rootHead = await publishPolicy(crowi, [binding('user', keeper._id, 'manage'), binding('user', alice._id, 'read')], { kind: 'root' });
      await suspend(keeper._id);
      const inner = await anchorFixture(`${PREFIX}c5-root`, [binding('user', alice._id, 'manage')]);
      const refused = await remove(alice, inner.pageId);
      expect(refused.body.error).toMatchObject({ code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED', details: { reason: 'no-actionable-manager' } });
      const { digest } = refused.body.error?.details as { digest: string };
      const done = await remove(alice, inner.pageId, { confirmDestructive: true, confirmationDigest: digest, confirmationReason: 'no-actionable-manager' });
      expect(done.body).toMatchObject({ outcome: 'applied', policyId: hexOf(rootHead._id) });
    });
  });

  describe('R-3: model policy GET は read hidden（creator evidence 不正を含む）で 404 かつ bindings 取得なし。READ があれば bindings を返し、MANAGE が無ければ編集用の revision・解除先・解除先の principal 名を返さない', () => {
    it('hides the policy from a non-reader without reading its bindings', async () => {
      const alice = await makeActor('r3');
      const carol = await makeActor('r3');
      const restricted = await publishPolicy(crowi, [binding('user', alice._id, 'manage')]);
      const page = await pageUnder(restricted, { path: `${PREFIX}r3-hidden` });
      const malformed = await pageUnder(restricted, { path: `${PREFIX}r3-malformed`, creator: 'not-an-object-id' });
      const bindingsSpy = jest.spyOn(anchorResolver, 'readVerifiedBindings');

      expect(await policy(carol, page)).toEqual({ status: 404, body: NOT_FOUND });
      expect(await policy(alice, malformed)).toEqual({ status: 404, body: NOT_FOUND });
      expect(bindingsSpy).not.toHaveBeenCalled();
    });

    it('returns the bindings to a manager and to a reader alike', async () => {
      const alice = await makeActor('r3');
      const bob = await makeActor('r3');
      const restricted = await publishPolicy(crowi, [binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);
      const page = await pageUnder(restricted, { path: `${PREFIX}r3` });
      const shared = {
        policyState: 'inherited',
        policyId: hexOf(restricted._id),
        headRevision: restricted.headRevision,
        authorizationEpoch: restricted.authorizationEpoch,
        bindings: expect.arrayContaining([
          { principalType: 'user', principalId: hexOf(alice._id), level: 'manage' },
          { principalType: 'user', principalId: hexOf(bob._id), level: 'read' },
        ]),
        everyoneRoleId: hexOf(((await roleModel.readEveryoneRole(crowi)) as { _id: Types.ObjectId })._id),
        roleNames: {},
        userNames: { [hexOf(alice._id)]: await userNameOf(alice._id), [hexOf(bob._id)]: await userNameOf(bob._id) },
      };
      expect(await policy(alice, page)).toEqual({ status: 200, body: { view: 'manager', ...shared, expectedRevision: null, inheritedPolicy: null } });
      expect(await policy(bob, page)).toEqual({ status: 200, body: { view: 'reader', ...shared } });
    });

    it("withholds an explicit Page's edit revision, removal target and the target's principal names from a reader, while its writes stay 403", async () => {
      const alice = await makeActor('r3x');
      const bob = await makeActor('r3x');
      const outsider = await makeActor('r3x');
      const outerRole = await makeRole(crowi, 'r3x-outer');
      await anchorFixture(`${PREFIX}r3x`, [binding('user', alice._id, 'manage'), binding('user', outsider._id, 'read'), binding('role', outerRole, 'read')]);
      const inner = await anchorFixture(`${PREFIX}r3x/inner`, [binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);

      const managed = await policy(alice, inner.pageId);
      expect(managed.status).toBe(200);
      expect(managed.body).toMatchObject({
        view: 'manager',
        policyState: 'explicit',
        expectedRevision: inner.head.headRevision,
        inheritedPolicy: expect.any(Object),
      });
      expect(managed.body.userNames).toHaveProperty(hexOf(outsider._id));
      expect(managed.body.roleNames).toHaveProperty(hexOf(outerRole));

      const read = await policy(bob, inner.pageId);
      expect(read.status).toBe(200);
      const { expectedRevision: _revision, inheritedPolicy: _target, ...sharedWithManager } = managed.body;
      expect(read.body).toEqual({
        ...sharedWithManager,
        view: 'reader',
        roleNames: {},
        userNames: { [hexOf(alice._id)]: await userNameOf(alice._id), [hexOf(bob._id)]: await userNameOf(bob._id) },
      });

      const before = await durableCounts();
      expect(await put(bob, inner.pageId, { expectedRevision: inner.head.headRevision, bindings: [binding('user', bob._id, 'manage')] })).toEqual({
        status: 403,
        body: NOT_GRANTED,
      });
      expect(await remove(bob, inner.pageId)).toEqual({ status: 403, body: NOT_GRANTED });
      expect(await durableCounts()).toEqual(before);
    });
  });

  describe('R-3 の不可読/欠損/移行中 ancestor、pointer/head/manifest の不正それぞれが E-1 の不存在と同一 404、回復案内は C-4、summary identity 非公開。legacy の pointer 不在でも READ 済み summary は 200', () => {
    it('names an unreadable, missing or transitional ancestor with path null and never its id', async () => {
      const alice = await makeActor('anc');
      const carol = await makeActor('anc');
      const outer = await anchorFixture(`${PREFIX}anc`, [binding('user', carol._id, 'manage'), binding('user', alice._id, 'read')]);
      const inner = await pageUnder(outer.head, { path: `${PREFIX}anc/inner` });
      expect((await summary(alice, inner)).body).toMatchObject({ inheritedFrom: { kind: 'page', path: `${PREFIX}anc` } });

      // Unreadable ancestor: alice loses READ on the anchor Page itself, though she still reads under its policy.
      const hiddenFromAlice = await publishPolicy(crowi, [binding('user', carol._id, 'manage')]);
      await pages().updateOne({ _id: outer.pageId }, { $set: { effectiveAccessPolicyId: hiddenFromAlice._id, accessGeneration: 2 } });
      const unreadable = await summary(alice, inner);
      expect(unreadable.body).toMatchObject({ inheritedFrom: { kind: 'page', path: null } });
      expect(JSON.stringify(unreadable.body)).not.toContain(hexOf(outer.pageId));
      expect(JSON.stringify(unreadable.body)).not.toContain(hexOf(outer.head._id));

      // Transitional ancestor.
      await pages().updateOne(
        { _id: outer.pageId },
        {
          $set: {
            effectiveAccessPolicyId: outer.head._id,
            accessPolicyTransition: { operationId: newId(), kind: 'visibility', fence: 'x', sourceDigestInputs: { sourceGeneration: 0 } },
          },
        },
      );
      expect((await summary(alice, inner)).body).toMatchObject({ inheritedFrom: { kind: 'page', path: null } });

      // Missing ancestor.
      await pages().deleteOne({ _id: outer.pageId });
      expect((await summary(alice, inner)).body).toMatchObject({ inheritedFrom: { kind: 'page', path: null } });
    });

    it('answers a dangling pointer, a null head and a broken manifest with the same 404 as a missing Page', async () => {
      const alice = await makeActor('broken');
      const dangling = await pageUnder(null, { path: `${PREFIX}broken-dangling`, effectiveAccessPolicyId: newId(), accessGeneration: 1 });
      const nullHead = await publishPolicy(crowi, [binding('user', alice._id, 'manage')]);
      await collectionOf('pageaccesspolicies').updateOne({ _id: nullHead._id }, { $set: { headRevision: null } });
      const headless = await pageUnder(nullHead, { path: `${PREFIX}broken-head` });
      const noManifest = await publishPolicy(crowi, [binding('user', alice._id, 'manage')]);
      await manifests().deleteMany({ policyId: noManifest._id });
      const manifestless = await pageUnder(noManifest, { path: `${PREFIX}broken-manifest` });
      for (const page of [newId(), dangling, headless, manifestless]) {
        expect(await summary(alice, page)).toEqual({ status: 404, body: NOT_FOUND });
        expect(await policy(alice, page)).toEqual({ status: 404, body: NOT_FOUND });
      }
    });

    it('answers a READ summary under legacy authority even without a pointer', async () => {
      setRequestAuthorityForTests(crowi, null);
      const alice = await makeActor('legacy-summary');
      const page = await pageUnder(null, { path: `${PREFIX}legacy-nopointer`, grant: 1 });
      expect((await summary(alice, page)).body).toEqual({
        authorityMode: 'legacy',
        accountLevel: null,
        operations: null,
        effectiveLevel: null,
        canManage: false,
        policyState: null,
        inheritedFrom: null,
        linkClaimantEnabled: null,
      });
      const owned = await pageUnder(null, { path: `${PREFIX}legacy-owner`, grant: 4, creator: newId(), grantedUsers: [newId()] });
      expect(await summary(alice, owned)).toEqual({ status: 404, body: NOT_FOUND });
    });
  });

  describe('R-3: head A で READ/MANAGE allow → actor を失効させる head B publish → DTO 読取は 409、B の bindings を取得/返却しない。bindings 読取後の head 変更も 409。identity 一致では A の bindings/epoch、Page pointer/generation/marker 差も拒否', () => {
    it('refuses a DTO when the head moved between the decision and the read, or after the bindings were read', async () => {
      const alice = await makeActor('stale');
      const bob = await makeActor('stale');
      const page = await pageUnder(root, { path: `${PREFIX}stale` });
      const installed = await install(alice, page, [binding('user', alice._id, 'manage'), binding('user', bob._id, 'manage')]);
      const headA = await headOf(installed.body.policyId as string);

      // A: the identity matches and A's bindings and epoch come back.
      const dto = await policy(bob, page);
      expect(dto.body).toMatchObject({
        headRevision: headA.headRevision,
        authorizationEpoch: headA.authorizationEpoch,
        policyState: 'explicit',
        expectedRevision: headA.headRevision,
      });

      // B revokes bob after his decision: the DTO is refused and B's bindings are never read.
      const realState = anchorOps.readPageAccessPolicyState;
      const stateSpy = jest.spyOn(anchorOps, 'readPageAccessPolicyState').mockImplementationOnce(async (c, id) => {
        const revoked = await anchorOps.writePageAccessPolicyCommand(crowi, {
          pageId: page,
          actorId: alice._id,
          idempotencyKey: nextKey(),
          action: { kind: 'put', bindings: [binding('user', alice._id, 'manage')], expectedRevision: headA.headRevision as string },
        });
        expect(revoked).toMatchObject({ outcome: 'applied' });
        return realState(c, id);
      });
      const bindingsSpy = jest.spyOn(anchorResolver, 'readVerifiedBindings');
      expect(await policy(bob, page)).toEqual({ status: 409, body: { error: { code: 'POLICY_REVISION_STALE', message: expect.any(String) } } });
      expect(bindingsSpy).not.toHaveBeenCalled();
      stateSpy.mockRestore();
      bindingsSpy.mockRestore();

      // The head moves after the bindings were read.
      const headB = await headOf(installed.body.policyId as string);
      const realBindings = anchorResolver.readVerifiedBindings;
      jest.spyOn(anchorResolver, 'readVerifiedBindings').mockImplementationOnce(async (c, head) => {
        const read = await realBindings(c, head);
        await anchorOps.writePageAccessPolicyCommand(crowi, {
          pageId: page,
          actorId: alice._id,
          idempotencyKey: nextKey(),
          action: {
            kind: 'put',
            bindings: [binding('user', alice._id, 'manage'), binding('linkClaimant', '*', 'read')],
            expectedRevision: headB.headRevision as string,
          },
        });
        return read;
      });
      expect((await policy(alice, page)).body.error?.code).toBe('POLICY_REVISION_STALE');
    });

    it('refuses when the Page pointer, generation or marker differs from the snapshot', async () => {
      const alice = await makeActor('stale-page');
      const page = await pageUnder(root, { path: `${PREFIX}stale-page` });
      const realState = anchorOps.readPageAccessPolicyState;
      for (const change of [
        { accessGeneration: 9 },
        { accessPolicyTransition: { operationId: newId(), kind: 'visibility', fence: 'x', sourceDigestInputs: { sourceGeneration: 0 } } },
      ]) {
        jest.spyOn(anchorOps, 'readPageAccessPolicyState').mockImplementationOnce(async (c, id) => {
          await pages().updateOne({ _id: page }, { $set: change });
          return realState(c, id);
        });
        expect(await policy(alice, page)).toEqual({ status: 409, body: { error: { code: 'POLICY_REVISION_STALE', message: expect.any(String) } } });
        await pages().updateOne({ _id: page }, { $set: { accessGeneration: 1, accessPolicyTransition: null } });
      }
      const other = await publishPolicy(crowi, [binding('user', alice._id, 'manage')]);
      jest.spyOn(anchorOps, 'readPageAccessPolicyState').mockImplementationOnce(async (c, id) => {
        await pages().updateOne({ _id: page }, { $set: { effectiveAccessPolicyId: other._id } });
        return realState(c, id);
      });
      expect((await policy(alice, page)).body.error?.code).toBe('POLICY_REVISION_STALE');
    });
  });

  describe('R-3: explicit policy GET の preview が自身を除外した最寄り anchor/root の head と、command が DELETE の digest に使うのと同じ検証済み bindings に固定される。不可読祖先 path は null、source head/policyId の途中変更は 409、解決不能・不正 head/manifest は 404', () => {
    it('previews the nearest anchor above the Page, or the root, with the verified bindings a removal digests', async () => {
      const alice = await makeActor('preview');
      const carol = await makeActor('preview');
      const top = await pageUnder(root, { path: `${PREFIX}preview` });
      expect((await install(alice, top, [binding('user', alice._id, 'manage')])).status).toBe(200);
      const rootPreview = (await policy(alice, top)).body;
      expect(rootPreview.inheritedPolicy).toEqual({
        policyId: hexOf(root._id),
        headRevision: root.headRevision,
        authorizationEpoch: root.authorizationEpoch,
        inheritedFrom: { kind: 'root', path: null },
        bindings: ((await anchorResolver.readVerifiedBindings(crowi, root)) ?? []).map((b) => ({ ...b })),
      });

      // The outer anchor's only manager is suspended, so a removal onto it asks to confirm and names its digest.
      const keeper = await makeUser(crowi);
      const outer = await anchorFixture(`${PREFIX}preview-outer`, [binding('user', keeper._id, 'manage'), binding('user', alice._id, 'read')]);
      await suspend(keeper._id);
      const inner = await anchorFixture(`${PREFIX}preview-outer/inner`, [binding('user', alice._id, 'manage')]);
      const preview = (await policy(alice, inner.pageId)).body as {
        inheritedPolicy: { policyId: string; headRevision: string; bindings: { principalType: string; principalId: string; level: string }[] };
      };
      expect(preview.inheritedPolicy).toMatchObject({
        policyId: hexOf(outer.head._id),
        headRevision: outer.head.headRevision,
        inheritedFrom: { kind: 'page', path: `${PREFIX}preview-outer` },
      });
      // The digest a removal confirms is the one over these very bindings.
      const refused = await del(alice, inner.pageId, {
        expectedRevision: inner.head.headRevision,
        expectedInheritedSource: { policyId: preview.inheritedPolicy.policyId, headRevision: preview.inheritedPolicy.headRevision },
      });
      expect(refused.body.error?.details?.digest).toBe(canonicalizeBindings(preview.inheritedPolicy.bindings as never).digest);

      // An ancestor anchor alice cannot read: its path is withheld, and its id never leaves.
      const closed = await anchorFixture(`${PREFIX}preview-closed`, [binding('user', carol._id, 'manage')]);
      const below = await anchorFixture(`${PREFIX}preview-closed/inner`, [binding('user', alice._id, 'manage')]);
      const closedPreview = (await policy(alice, below.pageId)).body;
      expect((closedPreview.inheritedPolicy as { inheritedFrom: unknown }).inheritedFrom).toEqual({ kind: 'page', path: null });
      expect(JSON.stringify(closedPreview)).not.toContain(hexOf(closed.pageId));
    });

    it('refuses a preview whose source moved while it was built, and hides an unresolvable source', async () => {
      const alice = await makeActor('preview-stale');
      const outer = await anchorFixture(`${PREFIX}pstale`, [binding('user', alice._id, 'manage')]);
      const inner = await anchorFixture(`${PREFIX}pstale/inner`, [binding('user', alice._id, 'manage')]);
      const realBindings = anchorResolver.readVerifiedBindings;
      let calls = 0;
      jest.spyOn(anchorResolver, 'readVerifiedBindings').mockImplementation(async (c, head) => {
        calls++;
        const read = await realBindings(c, head);
        // After the source bindings are read, the source head moves.
        if (calls === 2) {
          await anchorOps.writePageAccessPolicyCommand(crowi, {
            pageId: outer.pageId,
            actorId: alice._id,
            idempotencyKey: nextKey(),
            action: {
              kind: 'put',
              bindings: [binding('user', alice._id, 'manage'), binding('linkClaimant', '*', 'read')],
              expectedRevision: outer.head.headRevision as string,
            },
          });
        }
        return read;
      });
      expect((await policy(alice, inner.pageId)).body.error?.code).toBe('POLICY_REVISION_STALE');
      jest.restoreAllMocks();
      jest.spyOn(operationsModule, 'createDefaultAuthorizationPorts').mockReturnValue(ports.ports);

      // The source's manifest is broken: the preview cannot be verified.
      const currentOuter = await headOf(outer.head._id);
      await manifests().deleteMany({ policyId: currentOuter._id });
      expect(await policy(alice, inner.pageId)).toEqual({ status: 404, body: NOT_FOUND });
    });
  });

  describe('a Page whose portal twin is an anchor re-points itself when it installs or removes its own policy', () => {
    const readByPath = (path: string, token: string) => request(app).get('/api/pages').query({ path }).set(authHeaders(token));

    it('installs an own policy on /x under an anchored /x/, so /x follows it and another user is refused the read', async () => {
      const manager = await makeActor('twin');
      const other = await makeActor('twin');
      const everyone = (await roleModel.readEveryoneRole(crowi)) as { _id: Types.ObjectId };
      const portal = await anchorFixture(`${PREFIX}twin/`, [binding('role', everyone._id, 'manage')]);
      const page = await readyPage(`${PREFIX}twin`, manager, { head: portal.head });

      const installed = await install(manager, page._id, [binding('user', manager._id, 'manage')]);
      expect(installed).toMatchObject({ status: 200, body: { outcome: 'applied' } });
      expect(await pointerOf(page._id)).toBe(installed.body.policyId);
      expect(await pointerOf(portal.pageId)).toBe(String(portal.head._id));

      await enableArmsForTest('model-authority');
      await withCutoverSnapshot(crowi, { mode: 'model' }, async () => {
        expect((await readByPath(`${PREFIX}twin`, other.token)).status).toBe(403);
        expect((await readByPath(`${PREFIX}twin`, manager.token)).status).toBe(200);
      });

      expect((await remove(manager, page._id)).status).toBe(200);
      expect(await pointerOf(page._id)).toBe(String(portal.head._id));
    });

    it('fails the install before publishing anything when the anchor Page is not among the members it marked', async () => {
      const manager = await makeActor('twin-guard');
      const page = await pageUnder(root, { path: `${PREFIX}twinguard` });
      const scan = anchorResolver.scanRegion;
      jest.spyOn(anchorResolver, 'scanRegion').mockImplementation(async (c, input) => {
        const batch = await scan(c, input);
        return { ...batch, members: batch.members.filter((member) => !member._id.equals(page)) };
      });
      const before = await durableCounts();
      const refused = await install(manager, page, [binding('user', manager._id, 'manage')]);
      expect(refused).toEqual({ status: 409, body: { error: { code: 'POLICY_REVISION_STALE', message: expect.any(String) } } });
      expect(await pointerOf(page)).toBe(String(root._id));
      expect((await durableCounts()).markers).toBe(before.markers);
    });
  });

  describe('the top page `/` follows the wiki-wide default: no own policy, reported as such, every write refused with 409 ROOT_PAGE_FOLLOWS_DEFAULT', () => {
    afterEach(async () => {
      await pages().deleteMany({ path: '/' });
    });

    it('reports `/` as following the root with own policies not allowed, while another Page allows one', async () => {
      const alice = await makeActor('top');
      const top = await pageUnder(root, { path: '/', authorizationPath: '/' });
      const other = await pageUnder(root, { path: `${PREFIX}top-other` });
      expect(await summary(alice, top)).toEqual({
        status: 200,
        body: {
          authorityMode: 'model',
          accountLevel: 'manage',
          effectiveLevel: 'manage',
          operations: { readContent: true, addComment: true, editContent: true, revertRevision: true, writeAttachments: true, changePolicy: false },
          canManage: true,
          policyState: 'inherited',
          inheritedFrom: { kind: 'root', path: null },
          linkClaimantEnabled: false,
          ownPolicyAllowed: false,
        },
      });
      const topPolicy = (await policy(alice, top)).body;
      expect(topPolicy).toMatchObject({ policyState: 'inherited', policyId: hexOf(root._id), inheritedPolicy: null });
      // Whether an own policy is allowed is the summary's to say; the policy read does not repeat it.
      expect(topPolicy).not.toHaveProperty('ownPolicyAllowed');
      expect((await summary(alice, other)).body).toMatchObject({ ownPolicyAllowed: true });
    });

    it('refuses an install on `/` with 409 ROOT_PAGE_FOLLOWS_DEFAULT and writes nothing', async () => {
      const alice = await makeActor('top');
      const top = await pageUnder(root, { path: '/', authorizationPath: '/' });
      const other = await pageUnder(root, { path: `${PREFIX}top-install` });
      const before = await durableCounts();
      const res = await install(alice, top, [binding('user', alice._id, 'manage')]);
      expect(res).toEqual({
        status: 409,
        body: { error: { code: 'ROOT_PAGE_FOLLOWS_DEFAULT', message: 'The top page follows the wiki-wide default and cannot hold its own policy' } },
      });
      expect(await durableCounts()).toEqual(before);
      expect(await pointerOf(top)).toBe(hexOf(root._id));
      expect(await pointerOf(other)).toBe(hexOf(root._id));
    });

    it('refuses a removal on `/` with 409 ROOT_PAGE_FOLLOWS_DEFAULT and writes nothing', async () => {
      const alice = await makeActor('top');
      const top = await pageUnder(root, { path: '/', authorizationPath: '/' });
      const before = await durableCounts();
      const removed = await del(alice, top, { expectedRevision: root.headRevision, expectedInheritedSource: sourceOf(root) });
      expect([removed.status, removed.body.error?.code]).toEqual([409, 'ROOT_PAGE_FOLLOWS_DEFAULT']);
      expect(await durableCounts()).toEqual(before);
      expect(await pointerOf(top)).toBe(hexOf(root._id));
    });

    it('hides a policy found on `/` as unverifiable state: both reads answer 404', async () => {
      const alice = await makeActor('top');
      const top = await anchorFixture('/', [binding('user', alice._id, 'manage')]);
      expect(await summary(alice, top.pageId)).toEqual({ status: 404, body: NOT_FOUND });
      expect(await policy(alice, top.pageId)).toEqual({ status: 404, body: NOT_FOUND });
    });
  });

  describe('policy GET の roleNames は自身と解除先に bind された active Role の名前だけ', () => {
    it('names the active Roles bound on the Page and on its removal target, leaving out inactive and unbound ones', async () => {
      const alice = await makeActor('names');
      const ownRole = await makeRole(crowi, 'own-bound');
      const outerRole = await makeRole(crowi, 'outer-bound');
      const goneRole = await makeRole(crowi, 'gone-bound');
      const unboundRole = await makeRole(crowi, 'unbound');
      await joinRole(crowi, unboundRole, alice._id);
      await anchorFixture(`${PREFIX}names`, [binding('user', alice._id, 'manage'), binding('role', outerRole, 'read')]);
      const inner = await anchorFixture(`${PREFIX}names/inner`, [
        binding('user', alice._id, 'manage'),
        binding('role', ownRole, 'edit'),
        binding('role', goneRole, 'read'),
      ]);
      await collectionOf('roles').updateOne({ _id: goneRole }, { $set: { status: 'inactive' } });
      const nameOf = async (roleId: Types.ObjectId) => ((await collectionOf('roles').findOne({ _id: roleId })) as { displayName: string }).displayName;

      const res = await policy(alice, inner.pageId);
      expect(res.status).toBe(200);
      expect(res.body.roleNames).toEqual({ [hexOf(ownRole)]: await nameOf(ownRole), [hexOf(outerRole)]: await nameOf(outerRole) });
    });

    it('names nothing for a policy that binds only users and everyone', async () => {
      const alice = await makeActor('names-none');
      const page = await pageUnder(root, { path: `${PREFIX}names-none` });
      expect((await install(alice, page, [binding('user', alice._id, 'manage')])).status).toBe(200);
      expect((await policy(alice, page)).body.roleNames).toEqual({});
    });
  });

  describe('policy GET の userNames は自身と解除先に bind された user の名前 (inactive を含む) だけ', () => {
    it('names the users bound on the Page and on its removal target, a suspended one included, a deleted one blanked, and no one unbound', async () => {
      const alice = await makeActor('unames');
      const outer = await makeActor('unames');
      const suspended = await makeActor('unames');
      const unbound = await makeActor('unames');
      const deleted = await makeActor('unames');
      await anchorFixture(`${PREFIX}unames`, [binding('user', alice._id, 'manage'), binding('user', outer._id, 'read')]);
      const inner = await anchorFixture(`${PREFIX}unames/inner`, [
        binding('user', alice._id, 'manage'),
        binding('user', suspended._id, 'edit'),
        binding('user', deleted._id, 'read'),
      ]);
      await suspend(suspended._id);
      // A deleted user keeps only a tombstone identity: it is named by the blank, marked form rather than by it.
      await collectionOf('users').updateOne({ _id: deleted._id }, { $set: { status: crowi.model('User').STATUS_DELETED } });

      const res = await policy(alice, inner.pageId);
      expect(res.status).toBe(200);
      expect(res.body.userNames).toEqual({
        [hexOf(alice._id)]: await userNameOf(alice._id),
        [hexOf(outer._id)]: await userNameOf(outer._id),
        [hexOf(suspended._id)]: await userNameOf(suspended._id),
        [hexOf(deleted._id)]: { name: '', username: '', deleted: true },
      });
      expect(res.body.userNames).not.toHaveProperty(hexOf(unbound._id));
      expect(JSON.stringify(res.body.userNames)).not.toContain('@example.com');
    });
  });

  describe('affected GET: the Pages a portal governs, the deeper own-policy Pages apart, unreadable ones counted only, authorized like the policy read', () => {
    const affected = (actor: Actor | string | null, pageId: Types.ObjectId | string) => call(actor, 'GET', `/pages/${String(pageId)}/access/affected`);

    it('lists the governed descendants and the twin, leaves a child anchor and its subtree out, and names only readable Pages', async () => {
      const alice = await makeActor('aff');
      const bob = await makeActor('aff');
      const portal = await pageUnder(root, { path: `${PREFIX}aff/` });
      const twin = await pageUnder(root, { path: `${PREFIX}aff` });
      const child = await pageUnder(root, { path: `${PREFIX}aff/a` });
      const grandchild = await pageUnder(root, { path: `${PREFIX}aff/a/deep` });
      await pageUnder(root, { path: `${PREFIX}affx/outside` });
      await pageUnder(root, { path: `${PREFIX}aff/stub`, redirectTo: `${PREFIX}aff/a` });
      // Bob's alone: a Page of the region alice cannot read.
      const bobsOnly = await publishPolicy(crowi, [binding('user', bob._id, 'manage')]);
      await pageUnder(bobsOnly, { path: `${PREFIX}aff/secret` });
      const mine = await anchorFixture(`${PREFIX}aff/mine`, [binding('user', alice._id, 'manage')]);
      await pageUnder(mine.head, { path: `${PREFIX}aff/mine/below` });
      const theirs = await anchorFixture(`${PREFIX}aff/theirs`, [binding('user', bob._id, 'manage')]);
      await pageUnder(theirs.head, { path: `${PREFIX}aff/theirs/below` });
      // An anchor inside another anchor's subtree is out of the portal's reach already.
      await anchorFixture(`${PREFIX}aff/mine/nested`, [binding('user', alice._id, 'manage')]);

      const res = await affected(alice, portal);
      expect(res).toEqual({
        status: 200,
        body: {
          affected: {
            pages: [
              { pageId: hexOf(twin), path: `${PREFIX}aff` },
              { pageId: hexOf(child), path: `${PREFIX}aff/a` },
              { pageId: hexOf(grandchild), path: `${PREFIX}aff/a/deep` },
            ],
            total: 4,
            hiddenCount: 1,
          },
          ownPolicy: { pages: [{ pageId: hexOf(mine.pageId), path: `${PREFIX}aff/mine` }], total: 2, hiddenCount: 1 },
          limit: 50,
          truncated: false,
        },
      });
      expect(JSON.stringify(res.body)).not.toContain('secret');
      expect(JSON.stringify(res.body)).not.toContain('theirs');
    });

    it('keeps a deeper anchor among the own-policy Pages when the twin Page of the portal is itself an anchor', async () => {
      const alice = await makeActor('aff-twin');
      const portal = await pageUnder(root, { path: `${PREFIX}afftwin/` });
      const twin = await anchorFixture(`${PREFIX}afftwin`, [binding('user', alice._id, 'manage')]);
      const deeper = await anchorFixture(`${PREFIX}afftwin/x`, [binding('user', alice._id, 'manage')]);
      const res = await affected(alice, portal);
      expect(res.status).toBe(200);
      expect(res.body.ownPolicy).toEqual({
        pages: [
          { pageId: hexOf(twin.pageId), path: `${PREFIX}afftwin` },
          { pageId: hexOf(deeper.pageId), path: `${PREFIX}afftwin/x` },
        ],
        total: 2,
        hiddenCount: 0,
      });
    });

    it('does not count a trashed anchor inside the region as a Page that keeps its own policy', async () => {
      const alice = await makeActor('aff-trash');
      const portal = await pageUnder(root, { path: `${PREFIX}afftrash/` });
      const kept = await anchorFixture(`${PREFIX}afftrash/kept`, [binding('user', alice._id, 'manage')]);
      const trashed = await anchorFixture(`${PREFIX}afftrash/gone`, [binding('user', alice._id, 'manage')]);
      await collectionOf('pages').updateOne({ _id: trashed.pageId }, { $set: { status: 'deleted' } });
      const res = await affected(alice, portal);
      expect(res.status).toBe(200);
      expect(res.body.ownPolicy).toEqual({ pages: [{ pageId: hexOf(kept.pageId), path: `${PREFIX}afftrash/kept` }], total: 1, hiddenCount: 0 });
    });

    it('is the same region once the portal holds its own policy', async () => {
      const alice = await makeActor('aff-own');
      const portal = await anchorFixture(`${PREFIX}affown/`, [binding('user', alice._id, 'manage')]);
      const child = await pageUnder(portal.head, { path: `${PREFIX}affown/a` });
      const res = await affected(alice, portal.pageId);
      expect(res.status).toBe(200);
      expect(res.body.affected).toEqual({ pages: [{ pageId: hexOf(child), path: `${PREFIX}affown/a` }], total: 1, hiddenCount: 0 });
    });

    const pointerOf = async (pageId: Types.ObjectId) => String((await collectionOf('pages').findOne({ _id: pageId }))?.effectiveAccessPolicyId);

    it('lists the region a policy install re-points', async () => {
      const alice = await makeActor('aff-install');
      const portal = await pageUnder(root, { path: `${PREFIX}affinst/` });
      const child = await pageUnder(root, { path: `${PREFIX}affinst/a` });
      const grandchild = await pageUnder(root, { path: `${PREFIX}affinst/a/b` });
      expect((await install(alice, portal, [binding('user', alice._id, 'manage')])).status).toBe(200);
      const res = await affected(alice, portal);
      expect(res.status).toBe(200);
      expect(res.body.affected).toEqual({
        pages: [
          { pageId: hexOf(child), path: `${PREFIX}affinst/a` },
          { pageId: hexOf(grandchild), path: `${PREFIX}affinst/a/b` },
        ],
        total: 2,
        hiddenCount: 0,
      });
    });

    it("lists an anchor's Pages by the policy their access follows, not by path", async () => {
      const alice = await makeActor('aff-ptr');
      const portal = await anchorFixture(`${PREFIX}affptr/`, [binding('user', alice._id, 'manage')]);
      const kept = await pageUnder(portal.head, { path: `${PREFIX}affptr/kept` });
      // Below the portal by path, but its stored pointer names the root policy, which is what reads enforce.
      await pageUnder(root, { path: `${PREFIX}affptr/2026` });
      const elsewhere = await pageUnder(portal.head, { path: `${PREFIX}affptr-moved/x` });
      await pageUnder(portal.head, { path: `${PREFIX}affptr/trashed`, status: 'deleted' });
      await pageUnder(portal.head, { path: `${PREFIX}affptr/stub`, redirectTo: `${PREFIX}affptr/kept` });
      const res = await affected(alice, portal.pageId);
      expect(res.status).toBe(200);
      expect(res.body.affected).toEqual({
        pages: [
          { pageId: hexOf(elsewhere), path: `${PREFIX}affptr-moved/x` },
          { pageId: hexOf(kept), path: `${PREFIX}affptr/kept` },
        ],
        total: 2,
        hiddenCount: 0,
      });
    });

    it('repairs a child left on the parent policy when the portal policy is removed and installed again, or when the child installs and removes one', async () => {
      const alice = await makeActor('aff-repair');
      const manage = [binding('user', alice._id, 'manage')];
      const portal = await anchorFixture(`${PREFIX}affrep/`, manage);
      const stray = await pageUnder(root, { path: `${PREFIX}affrep/2026` });
      expect((await affected(alice, portal.pageId)).body.affected.total).toBe(0);

      expect((await remove(alice, portal.pageId)).status).toBe(200);
      expect((await install(alice, portal.pageId, manage)).status).toBe(200);
      expect(await pointerOf(stray)).toBe(String(portal.head._id));
      expect((await affected(alice, portal.pageId)).body.affected.pages).toEqual([{ pageId: hexOf(stray), path: `${PREFIX}affrep/2026` }]);

      // The same shape repaired from the child: its own policy, then inheriting again from the nearest one by path.
      const other = await pageUnder(root, { path: `${PREFIX}affrep/2027` });
      expect((await install(alice, other, manage)).status).toBe(200);
      expect((await remove(alice, other)).status).toBe(200);
      expect(await pointerOf(other)).toBe(String(portal.head._id));
    });

    it('answers 404 to a reader who cannot see the Page, 403 to one who cannot manage it, and 409 under legacy authority', async () => {
      const alice = await makeActor('aff-auth');
      const bob = await makeActor('aff-auth');
      const carol = await makeActor('aff-auth');
      const restricted = await publishPolicy(crowi, [binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);
      const portal = await pageUnder(restricted, { path: `${PREFIX}affauth/` });
      await pageUnder(restricted, { path: `${PREFIX}affauth/a` });
      expect(await affected(null, portal)).toMatchObject({ status: 401 });
      expect(await affected(carol, portal)).toEqual({ status: 404, body: NOT_FOUND });
      expect(await affected(bob, portal)).toEqual({ status: 403, body: NOT_GRANTED });
      expect((await affected(alice, portal)).status).toBe(200);
      setRequestAuthorityForTests(crowi, null);
      const legacy = await affected(alice, portal);
      expect([legacy.status, legacy.body.error?.code]).toEqual([409, 'POLICY_MODEL_REQUIRED']);
    });
  });

  describe('GET /pages/{pageId}/access/check', () => {
    const check = (actor: Actor | string | null, pageId: Types.ObjectId | string, query = '') =>
      call(actor, 'GET', `/pages/${String(pageId)}/access/check${query}`);
    const affected = (actor: Actor | string | null, pageId: Types.ObjectId | string) => call(actor, 'GET', `/pages/${String(pageId)}/access/affected`);
    const adminActor = async (tag: string): Promise<Actor> => {
      const n = seq++;
      const created = await createTestUser({
        name: `PA ${tag} ${n}`,
        username: `pa${tag}${n}${Date.now().toString(36)}`,
        email: `pa-${tag}-${n}-${Date.now()}@example.com`,
        admin: true,
      });
      return { _id: created.user._id as Types.ObjectId, token: created.accessToken };
    };
    const tokenWith = (actor: Actor, scopes: string[]) =>
      createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user: { _id: actor._id } as never, scopes: scopes as never, clientId: 'crowi-cli' });

    it('answers the target level, including none, from the caller-readable snapshot and matches the summary for the caller', async () => {
      const admin = await adminActor('chk');
      const bob = await makeActor('chk');
      const carol = await makeActor('chk');
      const role = await makeRole(crowi, 'pa-chk-managers');
      await joinRole(crowi, role, carol._id);
      const head = await publishPolicy(crowi, [binding('user', admin._id, 'manage'), binding('user', bob._id, 'none'), binding('role', role, 'manage')]);
      const page = await pageUnder(head, { path: `${PREFIX}chk` });

      const own = await check(admin, page);
      expect(own.status).toBe(200);
      expect(own.body).toMatchObject({ pageId: hexOf(page), userId: hexOf(admin._id), effectiveLevel: 'manage', canManage: true, policyState: 'inherited' });
      expect((await summary(admin, page)).body).toMatchObject({ effectiveLevel: 'manage', canManage: true });

      const none = await check(admin, page, `?userId=${hexOf(bob._id)}`);
      expect(none).toMatchObject({ status: 200, body: { userId: hexOf(bob._id), effectiveLevel: 'none', canManage: false } });
      const viaRole = await check(admin, page, `?userId=${hexOf(carol._id)}`);
      expect(viaRole).toMatchObject({ status: 200, body: { effectiveLevel: 'manage', canManage: true } });
      const self = await check(admin, page, `?userId=${hexOf(admin._id)}`);
      expect(self.body).toEqual(own.body);
    });

    it('R-8: answers a Web session the same effectiveLevel as its accountLevel at every level, so the Web gate does not move', async () => {
      const actors = { read: await makeActor('r8web'), comment: await makeActor('r8web'), edit: await makeActor('r8web'), manage: await makeActor('r8web') };
      const head = await publishPolicy(
        crowi,
        Object.entries(actors).map(([level, actor]) => binding('user', actor._id, level)),
      );
      const page = await pageUnder(head, { path: `${PREFIX}r8web` });
      const expectedOps = {
        read: { readContent: true, addComment: false, editContent: false, revertRevision: false, writeAttachments: false, changePolicy: false },
        comment: { readContent: true, addComment: true, editContent: false, revertRevision: false, writeAttachments: false, changePolicy: false },
        edit: { readContent: true, addComment: true, editContent: true, revertRevision: true, writeAttachments: true, changePolicy: false },
        manage: { readContent: true, addComment: true, editContent: true, revertRevision: true, writeAttachments: true, changePolicy: true },
      };
      for (const [level, actor] of Object.entries(actors) as [keyof typeof actors, Actor][]) {
        const body = (await summary(actor, page)).body;
        expect(body).toMatchObject({ accountLevel: level, effectiveLevel: level, operations: expectedOps[level], canManage: level === 'manage' });
        expect((await check(actor, page)).body).toMatchObject({
          evaluation: 'caller-credential',
          accountLevel: level,
          effectiveLevel: level,
          operations: expectedOps[level],
        });
      }
    });

    it('R-8: projects a token onto the caller but keeps canManage, the manager policy view and the affected pages, also on the top page', async () => {
      const alice = await makeActor('r8tok');
      const head = await publishPolicy(crowi, [binding('user', alice._id, 'manage')]);
      const page = await pageUnder(head, { path: `${PREFIX}r8tok` });
      const top = await pageUnder(head, { path: '/', authorizationPath: '/' });
      try {
        const pat = crowi.model('PersonalAccessToken');
        const { token: patToken, tokenHash } = pat.generateToken();
        await pat.create({ tokenHash, userId: alice._id, name: 'r8', scopes: ['pages:read'], expiresAt: null });
        for (const token of [patToken, tokenWith(alice, ['pages:read'])]) {
          for (const target of [page, top]) {
            const res = await summary(token, target);
            expect(res.status).toBe(200);
            expect(res.body).toMatchObject({ accountLevel: 'manage', effectiveLevel: 'read', canManage: true });
            expect((res.body.operations as Record<string, boolean>).changePolicy).toBe(false);
            expect((res.body.operations as Record<string, boolean>).readContent).toBe(true);
            expect((await policy(token, target)).body).toMatchObject({ view: 'manager' });
            expect((await affected(token, target)).status).toBe(200);
          }
          expect((await check(token, page)).body).toMatchObject({
            evaluation: 'caller-credential',
            accountLevel: 'manage',
            effectiveLevel: 'read',
            canManage: true,
            operations: { readContent: true, addComment: false, editContent: false, changePolicy: false },
          });
        }
        // A Web manager of the top page manages it but cannot change its policy there.
        const web = (await summary(alice, top)).body;
        expect(web).toMatchObject({ canManage: true, effectiveLevel: 'manage', operations: { changePolicy: false } });
      } finally {
        await pages().deleteMany({ path: '/' });
        await collectionOf('personalaccesstokens' as never).deleteMany({});
      }
    });

    it("R-8: answers another account's own result with no operations and none of the caller's scopes", async () => {
      const admin = await adminActor('r8other');
      const bob = await makeActor('r8other');
      const head = await publishPolicy(crowi, [binding('user', admin._id, 'manage'), binding('user', bob._id, 'edit')]);
      const page = await pageUnder(head, { path: `${PREFIX}r8other` });
      const narrow = tokenWith(admin, ['pages:read', 'roles:read']);
      const other = await check(narrow, page, `?userId=${hexOf(bob._id)}`);
      expect(other).toEqual({
        status: 200,
        body: expect.objectContaining({ evaluation: 'target-account', accountLevel: 'edit', effectiveLevel: 'edit', operations: null, canManage: false }),
      });
      const self = await check(narrow, page, `?userId=${hexOf(admin._id)}`);
      expect(self.body).toMatchObject({ evaluation: 'caller-credential', accountLevel: 'manage', effectiveLevel: 'read', canManage: true });
    });

    it('needs the explicit roles:read scope and an active admin for another user, but not for the caller', async () => {
      const admin = await adminActor('gate');
      const bob = await makeActor('gate');
      const head = await publishPolicy(crowi, [binding('user', admin._id, 'manage'), binding('user', bob._id, 'manage')]);
      const page = await pageUnder(head, { path: `${PREFIX}gate` });
      const other = `?userId=${hexOf(admin._id)}`;

      expect([(await check(bob, page, other)).status, (await check(bob, page, other)).body.error?.code]).toEqual([403, 'ADMIN_REQUIRED']);
      const pagesOnly = tokenWith(admin, ['pages:read']);
      const umbrella = tokenWith(admin, ['read']);
      for (const token of [pagesOnly, umbrella]) {
        const res = await check(token, page, `?userId=${hexOf(bob._id)}`);
        expect([res.status, res.body.error?.code, res.body.error?.details]).toEqual([403, 'INSUFFICIENT_SCOPE', { requiredScope: 'roles:read' }]);
        expect((await check(token, page)).status).toBe(200);
      }
      const reader = tokenWith(admin, ['pages:read', 'roles:read']);
      expect((await check(reader, page, `?userId=${hexOf(bob._id)}`)).status).toBe(200);
      const nonAdminWithScope = tokenWith(bob, ['pages:read', 'roles:read']);
      expect((await check(nonAdminWithScope, page, other)).body.error?.code).toBe('ADMIN_REQUIRED');
    });

    it('answers 404 to a caller who cannot read the Page, and 404 USER_NOT_FOUND for a missing or inactive target', async () => {
      const admin = await adminActor('nf');
      const bob = await makeActor('nf');
      const outsider = await adminActor('nf');
      const head = await publishPolicy(crowi, [binding('user', admin._id, 'manage'), binding('user', bob._id, 'read')]);
      const page = await pageUnder(head, { path: `${PREFIX}nf` });

      expect(await check(outsider, page, `?userId=${hexOf(bob._id)}`)).toEqual({ status: 404, body: NOT_FOUND });
      expect(await check(outsider, newId())).toEqual({ status: 404, body: NOT_FOUND });
      const userNotFound = { status: 404, body: { error: { code: 'USER_NOT_FOUND', message: 'User not found' } } };
      expect(await check(admin, page, `?userId=${hexOf(newId())}`)).toEqual(userNotFound);
      await suspend(bob._id);
      expect(await check(admin, page, `?userId=${hexOf(bob._id)}`)).toEqual(userNotFound);
    });

    it('names an inherited ancestor path only when the caller may read it', async () => {
      const admin = await adminActor('inh');
      const anchor = await anchorFixture(`${PREFIX}inh`, [binding('user', admin._id, 'manage')]);
      const child = await pageUnder(anchor.head, { path: `${PREFIX}inh/child` });
      expect((await check(admin, child)).body).toMatchObject({ policyState: 'inherited', inheritedFrom: { kind: 'page', path: `${PREFIX}inh` } });

      const orphanHead = await publishPolicy(crowi, [binding('user', admin._id, 'manage')], { kind: 'page', anchorPageId: newId() });
      const orphan = await pageUnder(orphanHead, { path: `${PREFIX}inh-orphan` });
      expect((await check(admin, orphan)).body).toMatchObject({ inheritedFrom: { kind: 'page', path: null } });
    });

    it('rejects a malformed userId and unknown query keys with 400, and answers POLICY_MODEL_REQUIRED under legacy authority', async () => {
      const admin = await adminActor('val');
      const page = await pageUnder(root, { path: `${PREFIX}val` });
      for (const query of ['?userId=nope', `?userId=${hexOf(admin._id).toUpperCase()}`, '?foo=1']) {
        expect((await check(admin, page, query)).status).toBe(400);
      }
      setRequestAuthorityForTests(crowi, null);
      for (const query of ['', `?userId=${hexOf(newId())}`]) {
        const res = await check(admin, page, query);
        expect([res.status, res.body.error?.code]).toEqual([409, 'POLICY_MODEL_REQUIRED']);
      }
    });

    it('answers 409 POLICY_REVISION_STALE when the target evaluation did not rest on the caller snapshot', async () => {
      const admin = await adminActor('stale');
      const bob = await makeActor('stale');
      const head = await publishPolicy(crowi, [binding('user', admin._id, 'manage'), binding('user', bob._id, 'read')]);
      const page = await pageUnder(head, { path: `${PREFIX}stale` });
      for (const kind of ['moved', 'unstable'] as const) {
        const spy = jest.spyOn(authorizationRead, 'evaluatePageAccessLevel').mockResolvedValueOnce({ kind });
        const res = await check(admin, page, `?userId=${hexOf(bob._id)}`);
        expect([res.status, res.body.error?.code]).toEqual([409, 'POLICY_REVISION_STALE']);
        spy.mockRestore();
      }
    });
  });

  describe('a user page following the default', () => {
    /** The user page of `owner`, given their access, on the root every case starts from. */
    async function userPage(owner: Actor) {
      const { username } = await userNameOf(owner._id);
      const home = await pageUnder(root, { path: `/user/${username}`, creator: owner._id });
      expect(await ensureUserHomeAccess(crowi, username)).toEqual({ state: 'done' });
      return home;
    }
    const bindingsOf = (res: Call) => res.body.bindings as { principalType: string; principalId: string; level: string }[];
    const ownerManage = (owner: Actor) => ({ principalType: 'user', principalId: hexOf(owner._id), level: 'manage' });

    afterEach(async () => {
      await pages().deleteMany({ path: /^\/user\// });
    });

    it('answers the policy, the summary and the check as inherited from the root, with the composed bindings and the root identity', async () => {
      const owner = await makeActor('home');
      const home = await userPage(owner);

      const read = await policy(owner, home);
      expect(read.body).toMatchObject({ policyState: 'inherited', policyId: hexOf(root._id), headRevision: root.headRevision, expectedRevision: null });
      expect(bindingsOf(read)).toContainEqual(ownerManage(owner));
      expect((await summary(owner, home)).body).toMatchObject({ policyState: 'inherited', inheritedFrom: { kind: 'root', path: null } });
      expect((await call(owner, 'GET', `/pages/${String(home)}/access/check`)).body).toMatchObject({
        policyState: 'inherited',
        inheritedFrom: { kind: 'root', path: null },
      });
    });

    it('keeps the owner at manage when a write leaves them out, and shows the composed landing of following the default', async () => {
      const owner = await makeActor('keep');
      const other = await makeActor('keep');
      const home = await userPage(owner);

      const written = await put(owner, home, {
        expectedRevision: null,
        expectedInheritedSource: sourceOf(root),
        bindings: [binding('user', other._id, 'manage'), binding('user', owner._id, 'read')],
      });
      expect([written.status, written.body.outcome]).toEqual([200, 'applied']);
      const explicit = await policy(owner, home);
      expect(bindingsOf(explicit)).toContainEqual(ownerManage(owner));
      const landing = explicit.body.inheritedPolicy as { policyId: string; inheritedFrom: unknown; bindings: unknown[] };
      expect(landing).toMatchObject({ policyId: hexOf(root._id), inheritedFrom: { kind: 'root', path: null } });
      expect(landing.bindings).toContainEqual(ownerManage(owner));
    });

    it('lets someone else edit under a suspended owner, who stays at manage whether left out or set to none', async () => {
      const owner = await makeActor('gone');
      const other = await makeActor('gone');
      const home = await userPage(owner);
      await suspend(owner._id);
      const mine = binding('user', other._id, 'manage');

      const omitted = await put(other, home, { expectedRevision: null, expectedInheritedSource: sourceOf(root), bindings: [mine] });
      expect([omitted.status, omitted.body.outcome]).toEqual([200, 'applied']);
      expect(bindingsOf(await policy(other, home))).toContainEqual(ownerManage(owner));

      const lowered = await put(other, home, {
        expectedRevision: await ownRevision(home),
        bindings: [mine, binding('user', owner._id, 'none'), binding('user', (await makeActor('gone'))._id, 'read')],
      });
      expect([lowered.status, lowered.body.outcome]).toEqual([200, 'applied']);
      expect(bindingsOf(await policy(other, home))).toContainEqual(ownerManage(owner));
    });
  });

  describe('a change that outlives the response budget (Prefer: respond-async)', () => {
    let impatient: ReturnType<typeof createHonoApp>;
    // A budget no test machine exceeds, for the answers that must arrive in time.
    let patient: ReturnType<typeof createHonoApp>;
    const searchWorks = () => collectionOf('pagesearchworks' as never);
    const operationById = (id: string) => operations().findOne({ _id: new Types.ObjectId(id) });

    beforeAll(() => {
      impatient = createHonoApp();
      impatient.use('/pages/*', createJwtAuth(crowi));
      registerPageAccessRoutes(impatient, crowi, { responseBudgetMs: 30 });
      patient = createHonoApp();
      patient.use('/pages/*', createJwtAuth(crowi));
      registerPageAccessRoutes(patient, crowi, { responseBudgetMs: 60_000 });
    });

    afterEach(async () => {
      await searchWorks().deleteMany({});
      await collectionOf('pagelinkshares' as never).deleteMany({});
    });

    const send = async (
      target: ReturnType<typeof createHonoApp>,
      actor: Actor | string,
      method: string,
      path: string,
      options: { body?: unknown; prefer?: boolean; key?: string } = {},
    ): Promise<Call> => {
      const headers: Record<string, string> = authHeaders(typeof actor === 'string' ? actor : actor.token);
      headers['idempotency-key'] = options.key ?? nextKey();
      if (options.prefer !== false) headers.Prefer = 'respond-async';
      const res = await target.request(path, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
      return { status: res.status, body: (await res.json()) as Body };
    };

    const installBody = async (actor: Actor, pageId: Types.ObjectId, extra: Record<string, unknown> = {}) => {
      const state = await anchorOps.readPageAccessPolicyState(crowi, pageId);
      if (!state || state.kind !== 'inherited') throw new Error('not inherited');
      return { expectedRevision: null, expectedInheritedSource: sourceOf(state.effective), bindings: [binding('user', actor._id, 'manage')], ...extra };
    };
    const installPath = (pageId: Types.ObjectId) => `/pages/${String(pageId)}/access/policy`;
    const progressOf = async (actor: Actor | string, operationId: string): Promise<Call> => {
      const res = await hono.request(`/pages/access-operations/${operationId}`, { headers: authHeaders(typeof actor === 'string' ? actor : actor.token) });
      return { status: res.status, body: (await res.json()) as Body };
    };

    /** A barrier a test opens; `reached` resolves once something waits at it. */
    const barrier = () => {
      let open: () => void = () => undefined;
      let arrived: () => void = () => undefined;
      const opened = new Promise<void>((resolve) => {
        open = resolve;
      });
      const reached = new Promise<void>((resolve) => {
        arrived = resolve;
      });
      return {
        open: () => open(),
        reached,
        wait: async () => {
          arrived();
          await opened;
        },
      };
    };

    /** A search driver whose writes wait until `allowed` of them may go through, or all fail while `failing`. */
    const gatedDriver = () => {
      const state = { calls: 0, allowed: Number.POSITIVE_INFINITY, failing: false, waiting: [] as { n: number; go: () => void }[] };
      const write = async () => {
        const n = ++state.calls;
        if (n > state.allowed) await new Promise<void>((go) => state.waiting.push({ n, go }));
        if (state.failing) throw Object.assign(new Error('backend refused'), { code: 'SEARCH_INDEX_WRITE_FAILED' });
      };
      const allow = (count: number) => {
        state.allowed = count;
        for (const waiter of state.waiting.filter((w) => w.n <= count)) waiter.go();
        state.waiting = state.waiting.filter((w) => w.n > count);
      };
      return { driver: { index: write, remove: write } as unknown as SearchDriver, state, allow };
    };

    const withDriver = async <T>(driver: SearchDriver, run: () => Promise<T>): Promise<T> => {
      if (!crowi.pluginRegistries) throw new Error('pluginRegistries not initialized');
      const original = crowi.pluginRegistries.active.search;
      crowi.pluginRegistries.active.search = driver;
      try {
        return await run();
      } finally {
        crowi.pluginRegistries.active.search = original;
      }
    };

    const until = async (done: () => Promise<boolean> | boolean) => {
      for (let i = 0; i < 1000; i++) {
        if (await done()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error('condition not reached');
    };
    const finished = (operationId: string) => until(async () => (await operationById(operationId))?.state !== 'pending');

    it('waits for the end without the header, and answers the usual body when it ends in time with it', async () => {
      const alice = await makeActor('ra');
      const slow = await pageUnder(root, { path: `${PREFIX}ra-slow`, creator: alice._id });
      const fast = await pageUnder(root, { path: `${PREFIX}ra-fast`, creator: alice._id });
      const gated = gatedDriver();
      gated.allow(0);
      await withDriver(gated.driver, async () => {
        const pending = send(impatient, alice, 'PUT', installPath(slow), { body: await installBody(alice, slow), prefer: false });
        await until(() => gated.state.calls > 0);
        await new Promise((resolve) => setTimeout(resolve, 80));
        gated.allow(Number.POSITIVE_INFINITY);
        expect(await pending).toMatchObject({ status: 200, body: { outcome: 'applied', action: 'put' } });
      });

      const installed = await send(patient, alice, 'PUT', installPath(fast), { body: await installBody(alice, fast) });
      expect(installed).toMatchObject({ status: 200, body: { outcome: 'applied', action: 'put' } });
      const state = await anchorOps.readPageAccessPolicyState(crowi, fast);
      if (!state || state.kind !== 'explicit' || !state.inherited) throw new Error('not explicit');
      const removed = await send(patient, alice, 'DELETE', installPath(fast), {
        body: { expectedRevision: state.own.headRevision, expectedInheritedSource: sourceOf(state.inherited.policy) },
      });
      expect(removed).toMatchObject({ status: 200, body: { outcome: 'applied', action: 'delete' } });
    });

    it('answers 202 running past the budget, then completes with the same pages, history and link claims as a 200', async () => {
      const alice = await makeActor('rb');
      const anchor = await anchorFixture(`${PREFIX}rb`, [binding('user', alice._id, 'manage'), binding('linkClaimant', '*', 'read')]);
      const child = await pageUnder(anchor.head, { path: `${PREFIX}rb/child`, historyTracking: { state: 'ready' }, historySequence: 0 });
      const holder = await makeUser(crowi);
      await claimPageFor(crowi, holder._id, child);
      const refused = await send(impatient, alice, 'PUT', installPath(child), { body: await installBody(alice, child) });
      expect([refused.status, refused.body.error?.code]).toEqual([409, 'DESTRUCTIVE_CONFIRMATION_REQUIRED']);

      const gated = gatedDriver();
      gated.allow(0);
      await withDriver(gated.driver, async () => {
        const answer = await send(impatient, alice, 'PUT', installPath(child), { body: await installBody(alice, child, confirmLinkClaims(refused)) });
        expect(answer).toEqual({ status: 202, body: { operationId: expect.any(String), outcome: 'running', code: 'AUTHORIZATION_OPERATION_RUNNING' } });
        const operationId = answer.body.operationId as string;

        // The Page is unreadable to everyone while it is held, and only the one who started the change sees its progress.
        await until(() => gated.state.calls > 0);
        const bob = await makeActor('rbbob');
        expect((await policy(alice, child)).status).toBe(404);
        expect((await policy(bob, child)).status).toBe(404);
        expect((await progressOf(alice, operationId)).body).toEqual({ operationId, state: 'running', stage: 'releasing', done: 0, total: 1, code: null });

        const adminUser = await makeActor('rbadmin');
        await collectionOf('users').updateOne({ _id: adminUser._id }, { $set: { admin: true } });
        const notFound = { status: 404, body: { error: { code: 'NOT_FOUND', message: 'Not found' } } };
        expect(await progressOf(bob, operationId)).toEqual(notFound);
        expect(await progressOf(adminUser, operationId)).toEqual(notFound);
        expect(await progressOf(alice, hexOf(newId()))).toEqual(notFound);
        const edit = await operations().insertOne({
          kind: 'policy-edit',
          state: 'pending',
          actorKey: hexOf(alice._id),
          command: 'pages.access.policy.put',
          idempotencyKey: nextKey(),
          progress: null,
        });
        expect(await progressOf(alice, String(edit.insertedId))).toEqual(notFound);
        const token = createJwtUtil(crowi).signOauthAccessToken({ user: { _id: alice._id } as never, scopes: ['read'] as never, clientId: 'crowi-cli' });
        expect((await progressOf(token, operationId)).body.error?.code).toBe('WEB_APPROVAL_REQUIRED');
        expect((await progressOf(alice, 'not-an-id')).status).toBe(400);
        expect((await hono.request(`/pages/access-operations/${operationId}`)).status).toBe(401);

        gated.allow(Number.POSITIVE_INFINITY);
        await finished(operationId);
        const done = await progressOf(alice, operationId);
        expect(PageAccessOperationProgressSchema.strict().parse(done.body)).toEqual({
          operationId,
          state: 'applied',
          stage: null,
          done: 1,
          total: 1,
          code: null,
        });
      });
      const state = await anchorOps.readPageAccessPolicyState(crowi, child);
      expect(state?.kind).toBe('explicit');
      expect((await readUserAuthorizationState(crowi, holder._id)).claims).toEqual([]);
      expect(await collectionOf('pagehistoryevents' as never).countDocuments({ page: child })).toBe(1);
    });

    it('answers a refusal before acceptance as before, however long it takes', async () => {
      const alice = await makeActor('rc');
      const bob = await makeActor('rcbob');
      const page = await pageUnder(root, { path: `${PREFIX}rc`, creator: alice._id });
      const restricted = await anchorFixture(`${PREFIX}rc-ro`, [binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);
      const forbidden = await send(impatient, bob, 'PUT', installPath(restricted.pageId), {
        body: { expectedRevision: restricted.head.headRevision, bindings: [binding('user', bob._id, 'manage')] },
      });
      expect([forbidden.status, forbidden.body.error?.code]).toEqual([403, 'PAGE_NOT_GRANTED']);
      const invalid = await send(impatient, alice, 'PUT', installPath(page), {
        body: await installBody(alice, page, { bindings: [binding('user', newId(), 'manage')] }),
      });
      expect(invalid.status).toBe(400);
      const stale = await send(impatient, alice, 'PUT', installPath(page), {
        body: { expectedRevision: hexOf(newId()), bindings: [binding('user', alice._id, 'manage')] },
      });
      expect([stale.status, stale.body.error?.code]).toEqual([409, 'POLICY_REVISION_STALE']);
      const body = await installBody(alice, page);
      const busy = await withPointerGateHeld(crowi, () => send(impatient, alice, 'PUT', installPath(page), { body }));
      expect([busy.status, busy.body.error?.code]).toEqual([409, 'AUTHORIZATION_OPERATION_IN_PROGRESS']);
    });

    it('counts 250 Pages from preparing to applied without ever going back', async () => {
      const alice = await makeActor('rd');
      const path = `${PREFIX}rd`;
      const top = await pageUnder(root, { path, creator: alice._id });
      for (let i = 1; i < 250; i++) await pageUnder(root, { path: `${path}/m${i}`, creator: alice._id });
      const marking = barrier();
      const writing = barrier();
      const mark = transitionModule.setPageAccessTransitionsBatch;
      jest.spyOn(transitionModule, 'setPageAccessTransitionsBatch').mockImplementationOnce(async (...args) => {
        await marking.wait();
        return mark(...args);
      });
      const write = transitionModule.writePagesUnderAccessTransitionBatch;
      jest.spyOn(transitionModule, 'writePagesUnderAccessTransitionBatch').mockImplementationOnce(async (...args) => {
        await writing.wait();
        return write(...args);
      });
      const gated = gatedDriver();
      gated.allow(0);
      await withDriver(gated.driver, async () => {
        const answer = await send(impatient, alice, 'PUT', installPath(top), { body: await installBody(alice, top) });
        expect(answer.status).toBe(202);
        const id = answer.body.operationId as string;
        const read = async () => {
          const { state, stage, done, total } = (await progressOf(alice, id)).body;
          return [state, stage, done, total];
        };
        await marking.reached;
        expect(await read()).toEqual(['running', 'preparing', null, null]);
        marking.open();
        await writing.reached;
        expect(await read()).toEqual(['running', 'writing', 0, 250]);
        writing.open();
        await until(() => gated.state.calls >= 1);
        expect(await read()).toEqual(['running', 'releasing', 0, 250]);
        gated.allow(100);
        await until(() => gated.state.calls >= 101);
        expect(await read()).toEqual(['running', 'releasing', 100, 250]);
        gated.allow(200);
        await until(() => gated.state.calls >= 201);
        expect(await read()).toEqual(['running', 'releasing', 200, 250]);
        gated.allow(Number.POSITIVE_INFINITY);
        await finished(id);
        expect(await read()).toEqual(['applied', null, 250, 250]);
      });
    });

    it('survives a throw after the 202, logs it without the path or the message, and is continued after the lease ran out', async () => {
      const alice = await makeActor('re');
      const page = await pageUnder(root, { path: `${PREFIX}re-secret`, creator: alice._id });
      const warnings = captureWarnings();
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      const held = barrier();
      jest.spyOn(transitionModule, 'writePagesUnderAccessTransitionBatch').mockImplementationOnce(async () => {
        await held.wait();
        throw new Error(`boom ${PREFIX}re-secret ${hexOf(alice._id)}:manage`);
      });
      try {
        const answer = await send(impatient, alice, 'PUT', installPath(page), { body: await installBody(alice, page) });
        expect(answer.status).toBe(202);
        const id = answer.body.operationId as string;
        await held.reached;
        held.open();
        await until(() => warnings.some((w) => w.message.includes('after it was answered')));
        await crowi.drainSideEffects();
        await new Promise((resolve) => setImmediate(resolve));
        expect(unhandled).toEqual([]);
        const logged = warnings.find((w) => w.message.includes('after it was answered'));
        expect(logged?.data).toEqual({ errorName: 'Error', operationId: id });
        expect(JSON.stringify(warnings)).not.toMatch(/re-secret|boom/);
        expect((await operationById(id))?.state).toBe('pending');

        await expireLease(operations(), new Types.ObjectId(id));
        expect((await progressOf(alice, id)).body.state).toBe('waiting');
        expect((await runPagePolicyResumeTick(crowi)).resumed).toBe(1);
        expect((await progressOf(alice, id)).body.state).toBe('applied');
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    });

    const breakPage = async (child: Types.ObjectId) => {
      await pages().updateOne({ _id: child }, { $set: { effectiveAccessPolicyId: null } });
    };
    const holdByAnotherChange = async (child: Types.ObjectId) => {
      const other = await operations().insertOne({
        kind: 'page-transition',
        state: 'pending',
        actorKey: hexOf(newId()),
        command: 'pages.access.policy.put',
        idempotencyKey: nextKey(),
        progress: null,
        lease: { owner: 'other', token: 't', until: new Date(Date.now() + 60_000) },
      });
      const set = await transitionModule.setPageAccessTransition(crowi, {
        operationId: other.insertedId as unknown as Types.ObjectId,
        kind: 'pointer',
        targetDigest: 'f'.repeat(64),
        pageId: child,
      });
      expect(set.kind).toBe('set');
    };

    it.each([
      { name: 'an unreadable Page below', code: 'POLICY_UNUSABLE', broken: breakPage, left: 0 },
      { name: "another change's marker below", code: 'CONFLICT', broken: holdByAnotherChange, left: 1 },
    ])('reports a change given up after the 202 with the public code: $name', async ({ code, broken, left }) => {
      const alice = await makeActor('rf');
      const path = `${PREFIX}rf-${code.toLowerCase()}`;
      const top = await pageUnder(root, { path, creator: alice._id });
      const child = await pageUnder(root, { path: `${path}/child`, creator: alice._id });
      const held = barrier();
      const mark = transitionModule.setPageAccessTransitionsBatch;
      jest.spyOn(transitionModule, 'setPageAccessTransitionsBatch').mockImplementationOnce(async (...args) => {
        await held.wait();
        return mark(...args);
      });
      const answer = await send(impatient, alice, 'PUT', installPath(top), { body: await installBody(alice, top) });
      expect(answer.status).toBe(202);
      const id = answer.body.operationId as string;
      await held.reached;
      await broken(child);
      held.open();
      await finished(id);

      const progress = await progressOf(alice, id);
      expect(progress.body).toMatchObject({ state: 'failed', code, stage: null });
      expect(JSON.stringify(progress.body)).not.toContain(hexOf(child));
      expect(JSON.stringify(progress.body)).not.toContain(path);
      // Only the other change's own marker stays.
      expect(await pages().countDocuments({ accessPolicyTransition: { $ne: null } })).toBe(left);
      expect((await collectionOf('pointeroperationgates' as never).findOne({}))?.operationId ?? null).toBeNull();
    });

    it("answers where one of the caller's own moves stands, counting its Pages and naming no path", async () => {
      const alice = await makeActor('rm');
      const bob = await makeActor('rmbob');
      const path = `${PREFIX}rm-source`;
      const first = await readyPage(path, alice, { head: root });
      for (const n of [1, 2]) await readyPage(`${path}/m${n}`, alice, { head: root });
      const move = {
        command: 'subtree-rename' as const,
        actor: alice,
        pageId: first._id as Types.ObjectId,
        oldPath: null,
        newPath: `${PREFIX}rm-target`,
        includeDescendants: true,
        createRedirect: false,
        strategy: null,
      };
      const request = { ...move, ...moveConfirmationOf(await planFor(move)), idempotencyKey: hierarchyKey() };
      const gated = gatedDriver();
      gated.allow(0);
      await withDriver(gated.driver, async () => {
        const running = runHierarchyCommand(request);
        await until(() => gated.state.calls > 0);
        const id = String((await operations().findOne({ idempotencyKey: request.idempotencyKey }))?._id);
        const during = await progressOf(alice, id);
        expect(during.body).toEqual({ operationId: id, state: 'running', stage: 'releasing', done: 0, total: 3, code: null });
        expect(await progressOf(bob, id)).toEqual({ status: 404, body: { error: { code: 'NOT_FOUND', message: 'Not found' } } });
        gated.allow(Number.POSITIVE_INFINITY);
        expect((await running).kind).toBe('completed');
        const done = await progressOf(alice, id);
        expect(PageAccessOperationProgressSchema.strict().parse(done.body)).toMatchObject({ state: 'applied', done: 3, total: 3 });
        expect(JSON.stringify(done.body)).not.toContain('rm-');
      });
    });

    it('answers 202 running when an accepted change comes back unfinished, and the resume finishes it once the search is repaired', async () => {
      const alice = await makeActor('rg');
      const page = await pageUnder(root, { path: `${PREFIX}rg`, creator: alice._id });
      const gated = gatedDriver();
      gated.state.failing = true;
      await withDriver(gated.driver, async () => {
        const answer = await send(hono, alice, 'PUT', installPath(page), { body: await installBody(alice, page) });
        expect(answer).toMatchObject({ status: 202, body: { outcome: 'running', code: 'AUTHORIZATION_OPERATION_RUNNING' } });
        const id = answer.body.operationId as string;
        gated.state.failing = false;
        expect((await repairPageSearchWork(crowi, { context: openSearchMaintenanceContext({ isolation: 'drained' }) })).kind).toBe('repaired');
        await expireLease(operations(), new Types.ObjectId(id));
        expect((await runPagePolicyResumeTick(crowi)).resumed).toBe(1);
        expect((await progressOf(alice, id)).body).toMatchObject({ state: 'applied', done: 1, total: 1 });
      });
    });
  });
});
