import type {
  AccessChangeAcknowledgement,
  AccessChangeApprovalRequest,
  AccessChangePlan,
  AccessChangeRejection,
  AccessChangeReview,
} from '@crowi/api-contract';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import {
  type AccessChangeAdmissionFailure,
  type AccessChangePlanDocument,
  claimAccessChangeExecution,
  expireAccessChangePlan,
  readAccessChangePlan,
  rejectAccessChangePlan,
  settleAccessChangePlan,
  staleAccessChangePlan,
  storeAccessChangeReview,
} from 'src/models/access-change-plan';
import type { AuthorizationAuditProposal } from 'src/models/authorization-audit-proposal';
import { canonicalJson, sha256Hex } from 'src/models/authorization-model-support';
import { readPrimaryServerTime } from 'src/models/authorization-operation';
import { canonicalizeBindings, objectIdHex } from 'src/models/page-access-canonical';
import { readPolicyByScope } from 'src/models/page-access-policy';
import { readPointerOperationGate } from 'src/models/pointer-operation-gate';
import { hmacHex, peopleKeyOf } from './access-change-digest';
import { readExecutionOperation, readPlanCommand, readPlanIntent, reevaluateAccessChange, settlePlanFromOperation } from './access-change-execution';
import type { AccessChangeEvaluation, AccessChangeEvidence } from './access-change-impact';
import { comparisonKey, isPageIntent, ownedBindings } from './access-change-impact';
import { touchProposalNotification } from './access-change-notification';
import type { AccessChangePrincipal } from './access-change-plans';
import {
  AccessChangeRefusal,
  asRecord,
  authorizeAccessChangeView,
  hex,
  projectAccessChangePlan,
  projectEvaluation,
  type AccessChangeRefusal as Refusal,
  viewOfEvaluation,
  witnessRuleOf,
} from './access-change-plans';
import {
  type AdminAction,
  type AdminOperationKind,
  type AdminOperationOutcome,
  adminRequestFingerprint,
  buildPlanAdminRequest,
  startAdminOperation,
} from './admin-operations';
import {
  decidingBindingsOfIntent,
  PAGE_POLICY_DELETE,
  PAGE_POLICY_PUT,
  type PageAccessPolicyAction,
  type PageAccessPolicyCommandOutcome,
  writePageAccessPolicyCommand,
} from './anchor-ops';
import type { AuthorizationOperationDispatcher } from './authorization-operations';
import { composeWithDefault } from './default-overlay';
import { linkClaimConfirmationDigestOf, linkClaimRetirementTargetOf, requireLinkClaimRetirementConfirmation } from './link-claim-retirement-confirmation';
import { findOverlappingPendingTopology, pointerTargetDigest, resumeExpiredHierarchyHolder } from './pointer-operation';

/**
 * The Web side of a permission-change plan: re-evaluate it for an approver (review), fix one execution by a single
 * compare-and-set and hand the stored command to the existing domain command (approve / resume), or reject it. Like the
 * plan service, an expected refusal is returned as an `AccessChangeRefusal`, never thrown. Callers have already shown
 * that the plan is visible to the principal.
 */

const REVIEW_TTL_MS = 2 * 60 * 1000;
const SYSTEM_SOURCE = 'system';

const refuse = (code: ConstructorParameters<typeof AccessChangeRefusal>[0], details?: Record<string, unknown>): Refusal =>
  new AccessChangeRefusal(code, details);

// ---------------------------------------------------------------------------------------------
// Required acknowledgements
// ---------------------------------------------------------------------------------------------

/**
 * The facts an approval must confirm, derived from the re-evaluation. A non-admin approver sees the membership-blind
 * direction; an admin the exact one. Enabling or raising a link share always expands, whoever approves.
 */
export function deriveRequiredAcknowledgements(input: {
  evaluation: AccessChangeEvaluation;
  approverIsAdmin: boolean;
  approverIsProposer: boolean;
  approverLosesManage: boolean | null;
}): AccessChangeAcknowledgement[] {
  const { evaluation } = input;
  const required: AccessChangeAcknowledgement[] = [];
  const link = evaluation.diff.kind === 'page-policy' ? evaluation.diff.linkShare.change : 'unchanged';
  const expands = input.approverIsAdmin ? evaluation.risk.expands : evaluation.nonAdminDirection.expands;
  const contracts = input.approverIsAdmin ? evaluation.risk.contracts : evaluation.nonAdminDirection.contracts;
  if (expands || link === 'enabled' || link === 'raised') required.push('scope-expands');
  if (contracts) required.push('scope-contracts');
  if (input.approverLosesManage === true) required.push('approver-loses-manage');
  if (evaluation.risk.proposerLosesManage === true && (input.approverIsProposer || input.approverIsAdmin)) required.push('proposer-loses-manage');
  if (evaluation.risk.changesInheritance) required.push('inheritance-changes');
  return required;
}

