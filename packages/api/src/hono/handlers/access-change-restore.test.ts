const ORIGINAL_LOG_LEVEL = process.env.LOG_LEVEL;
// The access-change guard logs at warn; the test project's floor is error, and the floor is read once on the first record.
process.env.LOG_LEVEL = 'info';

import { AccessChangeErrorSchema, AccessChangePlanSchema, AccessChangePreviewSchema } from '@crowi/api-contract';
import { Types } from 'mongoose';
import * as plansService from 'src/service/page-access/access-change-plans';
import * as restoreModule from 'src/service/page-access/access-change-restore';
import * as restorePlansModule from 'src/service/page-access/access-change-restore-plans';
import { acquireImpactEvaluationSlot } from 'src/service/page-access/access-change-impact';
import { createAdminAuthorizationDispatcher } from 'src/service/page-access/admin-operations';
import { ensureAccessPolicyBootstrap } from 'src/service/page-access/access-policy-bootstrap';
import { registerPolicyRestoreSourceCheck } from 'src/service/page-access/access-change-restore';
import { resetRestoreSourceCheckForTests } from 'src/service/page-access/access-change-execution';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { binding, clearCollections, collectionOf, hexOf, newId, pageUnder, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';
import type { LogRecord } from 'src/util/logger';
import * as logSink from 'src/util/logger-sink';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createHonoApp, createJwtAuth } from '../app';
import { registerAccessChangeApprovalRoutes } from './access-change-approval';
import { accessChangeProposalRateLimiter, registerAccessChangePlanRoutes } from './access-change-plans';
import { registerAccessChangeRestoreRoutes } from './access-change-restore';
import * as pageAccessHandler from './page-access';

type Body = Record<string, any>;
type Call = { status: number; headers: Headers; body: Body };
type Actor = { _id: Types.ObjectId; token: string };

const plans = () => collectionOf('accesschangeplans');
const PREVIEW = '/access-change-plans/restore-policy/preview';
const CREATE = '/access-change-plans/restore-policy';

let seq = 0;
const nextKey = () => `restore-http-${Date.now().toString(36)}-${seq++}-xxxxxxxx`;

