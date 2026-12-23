import { AccessChangeErrorSchema, AccessChangePlanSchema } from '@crowi/api-contract';
import { Types } from 'mongoose';
import { storeAccessChangeReview } from 'src/models/access-change-plan';
import { readPolicyByScope } from 'src/models/page-access-policy';
import { ensureAccessPolicyBootstrap } from 'src/service/page-access/access-policy-bootstrap';
import * as impactModule from 'src/service/page-access/access-change-impact';
import * as planService from 'src/service/page-access/access-change-plans';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import {
  binding,
  clearCollections,
  collectionOf,
  hexOf,
  joinRole,
  makeRole,
  newId,
  pageUnder,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import * as loggerModule from 'src/util/logger';
import { createJwtUtil } from 'src/util/jwt';
import { createHonoApp, createJwtAuth } from '../app';
import { accessChangeProposalRateLimiter, registerAccessChangePlanRoutes } from './access-change-plans';

type Body = Record<string, any>;
type Call = { status: number; headers: Headers; body: Body };
type Actor = { _id: Types.ObjectId; token: string };

const plans = () => collectionOf('accesschangeplans');

let seq = 0;
const nextKey = () => `plan-http-${Date.now().toString(36)}-${seq++}-xxxxxxxx`;

describe('Routes /api/access-change-plans (Hono)', () => {
  let hono: ReturnType<typeof createHonoApp>;
  let admin: Actor;

  const makeActor = async (tag: string, isAdmin = false): Promise<Actor> => {
    const n = seq++;
    const created = await createTestUser({
      name: `ACP ${tag} ${n}`,
      username: `acp${tag}${n}${Date.now().toString(36)}`,
      email: `acp-${tag}-${n}-${Date.now()}@example.com`,
      admin: isAdmin,
    });
    return { _id: created.user._id as Types.ObjectId, token: created.accessToken };
  };

  const oauthToken = (user: Actor, scopes: string[]) =>
    createJwtUtil(crowi).signOauthAccessToken({ apiCredentialVersion: 1, user: { _id: user._id } as never, scopes: scopes as never, clientId: 'crowi-cli' });

  const call = async (
    token: string | null,
    method: string,
    path: string,
    options: { body?: unknown; raw?: string; key?: string | null } = {},
  ): Promise<Call> => {
    const headers: Record<string, string> = token === null ? { 'Content-Type': 'application/json' } : authHeaders(token);
    if (options.key !== null && options.key !== undefined) headers['idempotency-key'] = options.key;
    const res = await hono.request(path, {
      method,
      headers,
      body: options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
    });
    let body: Body = {};
    try {
      body = (await res.json()) as Body;
    } catch {
      body = {};
    }
    return { status: res.status, headers: res.headers, body };
  };

  /** Every error body a plan route answers must be one the contract names. */
  const envelope = (res: Call): Call => {
    if (res.status >= 400) expect(AccessChangeErrorSchema.safeParse(res.body).success).toBe(true);
    else if (res.body.planId) expect(AccessChangePlanSchema.safeParse(res.body).success).toBe(true);
    return res;
  };
  const preview = async (token: string | null, command: unknown) => envelope(await call(token, 'POST', '/access-change-plans/preview', { body: { command } }));
  const create = async (token: string | null, command: unknown, extra: Record<string, unknown> = {}, key: string | null = nextKey()) =>
    envelope(await call(token, 'POST', '/access-change-plans', { body: { command, ...extra }, key }));
  const read = async (token: string | null, planId: string) => envelope(await call(token, 'GET', `/access-change-plans/${planId}`));
  const apply = async (token: string | null, planId: string) => envelope(await call(token, 'POST', `/access-change-plans/${planId}/apply`, { body: {} }));

  const replace = (pageId: Types.ObjectId, bindings: Array<ReturnType<typeof binding>>) => ({ kind: 'page-policy.replace', pageId: hexOf(pageId), bindings });

  const ownedPage = async (bindings: Array<ReturnType<typeof binding>>, path = `/authz-acp-${seq++}`, fields: Record<string, unknown> = {}) => {
    const pageId = newId();
    const head = await publishPolicy(crowi, bindings, { kind: 'page', anchorPageId: pageId });
    await pageUnder(head, { _id: pageId, path, ...fields });
    return { pageId, head };
  };

  beforeAll(async () => {
    hono = createHonoApp();
    hono.use('/access-change-plans', createJwtAuth(crowi));
    hono.use('/access-change-plans/*', createJwtAuth(crowi));
    registerAccessChangePlanRoutes(hono, crowi);
    admin = await makeActor('admin', true);
  });

  beforeEach(() => setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 }));

  afterEach(async () => {
    jest.restoreAllMocks();
    setRequestAuthorityForTests(crowi, null);
    await clearCollections('accesschangeplans', 'userauthorizationstates', 'rolememberships', 'pages');
    await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
    await resetNonRootPolicies();
    await ensureAccessPolicyBootstrap(crowi);
  });

  describe('error envelope (AC-01)', () => {
    it('answers 401 without a token, including on the bare create path', async () => {
      for (const [method, path] of [
        ['POST', '/access-change-plans'],
        ['POST', '/access-change-plans/preview'],
        ['GET', `/access-change-plans/${hexOf(newId())}`],
        ['POST', `/access-change-plans/${hexOf(newId())}/apply`],
      ] as const) {
        const res = await call(null, method, path, { ...(method === 'POST' ? { body: {} } : {}), key: nextKey() });
        expect([path, res.status]).toEqual([path, 401]);
      }
    });

    it('answers a zod failure, a binding failure and a non-active user in the shapes the contract names', async () => {
      const alice = await makeActor('envelope');
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage')]);
      const unknownField = await preview(alice.token, { kind: 'page-policy.inherit', pageId: hexOf(pageId), extra: true });
      expect(unknownField.status).toBe(400);
      expect(unknownField.body.error.details).toEqual({ fieldErrors: expect.any(Object), formErrors: expect.any(Array) });
      const badKey = await create(alice.token, { kind: 'page-policy.inherit', pageId: hexOf(pageId) }, {}, 'short');
      expect(badKey.status).toBe(400);

      const duplicate = await preview(alice.token, replace(pageId, [binding('user', alice._id, 'manage'), binding('user', alice._id, 'read')]));
      expect([duplicate.status, duplicate.body.error.code]).toEqual([400, 'VALIDATION_ERROR']);
      expect(Object.keys(duplicate.body.error.details.fieldErrors).every((k) => k.startsWith('bindings'))).toBe(true);

      const inactive = await makeActor('suspended');
      await collectionOf('users').updateOne({ _id: inactive._id }, { $set: { status: 3 } });
      const suspended = await preview(inactive.token, { kind: 'page-policy.inherit', pageId: hexOf(pageId) });
      expect([suspended.status, suspended.body.error.code]).toEqual([403, 'USER_SUSPENDED']);
      expect(suspended.body.error.redirectTo).toBeDefined();
    });

    it('answers a refusal a service returns with the status its code fixes and the headers it calls for', async () => {
      const alice = await makeActor('refusal');
      const retryAt = new Date(Date.now() + 30_000).toISOString();
      jest.spyOn(planService, 'previewAccessChange').mockResolvedValueOnce(new planService.AccessChangeRefusal('RATE_LIMITED', { retryAt }));
      const limited = await preview(alice.token, { kind: 'role.delete', roleId: hexOf(newId()) });
      expect([limited.status, limited.body.error.code, limited.body.error.details]).toEqual([429, 'RATE_LIMITED', { retryAt }]);
      expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(29);

      jest.spyOn(planService, 'previewAccessChange').mockResolvedValueOnce(new planService.AccessChangeRefusal('IMPACT_BUSY'));
      const busy = await preview(alice.token, { kind: 'role.delete', roleId: hexOf(newId()) });
      expect([busy.status, busy.headers.get('retry-after')]).toEqual([503, '2']);

      for (const [code, status] of Object.entries(planService.ACCESS_CHANGE_REFUSAL_STATUS)) {
        jest.spyOn(planService, 'readAccessChangeStatus').mockResolvedValueOnce(new planService.AccessChangeRefusal(code as never));
        const res = await call(alice.token, 'GET', `/access-change-plans/${hexOf(newId())}`);
        expect([code, res.status, res.body.error.code]).toEqual([code, status, code]);
      }
    });
  });

  describe('scopes and authorization (AC-03)', () => {
    it('asks a page command for page-access:propose and pages:read, a Role command for roles:propose and roles:read', async () => {
      const alice = await makeActor('scopes');
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage')]);
      const inherit = { kind: 'page-policy.inherit', pageId: hexOf(pageId) };
      for (const [scopes, required] of [
        [['pages:read'], 'page-access:propose'],
        [['page-access:propose'], 'pages:read'],
        [['roles:propose', 'roles:read'], 'page-access:propose'],
      ] as const) {
        const res = await preview(oauthToken(alice, [...scopes]), inherit);
        expect([res.status, res.body.error.code, res.body.error.details]).toEqual([403, 'INSUFFICIENT_SCOPE', { requiredScope: required }]);
        expect(res.headers.get('www-authenticate')).toContain(`scope="${required}"`);
      }
      const role = { kind: 'role.create', values: { displayName: 'scoped' } };
      const noRoleScope = await preview(oauthToken(admin, ['page-access:propose', 'pages:read']), role);
      expect([noRoleScope.status, noRoleScope.body.error.details]).toEqual([403, { requiredScope: 'roles:propose' }]);
      const roleOnlyRead = await preview(oauthToken(admin, ['roles:read']), role);
      expect(roleOnlyRead.body.error.details).toEqual({ requiredScope: 'roles:propose' });
      expect((await preview(oauthToken(admin, ['roles:propose', 'roles:read']), role)).status).toBe(200);
      expect(
        (
          await preview(oauthToken(alice, ['page-access:propose', 'pages:read']), {
            kind: 'page-policy.replace',
            pageId: hexOf(pageId),
            bindings: [binding('user', alice._id, 'manage'), binding('linkClaimant', '*', 'read')],
          })
        ).status,
      ).toBe(200);
    });

    it('asks the scope of the command kind on GET and apply only after the plan is visible', async () => {
      const alice = await makeActor('scopes-get');
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('linkClaimant', '*', 'read')]);
      const stored = await create(alice.token, replace(pageId, [binding('user', alice._id, 'manage')]));
      expect(stored.status).toBe(201);
      const readOnly = oauthToken(alice, ['pages:read']);
      for (const run of [read, apply]) {
        const res = await run(readOnly, stored.body.planId);
        expect([res.status, res.body.error.details, res.headers.get('www-authenticate')]).toEqual([
          403,
          { requiredScope: 'page-access:propose' },
          'Bearer error="insufficient_scope", scope="page-access:propose"',
        ]);
        const stranger = await makeActor('stranger');
        const hidden = await run(oauthToken(stranger, ['pages:read']), stored.body.planId);
        expect([hidden.status, hidden.body.error.code]).toEqual([404, 'NOT_FOUND']);
      }
    });

    it('refuses a non-admin a Role command and a proposer without MANAGE a page command', async () => {
      const alice = await makeActor('authz');
      const bob = await makeActor('authz-bob');
      const { pageId } = await ownedPage([binding('user', bob._id, 'manage'), binding('user', alice._id, 'read')]);
      expect((await preview(alice.token, { kind: 'role.create', values: { displayName: 'nope' } })).body.error.code).toBe('ADMIN_REQUIRED');
      const forbidden = await preview(alice.token, replace(pageId, [binding('user', alice._id, 'manage')]));
      expect([forbidden.status, forbidden.body.error.code]).toEqual([403, 'PAGE_NOT_GRANTED']);
      const hiddenPage = await ownedPage([binding('user', bob._id, 'manage')]);
      await collectionOf('pages').updateOne({ _id: hiddenPage.pageId }, { $set: { status: 'draft', creator: bob._id } });
      const hidden = await preview(alice.token, replace(hiddenPage.pageId, [binding('user', alice._id, 'manage')]));
      expect([hidden.status, hidden.body.error.code]).toEqual([404, 'PAGE_NOT_FOUND']);
    });

    it('answers a busy evaluation slot before the structural 403 a capture would reach, and refuses a region it cannot bound', async () => {
      const alice = await makeActor('region');
      const bob = await makeActor('region-bob');
      const parent = await ownedPage([binding('user', alice._id, 'manage')], '/authz-acp-region');
      const childId = newId();
      await pageUnder(await readPolicyByScope(crowi, { kind: 'page', anchorPageId: parent.pageId }), { _id: childId, path: '/authz-acp-region/child' });
      const retained = await publishPolicy(crowi, [binding('user', bob._id, 'manage')], { kind: 'page', anchorPageId: childId });
      await pageUnder(retained, { path: '/authz-acp-region/child/trash', status: 'deleted' });

      const command = replace(childId, [binding('user', alice._id, 'manage')]);
      const forbidden = await preview(alice.token, command);
      expect([forbidden.status, forbidden.body.error.code]).toEqual([403, 'PAGE_NOT_GRANTED']);
      const release = impactModule.acquireImpactEvaluationSlot();
      try {
        const busy = await preview(alice.token, command);
        expect([busy.status, busy.body.error.code]).toEqual([503, 'IMPACT_BUSY']);
      } finally {
        release?.();
      }
      expect(await plans().countDocuments({})).toBe(0);

      const big = await ownedPage([binding('user', alice._id, 'manage')], '/authz-acp-big');
      const bigChild = newId();
      const inherited = await readPolicyByScope(crowi, { kind: 'page', anchorPageId: big.pageId });
      await pageUnder(inherited, { _id: bigChild, path: '/authz-acp-big/c' });
      const rows = Array.from({ length: 5001 }, (_, i) => ({
        path: `/authz-acp-big/c/p${i}`,
        status: 'published',
        grant: 1,
        redirectTo: null,
        effectiveAccessPolicyId: inherited?._id,
        accessGeneration: 1,
      }));
      await collectionOf('pages').insertMany(rows);
      const tooBig = await create(alice.token, replace(bigChild, [binding('user', alice._id, 'manage')]));
      expect([tooBig.status, tooBig.body.error.code]).toEqual([422, 'IMPACT_INCOMPLETE']);
      expect(tooBig.body.error.details.blockers).toEqual([{ code: 'IMPACT_INCOMPLETE', limit: 'pages' }]);
      expect(await plans().countDocuments({})).toBe(0);
    }, 60_000);
  });

  describe('expiry (AC-04)', () => {
    it('reads an elapsed plan as expired without writing, refuses apply with PLAN_EXPIRED and writes the expiry then', async () => {
      const alice = await makeActor('expiry');
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('linkClaimant', '*', 'read')]);
      const key = nextKey();
      const stored = await create(alice.token, replace(pageId, [binding('user', alice._id, 'manage')]), {}, key);
      const planId = stored.body.planId as string;
      await plans().updateOne({ _id: new Types.ObjectId(planId) }, { $set: { expiresAt: new Date(Date.now() - 60_000) } });

      const status = await read(alice.token, planId);
      expect([status.status, status.body.state]).toEqual([200, 'expired']);
      expect((await plans().findOne({ _id: new Types.ObjectId(planId) }))?.state).toBe('proposed');
      const applied = await apply(alice.token, planId);
      expect([applied.status, applied.body.error.code, applied.body.error.details]).toEqual([409, 'PLAN_EXPIRED', { planId }]);
      expect((await plans().findOne({ _id: new Types.ObjectId(planId) }))?.state).toBe('expired');
      const replay = await create(alice.token, replace(pageId, [binding('user', alice._id, 'manage')]), {}, key);
      expect([replay.status, replay.body.state, replay.body.replay]).toEqual([200, 'expired', true]);
    });

    it('asks for the Web approval of a proposed plan', async () => {
      const alice = await makeActor('approval');
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('linkClaimant', '*', 'read')]);
      const stored = await create(alice.token, replace(pageId, [binding('user', alice._id, 'manage')]));
      const applied = await apply(alice.token, stored.body.planId);
      expect([applied.status, applied.body.error.code, applied.body.error.details.planId]).toEqual([409, 'APPROVAL_REQUIRED', stored.body.planId]);
      expect(applied.body.error.details.reviewUrl).toContain(`/_access-change-plans/${stored.body.planId}`);
    });
  });

  describe('projection (AC-06)', () => {
    it('answers 404 to a stranger, and the status without the evaluation once MANAGE is lost', async () => {
      const alice = await makeActor('proj');
      const stranger = await makeActor('proj-stranger');
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('linkClaimant', '*', 'read')]);
      const stored = await create(alice.token, replace(pageId, [binding('user', alice._id, 'manage')]));
      expect((await read(stranger.token, stored.body.planId)).status).toBe(404);
      expect((await read(alice.token, stored.body.planId)).body.details).not.toBeNull();
      const demoted = await publishPolicy(crowi, [binding('user', alice._id, 'read')], { kind: 'page', anchorPageId: newId() });
      await collectionOf('pages').updateOne({ _id: pageId }, { $set: { effectiveAccessPolicyId: demoted._id } });
      const lost = await read(alice.token, stored.body.planId);
      expect([lost.status, lost.body.state, lost.body.details]).toEqual([200, 'proposed', null]);
    });

    it('judges a non-admin by the new bindings alone and never by who is in a Role', async () => {
      const alice = await makeActor('guard');
      const bob = await makeActor('guard-bob');
      const carol = await makeActor('guard-carol');
      const roleId = await makeRole(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('role', roleId, 'read')]);
      const outcomes: unknown[] = [];
      for (const member of [bob, carol]) {
        await collectionOf('rolememberships').deleteMany({});
        await collectionOf('userauthorizationstates').deleteMany({});
        await joinRole(crowi, roleId, member._id);
        for (const bindings of [
          [binding('role', roleId, 'manage'), binding('user', bob._id, 'none')],
          [binding('role', roleId, 'manage'), binding('user', carol._id, 'none')],
        ]) {
          const res = await create(alice.token, replace(pageId, bindings));
          outcomes.push([res.status, res.body.error?.code, res.body.error?.details?.blockers?.[0]?.reason]);
        }
      }
      expect(outcomes.every((o) => JSON.stringify(o) === JSON.stringify([422, 'NO_ACTIONABLE_MANAGER', 'no-exact-user-manager']))).toBe(true);
      const kept = await create(alice.token, replace(pageId, [binding('role', roleId, 'manage'), binding('user', alice._id, 'manage')]));
      expect(kept.status).toBe(201);
    });

    it('lets a preview taken before a Role membership changed still create for a non-admin', async () => {
      const alice = await makeActor('stable');
      const bob = await makeActor('stable-bob');
      const roleId = await makeRole(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('linkClaimant', '*', 'read')]);
      const command = replace(pageId, [binding('user', alice._id, 'manage'), binding('role', roleId, 'edit')]);
      const previewed = await preview(alice.token, command);
      expect(previewed.status).toBe(200);
      await joinRole(crowi, roleId, bob._id);
      const created = await create(alice.token, command, { previewDigest: previewed.body.previewDigest });
      expect(created.status).toBe(201);
    });

    it('shows names and readable paths, hides memberships and counts from a non-admin, and filters the page list by READ', async () => {
      const alice = await makeActor('names');
      const bob = await makeActor('names-bob');
      const roleId = await makeRole(crowi);
      await joinRole(crowi, roleId, bob._id);
      const { pageId, head } = await ownedPage([binding('user', alice._id, 'manage'), binding('role', roleId, 'read')]);
      await pageUnder(head, { path: `/authz-acp-draft-${seq++}`, status: 'draft', creator: bob._id });
      const stored = await create(alice.token, replace(pageId, [binding('user', alice._id, 'manage')]));
      expect(stored.status).toBe(201);
      const { details } = stored.body;
      expect(details.roleNames[hexOf(roleId)]).toBeDefined();
      expect(details.userNames[hexOf(alice._id)]).toMatchObject({ username: expect.any(String) });
      expect(details.diff.path).toEqual(expect.stringMatching(/^\/authz-acp-/));
      expect(details.impact.countsVisibility).toBe('admin-only');
      expect(Object.values(details.impact.counts).every((v) => v === null)).toBe(true);
      expect(details.risk.proposerLosesManage).toBe(false);
      expect(details.impact.pages).toEqual([{ pageId: hexOf(pageId), path: expect.any(String) }]);
      expect(details.impact.hiddenCount).toBe(1);
      expect(JSON.stringify(stored.body)).not.toContain(hexOf(bob._id));
    });

    it('lets the stored approver read the plan, and shows a reviewer their own review and nobody else the proposer state', async () => {
      const alice = await makeActor('review');
      const carol = await makeActor('review-carol');
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('user', carol._id, 'manage'), binding('linkClaimant', '*', 'read')]);
      const stored = await create(alice.token, replace(pageId, [binding('user', alice._id, 'manage'), binding('user', carol._id, 'manage')]));
      const planId = new Types.ObjectId(stored.body.planId);
      // Carol manages the page now and holds a Web session, so she may review the plan; someone with no right to the page may not.
      const dave = await makeActor('review-dave');
      expect((await read(dave.token, stored.body.planId)).status).toBe(404);
      const asReviewer = await read(carol.token, stored.body.planId);
      expect([asReviewer.status, asReviewer.body.capabilities.canReview, asReviewer.body.details === null]).toEqual([200, true, false]);

      await plans().updateOne({ _id: planId }, { $set: { state: 'executing', execution: { executionId: newId(), approverId: carol._id } } });
      const asApprover = await read(carol.token, stored.body.planId);
      expect([asApprover.status, asApprover.body.state]).toEqual([200, 'executing']);
      expect(asApprover.body.details.risk.proposerLosesManage).toBeNull();
      expect(asApprover.body.execution).toMatchObject({ outcome: 'pending', pendingReason: 'in-progress', failureCode: null });

      await plans().updateOne({ _id: planId }, { $set: { state: 'proposed' } });
      const reviewImpact = { ...stored.body.details.impact, evaluatedAt: '2030-01-01T00:00:00.000Z', hiddenCount: 0 };
      const reviewRisk = { ...stored.body.details.risk, contracts: true, approverLosesManage: false };
      await storeAccessChangeReview(crowi, {
        planId,
        digest: stored.body.digest,
        now: new Date(),
        review: {
          reviewId: newId(),
          approverId: carol._id,
          reviewDigest: 'd'.repeat(64),
          validUntil: new Date(Date.now() + 60_000),
          impact: reviewImpact,
          risk: reviewRisk,
          evaluatedAt: new Date('2030-01-01T00:00:00.000Z'),
        },
      });
      const reviewed = await read(carol.token, stored.body.planId);
      expect(reviewed.body.details.impact.evaluatedAt).toBe('2030-01-01T00:00:00.000Z');
      expect(reviewed.body.details.risk).toMatchObject({ contracts: true, approverLosesManage: false, proposerLosesManage: null });
      const proposerView = await read(alice.token, stored.body.planId);
      expect(proposerView.body.details.impact.evaluatedAt).toBe(stored.body.details.impact.evaluatedAt);
      expect(proposerView.body.details.risk.approverLosesManage).toBeNull();
    });
  });

  describe('a reviewer who is neither proposer nor approver (AC-15)', () => {
    const patOf = async (user: Actor): Promise<string> => {
      const Pat = crowi.model('PersonalAccessToken') as unknown as {
        generateToken(): { token: string; tokenHash: string };
        create(doc: Record<string, unknown>): Promise<unknown>;
      };
      const { token, tokenHash } = Pat.generateToken();
      await Pat.create({ tokenHash, userId: user._id, name: 'reviewer test', scopes: ['page-access:propose', 'pages:read', 'roles:propose', 'roles:read'] });
      return token;
    };

    it('shows a page plan to a Web manager of the target with its details, and to no token of the same person', async () => {
      const alice = await makeActor('rev-alice');
      const carol = await makeActor('rev-carol');
      const dave = await makeActor('rev-dave');
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('user', carol._id, 'manage'), binding('user', dave._id, 'read')]);
      const stored = await create(alice.token, replace(pageId, [binding('user', alice._id, 'manage'), binding('user', carol._id, 'manage')]));

      const web = await read(carol.token, stored.body.planId);
      expect([web.status, web.body.details === null, web.body.capabilities.canReview]).toEqual([200, false, true]);
      expect((await read(await patOf(carol), stored.body.planId)).status).toBe(404);
      expect((await read(oauthToken(carol, ['page-access:propose', 'pages:read']), stored.body.planId)).status).toBe(404);
      // Dave can read the page but not manage it: the plan does not exist for him.
      expect((await read(dave.token, stored.body.planId)).status).toBe(404);
    });

    it('shows a Role plan to another active admin on the Web, and to neither an admin token nor a non-admin', async () => {
      const proposer = await makeActor('rev-role-admin', true);
      const other = await makeActor('rev-role-other', true);
      const plain = await makeActor('rev-role-plain');
      const roleId = await makeRole(crowi);
      const stored = await create(proposer.token, { kind: 'role.update', roleId: hexOf(roleId), values: { order: 3 } });
      expect(stored.status).toBe(201);

      const web = await read(other.token, stored.body.planId);
      expect([web.status, web.body.details === null, web.body.capabilities.canReview]).toEqual([200, false, true]);
      expect((await read(await patOf(other), stored.body.planId)).status).toBe(404);
      expect((await read(plain.token, stored.body.planId)).status).toBe(404);
    });

    it("returns the reviewer's own latest review impact and risk, with the evaluation time", async () => {
      const alice = await makeActor('rev-own-alice');
      const carol = await makeActor('rev-own-carol');
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('user', carol._id, 'manage')]);
      const stored = await create(
        alice.token,
        replace(pageId, [binding('user', alice._id, 'manage'), binding('user', carol._id, 'manage'), binding('linkClaimant', '*', 'read')]),
      );
      const planId = new Types.ObjectId(stored.body.planId);
      await storeAccessChangeReview(crowi, {
        planId,
        digest: stored.body.digest,
        now: new Date(),
        review: {
          reviewId: newId(),
          approverId: carol._id,
          reviewDigest: 'd'.repeat(64),
          validUntil: new Date(Date.now() + 60_000),
          impact: { ...stored.body.details.impact, evaluatedAt: '2031-01-01T00:00:00.000Z', hiddenCount: 0 },
          risk: { ...stored.body.details.risk, approverLosesManage: false },
          evaluatedAt: new Date('2031-01-01T00:00:00.000Z'),
        },
      });
      const web = await read(carol.token, stored.body.planId);
      expect(web.body.details.impact.evaluatedAt).toBe('2031-01-01T00:00:00.000Z');
      expect(web.body.details.risk.approverLosesManage).toBe(false);
      expect(web.body.capabilities.canApprove).toBe(true);
    });
  });

  describe('limits, rate and unexpected failures (AC-12)', () => {
    it('refuses an oversized body before it is parsed, on the bare path and on /preview', async () => {
      const alice = await makeActor('large');
      const raw = JSON.stringify({ command: { kind: 'role.delete', roleId: hexOf(newId()) }, padding: 'x'.repeat(131_072) });
      for (const path of ['/access-change-plans', '/access-change-plans/preview']) {
        const res = envelope(await call(alice.token, 'POST', path, { raw, key: nextKey() }));
        expect([path, res.status, res.body.error.code]).toEqual([path, 413, 'REQUEST_TOO_LARGE']);
      }
    });

    it('spends the shared proposal budget once per preview and create, replays and refusals included, and never in the services', async () => {
      const alice = await makeActor('rate');
      const limiter = accessChangeProposalRateLimiter(crowi);
      expect(accessChangeProposalRateLimiter(crowi)).toBe(limiter);
      const hit = jest.spyOn(limiter, 'hit');
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('linkClaimant', '*', 'read')]);
      const command = replace(pageId, [binding('user', alice._id, 'manage')]);
      const key = nextKey();
      await preview(alice.token, command);
      await create(alice.token, command, {}, key);
      await create(alice.token, command, {}, key);
      await preview(alice.token, replace(newId(), [binding('user', alice._id, 'manage')]));
      expect(hit).toHaveBeenCalledTimes(4);

      hit.mockClear();
      const asService = {
        userId: alice._id,
        admin: false,
        scopes: new Set(['page-access:propose', 'pages:read']) as never,
        credential: { kind: 'web' as const, scopes: [] },
      };
      await planService.previewAccessChange(crowi, asService, { command: command as never });
      await planService.proposeAccessChange(crowi, asService, { command: command as never }, nextKey());
      expect(hit).not.toHaveBeenCalled();

      hit.mockResolvedValueOnce({ allowed: false, count: 11, limit: 10, retryAfterSeconds: 25 });
      const limited = await preview(alice.token, command);
      expect([limited.status, limited.body.error.code]).toEqual([429, 'RATE_LIMITED']);
      expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(24);
      expect(typeof limited.body.error.details.retryAt).toBe('string');
    });

    it('answers an unexpected failure of any route with a fixed 500 and logs only its name and ids', async () => {
      const alice = await makeActor('boom');
      const secret = 'driver-secret-sentinel-777';
      const warn = jest.fn();
      const error = jest.fn();
      jest.spyOn(loggerModule, 'createLogger').mockReturnValue({ warn, info: jest.fn(), error, debug: jest.fn() } as never);
      const failure = () => Object.assign(new Error(secret), { cause: new Error(secret) });
      jest.spyOn(planService, 'previewAccessChange').mockRejectedValue(failure());
      jest.spyOn(planService, 'proposeAccessChange').mockRejectedValue(failure());
      jest.spyOn(planService, 'readAccessChangeStatus').mockRejectedValue(failure());
      jest.spyOn(planService, 'applyAccessChangeRequest').mockRejectedValue(failure());
      const planId = hexOf(newId());
      const results = [
        await preview(alice.token, { kind: 'role.delete', roleId: hexOf(newId()) }),
        await create(alice.token, { kind: 'role.delete', roleId: hexOf(newId()) }),
        await read(alice.token, planId),
        await apply(alice.token, planId),
      ];
      for (const res of results) expect([res.status, res.body.error.code]).toEqual([500, 'INTERNAL_ERROR']);
      expect(JSON.stringify([results.map((r) => r.body), warn.mock.calls])).not.toContain(secret);
      expect(warn.mock.calls.some(([, data]) => data?.errorName === 'Error' && data?.planId === planId)).toBe(true);
      expect(error).not.toHaveBeenCalled();
    });
  });
});