/** HMAC over everything an approver confirmed by reviewing: no count that the approver may not see goes in. */
function reviewDigestOf(input: {
  plan: AccessChangePlanDocument;
  reviewId: string;
  approverId: string;
  evaluation: AccessChangeEvaluation;
  approverLosesManage: boolean | null;
  proposerVisible: boolean;
  acknowledgements: readonly string[];
}): string {
  const witnessRule = (input.plan.expected.witnessRule as 'any' | 'exact-user' | undefined) ?? 'exact-user';
  return hmacHex(
    canonicalJson({
      version: 1,
      digest: input.plan.digest,
      reviewId: input.reviewId,
      approverId: input.approverId,
      selfLoss: {
        approver: input.approverLosesManage,
        proposer: input.proposerVisible ? input.evaluation.risk.proposerLosesManage : null,
      },
      acknowledgements: [...input.acknowledgements].sort(),
      comparison: comparisonKey(input.evaluation, witnessRule),
    }),
  );
}

/** HMAC of what `principal` is shown of an evaluation; an approval whose re-evaluation differs from its review is refused. */
const comparisonOf = (evaluation: AccessChangeEvaluation, principal: AccessChangePrincipal): string =>
  hmacHex(comparisonKey(evaluation, witnessRuleOf(principal)));

const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && new Set(a).size === a.length && b.every((x) => a.includes(x));

// ---------------------------------------------------------------------------------------------
// Shared
// ---------------------------------------------------------------------------------------------

/** What a row that is not `proposed` answers a review, an approval or a rejection with. */
async function refusalForState(crowi: Crowi, doc: AccessChangePlanDocument, now: Date): Promise<Refusal | null> {
  const details = { planId: hex(doc._id) };
  if (doc.state === 'proposed' && now.getTime() >= doc.expiresAt.getTime()) {
    await expireAccessChangePlan(crowi, { planId: doc._id, now });
    return refuse('PLAN_EXPIRED', details);
  }
  switch (doc.state) {
    case 'proposed':
      return null;
    case 'expired':
      return refuse('PLAN_EXPIRED', details);
    case 'rejected':
      return refuse('PLAN_REJECTED', details);
    default:
      return refuse('PLAN_STALE', details);
  }
}

/** The refusal for a re-evaluation that did not come out `ok`; a stale verdict is written to the plan first. */
async function refusalForReevaluation(
  crowi: Crowi,
  plan: AccessChangePlanDocument,
  result: Exclude<Awaited<ReturnType<typeof reevaluateAccessChange>>, { kind: 'ok' }>,
  now: Date,
): Promise<Refusal> {
  switch (result.kind) {
    case 'busy':
      return refuse('IMPACT_BUSY');
    case 'incomplete':
      return refuse('IMPACT_INCOMPLETE', { blockers: [{ code: 'IMPACT_INCOMPLETE', limit: result.limit }] });
    case 'unavailable':
      return refuse('AUTHORIZATION_UNAVAILABLE');
    case 'lost': {
      if (result.party === 'proposer') return refuse('PLAN_STALE', { planId: hex(plan._id) });
      const command = readPlanCommand(plan);
      return refuse(command.kind === 'page-policy.replace' || command.kind === 'page-policy.inherit' ? 'PAGE_NOT_GRANTED' : 'ADMIN_REQUIRED');
    }
    case 'stale':
      if (await staleAccessChangePlan(crowi, { planId: plan._id, digest: plan.digest, reason: result.reason, now })) touchProposalNotification(crowi, plan);
      if (result.reason === 'no-actionable-manager') return refuse('NO_ACTIONABLE_MANAGER', { blockers: result.blockers ?? [] });
      return refuse('PLAN_STALE', { planId: hex(plan._id) });
  }
}

// ---------------------------------------------------------------------------------------------
// Review
// ---------------------------------------------------------------------------------------------

