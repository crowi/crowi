import { type AccessChangeCommand, type AccessChangePlan, type AccessChangeReview, ALL_SCOPES } from '@crowi/api-contract';
import { Types } from 'mongoose';
import { type AccessChangePlanDocument, readAccessChangePlan } from 'src/models/access-change-plan';
import { readAuthorizationAuditEventByOperationId } from 'src/models/authorization-audit-event';
import * as authorizationOperationModel from 'src/models/authorization-operation';
import { readAuthorizationOperationByIdentity, readAuthorizationOperationPrimary } from 'src/models/authorization-operation';
import { readCurrentPolicyGrants } from 'src/models/page-access-grant';
import { readCurrentPolicy, readPolicyByScope } from 'src/models/page-access-policy';
import { readPointerOperationGate } from 'src/models/pointer-operation-gate';
import * as roleModel from 'src/models/role';
import { assessManagerLoss, compareAndSetRoleIds, readUserAuthorizationState } from 'src/models/user-authorization-state';
import { raiseApiCredentialVersion } from 'src/service/api-credential-version';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import {
  adminUser,
  approvalBody,
  approve,
  dispatcherOf as dispatcher,
  nextPlanKey,
  okOf,
  operations,
  ownedPage,
  plans,
  principal,
  propose,
  refusalOf,
  reload,
  replace,
  review,
} from 'src/test/access-change-plan-helpers';
import {
  binding,
  clearCollections,
  collectionOf,
  damageOnceUnderGate,
  damageRegionPage,
  hexOf,
  joinRole,
  makeRole,
  makeUser,
  newId,
  pageUnder,
  publishPolicy,
  REGION_DAMAGE,
  resetNonRootPolicies,
  withPointerGateHeld,
} from 'src/test/authorization-fixtures';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { insertRoleMapping, useAuthDrivers } from 'src/test/role-sync-fixtures';
import { crowi } from 'src/test/setup';
import { approveAccessChange, rejectAccessChange, resumeAccessChangeExecution, reviewAccessChange } from './access-change-approval';
import * as executionModule from './access-change-execution';
import { projectAccessChangeExecution, type RestoreSourceCheck, registerRestoreSourceCheck, resetRestoreSourceCheckForTests } from './access-change-execution';
import { acquireImpactEvaluationSlot } from './access-change-impact';
import { type AccessChangePrincipal, AccessChangeRefusal, proposeAccessChange, readAccessChangeStatus } from './access-change-plans';
import * as restoreModule from './access-change-restore';
import * as adminOperations from './admin-operations';
import { createAdminAuthorizationDispatcher } from './admin-operations';
import { writePageAccessPolicyCommand } from './anchor-ops';
import { sweepAuthorizationOperations } from './authorization-operations';
import * as linkClaimConfirmation from './link-claim-retirement-confirmation';

/**
 * Review, approve, resume and reject of a stored permission-change plan, against the real domain commands. A plan is
 * proposed through the plan service, so the evidence the approval checks against is the evidence a proposal stores.
 */

/** A plan that did not complete says why: its operation's state and what the validation of the accepted plan found. */
async function completedOf(plan: AccessChangePlanDocument, answer: AccessChangePlan | AccessChangeRefusal): Promise<AccessChangePlan> {
  const done = okOf(answer);
  if (done.state === 'completed') return done;
  const operation = await collectionOf('authorizationoperations').findOne({ idempotencyKey: `accessplan_${hexOf(plan._id)}` });
  throw new Error(`plan ${done.state}, operation ${operation?.state}, planValidation ${JSON.stringify(operation?.progress?.planValidation)}`);
}

