import { AccessChangeErrorSchema, AccessChangePlanSchema, AccessChangeRejectionSchema, AccessChangeReviewSchema } from '@crowi/api-contract';
import type { SearchDriver } from '@crowi/plugin-api';
import { Types } from 'mongoose';
import { readPolicyByScope } from 'src/models/page-access-policy';
import { createAdminAuthorizationDispatcher } from 'src/service/page-access/admin-operations';
import { ensureAccessPolicyBootstrap } from 'src/service/page-access/access-policy-bootstrap';
import * as anchorOps from 'src/service/page-access/anchor-ops';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import {
  binding,
  claimPageFor,
  clearCollections,
  collectionOf,
  hexOf,
  newId,
  pageUnder,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { withFixedDate } from 'src/test/fixed-date';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import { createHonoApp, createJwtAuth } from '../app';
import { accessChangeProposalRateLimiter, registerAccessChangePlanRoutes } from './access-change-plans';
import { accessChangeReviewRateLimiter, registerAccessChangeApprovalRoutes } from './access-change-approval';

type Body = Record<string, any>;
type Call = { status: number; headers: Headers; body: Body };
type Actor = { _id: Types.ObjectId; token: string };

const plans = () => collectionOf('accesschangeplans');

let seq = 0;
const nextKey = () => `approval-http-${Date.now().toString(36)}-${seq++}-xxxxxxxx`;

describe('Routes /api/access-change-plans review, approve, resume and reject (Hono)', () => {
  let hono: ReturnType<typeof createHonoApp>;

  const makeActor = async (tag: string): Promise<Actor> => {
    const n = seq++;
    const created = await createTestUser({
      name: `ACA ${tag} ${n}`,
      username: `aca${tag}${n}${Date.now().toString(36)}`,
      email: `aca-${tag}-${n}-${Date.now()}@example.com`,
    });
    return { _id: created.user._id as Types.ObjectId, token: created.accessToken };
  };

  const oauthToken = (user: Actor) =>
    createJwtUtil(crowi).signOauthAccessToken({
      apiCredentialVersion: 1,
      user: { _id: user._id } as never,
      scopes: ['page-access:propose', 'pages:read'] as never,
      clientId: 'crowi-cli',
    });

  const patToken = async (user: Actor): Promise<string> => {
    const Pat = crowi.model('PersonalAccessToken') as unknown as {
      generateToken(): { token: string; tokenHash: string };
      create(doc: Record<string, unknown>): Promise<unknown>;
    };
    const { token, tokenHash } = Pat.generateToken();
    await Pat.create({ tokenHash, userId: user._id, name: 'approval test', scopes: ['page-access:propose', 'pages:read'] });
    return token;
  };

  const call = async (token: string | null, method: string, path: string, options: { body?: unknown; key?: string | null } = {}): Promise<Call> => {
    const headers: Record<string, string> = token === null ? { 'Content-Type': 'application/json' } : authHeaders(token);
    if (options.key !== null && options.key !== undefined) headers['idempotency-key'] = options.key;
    const res = await hono.request(path, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
    let body: Body = {};
    try {
      body = (await res.json()) as Body;
    } catch {
      body = {};
    }
    return { status: res.status, headers: res.headers, body };
  };

  const envelope = (res: Call, schema?: { safeParse(v: unknown): { success: boolean } }): Call => {
    if (res.status >= 400) expect(AccessChangeErrorSchema.safeParse(res.body).success).toBe(true);
    else if (schema) expect(schema.safeParse(res.body).success).toBe(true);
    return res;
  };
  const create = async (token: string, command: unknown) =>
    envelope(await call(token, 'POST', '/access-change-plans', { body: { command }, key: nextKey() }), AccessChangePlanSchema);
  const read = async (token: string, planId: string) => envelope(await call(token, 'GET', `/access-change-plans/${planId}`), AccessChangePlanSchema);
  const review = async (token: string, planId: string) =>
    envelope(await call(token, 'POST', `/access-change-plans/${planId}/review`, { body: {} }), AccessChangeReviewSchema);
  const approve = async (token: string, planId: string, body: unknown) =>
    envelope(await call(token, 'POST', `/access-change-plans/${planId}/approve`, { body }), AccessChangePlanSchema);
  const resume = async (token: string, planId: string) =>
    envelope(await call(token, 'POST', `/access-change-plans/${planId}/resume`, { body: {} }), AccessChangePlanSchema);
  const reject = async (token: string, planId: string, digest: string) =>
    envelope(await call(token, 'POST', `/access-change-plans/${planId}/reject`, { body: { digest } }), AccessChangeRejectionSchema);

  const replace = (pageId: Types.ObjectId, bindings: Array<ReturnType<typeof binding>>) => ({ kind: 'page-policy.replace', pageId: hexOf(pageId), bindings });

  const ownedPage = async (bindings: Array<ReturnType<typeof binding>>) => {
    const pageId = newId();
    const head = await publishPolicy(crowi, bindings, { kind: 'page', anchorPageId: pageId });
    await pageUnder(head, { _id: pageId, path: `/authz-aca-${seq++}` });
    return pageId;
  };

  beforeAll(() => {
    hono = createHonoApp();
    hono.use('/access-change-plans', createJwtAuth(crowi));
    hono.use('/access-change-plans/*', createJwtAuth(crowi));
    const withPlans = registerAccessChangePlanRoutes(hono, crowi);
    registerAccessChangeApprovalRoutes(withPlans, crowi, createAdminAuthorizationDispatcher(crowi, { invalidationPublisher: async () => undefined }));
  });

  beforeEach(async () => {
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    await enableArmsForTest('page-marker-producers');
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

  /** A plan alice proposed that removes bob's read, with carol also a manager of the page. */
  async function proposedPlan() {
    const alice = await makeActor('alice');
    const bob = await makeActor('bob');
    const carol = await makeActor('carol');
    const pageId = await ownedPage([binding('user', alice._id, 'manage'), binding('user', carol._id, 'manage'), binding('user', bob._id, 'read')]);
    const stored = await create(alice.token, replace(pageId, [binding('user', alice._id, 'manage'), binding('user', carol._id, 'manage')]));
    expect(stored.status).toBe(201);
    return { alice, bob, carol, pageId, planId: stored.body.planId as string, digest: stored.body.digest as string };
  }

  describe('a run that outlives the response budget (Prefer: respond-async)', () => {
    let impatient: ReturnType<typeof createHonoApp>;

    beforeAll(() => {
      impatient = createHonoApp();
      impatient.use('/access-change-plans/*', createJwtAuth(crowi));
      registerAccessChangeApprovalRoutes(impatient, crowi, createAdminAuthorizationDispatcher(crowi, { invalidationPublisher: async () => undefined }), {
        responseBudgetMs: 30,
      });
    });

    afterEach(async () => {
      await collectionOf('pagesearchworks' as never).deleteMany({});
    });

    const send = async (actor: Actor, path: string, body: unknown, prefer = true): Promise<Call> => {
      const headers: Record<string, string> = authHeaders(actor.token);
      if (prefer) headers.Prefer = 'respond-async';
      const res = await impatient.request(path, { method: 'POST', headers, body: JSON.stringify(body) });
      return { status: res.status, headers: res.headers, body: (await res.json()) as Body };
    };

    /** Holds every search write, and so the run of a page change, until `open`. */
    const withGatedSearch = async (run: (gate: { open: () => void; reached: Promise<void> }) => Promise<void>) => {
      let open: () => void = () => undefined;
      let arrived: () => void = () => undefined;
      const opened = new Promise<void>((resolve) => {
        open = resolve;
      });
      const reached = new Promise<void>((resolve) => {
        arrived = resolve;
      });
      const write = async () => {
        arrived();
        await opened;
      };
      const registries = crowi.pluginRegistries;
      if (!registries) throw new Error('pluginRegistries not initialized');
      const original = registries.active.search;
      registries.active.search = { index: write, remove: write } as unknown as SearchDriver;
      try {
        await run({ open, reached });
      } finally {
        open();
        registries.active.search = original;
      }
    };

    /** A reviewed plan that installs an own policy on an inheriting Page, which is what re-points pages. */
    const reviewedInstall = async () => {
      const alice = await makeActor('async');
      const root = await readPolicyByScope(crowi, { kind: 'root' });
      const pageId = newId();
      await pageUnder(root as NonNullable<typeof root>, { _id: pageId, path: `/authz-aca-${seq++}`, creator: alice._id });
      const stored = await create(alice.token, replace(pageId, [binding('user', alice._id, 'manage')]));
      expect(stored.status).toBe(201);
      const planId = stored.body.planId as string;
      const reviewed = await review(alice.token, planId);
      expect(reviewed.status).toBe(200);
      const approval = { digest: stored.body.digest, reviewId: reviewed.body.reviewId, acknowledgements: reviewed.body.requiredAcknowledgements };
      return { alice, planId, approval };
    };

    const completed = async (actor: Actor, planId: string) => {
      for (let i = 0; i < 1000; i++) {
        const plan = await read(actor.token, planId);
        if (plan.body.state === 'completed') return plan;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error('plan not completed');
    };

    const expectRunningThenCompleted = async (actor: Actor, planId: string, answer: Call, open: () => void) => {
      envelope(answer, AccessChangePlanSchema);
      expect([answer.status, answer.body.state]).toEqual([202, 'executing']);
      expect(answer.body.execution.operationId).toEqual(expect.any(String));
      open();
      const done = await completed(actor, planId);
      expect(done.body.execution).toMatchObject({ operationId: answer.body.execution.operationId, outcome: 'applied', failureCode: null });
    };

    it('answers an approval with the running plan and its operation, and completes the plan afterwards', async () => {
      const { alice, planId, approval } = await reviewedInstall();
      await withGatedSearch(async ({ open }) => {
        const answer = await send(alice, `/access-change-plans/${planId}/approve`, approval);
        await expectRunningThenCompleted(alice, planId, answer, open);
      });
    });

    it('answers a retry the same way', async () => {
      const { alice, planId, approval } = await reviewedInstall();
      // The approval fixes the execution but its operation is never created, so the plan waits for a retry.
      jest.spyOn(anchorOps, 'writePageAccessPolicyCommand').mockResolvedValueOnce({ outcome: 'busy' });
      expect((await approve(alice.token, planId, approval)).body.state).toBe('executing');
      await withGatedSearch(async ({ open }) => {
        const answer = await send(alice, `/access-change-plans/${planId}/resume`, {});
        await expectRunningThenCompleted(alice, planId, answer, open);
      });
    });

    it('waits for the end without the header', async () => {
      const { alice, planId, approval } = await reviewedInstall();
      await withGatedSearch(async ({ open, reached }) => {
        const pending = send(alice, `/access-change-plans/${planId}/approve`, approval, false);
        await reached;
        await new Promise((resolve) => setTimeout(resolve, 80));
        open();
        const answer = await pending;
        expect([answer.status, answer.body.state]).toEqual([200, 'completed']);
      });
    });
  });

  describe('Web sessions only (AC-01)', () => {
    it('answers 403 WEB_APPROVAL_REQUIRED to a personal access token and an OAuth token on every route, for the proposer and for a manager alike', async () => {
      const { alice, carol, planId, digest } = await proposedPlan();
      const credentials = [await patToken(alice), await patToken(carol), oauthToken(alice), oauthToken(carol)];
      for (const token of credentials) {
        const attempts = [
          await call(token, 'POST', `/access-change-plans/${planId}/review`, { body: {} }),
          await call(token, 'POST', `/access-change-plans/${planId}/approve`, { body: { digest, reviewId: hexOf(newId()), acknowledgements: [] } }),
          await call(token, 'POST', `/access-change-plans/${planId}/resume`, { body: {} }),
          await call(token, 'POST', `/access-change-plans/${planId}/reject`, { body: { digest } }),
        ];
        for (const attempt of attempts) {
          envelope(attempt);
          expect([attempt.status, attempt.body.error.code]).toEqual([403, 'WEB_APPROVAL_REQUIRED']);
        }
      }
      expect((await plans().findOne({ _id: new Types.ObjectId(planId) }))?.state).toBe('proposed');
    });

    it('answers 401 without a token, 404 to a Web user with no right to the plan, and 400 to an unknown field or a malformed id', async () => {
      const { planId, digest } = await proposedPlan();
      expect((await call(null, 'POST', `/access-change-plans/${planId}/review`, { body: {} })).status).toBe(401);
      const stranger = await makeActor('stranger');
      for (const path of ['review', 'resume'])
        expect((await call(stranger.token, 'POST', `/access-change-plans/${planId}/${path}`, { body: {} })).status).toBe(404);
      expect((await call(stranger.token, 'POST', `/access-change-plans/${planId}/reject`, { body: { digest } })).status).toBe(404);
      const { alice } = await proposedPlan();
      const extra = await call(alice.token, 'POST', `/access-change-plans/${planId}/approve`, {
        body: { digest, reviewId: hexOf(newId()), acknowledgements: [], command: {} },
      });
      expect(extra.status).toBe(400);
      expect((await call(alice.token, 'POST', '/access-change-plans/not-an-id/review', { body: {} })).status).toBe(400);
    });

    it('spends the review budget, not the proposal budget, once per review', async () => {
      const { carol, planId } = await proposedPlan();
      const proposal = jest.spyOn(accessChangeProposalRateLimiter(crowi), 'hit');
      const hit = jest.spyOn(accessChangeReviewRateLimiter(crowi), 'hit');
      expect((await review(carol.token, planId)).status).toBe(200);
      expect(hit).toHaveBeenCalledTimes(1);
      expect(proposal).not.toHaveBeenCalled();
    });

    it('reviews after the proposal budget is spent, and refuses the 31st review of a minute with a retry time', async () => {
      const { carol, planId, digest } = await proposedPlan();
      await withFixedDate(async () => {
        const spent = await accessChangeProposalRateLimiter(crowi).hit(String(carol._id));
        for (let i = spent.count; i <= spent.limit; i++) await accessChangeProposalRateLimiter(crowi).hit(String(carol._id));
        expect((await accessChangeProposalRateLimiter(crowi).hit(String(carol._id))).allowed).toBe(false);

        const first = await review(carol.token, planId);
        expect(first.status).toBe(200);
        expect(first.body.digest).toBe(digest);
        for (let i = 0; i < 29; i++) await accessChangeReviewRateLimiter(crowi).hit(String(carol._id));
        const limited = await review(carol.token, planId);
        expect([limited.status, limited.body.error.code]).toEqual([429, 'RATE_LIMITED']);
        expect(typeof limited.body.error.details.retryAt).toBe('string');
      });
    });
  });

  describe('the whole round trip and the capabilities each caller sees (AC-01, AC-02, AC-15)', () => {
    it('lets a Web manager who did not propose the plan review and approve it, and shows each caller what they may do', async () => {
      const { alice, bob, carol, planId, pageId, digest } = await proposedPlan();

      // Before any review: the proposer and a manager may review and reject; a token may do nothing.
      const asProposer = await read(alice.token, planId);
      expect(asProposer.body.capabilities).toEqual({ canReview: true, canApprove: false, canResume: false, canReject: true });
      const asCarol = await read(carol.token, planId);
      expect([asCarol.status, asCarol.body.details === null, asCarol.body.capabilities]).toEqual([
        200,
        false,
        { canReview: true, canApprove: false, canResume: false, canReject: true },
      ]);
      expect((await read(bob.token, planId)).status).toBe(404);
      const carolToken = await patToken(carol);
      expect((await read(carolToken, planId)).status).toBe(404);
      expect((await read(oauthToken(carol), planId)).status).toBe(404);

      const reviewed = await review(carol.token, planId);
      expect(reviewed.status).toBe(200);
      expect(reviewed.body.requiredAcknowledgements).toEqual(['scope-contracts']);
      expect((await read(carol.token, planId)).body.capabilities.canApprove).toBe(true);
      expect((await read(alice.token, planId)).body.capabilities.canApprove).toBe(false);

      const approved = await approve(carol.token, planId, { digest, reviewId: reviewed.body.reviewId, acknowledgements: ['scope-contracts'] });
      expect(approved.status).toBe(200);
      expect(approved.body).toMatchObject({ state: 'completed', execution: { outcome: 'applied', failureCode: null } });
      expect(approved.body.capabilities).toEqual({ canReview: false, canApprove: false, canResume: false, canReject: false });
      expect(await collectionOf('pages').findOne({ _id: pageId })).toBeTruthy();

      // Anyone who may see the settled plan reads the same outcome; a stranger still gets 404.
      expect((await read(alice.token, planId)).body.execution).toMatchObject({ outcome: 'applied' });
    });

    it('answers 202 while an approved plan is still running and shows its resume only to the approver', async () => {
      const { alice, carol, planId, digest } = await proposedPlan();
      const reviewed = await review(carol.token, planId);
      // The operation never gets created: the execution is fixed but not yet accepted.
      const anchorOps = await import('src/service/page-access/anchor-ops');
      jest.spyOn(anchorOps, 'writePageAccessPolicyCommand').mockResolvedValueOnce({ outcome: 'busy' });
      const accepted = await approve(carol.token, planId, { digest, reviewId: reviewed.body.reviewId, acknowledgements: ['scope-contracts'] });
      expect([accepted.status, accepted.body.state]).toEqual([202, 'executing']);
      expect(accepted.body.capabilities.canResume).toBe(true);
      expect((await read(alice.token, planId)).body.capabilities).toEqual({ canReview: false, canApprove: false, canResume: false, canReject: false });

      const refused = await call(alice.token, 'POST', `/access-change-plans/${planId}/resume`, { body: {} });
      expect(refused.status).toBe(404);
      const resumed = await resume(carol.token, planId);
      expect([resumed.status, resumed.body.state, resumed.body.execution.outcome]).toEqual([200, 'completed', 'applied']);
    });

    it('asks about the link claims after the review, refuses a token and a malformed digest, and completes with the same review and the digest', async () => {
      const alice = await makeActor('lcalice');
      const carol = await makeActor('lcarol');
      const holder = await makeActor('lcholder');
      const sharing = [binding('user', alice._id, 'manage'), binding('user', carol._id, 'manage'), binding('linkClaimant', '*', 'read')];
      const pageId = await ownedPage(sharing);
      await claimPageFor(crowi, holder._id, pageId);
      const stored = await create(alice.token, replace(pageId, sharing.slice(0, 2)));
      const planId = stored.body.planId as string;
      const reviewed = await review(carol.token, planId);
      const body = { digest: stored.body.digest, reviewId: reviewed.body.reviewId, acknowledgements: reviewed.body.requiredAcknowledgements };

      const asked = await approve(carol.token, planId, body);
      expect([asked.status, asked.body.error.code]).toEqual([409, 'DESTRUCTIVE_CONFIRMATION_REQUIRED']);
      expect(asked.body.error.details).toEqual({
        reason: 'link-claims-retired',
        digest: expect.stringMatching(/^[0-9a-f]{64}$/),
        linkClaimantCount: 1,
        linkShareRevoked: false,
      });
      expect((await plans().findOne({ _id: new Types.ObjectId(planId) }))?.state).toBe('proposed');

      const token = await patToken(carol);
      expect((await call(token, 'POST', `/access-change-plans/${planId}/approve`, { body })).body.error.code).toBe('WEB_APPROVAL_REQUIRED');
      expect((await call(carol.token, 'POST', `/access-change-plans/${planId}/approve`, { body: { ...body, linkClaimConfirmationDigest: 'zz' } })).status).toBe(
        400,
      );

      // A digest given for one review is no use on the next: the question is asked again.
      const next = await review(carol.token, planId);
      const again = await approve(carol.token, planId, {
        ...body,
        reviewId: next.body.reviewId,
        linkClaimConfirmationDigest: asked.body.error.details.digest,
      });
      expect([again.status, again.body.error.code]).toEqual([409, 'DESTRUCTIVE_CONFIRMATION_REQUIRED']);
      expect(again.body.error.details.digest).not.toBe(asked.body.error.details.digest);

      const done = await approve(carol.token, planId, {
        ...body,
        reviewId: next.body.reviewId,
        linkClaimConfirmationDigest: again.body.error.details.digest,
      });
      expect([done.status, done.body.state]).toEqual([200, 'completed']);
    });

    it('lets the proposer and a reviewer reject, and refuses anyone else', async () => {
      const first = await proposedPlan();
      const rejected = await reject(first.alice.token, first.planId, first.digest);
      expect([rejected.status, rejected.body]).toEqual([200, { planId: first.planId, state: 'rejected' }]);
      expect((await review(first.carol.token, first.planId)).body.error.code).toBe('PLAN_REJECTED');

      const second = await proposedPlan();
      expect((await reject(second.bob.token, second.planId, second.digest)).status).toBe(404);
      expect((await reject(second.carol.token, second.planId, 'f'.repeat(64))).body.error.code).toBe('PLAN_STALE');
      expect((await reject(second.carol.token, second.planId, second.digest)).status).toBe(200);
    });
  });
});