/** Re-evaluate the plan for the caller and store the result as the plan's latest review. */
export async function reviewAccessChange(
  crowi: Crowi,
  principal: AccessChangePrincipal,
  plan: AccessChangePlanDocument,
): Promise<AccessChangeReview | Refusal> {
  if (principal.credential.kind !== 'web') return refuse('WEB_APPROVAL_REQUIRED');
  const now = await readPrimaryServerTime(crowi);
  const stateRefusal = await refusalForState(crowi, plan, now);
  if (stateRefusal) return stateRefusal;

  const result = await reevaluateAccessChange(crowi, plan, principal.userId, { restoreCheck: true });
  if (result.kind !== 'ok') return refusalForReevaluation(crowi, plan, result, now);
  const { evaluation, approverLosesManage } = result;

  const acknowledgements = deriveRequiredAcknowledgements({
    evaluation,
    approverIsAdmin: principal.admin,
    approverIsProposer: plan.proposerId.equals(principal.userId),
    approverLosesManage,
  });
  const reviewId = new Types.ObjectId();
  const validUntil = new Date(Math.min(now.getTime() + REVIEW_TTL_MS, plan.expiresAt.getTime()));
  const proposerVisible = principal.admin || plan.proposerId.equals(principal.userId);
  const reviewDigest = reviewDigestOf({
    plan,
    reviewId: hex(reviewId),
    approverId: hex(principal.userId),
    evaluation,
    approverLosesManage,
    proposerVisible,
    acknowledgements,
  });
  const risk = { ...evaluation.risk, approverLosesManage };
  const stored = await storeAccessChangeReview(crowi, {
    planId: plan._id,
    digest: plan.digest,
    now,
    review: {
      reviewId,
      approverId: principal.userId,
      digest: plan.digest,
      reviewDigest,
      // What the approver was shown: the comparison for their own reader class (not the proposer's), and, when they
      // saw numbers of people, those numbers alone for the check before execution.
      evidence: {
        requiredAcknowledgements: acknowledgements,
        comparison: comparisonOf(evaluation, principal),
        people: principal.admin ? peopleKeyOf(evaluation.impact.counts) : null,
      },
      impact: evaluation.impact as unknown as Record<string, unknown>,
      risk,
      evaluatedAt: new Date(evaluation.impact.evaluatedAt),
      validUntil,
    },
  });
  if (!stored) {
    const current = await readAccessChangePlan(crowi, plan._id);
    return (current && (await refusalForState(crowi, current, now))) || refuse('REVIEW_STALE', { planId: hex(plan._id) });
  }

  const command = readPlanCommand(plan);
  const details = await projectEvaluation(
    crowi,
    principal,
    viewOfEvaluation(command, { evaluation, evidence: result.evidence }, plan.proposerId),
    {
      impact: evaluation.impact,
      risk,
    },
    { withProposerName: true },
  );
  if (details instanceof AccessChangeRefusal) return details;
  const { command: _command, ...shown } = details;
  return {
    planId: hex(plan._id),
    digest: plan.digest,
    reviewId: hex(reviewId),
    reviewDigest,
    ...shown,
    requiredAcknowledgements: acknowledgements,
    validUntil: validUntil.toISOString(),
  };
}

// ---------------------------------------------------------------------------------------------
// Reject
// ---------------------------------------------------------------------------------------------

/** Reject a plan that no one approved. Allowed for the proposer and for anyone who may review it now. */
export async function rejectAccessChange(
  crowi: Crowi,
  principal: AccessChangePrincipal,
  plan: AccessChangePlanDocument,
  body: { digest: string },
): Promise<AccessChangeRejection | Refusal> {
  if (principal.credential.kind !== 'web') return refuse('WEB_APPROVAL_REQUIRED');
  const now = await readPrimaryServerTime(crowi);
  const stateRefusal = await refusalForState(crowi, plan, now);
  if (stateRefusal) return stateRefusal;
  const view = await authorizeAccessChangeView(crowi, principal, plan);
  if (!plan.proposerId.equals(principal.userId) && !(view.relation !== null && view.details)) return refuse('NOT_FOUND');
  if (body.digest !== plan.digest) return refuse('PLAN_STALE', { planId: hex(plan._id) });
  const rejected = await rejectAccessChangePlan(crowi, { planId: plan._id, digest: plan.digest, now, rejection: { actorId: principal.userId, at: now } });
  if (!rejected) {
    const current = await readAccessChangePlan(crowi, plan._id);
    return (current && (await refusalForState(crowi, current, now))) || refuse('PLAN_STALE', { planId: hex(plan._id) });
  }
  touchProposalNotification(crowi, plan);
  return { planId: hex(plan._id), state: 'rejected' };
}

// ---------------------------------------------------------------------------------------------
// Approve
// ---------------------------------------------------------------------------------------------

/** The plan as the caller sees it now, after settling it from a terminal operation if there is one. */
async function statusOf(crowi: Crowi, principal: AccessChangePrincipal, planId: Types.ObjectId): Promise<AccessChangePlan | Refusal> {
  const now = await readPrimaryServerTime(crowi);
  let doc = await readAccessChangePlan(crowi, planId);
  if (!doc) return refuse('NOT_FOUND');
  const operation = doc.execution ? await readExecutionOperation(crowi, doc) : null;
  if (operation && operation.state !== 'pending') {
    await settlePlanFromOperation(crowi, operation._id);
    doc = (await readAccessChangePlan(crowi, planId)) ?? doc;
  }
  return projectAccessChangePlan(crowi, principal, doc, { now, replay: false });
}

interface PageDomain {
  kind: 'page-transition' | 'policy-edit';
  command: string;
  intent: Record<string, unknown>;
}

const storedBinding = (b: { principalType: string; principalId: string; level: string }) => ({
  principalType: b.principalType,
  principalId: b.principalId,
  level: b.level,
});