describe('access change approval (service)', () => {
  beforeEach(async () => {
    jest.spyOn(restoreModule, 'registerPolicyRestoreSourceCheck').mockImplementation(() => undefined);
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    await enableArmsForTest('page-marker-producers');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
    await clearCollections('accesschangeplans', 'authorizationoperations', 'userauthorizationstates', 'rolememberships', 'pages');
    await collectionOf('authorizationauditevents' as never).deleteMany({});
    await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
    await resetNonRootPolicies();
  });

  describe('review, approve and execution of a page replacement (AC-03, AC-04, AC-09)', () => {
    it('applies an approved replacement once, however often it is approved, and settles the plan with its operation', async () => {
      const alice = await makeUser(crowi);
      const bob = await makeUser(crowi);
      const { pageId, head } = await ownedPage([binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);
      const who = principal(alice._id);
      const plan = await propose(who, replace(pageId, [binding('user', alice._id, 'manage')]));

      const reviewed = await review(who, plan);
      expect(reviewed.requiredAcknowledgements).toEqual(['scope-contracts']);
      expect(reviewed).toMatchObject({ planId: hexOf(plan._id), digest: plan.digest, hasChanges: true, approvable: true });
      expect(reviewed.reviewDigest).toMatch(/^[0-9a-f]{64}$/);
      expect((await reload(plan)).latestReview).toMatchObject({ reviewId: new Types.ObjectId(reviewed.reviewId), approverId: alice._id });

      const body = approvalBody(plan, reviewed);
      // Two approvals racing in one process: the evaluation slot may turn one away, and an approval that reads
      // the plan while the other's execution is still running correctly answers `pending`. That the change is
      // applied exactly once is checked below, after one more approval, by the operation count and the policy.
      const raced = await Promise.all([approve(who, plan, body), approve(who, plan, body)]);
      const answered = raced.filter((answer) => !(answer instanceof AccessChangeRefusal));
      expect(answered.length).toBeGreaterThan(0);
      for (const answer of raced) {
        if (answer instanceof AccessChangeRefusal) expect(answer.code).toBe('IMPACT_BUSY');
        else {
          expect(answer.execution?.failureCode ?? null).toBeNull();
          expect(['applied', 'pending']).toContain(answer.execution?.outcome);
        }
      }
      okOf(await approve(who, plan, body));
      expect(await operations().countDocuments({ command: 'pages.access.policy.put' })).toBe(1);

      const settled = await reload(plan);
      expect(settled.state).toBe('completed');
      expect(settled.execution?.operationId).toBeDefined();
      expect(settled.execution).toMatchObject({ domainKey: `accessplan_${hexOf(plan._id)}`, domainCommand: 'pages.access.policy.put' });
      const current = await readCurrentPolicy(crowi, head._id);
      expect(current?.headRevision).not.toBe(head.headRevision);
      expect((await readCurrentPolicyGrants(crowi, current as NonNullable<typeof current>)).map((g) => g.level).sort()).toEqual(['manage']);

      const again = await completedOf(plan, await approve(who, plan, body));
      expect(again.state).toBe('completed');
      expect(await operations().countDocuments({ command: 'pages.access.policy.put' })).toBe(1);
    });

    it('refuses an approval that names a different review, digest or acknowledgements, and one past its review window', async () => {
      const alice = await makeUser(crowi);
      const bob = await makeUser(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);
      const who = principal(alice._id);
      const plan = await propose(who, replace(pageId, [binding('user', alice._id, 'manage')]));

      // No review yet: a URL alone approves nothing.
      expect(refusalOf(await approve(who, plan, { digest: plan.digest, reviewId: hexOf(newId()), acknowledgements: [] })).code).toBe('REVIEW_STALE');

      const reviewed = await review(who, plan);
      const body = approvalBody(plan, reviewed);
      expect(refusalOf(await approve(who, plan, { ...body, reviewId: hexOf(newId()) })).code).toBe('REVIEW_STALE');
      expect(refusalOf(await approve(who, plan, { ...body, digest: 'f'.repeat(64) })).code).toBe('REVIEW_STALE');
      const missing = refusalOf(await approve(who, plan, { ...body, acknowledgements: [] }));
      expect(missing.code).toBe('VALIDATION_ERROR');
      expect(refusalOf(await approve(who, plan, { ...body, acknowledgements: ['scope-contracts', 'scope-expands'] })).code).toBe('VALIDATION_ERROR');
      expect(refusalOf(await approve(who, plan, { ...body, acknowledgements: ['scope-contracts', 'scope-contracts'] })).code).toBe('VALIDATION_ERROR');

      // Another approver's review replaces the latest one: the first reviewer's screen is out of date.
      const carol = await makeUser(crowi);
      await plans().updateOne({ _id: plan._id }, { $set: { 'latestReview.approverId': carol._id } });
      expect(refusalOf(await approve(who, plan, body)).code).toBe('REVIEW_STALE');
      await plans().updateOne({ _id: plan._id }, { $set: { 'latestReview.approverId': alice._id, 'latestReview.validUntil': new Date(Date.now() - 1000) } });
      expect(refusalOf(await approve(who, plan, body)).code).toBe('REVIEW_STALE');
      expect((await reload(plan)).state).toBe('proposed');
      expect(await operations().countDocuments({})).toBe(0);
    });

    it('judges both deadlines again after the link-claim count, and answers the plan that ended first', async () => {
      const alice = await makeUser(crowi);
      const bob = await makeUser(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);
      const who = principal(alice._id);
      const plan = await propose(who, replace(pageId, [binding('user', alice._id, 'manage')]));
      const reviewed = await review(who, plan);
      const body = approvalBody(plan, reviewed);
      const { latestReview, expiresAt } = await reload(plan);

      // The approval is judged at the time the count finished: nobody is counted, and still it is too late.
      let clock: Date | null = null;
      const realTime = authorizationOperationModel.readPrimaryServerTime;
      jest.spyOn(authorizationOperationModel, 'readPrimaryServerTime').mockImplementation(async (c) => clock ?? realTime(c));
      const realCount = linkClaimConfirmation.requireLinkClaimRetirementConfirmation;
      const countedAt = (at: Date) =>
        jest.spyOn(linkClaimConfirmation, 'requireLinkClaimRetirementConfirmation').mockImplementationOnce(async (...args) => {
          const answer = await realCount(...args);
          clock = at;
          return answer;
        });

      countedAt(new Date((latestReview as { validUntil: Date }).validUntil.getTime() + 1));
      expect(refusalOf(await approve(who, plan, body)).code).toBe('REVIEW_STALE');
      expect((await reload(plan)).execution).toBeFalsy();
      expect(await operations().countDocuments({})).toBe(0);

      clock = null;
      countedAt(new Date(expiresAt.getTime() + 1));
      expect(refusalOf(await approve(who, plan, body)).code).toBe('PLAN_EXPIRED');
      expect((await reload(plan)).state).toBe('expired');
      expect(await operations().countDocuments({})).toBe(0);
    });

    it('takes a review stored before the link-claim field existed, with its own review id and acknowledgements', async () => {
      const alice = await makeUser(crowi);
      const bob = await makeUser(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);
      const who = principal(alice._id);
      const plan = await propose(who, replace(pageId, [binding('user', alice._id, 'manage')]));
      const reviewed = await review(who, plan);

      expect(Object.keys((await reload(plan)).latestReview as object).sort()).toEqual(
        ['approverId', 'digest', 'evaluatedAt', 'evidence', 'impact', 'reviewDigest', 'reviewId', 'risk', 'validUntil'].sort(),
      );
      expect(await completedOf(plan, await approve(who, plan, approvalBody(plan, reviewed)))).toMatchObject({ state: 'completed' });
    });

    it('answers a plan whose evidence moved after the proposal as stale, writing nothing', async () => {
      const alice = await makeUser(crowi);
      const bob = await makeUser(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);
      const who = principal(alice._id);
      const plan = await propose(who, replace(pageId, [binding('user', alice._id, 'manage')]));
      const changed = await ownedPage([binding('user', alice._id, 'manage'), binding('user', bob._id, 'edit')], '/authz-approval-moved');
      await collectionOf('pages').updateOne({ _id: pageId }, { $set: { effectiveAccessPolicyId: changed.head._id } });

      const stale = refusalOf(await reviewAccessChange(crowi, who, await reload(plan)));
      expect(stale.code).toBe('PLAN_STALE');
      expect(await reload(plan)).toMatchObject({ state: 'stale', staleReason: 'evidence-changed' });
      expect(await operations().countDocuments({})).toBe(0);
    });

    it('lets a change that adds a link claimant to an admin plan require scope-expands even when no one holds a claim yet', async () => {
      const admin = await adminUser();
      const alice = await makeUser(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('user', admin._id, 'manage')]);
      const plan = await propose(
        principal(admin._id, { admin: true }),
        replace(pageId, [binding('user', alice._id, 'manage'), binding('user', admin._id, 'manage'), binding('linkClaimant', '*', 'read')]),
      );
      const reviewed = await review(principal(admin._id, { admin: true }), plan);
      expect(reviewed.requiredAcknowledgements).toContain('scope-expands');
    });

    it('answers NO_ACTIONABLE_MANAGER and marks the plan stale, with no execution, when the remaining manager is gone after the review', async () => {
      const admin = await adminUser();
      const bob = await makeUser(crowi);
      const member = await makeUser(crowi);
      const roleId = await makeRole(crowi);
      await joinRole(crowi, roleId, member._id);
      const { pageId } = await ownedPage([binding('user', admin._id, 'manage'), binding('role', roleId, 'manage'), binding('user', bob._id, 'read')]);
      const who = principal(admin._id, { admin: true });
      // The admin leaves the policy; the Role's one member is the manager that remains.
      const plan = await propose(who, replace(pageId, [binding('role', roleId, 'manage'), binding('user', bob._id, 'read')]));
      const reviewed = await review(who, plan);
      await collectionOf('users').updateOne({ _id: member._id }, { $set: { status: 3 } });
      const refusal = refusalOf(await approve(who, plan, approvalBody(plan, reviewed)));
      expect(refusal.code).toBe('NO_ACTIONABLE_MANAGER');
      expect(await reload(plan)).toMatchObject({ state: 'stale', staleReason: 'no-actionable-manager', execution: null });
      expect(await operations().countDocuments({})).toBe(0);
    });

    it('reviews a plan that changes nothing, then refuses to approve it and keeps it proposed', async () => {
      const alice = await makeUser(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage')]);
      const who = principal(alice._id);
      const plan = await propose(who, replace(pageId, [binding('user', alice._id, 'manage')]));
      const reviewed = await review(who, plan);
      expect(reviewed).toMatchObject({ hasChanges: false, approvable: false });
      expect(refusalOf(await approve(who, plan, approvalBody(plan, reviewed))).code).toBe('NO_CHANGES');
      expect((await reload(plan)).state).toBe('proposed');
    });

    it('settles to the right refusal when a rejection, an expiry or another review wins the compare-and-set', async () => {
      const alice = await makeUser(crowi);
      const bob = await makeUser(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);
      const who = principal(alice._id);
      const mk = async () => {
        const plan = await propose(who, replace(pageId, [binding('user', alice._id, 'manage')]));
        return { plan, reviewed: await review(who, plan) };
      };

      const rejected = await mk();
      okOf(await rejectAccessChange(crowi, who, await reload(rejected.plan), { digest: rejected.plan.digest }));
      expect(refusalOf(await approve(who, rejected.plan, approvalBody(rejected.plan, rejected.reviewed))).code).toBe('PLAN_REJECTED');

      const expired = await mk();
      await plans().updateOne({ _id: expired.plan._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      expect(refusalOf(await approve(who, expired.plan, approvalBody(expired.plan, expired.reviewed))).code).toBe('PLAN_EXPIRED');
      expect((await reload(expired.plan)).state).toBe('expired');

      const replaced = await mk();
      await plans().updateOne({ _id: replaced.plan._id }, { $set: { 'latestReview.reviewId': newId() } });
      expect(refusalOf(await approve(who, replaced.plan, approvalBody(replaced.plan, replaced.reviewed))).code).toBe('REVIEW_STALE');
    });

    it('rejects a plan for its proposer, refuses a reject for a digest it did not see, and answers a settled plan with its state', async () => {
      const alice = await makeUser(crowi);
      const bob = await makeUser(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);
      const who = principal(alice._id);
      const plan = await propose(who, replace(pageId, [binding('user', alice._id, 'manage')]));
      expect(refusalOf(await rejectAccessChange(crowi, who, await reload(plan), { digest: 'e'.repeat(64) })).code).toBe('PLAN_STALE');
      expect(okOf(await rejectAccessChange(crowi, who, await reload(plan), { digest: plan.digest }))).toEqual({ planId: hexOf(plan._id), state: 'rejected' });
      expect(await reload(plan)).toMatchObject({ state: 'rejected', rejection: { actorId: alice._id } });
      expect(refusalOf(await rejectAccessChange(crowi, who, await reload(plan), { digest: plan.digest })).code).toBe('PLAN_REJECTED');
      expect(refusalOf(await reviewAccessChange(crowi, who, await reload(plan))).code).toBe('PLAN_REJECTED');
    });

    it('does not hold the evaluation slot once an approval returns, and a held slot makes review and approve busy without a compare-and-set', async () => {
      const alice = await makeUser(crowi);
      const bob = await makeUser(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);
      const who = principal(alice._id);
      const plan = await propose(who, replace(pageId, [binding('user', alice._id, 'manage')]));
      const reviewed = await review(who, plan);

      const held = acquireImpactEvaluationSlot() as () => void;
      expect(refusalOf(await reviewAccessChange(crowi, who, await reload(plan))).code).toBe('IMPACT_BUSY');
      expect(refusalOf(await approve(who, plan, approvalBody(plan, reviewed))).code).toBe('IMPACT_BUSY');
      held();
      expect((await reload(plan)).state).toBe('proposed');

      okOf(await approve(who, plan, approvalBody(plan, reviewed)));
      const release = acquireImpactEvaluationSlot();
      expect(release).not.toBeNull();
      release?.();
    });
  });

  describe('who may act (AC-02)', () => {
    it('refuses a review when the approver or the proposer no longer holds the right, and a token credential outright', async () => {
      const alice = await makeUser(crowi);
      const bob = await makeUser(crowi);
      const carol = await makeUser(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('user', carol._id, 'manage'), binding('user', bob._id, 'read')]);
      const plan = await propose(principal(alice._id), replace(pageId, [binding('user', alice._id, 'manage'), binding('user', carol._id, 'manage')]));

      expect(
        refusalOf(await reviewAccessChange(crowi, principal(carol._id, { credential: { kind: 'pat', tokenId: hexOf(newId()), scopes: [] } }), plan)).code,
      ).toBe('WEB_APPROVAL_REQUIRED');
      const outsider = await makeUser(crowi);
      expect(refusalOf(await reviewAccessChange(crowi, principal(outsider._id), plan)).code).toBe('PAGE_NOT_GRANTED');

      // Carol reviews fine; once the proposer loses MANAGE the plan is no longer one she can run.
      const reviewed = await review(principal(carol._id), plan);
      await collectionOf('users').updateOne({ _id: alice._id }, { $set: { status: 3 } });
      expect(refusalOf(await approve(principal(carol._id), plan, approvalBody(plan, reviewed))).code).toBe('PLAN_STALE');
      expect((await reload(plan)).state).toBe('proposed');
    });

    it('refuses a plan proposed with a personal access token that has since been revoked', async () => {
      const alice = await makeUser(crowi);
      const bob = await makeUser(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);
      const plan = okOf(
        await proposeAccessChange(
          crowi,
          principal(alice._id, { credential: { kind: 'pat', tokenId: hexOf(newId()), scopes: ['page-access:propose', 'pages:read'] } }),
          { command: replace(pageId, [binding('user', alice._id, 'manage')]) },
          nextPlanKey(),
        ),
      ) as AccessChangePlan;
      const row = await readAccessChangePlan(crowi, new Types.ObjectId(plan.planId));
      // The token id names nothing: the token was revoked (or never existed) by the time of the review.
      expect(refusalOf(await reviewAccessChange(crowi, principal(alice._id), row as AccessChangePlanDocument)).code).toBe('PLAN_STALE');
    });

    it('refuses a plan proposed with a personal access token once the API credential version is raised', async () => {
      const alice = await makeUser(crowi);
      const bob = await makeUser(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);
      const Pat = crowi.model('PersonalAccessToken');
      const { tokenHash } = Pat.generateToken();
      const scopes = ['page-access:propose' as const, 'pages:read' as const];
      const token = await Pat.create({ tokenHash, userId: alice._id, name: 'plan', scopes, apiCredentialVersion: 1 });
      const plan = await propose(
        principal(alice._id, { credential: { kind: 'pat', tokenId: token._id.toString(), scopes } }),
        replace(pageId, [binding('user', alice._id, 'manage')]),
      );

      await review(principal(alice._id), plan);
      await raiseApiCredentialVersion(crowi, alice._id);
      expect(refusalOf(await reviewAccessChange(crowi, principal(alice._id), await reload(plan))).code).toBe('PLAN_STALE');
      await Pat.deleteMany({ userId: alice._id });
    });

    it('lets only the stored approver resume, and answers the stored failure of an admission refusal without calling the domain', async () => {
      const alice = await makeUser(crowi);
      const bob = await makeUser(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);
      const who = principal(alice._id);
      const plan = await propose(who, replace(pageId, [binding('user', alice._id, 'manage')]));
      expect(refusalOf(await resumeAccessChangeExecution(crowi, who, await reload(plan), dispatcher())).code).toBe('APPROVAL_REQUIRED');
      const reviewed = await review(who, plan);

      // Stop the execution before its operation exists, as a crash after the compare-and-set would.
      const spy = jest.spyOn(await import('./anchor-ops'), 'writePageAccessPolicyCommand').mockResolvedValueOnce({ outcome: 'busy' });
      const accepted = okOf(await approve(who, plan, approvalBody(plan, reviewed)));
      expect(accepted).toMatchObject({ state: 'executing', execution: { outcome: 'pending', pendingReason: 'in-progress', retryAt: null } });
      expect(accepted.capabilities.canResume).toBe(true);
      expect(spy).toHaveBeenCalledTimes(1);

      expect(refusalOf(await resumeAccessChangeExecution(crowi, principal(bob._id), await reload(plan), dispatcher())).code).toBe('NOT_FOUND');

      // The same stored command is accepted again, as it was: one operation, applied.
      const resumed = okOf(await resumeAccessChangeExecution(crowi, who, await reload(plan), dispatcher()));
      expect(resumed).toMatchObject({ state: 'completed', execution: { outcome: 'applied' } });
      expect(await operations().countDocuments({ command: 'pages.access.policy.put' })).toBe(1);
    });
  });

  describe('counts that move under an open plan', () => {
    /** Alice keeps MANAGE and a Role loses READ on a Page that keeps its own policy, so members and Pages below move the counts. */
    async function setup(options: { proposerIsAdmin?: boolean } = {}) {
      const admin = await adminUser();
      const alice = options.proposerIsAdmin ? admin : await makeUser(crowi);
      const bob = await makeUser(crowi);
      const roleId = await makeRole(crowi);
      await joinRole(crowi, roleId, bob._id);
      const keep = [binding('user', alice._id, 'manage'), ...(alice._id.equals(admin._id) ? [] : [binding('user', admin._id, 'manage')])];
      const { pageId, head } = await ownedPage([...keep, binding('role', roleId, 'read')]);
      const path = (await collectionOf('pages').findOne({ _id: pageId }))?.path as string;
      const approver = principal(admin._id, { admin: true });
      const proposer = principal(alice._id, { admin: options.proposerIsAdmin === true });
      const plan = await propose(proposer, replace(pageId, keep));
      const addPage = async (name: string) => {
        const childId = newId();
        await pageUnder(head, { _id: childId, path: `${path}/${name}` });
        return childId;
      };
      const addMember = async () => joinRole(crowi, roleId, (await makeUser(crowi))._id);
      return { admin, approver, proposer, plan, pageId, head, path, roleId, addPage, addMember };
    }

    const policyRevisionOf = async (head: { _id: Types.ObjectId }) => (await readCurrentPolicy(crowi, head._id))?.headRevision;

    it('keeps an admin plan proposed when Pages or members are added below, and reviews it with the new counts (AC-37)', async () => {
      const { approver, plan, addPage, addMember } = await setup({ proposerIsAdmin: true });
      await addPage('child');
      await addMember();

      const reviewed = await review(approver, plan);
      expect(reviewed.impact.counts).toMatchObject({ usersLosingRead: 2, governedPageCount: 2 });
      expect((await reload(plan)).state).toBe('proposed');
      expect(await completedOf(plan, await approve(approver, plan, approvalBody(plan, reviewed)))).toMatchObject({
        state: 'completed',
        execution: { outcome: 'applied' },
      });
    });

    it('still marks the plan stale when the policy, the Page or the direction of the change moved (AC-37)', async () => {
      const moved = await setup({ proposerIsAdmin: true });
      await publishPolicyOnto(moved.pageId, [binding('user', moved.admin._id, 'manage')]);
      expect(refusalOf(await reviewAccessChange(crowi, moved.approver, await reload(moved.plan))).code).toBe('PLAN_STALE');

      const generation = await setup({ proposerIsAdmin: true });
      await collectionOf('pages').updateOne({ _id: generation.pageId }, { $inc: { accessGeneration: 1 } });
      expect(refusalOf(await reviewAccessChange(crowi, generation.approver, await reload(generation.plan))).code).toBe('PLAN_STALE');

      // A Role nobody is in takes nothing from anyone, until it gets a member.
      const admin = await adminUser();
      const who = principal(admin._id, { admin: true });
      const roleId = await makeRole(crowi);
      const { pageId } = await ownedPage([binding('user', admin._id, 'manage'), binding('role', roleId, 'read')]);
      const plan = await propose(who, replace(pageId, [binding('user', admin._id, 'manage')]));
      await joinRole(crowi, roleId, (await makeUser(crowi))._id);
      expect(refusalOf(await reviewAccessChange(crowi, who, await reload(plan))).code).toBe('PLAN_STALE');
      expect(await reload(plan)).toMatchObject({ state: 'stale', staleReason: 'evidence-changed' });
    });

    async function publishPolicyOnto(pageId: Types.ObjectId, bindings: Array<ReturnType<typeof binding>>): Promise<void> {
      const other = await ownedPage(bindings);
      await collectionOf('pages').updateOne({ _id: pageId }, { $set: { effectiveAccessPolicyId: other.head._id } });
    }

    it('refuses an approval when the counts moved after the review, and one whose review holds no comparison (AC-38)', async () => {
      const { approver, plan, head, addPage, addMember } = await setup({ proposerIsAdmin: true });
      const before = await policyRevisionOf(head);

      for (const change of [() => addPage('child'), addMember]) {
        const reviewed = await review(approver, plan);
        await change();
        expect(refusalOf(await approve(approver, plan, approvalBody(plan, reviewed))).code).toBe('REVIEW_STALE');
      }

      const reviewed = await review(approver, plan);
      await plans().updateOne({ _id: plan._id }, { $unset: { 'latestReview.evidence.comparison': '' } });
      expect(refusalOf(await approve(approver, plan, approvalBody(plan, reviewed))).code).toBe('REVIEW_STALE');

      expect(await reload(plan)).toMatchObject({ state: 'proposed', execution: null });
      expect(await operations().countDocuments({})).toBe(0);
      expect(await policyRevisionOf(head)).toBe(before);
    });

    it("compares for the approver's own reader class, so an admin approving a non-admin's plan is refused when the people move (AC-42)", async () => {
      const { approver, plan, addMember } = await setup();
      const reviewed = await review(approver, plan);
      expect(reviewed.impact.counts.usersLosingRead).toBe(1);
      await addMember();

      expect(refusalOf(await approve(approver, plan, approvalBody(plan, reviewed))).code).toBe('REVIEW_STALE');
      expect(await operations().countDocuments({})).toBe(0);
    });

    /** Approve, stopping the operation before its validation, then `change` and let a later holder run it. */
    async function approveThenRun(change: (context: Awaited<ReturnType<typeof setup>>) => Promise<unknown>) {
      const context = await setup({ proposerIsAdmin: true });
      const { approver, plan } = context;
      const reviewed = await review(approver, plan);
      const before = await policyRevisionOf(context.head);
      jest.spyOn(executionModule, 'runPlanValidationGate').mockResolvedValueOnce({ kind: 'lease-lost' });
      expect(okOf(await approve(approver, plan, approvalBody(plan, reviewed)))).toMatchObject({ state: 'executing' });
      jest.mocked(executionModule.runPlanValidationGate).mockRestore();
      await change(context);
      await operations().updateOne({ idempotencyKey: `accessplan_${hexOf(plan._id)}` }, { $set: { 'lease.until': new Date(Date.now() - 1000) } });
      const answer = okOf(await resumeAccessChangeExecution(crowi, approver, await reload(plan), dispatcher()));
      return { answer, before, after: await policyRevisionOf(context.head) };
    }

    it('applies nothing when the number of people moved between the approval and the execution (AC-43)', async () => {
      const { answer, before, after } = await approveThenRun(({ addMember }) => addMember());
      expect(answer).toMatchObject({ state: 'failed', execution: { failureCode: 'plan-stale' } });
      expect(after).toBe(before);
    });

    it('applies the change when only the number of Pages moved between the approval and the execution (AC-43)', async () => {
      const { answer, before, after } = await approveThenRun(({ addPage }) => addPage('late'));
      expect(answer).toMatchObject({ state: 'completed', execution: { outcome: 'applied' } });
      expect(after).not.toBe(before);
    });

    it.each([
      ['an admin', true],
      ['a non-admin', false],
    ])('keeps showing %s approver the Pages and counts of the review they approved (AC-40)', async (_label, approverIsAdmin) => {
      const context = await setup();
      const { plan, addPage, addMember } = context;
      const approver = approverIsAdmin ? context.approver : context.proposer;
      await addPage('reviewed');
      const reviewed = await review(approver, plan);
      expect(reviewed.impact.pages).toHaveLength(2);
      okOf(await approve(approver, plan, approvalBody(plan, reviewed)));
      await addPage('later');
      await addMember();

      const shown = okOf(await readAccessChangeStatus(crowi, approver, hexOf(plan._id)));
      expect(shown.state).toBe('completed');
      expect(shown.details?.impact.pages).toEqual(reviewed.impact.pages);
      expect(shown.details?.impact.counts).toEqual(reviewed.impact.counts);
      expect(shown.details?.impact.evaluatedAt).toBe(reviewed.impact.evaluatedAt);
      expect(shown.details?.risk).toEqual(reviewed.risk);
    });

    it('never shows the path of a Page the approver can no longer read, and reads the others from the current Page (AC-44)', async () => {
      const { approver, plan, path, addPage } = await setup({ proposerIsAdmin: true });
      const secret = await addPage('secret');
      const renamed = await addPage('before-rename');
      const reviewed = await review(approver, plan);
      expect(reviewed.impact.pages.map((p) => p.path)).toContain(`${path}/secret`);
      okOf(await approve(approver, plan, approvalBody(plan, reviewed)));

      const stranger = await makeUser(crowi);
      await publishPolicyOnto(secret, [binding('user', stranger._id, 'manage')]);
      await collectionOf('pages').updateOne({ _id: renamed }, { $set: { path: `${path}/after-rename` } });

      const shown = okOf(await readAccessChangeStatus(crowi, approver, hexOf(plan._id)));
      expect(shown.details?.impact.pages.map((p) => p.path).sort()).toEqual([path, `${path}/after-rename`]);
      expect(shown.details?.impact.hiddenCount).toBe(1);
      const wire = JSON.stringify(shown);
      expect(wire).not.toContain(`${path}/secret`);
      expect(wire).not.toContain(`${path}/before-rename`);
    });
  });

  describe('install and inherit topology (AC-04)', () => {
    it('keeps an install plan proposed while another topology holds the gate, and runs it once the gate is free', async () => {
      const alice = await makeUser(crowi);
      const root = (await readPolicyByScope(crowi, { kind: 'root' })) as NonNullable<Awaited<ReturnType<typeof readPolicyByScope>>>;
      const pageId = newId();
      await pageUnder(root, { _id: pageId, path: '/authz-approval-install' });
      await collectionOf('users').updateOne({ _id: alice._id }, { $set: { admin: true } });
      const who = principal(alice._id, { admin: true });
      const plan = await propose(who, replace(pageId, [binding('user', alice._id, 'manage')]));
      const reviewed = await review(who, plan);

      const busy = await withPointerGateHeld(crowi, async () => approve(who, plan, approvalBody(plan, reviewed)));
      const refusal = refusalOf(busy);
      expect(refusal.code).toBe('AUTHORIZATION_OPERATION_IN_PROGRESS');
      expect((await reload(plan)).state).toBe('proposed');
      expect(await operations().countDocuments({})).toBe(0);

      const done = await completedOf(plan, await approve(who, plan, approvalBody(plan, reviewed)));
      expect(done).toMatchObject({ state: 'completed', execution: { outcome: 'applied' } });
      expect((await readPolicyByScope(crowi, { kind: 'page', anchorPageId: pageId }))?._id).toBeDefined();
    });
  });

  it.each(
    REGION_DAMAGE.flatMap((damage) => (['install', 'inherit'] as const).map((change) => [change, damage] as const)),
  )('ends an approved %s as not executed when %s gets in its way, and hands the gate back (AC-34)', async (change, damage) => {
    const alice = await makeUser(crowi);
    const pageId = newId();
    // Removing a policy lands on the parent's, which needs a user of its own who manages.
    const parentId = newId();
    const parent = await publishPolicy(crowi, [binding('user', alice._id, 'manage')], { kind: 'page', anchorPageId: parentId });
    await pageUnder(parent, { _id: parentId, path: '/authz-approval-parent', creator: alice._id });
    const own = change === 'inherit' ? await publishPolicy(crowi, [binding('user', alice._id, 'manage')], { kind: 'page', anchorPageId: pageId }) : parent;
    await pageUnder(own, { _id: pageId, path: '/authz-approval-parent/damaged', creator: alice._id });
    const child = await pageUnder(own, { path: '/authz-approval-parent/damaged/child', creator: alice._id });
    const who = principal(alice._id);
    const command: AccessChangeCommand =
      change === 'install' ? replace(pageId, [binding('user', alice._id, 'manage')]) : { kind: 'page-policy.inherit', pageId: hexOf(pageId) };
    const plan = await propose(who, command);
    const reviewed = await review(who, plan);

    const spy = damageOnceUnderGate(() => damageRegionPage(crowi, child, damage));
    const failed = okOf(await approve(who, plan, approvalBody(plan, reviewed)));
    expect(spy).toHaveBeenCalled();
    expect(failed).toMatchObject({
      state: 'failed',
      execution: { outcome: 'failed', failureCode: 'command-rejected', operationFailureCode: 'region-unusable' },
    });
    expect((await readPointerOperationGate(crowi)).operationId).toBeNull();
    expect(await collectionOf('pages').countDocuments({ 'accessPolicyTransition.operationId': { $exists: true } })).toBe(
      damage === 'a marker whose operation is gone' ? 1 : 0,
    );
  });

  describe('Role and membership plans (AC-06, AC-10)', () => {
    it('runs a Role update on the captured revision and leaves the audit row with the plan it executed', async () => {
      const admin = await adminUser();
      const who = principal(admin._id, { admin: true });
      const roleId = await makeRole(crowi);
      const plan = await propose(who, { kind: 'role.update', roleId: hexOf(roleId), values: { order: 9 } });
      const reviewed = await review(who, plan);
      // The diff of a Role names no one; the review adds the proposer.
      expect(reviewed.userNames).toEqual({ [hexOf(admin._id)]: expect.objectContaining({ username: expect.any(String) }) });
      const answer = await completedOf(plan, await approve(who, plan, approvalBody(plan, reviewed)));
      expect(answer).toMatchObject({ state: 'completed', execution: { outcome: 'applied' } });
      expect(await collectionOf('roles').findOne({ _id: roleId })).toMatchObject({ order: 9 });

      const operationId = (await reload(plan)).execution?.operationId as Types.ObjectId;
      const audit = await readAuthorizationAuditEventByOperationId(crowi, hexOf(operationId));
      expect(audit).toMatchObject({
        kind: 'role.update',
        actorId: admin._id,
        proposal: { planId: hexOf(plan._id), digest: plan.digest, proposerId: hexOf(admin._id), approverId: hexOf(admin._id), credentialKind: 'web' },
      });
      expect(JSON.stringify(audit)).not.toMatch(/token|cookie|hash/i);
    });

    it('fails a Role update plan as stale, with nothing applied, when the Role changed after the proposal', async () => {
      const admin = await adminUser();
      const who = principal(admin._id, { admin: true });
      const roleId = await makeRole(crowi);
      const plan = await propose(who, { kind: 'role.update', roleId: hexOf(roleId), values: { order: 4 } });
      const reviewed = await review(who, plan);
      await roleModel.updateRolePresentation(crowi, { roleId, order: 2 });
      const refusal = refusalOf(await approve(who, plan, approvalBody(plan, reviewed)));
      expect(refusal.code).toBe('PLAN_STALE');
      expect(await collectionOf('roles').findOne({ _id: roleId })).toMatchObject({ order: 2 });
    });

    it('adds a member by the roles the plan captured, and treats a plan whose user changed roles since as stale', async () => {
      const admin = await adminUser();
      const who = principal(admin._id, { admin: true });
      const roleId = await makeRole(crowi);
      const user = await makeUser(crowi);
      const plan = await propose(who, { kind: 'membership.add', roleId: hexOf(roleId), userId: hexOf(user._id) });
      const reviewed = await review(who, plan);
      expect(await completedOf(plan, await approve(who, plan, approvalBody(plan, reviewed)))).toMatchObject({
        state: 'completed',
        execution: { outcome: 'applied' },
      });
      expect(await collectionOf('rolememberships' as never).countDocuments({ roleId, userId: user._id })).toBeGreaterThan(0);

      // A plan whose user joined another Role after the proposal captured their roles is stale, not rejected by the command.
      const second = await propose(who, { kind: 'membership.remove', roleId: hexOf(roleId), userId: hexOf(user._id) });
      await joinRole(crowi, await makeRole(crowi), user._id);
      expect(refusalOf(await reviewAccessChange(crowi, who, await reload(second))).code).toBe('PLAN_STALE');
      expect(await reload(second)).toMatchObject({ state: 'stale', staleReason: 'evidence-changed' });
    });
  });

  describe('execution outcome and recovery (AC-08, AC-09)', () => {
    it('waits as pending while the evaluation slot is busy after acceptance, then applies on a later resume', async () => {
      const admin = await adminUser();
      const who = principal(admin._id, { admin: true });
      const roleId = await makeRole(crowi);
      const plan = await propose(who, { kind: 'role.update', roleId: hexOf(roleId), values: { order: 6 } });
      const reviewed = await review(who, plan);
      jest
        .spyOn(adminOperations, 'startAdminOperation')
        .mockResolvedValueOnce({ kind: 'busy', operationId: hexOf(newId()), retryAt: new Date().toISOString() });
      expect(okOf(await approve(who, plan, approvalBody(plan, reviewed)))).toMatchObject({ state: 'executing' });
      jest.restoreAllMocks();

      const held = acquireImpactEvaluationSlot() as () => void;
      const waiting = okOf(await resumeAccessChangeExecution(crowi, who, await reload(plan), dispatcher()));
      held();
      expect(waiting).toMatchObject({ state: 'executing', execution: { outcome: 'pending', pendingReason: 'evaluation-unavailable' } });
      expect(waiting.execution?.retryAt).toEqual(expect.any(String));
      const operation = (await readAuthorizationOperationByIdentity(crowi, {
        actorKey: hexOf(admin._id),
        command: 'admin.roles.update',
        idempotencyKey: `accessplan_${hexOf(plan._id)}`,
      })) as NonNullable<Awaited<ReturnType<typeof readAuthorizationOperationPrimary>>>;
      expect(operation.progress).toMatchObject({ planValidation: { code: 'evaluation-unavailable', reason: 'busy' } });
      expect(operation.progress).not.toHaveProperty('recovery');
      expect(await collectionOf('roles').findOne({ _id: roleId })).not.toMatchObject({ order: 6 });

      // The lease has to lapse before another holder takes the operation over.
      await operations().updateOne({ _id: operation._id }, { $set: { 'lease.until': new Date(Date.now() - 1000) } });
      const applied = okOf(await resumeAccessChangeExecution(crowi, who, await reload(plan), dispatcher()));
      expect(applied).toMatchObject({ state: 'completed', execution: { outcome: 'applied' } });
      expect(await collectionOf('roles').findOne({ _id: roleId })).toMatchObject({ order: 6 });
    });

    it('fails a not-yet-validated operation past the 15-minute window, and a changed Role before its first step as plan-stale', async () => {
      const admin = await adminUser();
      const who = principal(admin._id, { admin: true });
      const roleId = await makeRole(crowi);
      const plan = await propose(who, { kind: 'role.update', roleId: hexOf(roleId), values: { order: 6 } });
      const reviewed = await review(who, plan);
      jest
        .spyOn(adminOperations, 'startAdminOperation')
        .mockResolvedValueOnce({ kind: 'busy', operationId: hexOf(newId()), retryAt: new Date().toISOString() });
      okOf(await approve(who, plan, approvalBody(plan, reviewed)));
      jest.restoreAllMocks();

      // The Role changes between the approval and the first step: the operation is created, fails as never started.
      await roleModel.updateRolePresentation(crowi, { roleId, order: 1 });
      const failed = okOf(await resumeAccessChangeExecution(crowi, who, await reload(plan), dispatcher()));
      expect(failed).toMatchObject({ state: 'failed', execution: { outcome: 'failed', failureCode: 'plan-stale', operationFailureCode: 'plan-stale' } });
      const operation = (await readAuthorizationOperationByIdentity(crowi, {
        actorKey: hexOf(admin._id),
        command: 'admin.roles.update',
        idempotencyKey: `accessplan_${hexOf(plan._id)}`,
      })) as NonNullable<Awaited<ReturnType<typeof readAuthorizationOperationPrimary>>>;
      expect(operation.result).toMatchObject({ failure: { kind: 'before-start', code: 'plan-stale' } });
      expect(await collectionOf('roles').findOne({ _id: roleId })).toMatchObject({ order: 1 });

      const late = await propose(who, { kind: 'role.update', roleId: hexOf(roleId), values: { order: 5 } });
      const reviewedLate = await review(who, late);
      jest
        .spyOn(adminOperations, 'startAdminOperation')
        .mockResolvedValueOnce({ kind: 'busy', operationId: hexOf(newId()), retryAt: new Date().toISOString() });
      okOf(await approve(who, late, approvalBody(late, reviewedLate)));
      jest.restoreAllMocks();
      await plans().updateOne({ _id: late._id }, { $set: { 'execution.acceptedAt': new Date(Date.now() - 16 * 60 * 1000) } });
      const expired = okOf(await resumeAccessChangeExecution(crowi, who, await reload(late), dispatcher()));
      expect(expired).toMatchObject({ state: 'failed', execution: { failureCode: 'evaluation-unavailable' } });
    });

    it('finishes an applied Role change long after the validation window, because a passed latch is not validated again', async () => {
      const admin = await adminUser();
      const who = principal(admin._id, { admin: true });
      const roleId = await makeRole(crowi);
      const plan = await propose(who, { kind: 'role.update', roleId: hexOf(roleId), values: { order: 8 } });
      const reviewed = await review(who, plan);
      const stopped = okOf(
        await approve(
          who,
          plan,
          approvalBody(plan, reviewed),
          dispatcher(async () => {
            throw new Error('invalidation unreachable');
          }),
        ),
      );
      expect(stopped).toMatchObject({ state: 'executing', execution: { outcome: 'pending' } });
      expect(await collectionOf('roles').findOne({ _id: roleId })).toMatchObject({ order: 8 });

      // Sixteen minutes on, with the Role changed again: the applied change still completes rather than failing.
      await plans().updateOne({ _id: plan._id }, { $set: { 'execution.acceptedAt': new Date(Date.now() - 16 * 60 * 1000) } });
      await operations().updateOne({ idempotencyKey: `accessplan_${hexOf(plan._id)}` }, { $set: { 'lease.until': new Date(Date.now() - 1000) } });
      const finished = okOf(await resumeAccessChangeExecution(crowi, who, await reload(plan), dispatcher()));
      expect(finished).toMatchObject({ state: 'completed', execution: { outcome: 'applied' } });
    });

    it('ends an operation created but never validated as a conflict, not as never started, when the plan went stale before a later holder reached it', async () => {
      const admin = await adminUser();
      const who = principal(admin._id, { admin: true });
      const roleId = await makeRole(crowi);
      const plan = await propose(who, { kind: 'role.update', roleId: hexOf(roleId), values: { order: 7 } });
      const reviewed = await review(who, plan);
      // The creating request stops after the insert and before the latch.
      jest.spyOn(executionModule, 'runPlanValidationGate').mockResolvedValueOnce({ kind: 'lease-lost' });
      expect(okOf(await approve(who, plan, approvalBody(plan, reviewed)))).toMatchObject({ state: 'executing', execution: { outcome: 'pending' } });
      jest.restoreAllMocks();

      const identity = { idempotencyKey: `accessplan_${hexOf(plan._id)}` };
      const inserted = await operations().findOne(identity);
      expect(inserted).toMatchObject({ state: 'pending' });
      expect(inserted?.progress ?? {}).not.toHaveProperty('planValidation');

      await roleModel.updateRolePresentation(crowi, { roleId, order: 1 });
      await operations().updateOne(identity, { $set: { 'lease.until': new Date(Date.now() - 1000) } });
      const failed = okOf(await resumeAccessChangeExecution(crowi, who, await reload(plan), dispatcher()));
      expect(failed).toMatchObject({ state: 'failed', execution: { failureCode: 'plan-stale' } });
      expect((await operations().findOne(identity))?.result).toMatchObject({ failure: { kind: 'conflict', code: 'plan-stale' } });
      expect(await collectionOf('roles').findOne({ _id: roleId })).toMatchObject({ order: 1 });
    });

    it('lets the administrator sweep finish a stopped plan operation, attaching it to the plan and settling the plan', async () => {
      const alice = await makeUser(crowi);
      const bob = await makeUser(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);
      const who = principal(alice._id);
      const plan = await propose(who, replace(pageId, [binding('user', alice._id, 'manage')]));
      const reviewed = await review(who, plan);
      // The process stops with the invalidation unreachable; no one resumes the plan.
      expect(
        okOf(
          await approve(
            who,
            plan,
            approvalBody(plan, reviewed),
            dispatcher(async () => {
              throw new Error('invalidation unreachable');
            }),
          ),
        ).state,
      ).toBe('executing');
      // The row never learned of the operation, as when the process died between the two.
      await plans().updateOne({ _id: plan._id }, { $unset: { 'execution.operationId': '' } });
      await operations().updateOne({ idempotencyKey: `accessplan_${hexOf(plan._id)}` }, { $set: { 'lease.until': new Date(Date.now() - 1000) } });

      await sweepAuthorizationOperations(crowi, createAdminAuthorizationDispatcher(crowi, { invalidationPublisher: async () => undefined }));
      const settled = await reload(plan);
      expect(settled.state).toBe('completed');
      expect(settled.execution?.operationId).toBeDefined();
      expect((await operations().findOne({ idempotencyKey: `accessplan_${hexOf(plan._id)}` }))?.state).toBe('succeeded');
    });

    it("answers a resume while the operation's lease is live with the operation's own lease time as the retry time", async () => {
      const alice = await makeUser(crowi);
      const bob = await makeUser(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);
      const who = principal(alice._id);
      const plan = await propose(who, replace(pageId, [binding('user', alice._id, 'manage')]));
      const reviewed = await review(who, plan);
      okOf(
        await approve(
          who,
          plan,
          approvalBody(plan, reviewed),
          dispatcher(async () => {
            throw new Error('invalidation unreachable');
          }),
        ),
      );
      const row = await operations().findOne({ idempotencyKey: `accessplan_${hexOf(plan._id)}` });
      const until = (row?.lease as { until: Date }).until;
      const busy = okOf(await resumeAccessChangeExecution(crowi, who, await reload(plan), dispatcher()));
      expect(busy).toMatchObject({ state: 'executing', execution: { outcome: 'pending', pendingReason: 'in-progress', retryAt: until.toISOString() } });
      expect((await operations().findOne({ _id: row?._id }))?.state).toBe('pending');
    });

    it('settles a plan row from its terminal operation on the next resume or approval when the process stopped in between', async () => {
      const alice = await makeUser(crowi);
      const bob = await makeUser(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);
      const who = principal(alice._id);
      const plan = await propose(who, replace(pageId, [binding('user', alice._id, 'manage')]));
      const reviewed = await review(who, plan);
      const body = approvalBody(plan, reviewed);
      okOf(await approve(who, plan, body));

      await plans().updateOne({ _id: plan._id }, { $set: { state: 'executing' }, $unset: { 'execution.operationId': '' } });
      const ahead = await reload(plan);
      expect(ahead.execution?.operationId).toBeUndefined();
      const resumed = okOf(await resumeAccessChangeExecution(crowi, who, ahead, dispatcher()));
      expect(resumed.state).toBe('completed');
      expect((await reload(plan)).execution?.operationId).toBeDefined();

      await plans().updateOne({ _id: plan._id }, { $set: { state: 'executing' }, $unset: { 'execution.operationId': '' } });
      expect((await completedOf(plan, await approve(who, plan, body))).state).toBe('completed');
      expect((await reload(plan)).execution?.operationId).toBeDefined();
    });

    it('stops a resumed approval of a lost-MANAGE approver from failing: the applied change finishes its invalidation', async () => {
      const alice = await makeUser(crowi);
      const bob = await makeUser(crowi);
      const { pageId, head } = await ownedPage([binding('user', alice._id, 'manage'), binding('user', bob._id, 'manage')]);
      const who = principal(alice._id);
      const plan = await propose(who, replace(pageId, [binding('user', bob._id, 'manage')]));
      const reviewed = await review(who, plan);
      // Alice is both proposer and approver, and gives up her own MANAGE: both self-loss facts are confirmed.
      expect(reviewed.requiredAcknowledgements).toEqual(expect.arrayContaining(['approver-loses-manage', 'proposer-loses-manage']));

      // The head moves, then the invalidation stops the operation short of success.
      let reachable = false;
      const stopped = okOf(
        await approve(
          who,
          plan,
          approvalBody(plan, reviewed),
          dispatcher(async () => {
            if (!reachable) throw new Error('invalidation unreachable');
          }),
        ),
      );
      expect(stopped).toMatchObject({ state: 'executing', execution: { outcome: 'pending', pendingReason: 'in-progress' } });
      expect((await readCurrentPolicy(crowi, head._id))?.headRevision).not.toBe(head.headRevision);

      // Alice no longer manages the page, yet the stored approver finishes what was applied.
      reachable = true;
      const operation = (await readAuthorizationOperationByIdentity(crowi, {
        actorKey: hexOf(alice._id),
        command: 'pages.access.policy.put',
        idempotencyKey: `accessplan_${hexOf(plan._id)}`,
      })) as NonNullable<Awaited<ReturnType<typeof readAuthorizationOperationPrimary>>>;
      await operations().updateOne({ _id: operation._id }, { $set: { 'lease.until': new Date(Date.now() - 1000) } });
      const finished = okOf(
        await resumeAccessChangeExecution(
          crowi,
          who,
          await reload(plan),
          dispatcher(async () => undefined),
        ),
      );
      expect(finished).toMatchObject({ state: 'completed', execution: { outcome: 'applied' } });
    });

    it('reports an operation a person must look at as recovery-required with no retry time and no resume', async () => {
      const alice = await makeUser(crowi);
      const bob = await makeUser(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('user', bob._id, 'manage')]);
      const who = principal(alice._id);
      const plan = await propose(who, replace(pageId, [binding('user', alice._id, 'manage')]));
      const reviewed = await review(who, plan);
      const stopped = okOf(
        await approve(
          who,
          plan,
          approvalBody(plan, reviewed),
          dispatcher(async () => {
            throw new Error('invalidation unreachable');
          }),
        ),
      );
      expect(stopped.state).toBe('executing');
      const operationId = (await reload(plan)).execution?.operationId as Types.ObjectId;
      await operations().updateOne({ _id: operationId }, { $set: { 'progress.recovery': 'required', 'progress.recoveryCode': 'marker-source-mismatch' } });
      const status = okOf(await approve(who, plan, approvalBody(plan, reviewed)));
      expect(status.execution).toMatchObject({ outcome: 'pending', pendingReason: 'recovery-required', retryAt: null });
      expect(status.capabilities.canResume).toBe(false);
    });
  });

  describe('inherit (AC-04, AC-05)', () => {
    async function inheritSetup() {
      const alice = await makeUser(crowi);
      const bob = await makeUser(crowi);
      const carol = await makeUser(crowi);
      const parentId = newId();
      const parentHead = await publishPolicy(crowi, [binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')], {
        kind: 'page',
        anchorPageId: parentId,
      });
      await pageUnder(parentHead, { _id: parentId, path: '/authz-inherit' });
      const childId = newId();
      const childHead = await publishPolicy(crowi, [binding('user', alice._id, 'manage'), binding('user', carol._id, 'read')], {
        kind: 'page',
        anchorPageId: childId,
      });
      await pageUnder(childHead, { _id: childId, path: '/authz-inherit/child' });
      return { alice, bob, carol, parentId, parentHead, childId, childHead };
    }

    it("drops the Page's own policy onto its parent's through the pointer operation and settles the plan", async () => {
      const { alice, childId, parentHead } = await inheritSetup();
      const who = principal(alice._id);
      const plan = await propose(who, { kind: 'page-policy.inherit', pageId: hexOf(childId) });
      const reviewed = await review(who, plan);
      expect(reviewed.requiredAcknowledgements).toEqual(expect.arrayContaining(['inheritance-changes']));
      const done = await completedOf(plan, await approve(who, plan, approvalBody(plan, reviewed)));
      expect(done).toMatchObject({ state: 'completed', execution: { outcome: 'applied' } });
      expect((await collectionOf('pages').findOne({ _id: childId }))?.effectiveAccessPolicyId).toEqual(parentHead._id);
      expect((await reload(plan)).execution?.domainIntent).toMatchObject({ mode: 'remove', planContext: { planId: hexOf(plan._id) } });
    });

    it('keeps the plan proposed while an overlapping topology is still pending, and runs it once that is done', async () => {
      const { alice, childId } = await inheritSetup();
      const who = principal(alice._id);
      const plan = await propose(who, { kind: 'page-policy.inherit', pageId: hexOf(childId) });
      const reviewed = await review(who, plan);
      await operations().insertOne({
        kind: 'page-transition',
        state: 'pending',
        actorKey: hexOf(newId()),
        command: 'pages.access.policy.put',
        idempotencyKey: `other-${hexOf(newId())}`,
        requestFingerprint: 'f'.repeat(64),
        intent: { mode: 'install', transition: { kind: 'pointer', region: { kind: 'path-prefix', prefix: '/authz-inherit' } }, pointer: {} },
        progress: { firstDurableStep: true },
        result: null,
        lease: { owner: 'other', token: 'x', until: new Date(Date.now() + 60_000) },
        createdAt: new Date(),
        updatedAt: new Date(),
        finishedAt: null,
      });
      expect(refusalOf(await approve(who, plan, approvalBody(plan, reviewed))).code).toBe('AUTHORIZATION_OPERATION_IN_PROGRESS');
      expect((await reload(plan)).state).toBe('proposed');
      await operations().deleteMany({ idempotencyKey: /^other-/ });
      expect((await completedOf(plan, await approve(who, plan, approvalBody(plan, reviewed)))).state).toBe('completed');
    });

    it('a parent edit between the review and the approval makes the inherit plan stale, and nothing runs', async () => {
      const { alice, bob, childId, parentId, parentHead } = await inheritSetup();
      const who = principal(alice._id);
      const plan = await propose(who, { kind: 'page-policy.inherit', pageId: hexOf(childId) });
      const reviewed = await review(who, plan);

      // Written directly: a second plan would add an impact evaluation, whose query deadline a loaded machine can miss.
      const edit = await writePageAccessPolicyCommand(crowi, {
        pageId: parentId,
        actorId: alice._id,
        idempotencyKey: `parent-edit-${hexOf(newId())}`,
        dispatcher: dispatcher(),
        source: 'web',
        action: {
          kind: 'put',
          bindings: [binding('user', alice._id, 'manage'), binding('user', bob._id, 'edit')],
          expectedRevision: parentHead.headRevision as string,
        },
      });
      expect(edit.outcome).toBe('applied');

      expect(refusalOf(await approve(who, plan, approvalBody(plan, reviewed))).code).toBe('PLAN_STALE');
      expect(await reload(plan)).toMatchObject({ state: 'stale', staleReason: 'evidence-changed' });
      expect(await operations().countDocuments({ idempotencyKey: `accessplan_${hexOf(plan._id)}` })).toBe(0);
    });
  });

  describe('plan wrappers change nothing for a raw operation (AC-11)', () => {
    const inner = jest.fn(async () => ({ kind: 'applied-current' as const }));
    const rawOperation = { _id: newId(), intent: { audit: null }, progress: null } as never;
    const planOperation = (progress: unknown) =>
      ({
        _id: newId(),
        intent: { planContext: { planId: hexOf(newId()), digest: 'a'.repeat(64), executionId: hexOf(newId()), restoreOfOperationId: null } },
        progress,
      }) as never;

    it('delegates the evidence of a raw operation, and reports a plan operation that has taken nothing as absent', async () => {
      const inspector = executionModule.planEvidenceInspector(inner);
      expect(await inspector(crowi, rawOperation)).toEqual({ kind: 'applied-current' });
      expect(await inspector(crowi, planOperation({ firstDurableStep: false }))).toEqual({ kind: 'absent' });
      expect(
        await inspector(crowi, planOperation({ firstDurableStep: false, planValidation: { code: 'evaluation-unavailable', reason: 'busy', at: new Date() } })),
      ).toEqual({
        kind: 'absent',
      });
      expect(await inspector(crowi, planOperation({ firstDurableStep: false, planValidation: { code: 'passed', at: new Date() } }))).toEqual({
        kind: 'applied-current',
      });
      expect(await inspector(crowi, planOperation({ firstDurableStep: true }))).toEqual({ kind: 'applied-current' });
    });

    it('lets a raw operation through the gate without reading any plan, and settles nothing after a raw resume', async () => {
      const handle = { crowi, operation: rawOperation, progress: { firstDurableStep: false } } as never;
      expect(await executionModule.runPlanValidationGate(handle, { permit: null, inspector: inner })).toEqual({ kind: 'proceed' });

      const resume = jest.fn(async () => 'completed' as const);
      const wrapped = executionModule.wrapResumerWithPlanSettlement({ inspectDurableIntentEvidence: inner, resume });
      expect(await wrapped.resume(crowi, rawOperation, 'token')).toBe('completed');
      expect(resume).toHaveBeenCalledTimes(1);
      expect(await plans().countDocuments({})).toBe(0);
    });
  });

  describe('failure codes of a finished operation (AC-14)', () => {
    const planWithOperation = () => ({ execution: { executionId: newId(), operationId: newId() } }) as unknown as AccessChangePlanDocument;
    const failedWith = (code: string, kind = 'conflict') =>
      ({ state: 'failed', result: { kind: 'failed', failure: { kind, code } }, progress: null, lease: null }) as never;

    it.each([
      ['plan-stale', 'plan-stale'],
      ['policy-revision-stale', 'plan-stale'],
      ['role-revision-stale', 'plan-stale'],
      ['role-identity-stale', 'plan-stale'],
      ['actor-generation-stale', 'plan-stale'],
      ['authorization-lost', 'authorization-lost'],
      ['structural-forbidden', 'authorization-lost'],
      ['page-hidden', 'authorization-lost'],
      ['no-actionable-manager', 'no-actionable-manager'],
      ['destructive-confirmation-required', 'no-actionable-manager'],
      ['caller-loses-manage', 'approver-loses-manage'],
      ['evaluation-unavailable', 'evaluation-unavailable'],
      ['repair-closed-unproven', 'recovery-closed'],
      ['page-policy-intent-invalid', 'recovery-closed'],
      ['pointer-intent-invalid', 'recovery-closed'],
      ['stale-prepared', 'recovery-closed'],
      ['role-protected', 'command-rejected'],
      ['role-name-taken', 'command-rejected'],
      ['role-limit-exceeded', 'command-rejected'],
      ['role-in-use', 'command-rejected'],
      ['role-implicit', 'command-rejected'],
      ['role-inactive', 'command-rejected'],
      ['not-found', 'command-rejected'],
      ['already-a-member', 'command-rejected'],
      ['not-a-member', 'command-rejected'],
      ['validation-error', 'command-rejected'],
      ['authorization-operation-in-progress', 'command-rejected'],
      ['policy-snapshot-conflict', 'command-rejected'],
      ['unspecified', 'command-rejected'],
    ])('projects the operation failure %s as %s', (code, failureCode) => {
      expect(projectAccessChangeExecution(planWithOperation(), failedWith(code))).toMatchObject({
        outcome: 'failed',
        failureCode,
        operationFailureCode: code,
        retryAt: null,
      });
    });

    it('treats an operation that failed as an invalid intent as recovery-closed whatever its code', () => {
      expect(projectAccessChangeExecution(planWithOperation(), failedWith('anything', 'invalid-intent'))).toMatchObject({ failureCode: 'recovery-closed' });
    });

    it('projects pending reasons from the operation: recovery, a waiting validation, or in progress, with the lease as the retry time', () => {
      const until = new Date(Date.now() + 20_000);
      const pending = (progress: unknown) => ({ state: 'pending', result: null, progress, lease: { owner: 'x', token: 't', until } }) as never;
      expect(projectAccessChangeExecution(planWithOperation(), pending({ firstDurableStep: false, recovery: 'required' }))).toMatchObject({
        outcome: 'pending',
        pendingReason: 'recovery-required',
        retryAt: null,
      });
      expect(
        projectAccessChangeExecution(
          planWithOperation(),
          pending({ firstDurableStep: false, planValidation: { code: 'evaluation-unavailable', reason: 'busy', at: new Date() } }),
        ),
      ).toMatchObject({ pendingReason: 'evaluation-unavailable', retryAt: until.toISOString() });
      expect(projectAccessChangeExecution(planWithOperation(), pending({ firstDurableStep: false }))).toMatchObject({
        pendingReason: 'in-progress',
        retryAt: until.toISOString(),
      });
      expect(projectAccessChangeExecution(planWithOperation(), null)).toMatchObject({ outcome: 'pending', pendingReason: 'in-progress', retryAt: null });
    });

    it("ends a plan as approver-loses-manage, applying nothing, when the approver's path to MANAGE changed after a review that asked for no confirmation", async () => {
      const alice = await makeUser(crowi);
      const carol = await makeUser(crowi);
      const bob = await makeUser(crowi);
      const roleId = await makeRole(crowi);
      await joinRole(crowi, roleId, alice._id);
      const { pageId, head } = await ownedPage([
        binding('user', alice._id, 'manage'),
        binding('user', carol._id, 'manage'),
        binding('role', roleId, 'manage'),
        binding('user', bob._id, 'read'),
      ]);
      const who = principal(alice._id);
      // Alice's exact binding goes, but the Role keeps MANAGE for her, so she is not asked to confirm losing it.
      const plan = await propose(
        who,
        replace(pageId, [binding('user', carol._id, 'manage'), binding('role', roleId, 'manage'), binding('user', bob._id, 'read')]),
      );
      const reviewed = await review(who, plan);
      expect(reviewed.requiredAcknowledgements).not.toContain('approver-loses-manage');

      const state = await readUserAuthorizationState(crowi, alice._id);
      const loss = await assessManagerLoss(crowi, { roleId, userId: alice._id, expectedGeneration: state.generation });
      const removed = await compareAndSetRoleIds(crowi, {
        kind: 'remove',
        operationId: newId(),
        userId: alice._id,
        expectedGeneration: state.generation,
        roleId,
        assessment: (loss as { assessment: never }).assessment,
      });
      expect(removed.kind).toBe('accepted');

      const failed = okOf(await approve(who, plan, approvalBody(plan, reviewed)));
      expect(failed).toMatchObject({
        state: 'failed',
        execution: { outcome: 'failed', failureCode: 'approver-loses-manage', operationFailureCode: 'caller-loses-manage' },
      });
      expect((await readCurrentPolicy(crowi, head._id))?.headRevision).toBe(head.headRevision);
    });
  });

  describe('restore source check (AC-13)', () => {
    beforeEach(() => resetRestoreSourceCheckForTests());
    afterEach(() => resetRestoreSourceCheckForTests());

    /** A replacement plan that restores something, with the check registered as `check`. */
    async function restorePlan(check: RestoreSourceCheck | null) {
      const alice = await makeUser(crowi);
      const bob = await makeUser(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);
      const who = principal(alice._id);
      const plan = await propose(who, replace(pageId, [binding('user', alice._id, 'manage')]));
      const restoreOf = hexOf(newId());
      await plans().updateOne({ _id: plan._id }, { $set: { restoreOfOperationId: restoreOf } });
      if (check) registerRestoreSourceCheck(check);
      return { who, plan, restoreOf };
    }

    it('calls the check inside the evaluation slot with a budget of its own, and a conflict makes the plan stale', async () => {
      const seen: Array<{ restoreOf: string; held: boolean; budget: Parameters<RestoreSourceCheck>[2] }> = [];
      const { who, plan, restoreOf } = await restorePlan(async (_crowi, restoreOf, budget) => {
        const probe = acquireImpactEvaluationSlot();
        probe?.();
        seen.push({ restoreOf, held: probe === null, budget });
        return { kind: 'conflict' };
      });
      const refusal = refusalOf(await reviewAccessChange(crowi, who, await reload(plan)));
      expect(refusal.code).toBe('PLAN_STALE');
      expect(await reload(plan)).toMatchObject({ state: 'stale', staleReason: 'restore-source-conflict', latestReview: null });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ restoreOf, held: true });
      expect(seen[0].budget).toMatchObject({ batchSize: 100, remainingRows: 4256, remainingBytes: 2 * 1024 * 1024 });
    });

    it('answers an unfinished check, or none registered, as an incomplete impact without storing a review', async () => {
      for (const check of [async () => ({ kind: 'incomplete' as const }), null]) {
        if (check === null) resetRestoreSourceCheckForTests();
        const { who, plan } = await restorePlan(check);
        expect(refusalOf(await reviewAccessChange(crowi, who, await reload(plan))).code).toBe('IMPACT_INCOMPLETE');
        expect(await reload(plan)).toMatchObject({ state: 'proposed', latestReview: null });
        resetRestoreSourceCheckForTests();
      }
    });

    it('does not check again at approval, passes the restore id into the stored plan context, and fails the plan when the post-acceptance check finds a conflict', async () => {
      const calls: string[] = [];
      let verdict: 'ok' | 'conflict' | 'incomplete' = 'ok';
      const budgets = new Set<object>();
      const { who, plan, restoreOf } = await restorePlan(async (_crowi, id, budget) => {
        calls.push(id);
        budgets.add(budget);
        return { kind: verdict };
      });
      const reviewed = await review(who, plan);
      expect(calls).toEqual([restoreOf]);

      // The post-acceptance validation looks again, with a budget of its own, and a conflict ends the plan unstarted.
      verdict = 'conflict';
      const failed = okOf(await approve(who, plan, approvalBody(plan, reviewed)));
      expect(calls).toEqual([restoreOf, restoreOf]);
      expect(budgets.size).toBe(2);
      expect(failed).toMatchObject({ state: 'failed', execution: { outcome: 'failed', failureCode: 'plan-stale' } });
      expect((await reload(plan)).execution?.domainIntent).toMatchObject({ planContext: { restoreOfOperationId: restoreOf } });
    });

    it('waits as pending when the post-acceptance check cannot finish', async () => {
      let verdict: 'ok' | 'incomplete' = 'ok';
      const { who, plan } = await restorePlan(async () => ({ kind: verdict }));
      const reviewed = await review(who, plan);
      verdict = 'incomplete';
      const waiting = okOf(await approve(who, plan, approvalBody(plan, reviewed)));
      expect(waiting).toMatchObject({ state: 'executing', execution: { outcome: 'pending', pendingReason: 'evaluation-unavailable' } });
    });

    it('never calls the check for a plan that restores nothing, and registers a check once', async () => {
      const check = jest.fn(async () => ({ kind: 'ok' as const }));
      registerRestoreSourceCheck(check);
      registerRestoreSourceCheck(check);
      expect(() => registerRestoreSourceCheck(async () => ({ kind: 'ok' }))).toThrow();
      const alice = await makeUser(crowi);
      const bob = await makeUser(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);
      const who = principal(alice._id);
      const plan = await propose(who, replace(pageId, [binding('user', alice._id, 'manage')]));
      const reviewed = await review(who, plan);
      okOf(await approve(who, plan, approvalBody(plan, reviewed)));
      expect(check).not.toHaveBeenCalled();
    });
  });

  describe('commands the domain refuses at execution (AC-14)', () => {
    const everyone = async () => ((await roleModel.readEveryoneRole(crowi)) as { _id: Types.ObjectId })._id;

    /** Approve a Role or membership plan and expect the domain to refuse it with `code`, applying and auditing nothing. */
    async function expectRejected(command: AccessChangeCommand, code: string, between?: () => Promise<void>) {
      const admin = await adminUser();
      const who = principal(admin._id, { admin: true });
      const plan = await propose(who, command);
      const reviewed = await review(who, plan);
      await between?.();
      const auditsBefore = await collectionOf('authorizationauditevents' as never).countDocuments({});
      const answer = okOf(await approve(who, plan, approvalBody(plan, reviewed)));
      expect(answer).toMatchObject({ state: 'failed', execution: { outcome: 'failed', failureCode: 'command-rejected', operationFailureCode: code } });
      expect(await collectionOf('authorizationauditevents' as never).countDocuments({})).toBe(auditsBefore);
      return { admin, plan };
    }

    it('role-protected: a protected Role is not renamed, and keeps its attributes', async () => {
      const everyoneId = await everyone();
      const before = await collectionOf('roles').findOne({ _id: everyoneId });
      await expectRejected({ kind: 'role.update', roleId: hexOf(everyoneId), values: { displayName: 'Everybody' } }, 'role-protected');
      expect(await collectionOf('roles').findOne({ _id: everyoneId })).toMatchObject({ displayName: before?.displayName });
    });

    it('role-name-taken: a create whose name another Role took after the review is refused by the command', async () => {
      await expectRejected({ kind: 'role.create', values: { displayName: 'Plan Taken Name' } }, 'role-name-taken', async () => {
        await roleModel.createRole(crowi, { displayName: 'Plan Taken Name' });
      });
    });

    it('role-implicit: no one is added to a Role that already contains everyone', async () => {
      const user = await makeUser(crowi);
      await expectRejected({ kind: 'membership.add', roleId: hexOf(await everyone()), userId: hexOf(user._id) }, 'role-implicit');
    });

    it('role-in-use: a Role a page policy still names is not deleted', async () => {
      const roleId = await makeRole(crowi);
      const alice = await makeUser(crowi);
      await ownedPage([binding('user', alice._id, 'manage'), binding('role', roleId, 'read')]);
      await expectRejected({ kind: 'role.delete', roleId: hexOf(roleId) }, 'role-in-use');
      expect(await collectionOf('roles').findOne({ _id: roleId })).toMatchObject({ status: 'active' });
    });

    it.each([
      'membership.add',
      'membership.remove',
    ] as const)('role-owned: %s of a provider-managed Role approved despite its blocker is refused', async (kind) => {
      const user = await makeUser(crowi);
      const roleId = await makeRole(crowi);
      if (kind === 'membership.remove') await joinRole(crowi, roleId, user._id);
      await insertRoleMapping(roleId, 'fake');
      useAuthDrivers(crowi, { syncing: ['fake'] });
      await expectRejected({ kind, roleId: hexOf(roleId), userId: hexOf(user._id) }, 'role-owned');
    });

    it('is stale at the approval when a provider came to own the Role after the review, and changes no membership', async () => {
      const admin = await adminUser();
      const who = principal(admin._id, { admin: true });
      const user = await makeUser(crowi);
      const roleId = await makeRole(crowi);
      const plan = await propose(who, { kind: 'membership.add', roleId: hexOf(roleId), userId: hexOf(user._id) });
      const reviewed = await review(who, plan);
      await insertRoleMapping(roleId, 'fake');
      useAuthDrivers(crowi, { syncing: ['fake'] });

      expect(refusalOf(await approve(who, plan, approvalBody(plan, reviewed))).code).toBe('PLAN_STALE');
      expect((await reload(plan)).execution ?? null).toBeNull();
      expect((await readUserAuthorizationState(crowi, user._id)).roleIds).toEqual([]);
    });

    it('role-limit-exceeded: a user who holds the most Roles a user may is not added to another', async () => {
      const user = await makeUser(crowi);
      for (let i = 0; i < 64; i += 1) await joinRole(crowi, await makeRole(crowi), user._id);
      const target = await makeRole(crowi);
      await expectRejected({ kind: 'membership.add', roleId: hexOf(target), userId: hexOf(user._id) }, 'role-limit-exceeded');
    });
  });

  describe('admission refusals and the fixed identity (AC-14)', () => {
    it('fails a plan whose acceptance created no operation, keeping the refusal and never calling the domain again', async () => {
      const admin = await adminUser();
      const who = principal(admin._id, { admin: true });
      const roleId = await makeRole(crowi);
      const cases: Array<[Awaited<ReturnType<typeof adminOperations.startAdminOperation>>, string, string]> = [
        [{ kind: 'idempotency-conflict' }, 'command-rejected', 'idempotency-conflict'],
        [{ kind: 'invalid-request' }, 'command-rejected', 'invalid-request'],
        [{ kind: 'internal-error' }, 'recovery-closed', 'internal-error'],
      ];
      for (const [outcome, failureCode, operationFailureCode] of cases) {
        const plan = await propose(who, { kind: 'role.update', roleId: hexOf(roleId), values: { order: 3 } });
        const reviewed = await review(who, plan);
        const spy = jest.spyOn(adminOperations, 'startAdminOperation').mockResolvedValue(outcome);
        const failed = okOf(await approve(who, plan, approvalBody(plan, reviewed)));
        expect(failed).toMatchObject({ state: 'failed', execution: { outcome: 'failed', failureCode, operationFailureCode, retryAt: null } });
        expect(failed.capabilities.canResume).toBe(false);
        expect(spy).toHaveBeenCalledTimes(1);
        // A later approval and resume answer from the stored failure.
        expect(okOf(await approve(who, plan, approvalBody(plan, reviewed))).state).toBe('failed');
        expect(okOf(await resumeAccessChangeExecution(crowi, who, await reload(plan), dispatcher())).state).toBe('failed');
        expect(spy).toHaveBeenCalledTimes(1);
        expect(await operations().countDocuments({})).toBe(0);
        spy.mockRestore();
      }
    });

    it("does not take an operation of the same identity that belongs to no execution of the plan for the plan's own", async () => {
      const admin = await adminUser();
      const who = principal(admin._id, { admin: true });
      const roleId = await makeRole(crowi);
      const plan = await propose(who, { kind: 'role.update', roleId: hexOf(roleId), values: { order: 3 } });
      const reviewed = await review(who, plan);
      jest
        .spyOn(adminOperations, 'startAdminOperation')
        .mockResolvedValueOnce({ kind: 'busy', operationId: hexOf(newId()), retryAt: new Date().toISOString() });
      okOf(await approve(who, plan, approvalBody(plan, reviewed)));
      jest.restoreAllMocks();

      // An applied operation under the fixed identity with no plan context: not this plan's operation.
      await operations().insertOne({
        kind: 'role-write',
        state: 'succeeded',
        actorKey: hexOf(admin._id),
        command: 'admin.roles.update',
        idempotencyKey: `accessplan_${hexOf(plan._id)}`,
        requestFingerprint: 'f'.repeat(64),
        intent: { roleWrite: { action: 'update', roleId: hexOf(roleId), values: {} } },
        progress: null,
        result: { kind: 'applied', operationId: hexOf(newId()) },
        lease: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        finishedAt: new Date(),
      });
      const status = okOf(await approve(who, plan, approvalBody(plan, reviewed)));
      expect(status).toMatchObject({ state: 'executing', execution: { outcome: 'pending' } });
      expect(status.capabilities.canResume).toBe(true);
      expect((await reload(plan)).execution?.operationId).toBeUndefined();

      const resumed = okOf(await resumeAccessChangeExecution(crowi, who, await reload(plan), dispatcher()));
      expect(resumed).toMatchObject({ state: 'failed', execution: { failureCode: 'command-rejected', operationFailureCode: 'idempotency-conflict' } });
    });
  });
});