describe('Routes /api/access-change-plans/restore-policy (Hono)', () => {
  let hono: ReturnType<typeof createHonoApp>;

  const makeActor = async (tag: string): Promise<Actor> => {
    const n = seq++;
    const created = await createTestUser({
      name: `ACR ${tag} ${n}`,
      username: `acr${tag}${n}${Date.now().toString(36)}`,
      email: `acr-${tag}-${n}-${Date.now()}@example.com`,
    });
    return { _id: created.user._id as Types.ObjectId, token: created.accessToken };
  };

  const patToken = async (user: Actor, scopes: string[]): Promise<string> => {
    const Pat = crowi.model('PersonalAccessToken') as unknown as {
      generateToken(): { token: string; tokenHash: string };
      create(doc: Record<string, unknown>): Promise<unknown>;
    };
    const { token, tokenHash } = Pat.generateToken();
    await Pat.create({ tokenHash, userId: user._id, name: 'restore test', scopes });
    return token;
  };

  const call = async (token: string | null, path: string, options: { body?: unknown; key?: string | null; method?: string } = {}): Promise<Call> => {
    const headers: Record<string, string> = token === null ? { 'Content-Type': 'application/json' } : authHeaders(token);
    if (options.key !== null && options.key !== undefined) headers['idempotency-key'] = options.key;
    const res = await hono.request(path, {
      method: options.method ?? 'POST',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    let body: Body = {};
    try {
      body = (await res.json()) as Body;
    } catch {
      body = {};
    }
    return { status: res.status, headers: res.headers, body };
  };

  const checked = (res: Call, schema?: { safeParse(v: unknown): { success: boolean } }): Call => {
    if (res.status >= 400) expect(AccessChangeErrorSchema.safeParse(res.body).success).toBe(true);
    else if (schema) expect(schema.safeParse(res.body).success).toBe(true);
    return res;
  };
  const createChecked = async (token: string | null, operationId: string, key: string | null = nextKey()) =>
    checked(await call(token, CREATE, { body: { operationId }, key }), AccessChangePlanSchema);
  const previewChecked = async (token: string | null, operationId: string) =>
    checked(await call(token, PREVIEW, { body: { operationId } }), AccessChangePreviewSchema);

  /** An anchored page alice manages and bob reads, replaced by alice's plan (approved by her Web session); the operation that ran. */
  async function completedReplace() {
    const alice = await makeActor('alice');
    const bob = await makeActor('bob');
    const pageId = newId();
    const head = await publishPolicy(crowi, [binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')], { kind: 'page', anchorPageId: pageId });
    await pageUnder(head, { _id: pageId, path: `/authz-acr-${seq++}` });
    const stored = await call(alice.token, '/access-change-plans', {
      body: { command: { kind: 'page-policy.replace', pageId: hexOf(pageId), bindings: [binding('user', alice._id, 'manage')] } },
      key: nextKey(),
    });
    expect(stored.status).toBe(201);
    const reviewed = await call(alice.token, `/access-change-plans/${stored.body.planId}/review`, { body: {} });
    expect(reviewed.status).toBe(200);
    const done = await call(alice.token, `/access-change-plans/${stored.body.planId}/approve`, {
      body: { digest: stored.body.digest, reviewId: reviewed.body.reviewId, acknowledgements: reviewed.body.requiredAcknowledgements },
    });
    expect(done.body.state).toBe('completed');
    const plan = await plans().findOne({ _id: new Types.ObjectId(stored.body.planId) });
    const operationId = hexOf(plan?.execution.operationId);
    return { alice, bob, pageId, operationId };
  }

  /** A second, ordinary replacement of the same page: the policy head moves past the one the first operation published. */
  async function replaceAgain(alice: Actor, pageId: Types.ObjectId, bob: Actor) {
    const stored = await call(alice.token, '/access-change-plans', {
      body: {
        command: { kind: 'page-policy.replace', pageId: hexOf(pageId), bindings: [binding('user', alice._id, 'manage'), binding('user', bob._id, 'comment')] },
      },
      key: nextKey(),
    });
    expect(stored.status).toBe(201);
    const reviewed = await call(alice.token, `/access-change-plans/${stored.body.planId}/review`, { body: {} });
    const done = await call(alice.token, `/access-change-plans/${stored.body.planId}/approve`, {
      body: { digest: stored.body.digest, reviewId: reviewed.body.reviewId, acknowledgements: reviewed.body.requiredAcknowledgements },
    });
    expect(done.body.state).toBe('completed');
  }

  /** An admin's replace of an anchored page with one child, completed by her Web session; the receipt covers both pages. */
  async function completedInstall() {
    const alice = await makeActor('alice');
    await collectionOf('users').updateOne({ _id: alice._id }, { $set: { admin: true } });
    const root = (await collectionOf('pageaccesspolicies').findOne({ scopeKey: 'root' })) as { _id: Types.ObjectId; headRevision: string };
    const base = `/authz-acr-${seq++}`;
    const anchor = await pageUnder({ _id: root._id } as never, { path: `${base}/a`, creator: alice._id });
    const child = await pageUnder({ _id: root._id } as never, { path: `${base}/a/b` });
    const stored = await call(alice.token, '/access-change-plans', {
      body: { command: { kind: 'page-policy.replace', pageId: hexOf(anchor), bindings: [binding('user', alice._id, 'manage')] } },
      key: nextKey(),
    });
    expect(stored.status).toBe(201);
    const reviewed = await call(alice.token, `/access-change-plans/${stored.body.planId}/review`, { body: {} });
    const done = await call(alice.token, `/access-change-plans/${stored.body.planId}/approve`, {
      body: { digest: stored.body.digest, reviewId: reviewed.body.reviewId, acknowledgements: reviewed.body.requiredAcknowledgements },
    });
    expect(done.body.state).toBe('completed');
    const operationId = hexOf((await plans().findOne({ _id: new Types.ObjectId(stored.body.planId) }))?.execution.operationId);
    return { alice, anchor, child, operationId };
  }

  beforeAll(() => {
    hono = createHonoApp();
    hono.use('/access-change-plans', createJwtAuth(crowi));
    hono.use('/access-change-plans/*', createJwtAuth(crowi));
    const withPlans = registerAccessChangePlanRoutes(hono, crowi);
    const withApproval = registerAccessChangeApprovalRoutes(
      withPlans,
      crowi,
      createAdminAuthorizationDispatcher(crowi, { invalidationPublisher: async () => undefined }),
    );
    registerAccessChangeRestoreRoutes(withApproval, crowi);
  });

  afterAll(() => {
    if (ORIGINAL_LOG_LEVEL === undefined) delete process.env.LOG_LEVEL;
    else process.env.LOG_LEVEL = ORIGINAL_LOG_LEVEL;
  });

  beforeEach(async () => {
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    await enableArmsForTest('page-marker-producers');
    resetRestoreSourceCheckForTests();
    registerPolicyRestoreSourceCheck();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
    await clearCollections('accesschangeplans', 'authorizationoperations', 'userauthorizationstates', 'rolememberships', 'pages');
    await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
    await resetNonRootPolicies();
    await ensureAccessPolicyBootstrap(crowi);
  });

  const restorePlanCount = () => plans().countDocuments({ restoreOfOperationId: { $ne: null } });

  describe('the two routes (AC-01, AC-07)', () => {
    it('previews without storing, stores a plan with the operation it restores and replays a resent key', async () => {
      const { alice, operationId } = await completedReplace();
      const preview = await previewChecked(alice.token, operationId);
      expect(preview.status).toBe(200);
      expect(await restorePlanCount()).toBe(0);

      const key = nextKey();
      const first = await createChecked(alice.token, operationId, key);
      expect([first.status, first.body.restoreOfOperationId, first.body.replay]).toEqual([201, operationId, false]);
      expect(await restorePlanCount()).toBe(1);
      const again = await createChecked(alice.token, operationId, key);
      expect([again.status, again.body.planId, again.body.replay]).toEqual([200, first.body.planId, true]);
      expect(await restorePlanCount()).toBe(1);
    });

    it('rejects an unknown field, a malformed id, a missing or malformed key, and answers 401 without a token', async () => {
      const { alice, operationId } = await completedReplace();
      expect((await call(alice.token, CREATE, { body: { operationId, extra: 1 }, key: nextKey() })).status).toBe(400);
      expect((await call(alice.token, CREATE, { body: { operationId: 'nope' }, key: nextKey() })).status).toBe(400);
      expect((await call(alice.token, CREATE, { body: { operationId }, key: null })).status).toBe(400);
      expect((await call(alice.token, CREATE, { body: { operationId }, key: 'short' })).status).toBe(400);
      expect((await call(alice.token, PREVIEW, { body: { operationId, extra: 1 } })).status).toBe(400);
      expect((await call(null, CREATE, { body: { operationId }, key: nextKey() })).status).toBe(401);
      expect((await call(null, PREVIEW, { body: { operationId } })).status).toBe(401);
    });

    it('does not look at an Idempotency-Key on the preview', async () => {
      const { alice, operationId } = await completedReplace();
      const key = nextKey();
      await createChecked(alice.token, operationId, key);
      const lookup = jest.spyOn(restorePlansModule, 'resolvePolicyRestoreReplay');
      const preview = checked(await call(alice.token, PREVIEW, { body: { operationId }, key }), AccessChangePreviewSchema);
      expect(preview.status).toBe(200);
      expect(lookup).not.toHaveBeenCalled();
    });

    it('answers a resend after the head moved from the stored row without reading the operation', async () => {
      const { alice, bob, operationId, pageId } = await completedReplace();
      const key = nextKey();
      const first = await createChecked(alice.token, operationId, key);
      await replaceAgain(alice, pageId, bob);
      const read = jest.spyOn(restoreModule, 'readRestoreSource');
      const compare = jest.spyOn(restoreModule, 'compareRestoreReceipt');
      const replay = await createChecked(alice.token, operationId, key);
      expect([replay.status, replay.body.planId, replay.body.replay]).toEqual([200, first.body.planId, true]);
      expect(read).not.toHaveBeenCalled();
      expect(compare).not.toHaveBeenCalled();
    });

    it('conflicts a key used for another operation or for an ordinary plan', async () => {
      const a = await completedReplace();
      const b = await completedReplace();
      const key = nextKey();
      await createChecked(a.alice.token, a.operationId, key);
      const other = await createChecked(a.alice.token, b.operationId, key);
      expect([other.status, other.body.error.code]).toEqual([409, 'IDEMPOTENCY_KEY_CONFLICT']);
      const plain = nextKey();
      const stored = await call(b.alice.token, '/access-change-plans', {
        body: { command: { kind: 'page-policy.replace', pageId: hexOf(b.pageId), bindings: [binding('user', b.alice._id, 'manage')] } },
        key: plain,
      });
      expect(stored.status).toBe(201);
      const clash = await createChecked(b.alice.token, b.operationId, plain);
      expect([clash.status, clash.body.error.code]).toEqual([409, 'IDEMPOTENCY_KEY_CONFLICT']);
    });
  });

  describe('secrecy and order (AC-06, AC-08)', () => {
    it('answers the same 404 for an unknown id, a reader, a stranger, and an operation that is not a plan change', async () => {
      const { alice, bob, operationId } = await completedReplace();
      const stranger = await makeActor('stranger');
      const raw = await collectionOf('authorizationoperations').insertOne({
        kind: 'policy-edit',
        state: 'succeeded',
        actorKey: hexOf(alice._id),
        command: 'pages.access.policy.put',
        idempotencyKey: `raw-${hexOf(newId())}`,
        requestFingerprint: 'f'.repeat(64),
        intent: { audit: null, invalidation: { kind: 'page', pageId: hexOf(newId()) } },
        progress: null,
        result: { kind: 'applied' },
        lease: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        finishedAt: new Date(),
      });
      const bodies: Body[] = [];
      for (const [token, id] of [
        [alice.token, hexOf(newId())],
        [bob.token, operationId],
        [stranger.token, operationId],
        [alice.token, hexOf(raw.insertedId)],
      ] as const) {
        for (const response of [
          await call(token, CREATE, { body: { operationId: id }, key: nextKey() }),
          await call(token, PREVIEW, { body: { operationId: id } }),
        ]) {
          checked(response);
          expect(response.status).toBe(404);
          bodies.push(response.body);
        }
      }
      for (const body of bodies) expect(body).toEqual(bodies[0]);
      expect(bodies[0].error).toMatchObject({ code: 'OPERATION_NOT_FOUND' });
      expect(bodies[0].error.details).toBeUndefined();
      expect(await restorePlanCount()).toBe(0);
    });

    it('shows a conflict to a manager only, counting only pages the caller can read', async () => {
      const { alice, bob, operationId, pageId } = await completedReplace();
      await replaceAgain(alice, pageId, bob);
      const conflict = await createChecked(alice.token, operationId);
      expect([conflict.status, conflict.body.error.code, conflict.body.error.details.blockers]).toEqual([
        409,
        'RESTORE_CONFLICT',
        [{ reason: 'head-changed' }],
      ]);
      expect((await createChecked(bob.token, operationId)).status).toBe(404);
    });

    it('reports page conflicts with counts for an install restore', async () => {
      const { alice, child, operationId } = await completedInstall();
      await collectionOf('pages').updateOne({ _id: child }, { $set: { status: 'deleted' } });
      const trashed = await createChecked(alice.token, operationId);
      expect([trashed.status, trashed.body.error.code, trashed.body.error.details.blockers]).toEqual([
        409,
        'RESTORE_CONFLICT',
        [{ reason: 'pages-trashed', count: 1 }],
      ]);
    });

    it('answers 422 IMPACT_INCOMPLETE (unstable) for a receipt page whose row cannot be read', async () => {
      const { alice, child, operationId } = await completedInstall();
      await collectionOf('pages').updateOne({ _id: child }, { $set: { status: 'not-a-status' } });
      for (const res of [await createChecked(alice.token, operationId), checked(await call(alice.token, PREVIEW, { body: { operationId } }))]) {
        expect([res.status, res.body.error.code, res.body.error.details.blockers]).toEqual([
          422,
          'IMPACT_INCOMPLETE',
          [{ code: 'IMPACT_INCOMPLETE', limit: 'unstable' }],
        ]);
      }
      expect(await restorePlanCount()).toBe(0);
    });

    it('answers 422 RESTORE_UNAVAILABLE for a receipt that cannot be restored', async () => {
      const { alice, operationId } = await completedReplace();
      await collectionOf('authorizationoperations').updateOne(
        { _id: new Types.ObjectId(operationId) },
        { $set: { 'result.restoreReceipt.repointedStatus': 'unavailable', 'result.restoreReceipt.unavailableReason': 'bound-exceeded' } },
      );
      const res = await createChecked(alice.token, operationId);
      expect([res.status, res.body.error.code, res.body.error.details.blockers]).toEqual([422, 'RESTORE_UNAVAILABLE', [{ reason: 'receipt-unavailable' }]]);
    });

    it('answers 403 INSUFFICIENT_SCOPE to a token without the propose scope, and 409 POLICY_MODEL_REQUIRED under legacy authority', async () => {
      const { alice, operationId } = await completedReplace();
      const readOnly = await patToken(alice, ['pages:read']);
      const scope = checked(await call(readOnly, CREATE, { body: { operationId }, key: nextKey() }));
      expect([scope.status, scope.body.error.code, scope.body.error.details]).toEqual([403, 'INSUFFICIENT_SCOPE', { requiredScope: 'page-access:propose' }]);
      const preview = checked(await call(readOnly, PREVIEW, { body: { operationId } }));
      expect(preview.status).toBe(403);
      const proposer = await patToken(alice, ['page-access:propose', 'pages:read']);
      expect((await createChecked(proposer, operationId)).status).toBe(201);
      setRequestAuthorityForTests(crowi, null);
      const legacy = checked(await call(alice.token, CREATE, { body: { operationId }, key: nextKey() }));
      expect([legacy.status, legacy.body.error.code]).toEqual([409, 'POLICY_MODEL_REQUIRED']);
    });

    it('runs the replay lookup, the operation read, the page view and the limiter, in that order, before the service', async () => {
      const { alice, operationId } = await completedReplace();
      const order: string[] = [];
      const wrap = <T extends object, K extends keyof T>(target: T, name: K, label: string) => {
        const original = target[name] as unknown as (...args: unknown[]) => unknown;
        jest.spyOn(target, name as never).mockImplementation(function (this: unknown, ...args: unknown[]) {
          order.push(label);
          return original.apply(this, args);
        } as never);
      };
      wrap(restorePlansModule, 'resolvePolicyRestoreReplay', 'replay');
      wrap(restoreModule, 'readRestoreSource', 'source');
      wrap(pageAccessHandler, 'readPageAccessViewOutcome', 'view');
      wrap(accessChangeProposalRateLimiter(crowi), 'hit', 'limiter');
      wrap(restorePlansModule, 'createPolicyRestorePlan', 'service');
      expect((await createChecked(alice.token, operationId)).status).toBe(201);
      expect(order).toEqual(['replay', 'source', 'view', 'limiter', 'service']);
    });

    it('spends one rate hit per proposal and none for a 404 or a replay', async () => {
      const { alice, operationId } = await completedReplace();
      const hit = jest.spyOn(accessChangeProposalRateLimiter(crowi), 'hit');
      const service = jest.spyOn(restorePlansModule, 'createPolicyRestorePlan');
      await call(alice.token, CREATE, { body: { operationId: hexOf(newId()) }, key: nextKey() });
      expect(hit).not.toHaveBeenCalled();
      const key = nextKey();
      expect((await createChecked(alice.token, operationId, key)).status).toBe(201);
      expect(hit).toHaveBeenCalledTimes(1);
      expect((await createChecked(alice.token, operationId, key)).status).toBe(200);
      expect(hit).toHaveBeenCalledTimes(1);
      expect(service).toHaveBeenCalledTimes(1);
      hit.mockResolvedValueOnce({ allowed: false, count: 11, limit: 10, retryAfterSeconds: 25 });
      const limited = checked(await call(alice.token, PREVIEW, { body: { operationId } }));
      expect([limited.status, limited.body.error.code]).toEqual([429, 'RATE_LIMITED']);
      expect(limited.headers.get('retry-after')).toBeTruthy();
    });
  });

  describe('refusals of the services and unexpected failures (AC-01)', () => {
    it('answers 503 IMPACT_BUSY while the evaluation slot is held', async () => {
      const { alice, operationId } = await completedReplace();
      const release = acquireImpactEvaluationSlot();
      try {
        const busy = checked(await call(alice.token, CREATE, { body: { operationId }, key: nextKey() }));
        expect([busy.status, busy.body.error.code, busy.headers.get('retry-after')]).toEqual([503, 'IMPACT_BUSY', '2']);
      } finally {
        release?.();
      }
    });

    it('passes the refusal of the propose step through with its own status and code', async () => {
      const { alice, operationId } = await completedReplace();
      jest
        .spyOn(plansService, 'proposeAccessChange')
        .mockResolvedValue(new plansService.AccessChangeRefusal('PLAN_LIMIT_EXCEEDED', { retryAt: new Date(Date.now() + 60_000).toISOString() }));
      const limited = checked(await call(alice.token, CREATE, { body: { operationId }, key: nextKey() }));
      expect([limited.status, limited.body.error.code]).toEqual([429, 'PLAN_LIMIT_EXCEEDED']);
      expect(limited.body.error.message).toBe(
        'Too many proposals are waiting for approval. Approve or reject older ones on the wiki; unapproved proposals expire after 24 hours.',
      );
    });

    it('answers a redacted 500 INTERNAL_ERROR when the operation read, the page view or the service throws, logging only the error name and the operation id', async () => {
      const { alice, operationId } = await completedReplace();
      const secret = 'SECRET-driver-message-0123456789abcdef';
      const failures: Array<() => void> = [
        () => jest.spyOn(restoreModule, 'readRestoreSource').mockRejectedValue(new Error(secret, { cause: new Error(secret) })),
        () => jest.spyOn(pageAccessHandler, 'readPageAccessViewOutcome').mockRejectedValue(new Error(secret)),
        () => jest.spyOn(restorePlansModule, 'createPolicyRestorePlan').mockRejectedValue(new Error(secret)),
        () => jest.spyOn(restorePlansModule, 'previewPolicyRestore').mockRejectedValue(new Error(secret)),
      ];
      const requests = [
        () => call(alice.token, CREATE, { body: { operationId }, key: nextKey() }),
        () => call(alice.token, PREVIEW, { body: { operationId } }),
      ];
      for (const [index, arm] of failures.entries()) {
        // The first three failures break both routes; the preview-only service is reached by the preview alone.
        for (const [routeIndex, request] of requests.entries()) {
          if (index === 3 && routeIndex === 0) continue;
          if (index === 2 && routeIndex === 1) continue;
          jest.restoreAllMocks();
          const records: LogRecord[] = [];
          jest.spyOn(logSink, 'write').mockImplementation((record) => {
            records.push(record);
          });
          arm();
          const res = await request();
          expect(res.status).toBe(500);
          expect(res.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error' } });
          expect(JSON.stringify(res.body)).not.toContain(secret);
          const logged = JSON.stringify(records);
          expect(logged).not.toContain(secret);
          expect(logged).not.toMatch(/\n\s+at /);
          expect(records.map((r) => r.namespace)).not.toContain('crowi:hono:onError');
          const guarded = records.filter((r) => r.namespace === 'crowi:hono:handlers:access-change-plans');
          expect(guarded).toHaveLength(1);
          expect(guarded[0].data).toEqual({ errorName: 'Error', operationId });
        }
      }
    });
  });
});