/** The page policy intent an approved plan runs as: the same fields a raw request fixes, taken from what the plan captured. */
async function buildPageDomain(
  crowi: Crowi,
  plan: AccessChangePlanDocument,
  evidence: AccessChangeEvidence,
  approverId: Types.ObjectId,
  confirm: boolean,
  shared: Record<string, unknown>,
): Promise<PageDomain | Refusal> {
  const intent = readPlanIntent(plan);
  const target = evidence.target;
  if (!intent || !isPageIntent(intent) || !target) return refuse('PLAN_STALE', { planId: hex(plan._id) });
  const policyOf = (id: string | null) => evidence.policies.find((p) => p.policyId === id) ?? null;
  const governing = policyOf(target.governingPolicyId);
  if (!governing) return refuse('PLAN_STALE', { planId: hex(plan._id) });
  const pageHex = target.pageId;
  const confirmation = (digest: string) => (confirm ? { destructive: true, digest, reason: 'caller-loses-manage' } : { destructive: false });
  const ownerPolicy = target.homeOwnerId ? { ownerId: target.homeOwnerId } : {};
  const root = evidence.defaultPolicy;
  const expectedDefault = root ? { policyId: root.policyId, headRevision: root.headRevision } : null;
  /** A rewrite of the Page's own policy that re-points nothing. */
  const edit = (command: string, bindings: ReturnType<typeof storedBinding>[], policy: Record<string, unknown>, digest: string): PageDomain => ({
    kind: 'policy-edit',
    command,
    intent: {
      version: 1,
      mode: 'replace',
      policy: {
        policyId: governing.policyId,
        policyRevision: objectIdHex(new Types.ObjectId()),
        expectedHeadRevision: governing.headRevision,
        ...policy,
      },
      bindings,
      confirmation: confirmation(digest),
      anchor: { pageId: pageHex, actorId: objectIdHex(approverId), source: SYSTEM_SOURCE },
      audit: null,
      invalidation: { kind: 'policy', policyId: governing.policyId },
      ...shared,
    },
  });

  if (intent.kind === 'page-policy.replace') {
    const after = ownedBindings(intent.bindings, target.homeOwnerId);
    const bindings = after.map(storedBinding);
    if (target.mode === 'individualize') {
      if (!expectedDefault) return refuse('PLAN_STALE', { planId: hex(plan._id) });
      const built = edit(PAGE_POLICY_PUT, bindings, ownerPolicy, canonicalizeBindings(after).digest);
      return { ...built, intent: { ...built.intent, expectedDefault } };
    }
    if (target.mode === 'replace') {
      return {
        kind: 'policy-edit',
        command: PAGE_POLICY_PUT,
        intent: {
          version: 1,
          mode: 'replace',
          policy: {
            policyId: governing.policyId,
            policyRevision: objectIdHex(new Types.ObjectId()),
            expectedHeadRevision: governing.headRevision,
            ...ownerPolicy,
          },
          bindings,
          confirmation: confirmation(canonicalizeBindings(after).digest),
          anchor: { pageId: pageHex, actorId: objectIdHex(approverId), source: SYSTEM_SOURCE },
          audit: null,
          invalidation: { kind: 'policy', policyId: governing.policyId },
          ...shared,
        },
      };
    }
    // Install (or reinstall the policy the Page kept): the retained policy's head is what the publish compares.
    const retained = await readPolicyByScope(crowi, { kind: 'page', anchorPageId: new Types.ObjectId(pageHex) });
    if ((retained ? objectIdHex(retained._id) : null) !== target.retainedPolicyId) return refuse('PLAN_STALE', { planId: hex(plan._id) });
    const retainedExpected = asRecord(asRecord(plan.expected.target)?.retained);
    const expectedHeadRevision = retained
      ? target.retainedReferenced && typeof retainedExpected?.headRevision === 'string'
        ? retainedExpected.headRevision
        : retained.headRevision
      : null;
    const policyId = retained?._id ?? new Types.ObjectId();
    const policyRevision = objectIdHex(new Types.ObjectId());
    const mode = 'install';
    return {
      kind: 'page-transition',
      command: PAGE_POLICY_PUT,
      intent: {
        version: 1,
        mode,
        transition: {
          kind: 'pointer',
          targetDigest: pointerTargetDigest({ mode, anchorPageId: new Types.ObjectId(pageHex), anchorPath: target.path, targetPolicyId: policyId }),
          region: { kind: 'path-prefix', prefix: target.path },
        },
        pointer: {
          anchorPageId: pageHex,
          anchorPath: target.path,
          targetPolicyId: objectIdHex(policyId),
          targetHeadRevision: policyRevision,
          newPolicy: !retained,
          expected: {
            anchorPolicyId: null,
            anchorHeadRevision: null,
            inheritedPolicyId: governing.policyId,
            inheritedHeadRevision: governing.headRevision,
            ...(governing.followsDefault && expectedDefault
              ? { defaultPolicyId: expectedDefault.policyId, defaultHeadRevision: expectedDefault.headRevision }
              : {}),
          },
          removalDigest: null,
          actorId: objectIdHex(approverId),
          source: SYSTEM_SOURCE,
          historyAction: 'install',
          linkClaimRetirement: 'policy-changed',
        },
        policy: { policyId: objectIdHex(policyId), policyRevision, expectedHeadRevision, ...ownerPolicy },
        bindings,
        confirmation: confirmation(canonicalizeBindings(after).digest),
        audit: null,
        invalidation: { kind: 'policy', policyId: objectIdHex(policyId) },
        ...shared,
      },
    };
  }

  // Inherit: drop the Page's own policy and land on its nearest ancestor's.
  const parent = policyOf(target.parentPolicyId);
  if (!parent || parent.bindings === null) return refuse('PLAN_STALE', { planId: hex(plan._id) });
  if (target.mode === 'restore-default' && target.homeOwnerId) {
    const owner = target.homeOwnerId;
    if (parent.anchorPageId === null) {
      // The user page goes back to following the default: it stores its owner alone, confirmed on what that decides.
      const stored = [{ principalType: 'user', principalId: owner, level: 'manage' }];
      const built = edit(
        PAGE_POLICY_DELETE,
        stored,
        { ownerId: owner, followsDefault: true },
        canonicalizeBindings(composeWithDefault(parent.bindings, owner)).digest,
      );
      return { ...built, intent: { ...built.intent, expectedDefault: { policyId: parent.policyId, headRevision: parent.headRevision } } };
    }
    const copied = ownedBindings(parent.bindings, owner);
    return edit(PAGE_POLICY_DELETE, copied.map(storedBinding), { ownerId: owner, preserve: true }, canonicalizeBindings(copied).digest);
  }
  const removalDigest = canonicalizeBindings(parent.bindings).digest;
  const mode = 'remove';
  return {
    kind: 'page-transition',
    command: PAGE_POLICY_DELETE,
    intent: {
      version: 1,
      mode,
      transition: {
        kind: 'pointer',
        targetDigest: pointerTargetDigest({
          mode,
          anchorPageId: new Types.ObjectId(pageHex),
          anchorPath: target.path,
          targetPolicyId: new Types.ObjectId(parent.policyId),
        }),
        region: { kind: 'path-prefix', prefix: target.path },
      },
      pointer: {
        anchorPageId: pageHex,
        anchorPath: target.path,
        targetPolicyId: parent.policyId,
        targetHeadRevision: parent.headRevision,
        newPolicy: false,
        expected: {
          anchorPolicyId: governing.policyId,
          anchorHeadRevision: governing.headRevision,
          inheritedPolicyId: parent.policyId,
          inheritedHeadRevision: parent.headRevision,
          ...(parent.followsDefault && expectedDefault ? { defaultPolicyId: expectedDefault.policyId, defaultHeadRevision: expectedDefault.headRevision } : {}),
        },
        removalDigest,
        actorId: objectIdHex(approverId),
        source: SYSTEM_SOURCE,
        historyAction: 'remove',
        linkClaimRetirement: 'policy-changed',
      },
      confirmation: confirmation(removalDigest),
      audit: null,
      invalidation: { kind: 'policy', policyId: governing.policyId },
      ...shared,
    },
  };
}

/** Install and inherit wait for any other pointer topology over their region; an expired gate holder is given one chance to finish. */
async function checkTopology(crowi: Crowi, evidence: AccessChangeEvidence, dispatcher: AuthorizationOperationDispatcher): Promise<Refusal | null> {
  const target = evidence.target;
  if (!target || (target.mode !== 'install' && target.mode !== 'inherit')) return null;
  const busy = () => refuse('AUTHORIZATION_OPERATION_IN_PROGRESS', { retryAt: new Date(Date.now() + 2000).toISOString() });
  if ((await readPointerOperationGate(crowi)).operationId) {
    await resumeExpiredHierarchyHolder(crowi, dispatcher);
    if ((await readPointerOperationGate(crowi)).operationId) return busy();
  }
  return (await findOverlappingPendingTopology(crowi, target.path)) ? busy() : null;
}

interface ExecutionRecord {
  executionId: Types.ObjectId;
  approverId: Types.ObjectId;
  reviewId: Types.ObjectId;
  reviewDigest: string;
  domainCommand: string;
  domainKey: string;
  domainKind: string;
  domainAction: string;
  domainIntent: Record<string, unknown>;
  domainFingerprint: string;
  acceptedAt: Date;
  acknowledgements: string[];
  proposal: AuthorizationAuditProposal;
  [field: string]: unknown;
}

function proposalOf(plan: AccessChangePlanDocument, approverId: Types.ObjectId): AuthorizationAuditProposal {
  const credential = plan.credential;
  return {
    planId: hex(plan._id),
    digest: plan.digest,
    proposerId: hex(plan.proposerId),
    approverId: hex(approverId),
    credentialKind: credential.kind,
    ...(credential.clientId ? { clientId: credential.clientId } : {}),
    ...(credential.tokenId ? { tokenId: credential.tokenId } : {}),
  };
}

/** The execution an approval fixes: who runs which stored command, under which key, with which intent. */
async function buildExecution(
  crowi: Crowi,
  plan: AccessChangePlanDocument,
  result: { evaluation: AccessChangeEvaluation; evidence: AccessChangeEvidence },
  approverId: Types.ObjectId,
  review: { reviewId: Types.ObjectId; reviewDigest: string },
  acknowledgements: readonly string[],
  now: Date,
): Promise<ExecutionRecord | Refusal> {
  const executionId = new Types.ObjectId();
  const planContext = {
    planId: hex(plan._id),
    digest: plan.digest,
    executionId: hex(executionId),
    restoreOfOperationId: plan.restoreOfOperationId ?? null,
  };
  const proposal = proposalOf(plan, approverId);
  const command = readPlanCommand(plan);
  const domainKey = `accessplan_${hex(plan._id)}`;
  const confirm = acknowledgements.includes('approver-loses-manage');
  let domain: { kind: string; action: string; command: string; intent: Record<string, unknown>; fingerprint: string };

  if (command.kind === 'page-policy.replace' || command.kind === 'page-policy.inherit') {
    const built = await buildPageDomain(crowi, plan, result.evidence, approverId, confirm, { planContext, proposal });
    if (built instanceof AccessChangeRefusal) return built;
    domain = {
      kind: built.kind,
      action: command.kind === 'page-policy.replace' ? 'put' : 'delete',
      command: built.command,
      intent: built.intent,
      fingerprint: sha256Hex(canonicalJson({ command: built.command, planId: planContext.planId, executionId: planContext.executionId })),
    };
  } else {
    const expectedTarget = asRecord(plan.expected.target) ?? {};
    const targetRole = result.evidence.targetRole;
    const request = buildPlanAdminRequest({
      command,
      generatedRoleId: typeof plan.command.generatedRoleId === 'string' ? plan.command.generatedRoleId : null,
      expectedNormalizedName: targetRole?.normalizedName ?? null,
      expectedStateRevision: typeof expectedTarget.stateRevision === 'string' ? expectedTarget.stateRevision : null,
      expectedRoleIds: Array.isArray(expectedTarget.roleIds) ? (expectedTarget.roleIds as string[]) : [],
      expectedGeneration: result.evidence.targetUser?.user.generation ?? 0,
      approverId,
      at: now,
      planContext,
      proposal,
    });
    domain = {
      kind: request.kind,
      action: request.action,
      command: request.command,
      intent: request.intent,
      fingerprint: adminRequestFingerprint(request.command, request.request),
    };
  }

  return {
    executionId,
    approverId,
    reviewId: review.reviewId,
    reviewDigest: review.reviewDigest,
    domainCommand: domain.command,
    domainKey,
    domainKind: domain.kind,
    domainAction: domain.action,
    domainIntent: domain.intent,
    domainFingerprint: domain.fingerprint,
    acceptedAt: now,
    acknowledgements: [...acknowledgements],
    proposal,
  };
}

// ---------------------------------------------------------------------------------------------
// Handing the stored command to the domain
// ---------------------------------------------------------------------------------------------

const PAGE_REFUSALS = new Set(['idempotency-conflict', 'invalid-request']);

/** What an acceptance that created no operation says about the plan; `null` when an operation exists to speak for it. */
function admissionOfPage(outcome: PageAccessPolicyCommandOutcome): AccessChangeAdmissionFailure | null {
  if (outcome.outcome === 'failed' && outcome.code === 'policy-model-required')
    return { failureCode: 'command-rejected', operationFailureCode: 'policy-model-required' };
  if (PAGE_REFUSALS.has(outcome.outcome)) return { failureCode: 'command-rejected', operationFailureCode: outcome.outcome };
  if (outcome.outcome === 'internal-error') return { failureCode: 'recovery-closed', operationFailureCode: 'internal-error' };
  return null;
}

function admissionOfAdmin(outcome: AdminOperationOutcome): AccessChangeAdmissionFailure | null {
  switch (outcome.kind) {
    case 'idempotency-conflict':
      return { failureCode: 'command-rejected', operationFailureCode: 'idempotency-conflict' };
    case 'invalid-request':
      return { failureCode: 'command-rejected', operationFailureCode: 'invalid-request' };
    case 'internal-error':
      return { failureCode: 'recovery-closed', operationFailureCode: 'internal-error' };
    default:
      return null;
  }
}

/** The request shape `writePageAccessPolicyCommand` wants; a plan's stored intent is what actually runs, so only the kind matters. */
const pageActionOf = (kind: 'put' | 'delete'): PageAccessPolicyAction =>
  kind === 'put'
    ? { kind: 'put', bindings: [], expectedRevision: 'plan' }
    : { kind: 'delete', expectedRevision: 'plan', expectedInheritedSource: { policyId: 'plan', headRevision: 'plan' } };

/**
 * Accept the stored command (the stored intent, never a new one) and let the plan follow its operation. A refusal that
 * created no operation would answer the same way again, so it ends the plan instead of being retried.
 */
async function acceptExecution(
  crowi: Crowi,
  plan: AccessChangePlanDocument,
  dispatcher: AuthorizationOperationDispatcher,
  onAccepted?: (operationId: string) => void,
): Promise<void> {
  const execution = plan.execution as unknown as ExecutionRecord;
  const planCommand = readPlanCommand(plan);
  const isPage = planCommand.kind === 'page-policy.replace' || planCommand.kind === 'page-policy.inherit';
  let admission: AccessChangeAdmissionFailure | null;
  if (isPage && 'pageId' in planCommand) {
    const outcome = await writePageAccessPolicyCommand(crowi, {
      pageId: new Types.ObjectId(planCommand.pageId),
      actorId: execution.approverId,
      idempotencyKey: execution.domainKey,
      action: pageActionOf(execution.domainAction === 'delete' ? 'delete' : 'put'),
      dispatcher,
      // The operation is attached to the plan before it runs, so the screen can read its progress while it does.
      onAccepted: async (operationId) => {
        try {
          await settlePlanFromOperation(crowi, new Types.ObjectId(operationId));
        } finally {
          onAccepted?.(operationId);
        }
      },
      planContext: {
        kind: execution.domainKind === 'policy-edit' ? 'policy-edit' : 'page-transition',
        intent: execution.domainIntent,
        fingerprint: execution.domainFingerprint,
      },
    });
    admission = admissionOfPage(outcome);
  } else {
    const outcome = await startAdminOperation(
      crowi,
      { dispatcher, actorId: execution.approverId, idempotencyKey: execution.domainKey },
      {
        kind: execution.domainKind as AdminOperationKind,
        action: execution.domainAction as AdminAction,
        command: execution.domainCommand,
        request: { planId: hex(plan._id), executionId: hex(execution.executionId) },
        intent: execution.domainIntent,
      },
    );
    admission = admissionOfAdmin(outcome);
  }
  const fresh = (await readAccessChangePlan(crowi, plan._id)) ?? plan;
  const operation = await readExecutionOperation(crowi, fresh);
  if (operation) {
    await settlePlanFromOperation(crowi, operation._id);
    return;
  }
  if (admission) {
    await settleAccessChangePlan(crowi, { planId: plan._id, executionId: execution.executionId, state: 'failed', admissionFailure: admission });
  }
}

/** Approve a reviewed plan: check it again now, fix one execution by compare-and-set, run it, report where it stands. */
export async function approveAccessChange(
  crowi: Crowi,
  principal: AccessChangePrincipal,
  plan: AccessChangePlanDocument,
  body: AccessChangeApprovalRequest,
  dispatcher: AuthorizationOperationDispatcher,
  onAccepted?: (operationId: string) => void,
): Promise<AccessChangePlan | Refusal> {
  if (principal.credential.kind !== 'web') return refuse('WEB_APPROVAL_REQUIRED');
  // (a) An execution that is already fixed answers for the plan, whoever asks.
  if (plan.execution) return statusOf(crowi, principal, plan._id);

  const now = await readPrimaryServerTime(crowi);
  const stateRefusal = await refusalForState(crowi, plan, now);
  if (stateRefusal) return stateRefusal;

  const review = plan.latestReview;
  if (
    body.digest !== plan.digest ||
    !review ||
    hex(review.reviewId) !== body.reviewId ||
    String(review.approverId) !== hex(principal.userId) ||
    review.digest !== plan.digest ||
    review.validUntil.getTime() <= now.getTime()
  ) {
    return refuse('REVIEW_STALE', { planId: hex(plan._id) });
  }

  // (b) Rights, evidence and impact as they are now; the evaluation slot is released when this returns.
  const result = await reevaluateAccessChange(crowi, plan, principal.userId, { restoreCheck: false });
  if (result.kind !== 'ok') return refusalForReevaluation(crowi, plan, result, now);
  const { evaluation, evidence } = result;
  if (!evaluation.hasChanges) return refuse('NO_CHANGES', { planId: hex(plan._id) });
  // The stored proposal tolerates changed counts, so what this approver saw is checked against their own review.
  if (asRecord(review.evidence)?.comparison !== comparisonOf(evaluation, principal)) return refuse('REVIEW_STALE', { planId: hex(plan._id) });

  // What the approver confirms is what the review they read required. Self-loss is not worked out again here: a path to
  // MANAGE that changed since is met by the command itself, which asks for the confirmation this approval did not give.
  const storedRequired = asRecord(review.evidence)?.requiredAcknowledgements;
  if (!Array.isArray(storedRequired) || !storedRequired.every((a): a is string => typeof a === 'string'))
    return refuse('REVIEW_STALE', { planId: hex(plan._id) });
  const required = storedRequired;
  if (!sameSet(body.acknowledgements, required)) {
    return refuse('VALIDATION_ERROR', { fieldErrors: { acknowledgements: ['mismatch'] }, formErrors: [] });
  }
  const topology = await checkTopology(crowi, evidence, dispatcher);
  if (topology) return topology;

  const execution = await buildExecution(crowi, plan, { evaluation, evidence }, principal.userId, review, required, now);
  if (execution instanceof AccessChangeRefusal) return execution;

  let acceptedAt = now;
  const planCommand = readPlanCommand(plan);
  if (planCommand.kind === 'page-policy.replace' || planCommand.kind === 'page-policy.inherit') {
    const target = linkClaimRetirementTargetOf({
      command: execution.domainCommand,
      intent: execution.domainIntent,
      decidingBindings: await decidingBindingsOfIntent(crowi, execution.domainIntent),
    });
    const warning = target
      ? await requireLinkClaimRetirementConfirmation(crowi, {
          target,
          actorId: principal.userId,
          digest: linkClaimConfirmationDigestOf({
            kind: 'plan-approval',
            actorId: hex(principal.userId),
            scope: [hex(plan._id), plan.digest, hex(review.reviewId), review.reviewDigest],
          }),
          confirmedDigest: body.linkClaimConfirmationDigest,
        })
      : null;
    // The count takes time, so both deadlines are judged again at the moment the approval would be accepted.
    acceptedAt = await readPrimaryServerTime(crowi);
    const expired = await refusalForState(crowi, plan, acceptedAt);
    if (expired) return expired;
    if (review.validUntil.getTime() <= acceptedAt.getTime()) return refuse('REVIEW_STALE', { planId: hex(plan._id) });
    if (warning) return refuse('DESTRUCTIVE_CONFIRMATION_REQUIRED', warning);
    execution.acceptedAt = acceptedAt;
  }

  // (c) One compare-and-set fixes the actor, the command and the key.
  const claimed = await claimAccessChangeExecution(crowi, {
    planId: plan._id,
    digest: plan.digest,
    reviewId: review.reviewId,
    approverId: principal.userId,
    reviewDigest: review.reviewDigest,
    now: acceptedAt,
    execution,
  });
  if (!claimed) {
    const current = await readAccessChangePlan(crowi, plan._id);
    if (!current) return refuse('NOT_FOUND');
    if (current.execution) return statusOf(crowi, principal, plan._id);
    return (await refusalForState(crowi, current, await readPrimaryServerTime(crowi))) ?? refuse('REVIEW_STALE', { planId: hex(plan._id) });
  }

  touchProposalNotification(crowi, plan);

  // (d)-(g)
  const fixed = await readAccessChangePlan(crowi, plan._id);
  if (fixed?.execution) await acceptExecution(crowi, fixed, dispatcher, onAccepted);
  return statusOf(crowi, principal, plan._id);
}

// ---------------------------------------------------------------------------------------------
// Resume
// ---------------------------------------------------------------------------------------------

/** Continue an approved plan's execution. Only the approver of the stored execution may, and nothing is checked again beyond that. */
export async function resumeAccessChangeExecution(
  crowi: Crowi,
  principal: AccessChangePrincipal,
  plan: AccessChangePlanDocument,
  dispatcher: AuthorizationOperationDispatcher,
  onAccepted?: (operationId: string) => void,
): Promise<AccessChangePlan | Refusal> {
  if (principal.credential.kind !== 'web') return refuse('WEB_APPROVAL_REQUIRED');
  const execution = plan.execution as unknown as ExecutionRecord | null;
  if (!execution) {
    const stateRefusal = await refusalForState(crowi, plan, await readPrimaryServerTime(crowi));
    return stateRefusal ?? refuse('APPROVAL_REQUIRED', { planId: hex(plan._id) });
  }
  if (String(execution.approverId) !== hex(principal.userId)) return refuse('NOT_FOUND');
  // A plan the admission already ended, or whose operation already finished, answers from what is stored.
  if (plan.state !== 'executing' || plan.execution?.admissionFailure) return statusOf(crowi, principal, plan._id);
  const operation = await readExecutionOperation(crowi, plan);
  if (operation && operation.state !== 'pending') return statusOf(crowi, principal, plan._id);
  await acceptExecution(crowi, plan, dispatcher, onAccepted);
  return statusOf(crowi, principal, plan._id);
}
