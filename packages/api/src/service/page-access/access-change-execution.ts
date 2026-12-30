import {
  type AccessChangeCapabilities,
  type AccessChangeCommand,
  AccessChangeCommandSchema,
  type AccessChangeExecution,
  type Scope,
  scopeSatisfies,
} from '@crowi/api-contract';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import {
  type AccessChangePlanDocument,
  type AccessChangeStaleReason,
  attachAccessChangeOperation,
  readAccessChangePlan,
  settleAccessChangePlan,
} from 'src/models/access-change-plan';
import { guarded } from 'src/models/authorization-model-support';
import {
  type AuthorizationOperationDocument,
  readAuthorizationOperationByIdentity,
  readAuthorizationOperationPrimary,
  readPrimaryServerTime,
  readRepairCorrelation,
} from 'src/models/authorization-operation';
import { objectIdHex } from 'src/models/page-access-canonical';
import { readUserAuthorizationState } from 'src/models/user-authorization-state';
import { isCurrentApiCredentialVersion } from 'src/util/jwt';
import { snapshotOfEvidence } from '../page-authorization';
import { readActiveUserPrimary } from '../page-authorization-evaluator';
import { authorizePageMutation } from '../page-authorization-write';
import {
  type AccessChangeEvaluation,
  type AccessChangeEvidence,
  type AccessChangeIntent,
  authorizeStructuralFromEvidence,
  bindingActorOf,
  compareAccessChangeEvidence,
  computeAccessChangeEvaluation,
  evaluateAccessChangeImpact,
  evaluateAccessChangeImpactInSlot,
  IMPACT_DEADLINE_MS,
  IMPACT_EVIDENCE_BYTES,
  IMPACT_QUERY_MAX_TIME_MS,
  type ImpactLimit,
  isPageIntent,
  prepareAccessChangeIntent,
  type WitnessRule,
  withImpactEvaluationSlot,
} from './access-change-impact';
import { type CaptureBudget, captureUserState, newCaptureBudget } from './access-change-capture';
import { peopleKeyOf } from './access-change-digest';
import type { DurableIntentEvidenceInspector } from './authorization-operation-types';
import {
  advanceOperationProgress,
  type AuthorizationOperationResumer,
  type FreshStartPermit,
  failAuthorizationOperationAfterConflict,
  failAuthorizationOperationBeforeStart,
  type OperationHandle,
  type PlanContext,
  type PlanValidationLatch,
  readOperationProgress,
  readPlanContext,
  renewOperation,
} from './authorization-operations';
import { evaluateBindingLevel } from './effective-binding-level';
import { loadLivePageEvidence } from './inherited-from';

/**
 * Everything the post-acceptance side of a permission-change plan needs that must not depend on a domain command:
 * the validation a plan operation passes once, before its command takes anything; how an operation and its plan row
 * are read back together; and the registration point of the restore-source check. The domain commands call
 * `runPlanValidationGate`; nothing here imports them.
 */

// ---------------------------------------------------------------------------------------------
// The plan behind an operation
// ---------------------------------------------------------------------------------------------

const hex = (id: Types.ObjectId): string => objectIdHex(id);
const asRecord = (value: unknown): Record<string, unknown> | null => (value && typeof value === 'object' ? (value as Record<string, unknown>) : null);

/** The wire command a stored plan carries (its generated Role id aside), as the contract parses it. */
export const readPlanCommand = (plan: Pick<AccessChangePlanDocument, 'command'>): AccessChangeCommand => {
  const { generatedRoleId: _generated, ...wire } = plan.command;
  return AccessChangeCommandSchema.parse(wire);
};

/** The normalized intent a stored plan was evaluated for. */
export function readPlanIntent(plan: Pick<AccessChangePlanDocument, 'command'>): AccessChangeIntent | null {
  const generated = typeof plan.command.generatedRoleId === 'string' ? plan.command.generatedRoleId : undefined;
  const prepared = prepareAccessChangeIntent(readPlanCommand(plan), generated);
  return prepared.kind === 'ok' ? prepared.intent : null;
}

declare const contextBrand: unique symbol;

/** A plan row and the operation context proven to belong together. Only this module can build one. */
export interface AccessChangeExecutionContext {
  readonly [contextBrand]: true;
  readonly plan: AccessChangePlanDocument;
  readonly planContext: PlanContext;
  readonly approverId: Types.ObjectId;
  readonly command: AccessChangeCommand;
  readonly intent: AccessChangeIntent;
  readonly acceptedAt: Date;
}

/**
 * The plan an operation executes, when the operation is exactly the one its plan's execution fixed: same plan,
 * execution id, digest, actor, command and key, and the plan is still executing.
 */
export async function readAccessChangeExecutionContext(
  crowi: Crowi,
  operation: Pick<AuthorizationOperationDocument, 'intent' | 'actorKey' | 'command' | 'idempotencyKey'>,
): Promise<AccessChangeExecutionContext | null> {
  const planContext = readPlanContext(operation.intent);
  if (!planContext) return null;
  const plan = await readAccessChangePlan(crowi, new Types.ObjectId(planContext.planId));
  const execution = plan?.execution;
  if (!plan || !execution || plan.state !== 'executing') return null;
  const e = execution as Record<string, unknown>;
  const approverId = e.approverId instanceof Types.ObjectId ? e.approverId : typeof e.approverId === 'string' ? new Types.ObjectId(e.approverId) : null;
  if (!approverId) return null;
  if (hex(execution.executionId) !== planContext.executionId || plan.digest !== planContext.digest) return null;
  if (hex(approverId) !== operation.actorKey || e.domainCommand !== operation.command || e.domainKey !== operation.idempotencyKey) return null;
  if ((plan.restoreOfOperationId ?? null) !== planContext.restoreOfOperationId) return null;
  const intent = readPlanIntent(plan);
  const acceptedAt = e.acceptedAt instanceof Date ? e.acceptedAt : null;
  if (!intent || !acceptedAt) return null;
  return { plan, planContext, approverId, command: readPlanCommand(plan), intent, acceptedAt } as AccessChangeExecutionContext;
}

// ---------------------------------------------------------------------------------------------
// Restore source check
// ---------------------------------------------------------------------------------------------

export type RestoreSourceCheck = (
  crowi: Crowi,
  restoreOfOperationId: string,
  budget: CaptureBudget,
) => Promise<{ kind: 'ok' } | { kind: 'conflict' } | { kind: 'incomplete' }>;

let registeredRestoreCheck: RestoreSourceCheck | null = null;

/** The restore leaf registers its check once; the same function again is a no-op, a different one is a programming error. */
export function registerRestoreSourceCheck(check: RestoreSourceCheck): void {
  if (registeredRestoreCheck === check) return;
  if (registeredRestoreCheck) throw new Error('a restore source check is already registered');
  registeredRestoreCheck = check;
}

export function resetRestoreSourceCheckForTests(): void {
  if (process.env.NODE_ENV !== 'test' && process.env.JEST_WORKER_ID === undefined) throw new Error('resetRestoreSourceCheckForTests is for tests only');
  registeredRestoreCheck = null;
}

const RESTORE_CHECK_DEADLINE_MS = 10_000;
const RESTORE_CHECK_MAX_TIME_MS = 2_000;
/** A receipt's 4,000 pages plus the 256 bindings a policy may name. */
const RESTORE_CHECK_ROWS = 4_256;

/** A fresh budget for one restore-source check; the three call sites build one each and never share it with an evaluation. */
export const newRestoreCheckBudget = (): CaptureBudget =>
  newCaptureBudget({
    deadline: Date.now() + RESTORE_CHECK_DEADLINE_MS,
    maxTimeMS: Math.min(RESTORE_CHECK_MAX_TIME_MS, RESTORE_CHECK_DEADLINE_MS),
    remainingBytes: IMPACT_EVIDENCE_BYTES,
    remainingRows: RESTORE_CHECK_ROWS,
  });

/** An ordinary plan has nothing to check; a restore plan with no registered check cannot be judged and so is incomplete. */
export async function checkRestoreSource(
  crowi: Crowi,
  plan: Pick<AccessChangePlanDocument, 'restoreOfOperationId'>,
  budget: CaptureBudget,
): Promise<{ kind: 'ok' } | { kind: 'conflict' } | { kind: 'incomplete' }> {
  if (plan.restoreOfOperationId === null || plan.restoreOfOperationId === undefined) return { kind: 'ok' };
  if (!registeredRestoreCheck) return { kind: 'incomplete' };
  return registeredRestoreCheck(crowi, plan.restoreOfOperationId, budget);
}

// ---------------------------------------------------------------------------------------------
// Who may act
// ---------------------------------------------------------------------------------------------

async function isActiveAdminPrimary(crowi: Crowi, userId: Types.ObjectId): Promise<boolean> {
  return guarded('user', async () => {
    const User = crowi.model('User');
    const row = await User.findOne({ _id: userId, status: User.STATUS_ACTIVE, admin: true }).select('_id').read('primary').lean().exec();
    return row != null;
  });
}

const PAGE_SCOPES: readonly Scope[] = ['page-access:propose', 'pages:read'];
const ROLE_SCOPES: readonly Scope[] = ['roles:propose', 'roles:read'];

/** Whether a stored personal access token is still live and still holds the scopes the plan's command needs. */
async function isPatStillValid(crowi: Crowi, tokenId: string, kind: AccessChangeCommand['kind']): Promise<boolean> {
  if (!Types.ObjectId.isValid(tokenId)) return false;
  const row = await guarded('personal-access-token', async () =>
    crowi
      .model('PersonalAccessToken')
      .findOne({ _id: new Types.ObjectId(tokenId), revokedAt: null })
      .select('scopes expiresAt apiCredentialVersion userId')
      .read('primary')
      .lean<{ scopes?: string[]; expiresAt?: Date | null; apiCredentialVersion?: number; userId: Types.ObjectId } | null>()
      .exec(),
  );
  if (!row) return false;
  if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) return false;
  const owner = await guarded('user', async () =>
    crowi.model('User').findById(row.userId).select('apiCredentialVersion').read('primary').lean<{ apiCredentialVersion?: number } | null>().exec(),
  );
  if (!owner || !isCurrentApiCredentialVersion(row.apiCredentialVersion, owner)) return false;
  const held = new Set((row.scopes ?? []) as Scope[]);
  const required = kind === 'page-policy.replace' || kind === 'page-policy.inherit' ? PAGE_SCOPES : ROLE_SCOPES;
  return required.every((scope) => scopeSatisfies(scope, held));
}

type PartyVerdict = 'ok' | 'lost' | 'gone';

/** A user's current right to manage the plan's target: READ then MANAGE on a page, an active admin for a Role. */
async function checkParty(crowi: Crowi, command: AccessChangeCommand, userId: Types.ObjectId): Promise<PartyVerdict> {
  if (command.kind === 'page-policy.replace' || command.kind === 'page-policy.inherit') {
    if (!(await readActiveUserPrimary(crowi, userId))) return 'lost';
    const page = await loadLivePageEvidence(crowi, new Types.ObjectId(command.pageId));
    if (!page) return 'gone';
    const snapshot = snapshotOfEvidence(page);
    if ((await authorizePageMutation(crowi, snapshot, userId, 'read')) !== 'allow') return 'lost';
    return (await authorizePageMutation(crowi, snapshot, userId, 'manage')) === 'allow' ? 'ok' : 'lost';
  }
  return (await isActiveAdminPrimary(crowi, userId)) ? 'ok' : 'lost';
}

// ---------------------------------------------------------------------------------------------
// Re-evaluation
// ---------------------------------------------------------------------------------------------

export type Reevaluation =
  | { kind: 'ok'; evaluation: AccessChangeEvaluation; evidence: AccessChangeEvidence; approverLosesManage: boolean | null }
  | { kind: 'stale'; reason: AccessChangeStaleReason; blockers?: AccessChangeEvaluation['guard']['violations'] }
  | { kind: 'lost'; party: 'proposer' | 'approver' }
  | { kind: 'incomplete'; limit: ImpactLimit }
  | { kind: 'busy' }
  | { kind: 'unavailable' };

/**
 * The stored proposal evaluated again now, for `approverId`: both parties' current rights, the restore source when the
 * plan restores something, the impact evaluation, its comparison with the stored proposal (`witnessRule` of the stored
 * plan), and the approver's own structural MANAGE and self-loss from the same evidence. A restore check runs inside
 * the one evaluation slot, before the evaluation, with a budget of its own.
 */
export async function reevaluateAccessChange(
  crowi: Crowi,
  plan: AccessChangePlanDocument,
  approverId: Types.ObjectId,
  options: { restoreCheck: boolean },
): Promise<Reevaluation> {
  const command = readPlanCommand(plan);
  const intent = readPlanIntent(plan);
  const stored = asRecord(plan.before)?.evidence as AccessChangeEvidence | undefined;
  if (!intent || !stored) return { kind: 'stale', reason: 'evidence-changed' };
  const storedEvaluation = computeAccessChangeEvaluation(stored, intent, plan.createdAt);
  if (!storedEvaluation) return { kind: 'stale', reason: 'evidence-changed' };

  const proposer = await checkParty(crowi, command, plan.proposerId);
  if (proposer === 'gone') return { kind: 'stale', reason: 'evidence-changed' };
  if (proposer === 'lost') return { kind: 'lost', party: 'proposer' };
  if (plan.credential.kind === 'pat' && plan.credential.tokenId && !(await isPatStillValid(crowi, plan.credential.tokenId, command.kind)))
    return { kind: 'lost', party: 'proposer' };
  const approver = await checkParty(crowi, command, approverId);
  if (approver === 'gone') return { kind: 'stale', reason: 'evidence-changed' };
  if (approver === 'lost') return { kind: 'lost', party: 'approver' };

  const witnessRule = (plan.expected.witnessRule as WitnessRule | undefined) ?? 'exact-user';
  const evaluateInput = { intent, proposerId: plan.proposerId, witnessRule, now: await readPrimaryServerTime(crowi) };

  const run = async (evaluate: () => ReturnType<typeof evaluateAccessChangeImpactInSlot>) => evaluate();
  let outcome: Awaited<ReturnType<typeof evaluateAccessChangeImpactInSlot>> | { kind: 'busy' } | { kind: 'restore-conflict' } | { kind: 'restore-incomplete' };
  if (options.restoreCheck) {
    outcome = await withImpactEvaluationSlot(async () => {
      const restore = await checkRestoreSource(crowi, plan, newRestoreCheckBudget());
      if (restore.kind === 'conflict') return { kind: 'restore-conflict' as const };
      if (restore.kind === 'incomplete') return { kind: 'restore-incomplete' as const };
      return run(() => evaluateAccessChangeImpactInSlot(crowi, evaluateInput));
    });
  } else {
    outcome = await evaluateAccessChangeImpact(crowi, evaluateInput);
  }
  switch (outcome.kind) {
    case 'busy':
      return { kind: 'busy' };
    case 'restore-conflict':
      return { kind: 'stale', reason: 'restore-source-conflict' };
    case 'restore-incomplete':
      return { kind: 'incomplete', limit: 'unstable' };
    case 'region-incomplete':
      return { kind: 'incomplete', limit: outcome.limit };
    case 'not-found':
    case 'target-unavailable':
    case 'invalid-bindings':
      return { kind: 'stale', reason: 'evidence-changed' };
    case 'forbidden':
      return { kind: 'lost', party: 'proposer' };
    case 'unavailable':
      return { kind: 'unavailable' };
    case 'evaluated':
      break;
  }
  const { evaluation, evidence } = outcome;
  if (!evaluation.impact.complete || evidence.limit !== null) return { kind: 'incomplete', limit: evidence.limit ?? 'unstable' };

  const comparison = compareAccessChangeEvidence({ witnessRule, evaluation: storedEvaluation }, evaluation);
  if (comparison === 'manager-guard') return { kind: 'stale', reason: 'no-actionable-manager', blockers: evaluation.guard.violations };
  if (comparison === 'different') return { kind: 'stale', reason: 'evidence-changed' };

  const approverState = await captureUserState(crowi, {
    userId: approverId,
    budget: newCaptureBudget({
      deadline: Date.now() + IMPACT_DEADLINE_MS,
      maxTimeMS: IMPACT_QUERY_MAX_TIME_MS,
      remainingBytes: IMPACT_EVIDENCE_BYTES,
    }),
  });
  if (typeof approverState === 'string') return { kind: 'incomplete', limit: approverState };
  const approverEvidence = {
    userId: hex(approverState.userId),
    generation: approverState.generation,
    roleIds: approverState.roleIds,
    claimPageIds: approverState.claimPageIds,
  };
  let approverLosesManage: boolean | null = null;
  if (isPageIntent(intent)) {
    const structural = authorizeStructuralFromEvidence({ ...evidence, proposer: approverEvidence });
    if (structural === 'forbidden') return { kind: 'lost', party: 'approver' };
    if (structural === 'unavailable') return { kind: 'incomplete', limit: 'unstable' };
    if (evaluation.diff.kind === 'page-policy' && evidence.target && evaluation.hasChanges) {
      const roleIds = new Set(evidence.roles.map((r) => r.id));
      if (evidence.everyone) roleIds.add(evidence.everyone.id);
      const actor = bindingActorOf(approverEvidence, roleIds, evidence.everyone?.id ?? null);
      approverLosesManage = evaluateBindingLevel(actor, evaluation.diff.bindings.after as never, evidence.target.pageId) !== 'manage';
    } else {
      approverLosesManage = false;
    }
  }
  return { kind: 'ok', evaluation, evidence, approverLosesManage };
}

// ---------------------------------------------------------------------------------------------
// The execution projection
// ---------------------------------------------------------------------------------------------

const PLAN_STALE_CODES = new Set(['plan-stale', 'policy-revision-stale', 'role-revision-stale', 'role-identity-stale', 'actor-generation-stale']);
const LOST_CODES = new Set(['authorization-lost', 'structural-forbidden', 'page-hidden']);
const NO_MANAGER_CODES = new Set(['no-actionable-manager', 'destructive-confirmation-required']);
const RECOVERY_CLOSED_CODES = new Set(['repair-closed-unproven', 'page-policy-intent-invalid', 'pointer-intent-invalid', 'stale-prepared']);

function failureCodeOf(code: string, kind: string | null): NonNullable<AccessChangeExecution['failureCode']> {
  if (PLAN_STALE_CODES.has(code)) return 'plan-stale';
  if (LOST_CODES.has(code)) return 'authorization-lost';
  if (NO_MANAGER_CODES.has(code)) return 'no-actionable-manager';
  if (code === 'caller-loses-manage') return 'approver-loses-manage';
  if (code === 'evaluation-unavailable') return 'evaluation-unavailable';
  if (RECOVERY_CLOSED_CODES.has(code) || kind === 'invalid-intent') return 'recovery-closed';
  return 'command-rejected';
}

/** The operation the plan's execution started, found by its fixed identity; one that belongs to another execution is not this plan's. */
export async function readExecutionOperation(crowi: Crowi, doc: AccessChangePlanDocument): Promise<AuthorizationOperationDocument | null> {
  const execution = doc.execution;
  if (!execution) return null;
  const { approverId, domainCommand, domainKey } = execution as Record<string, unknown>;
  if (!approverId || typeof domainCommand !== 'string' || typeof domainKey !== 'string') return null;
  const operation = await readAuthorizationOperationByIdentity(crowi, { actorKey: String(approverId), command: domainCommand, idempotencyKey: domainKey });
  if (!operation) return null;
  const planContext = asRecord(asRecord(operation.intent)?.planContext);
  return planContext?.executionId === hex(execution.executionId) ? operation : null;
}

/** What a plan's stored execution and the operation behind it say, in the shape the status DTO carries. */
export function projectAccessChangeExecution(doc: AccessChangePlanDocument, operation: AuthorizationOperationDocument | null): AccessChangeExecution | null {
  const execution = doc.execution;
  if (!execution) return null;
  const operationId = execution.operationId ? { operationId: hex(execution.operationId) } : {};
  const admission = execution.admissionFailure;
  if (!operation && admission) {
    return {
      ...operationId,
      outcome: 'failed',
      pendingReason: null,
      failureCode: admission.failureCode,
      operationFailureCode: admission.operationFailureCode,
      retryAt: null,
    };
  }
  const result = asRecord(operation?.result);
  const kind = typeof result?.kind === 'string' ? result.kind : null;
  if (operation?.state === 'succeeded' && (kind === 'applied' || kind === 'applied-then-superseded')) {
    return { ...operationId, outcome: kind, pendingReason: null, failureCode: null, operationFailureCode: null, retryAt: null };
  }
  if (operation?.state === 'failed') {
    const failure = asRecord(result?.failure);
    const code = typeof failure?.code === 'string' ? failure.code : 'unspecified';
    const failureKind = typeof failure?.kind === 'string' ? failure.kind : null;
    return { ...operationId, outcome: 'failed', pendingReason: null, failureCode: failureCodeOf(code, failureKind), operationFailureCode: code, retryAt: null };
  }
  const progress = operation ? readOperationProgress(operation) : null;
  const recovery = !!operation && (progress?.recovery === 'required' || readRepairCorrelation(operation) !== null);
  const waiting = progress?.planValidation?.code === 'evaluation-unavailable';
  return {
    ...operationId,
    outcome: 'pending',
    pendingReason: recovery ? 'recovery-required' : waiting ? 'evaluation-unavailable' : 'in-progress',
    failureCode: null,
    operationFailureCode: null,
    retryAt: !recovery && operation?.lease ? operation.lease.until.toISOString() : null,
  };
}

/** The reader of a plan, as far as what they may do with it is concerned. */
export interface AccessChangeActor {
  userId: Types.ObjectId;
  credentialKind: 'web' | 'pat' | 'oauth';
}

/** R-1's four capabilities. Reads nothing: `canManageTarget` is the right to see the plan's content, already derived. */
export function computeAccessChangeCapabilities(
  plan: AccessChangePlanDocument,
  operation: AuthorizationOperationDocument | null,
  actor: AccessChangeActor,
  now: Date,
  options: { canManageTarget: boolean },
): AccessChangeCapabilities {
  if (actor.credentialKind !== 'web') return { canReview: false, canApprove: false, canResume: false, canReject: false };
  const live = plan.state === 'proposed' && now.getTime() < plan.expiresAt.getTime();
  const canReview = live && options.canManageTarget;
  const review = plan.latestReview;
  const canApprove = canReview && !!review && String(review.approverId) === hex(actor.userId) && review.validUntil.getTime() > now.getTime();
  let canResume = false;
  if (plan.state === 'executing' && plan.execution) {
    const approver = (plan.execution as Record<string, unknown>).approverId;
    if (approver !== undefined && String(approver) === hex(actor.userId)) {
      const projected = projectAccessChangeExecution(plan, operation);
      canResume = (!operation || operation.state === 'pending') && projected?.pendingReason !== 'recovery-required';
    }
  }
  const canReject = live && (plan.proposerId.equals(actor.userId) || canReview);
  return { canReview, canApprove, canResume, canReject };
}

// ---------------------------------------------------------------------------------------------
// Settling a plan from its operation
// ---------------------------------------------------------------------------------------------

/**
 * Attach the operation to its plan, then, once the operation is terminal, settle the plan from it. Attach goes first:
 * after a settle the plan is no longer `executing`, and the restore leaf reads the attached operation id.
 */
export async function settlePlanFromOperation(crowi: Crowi, operationId: Types.ObjectId): Promise<'no-plan' | 'attached' | 'settled' | 'unmatched'> {
  const operation = await readAuthorizationOperationPrimary(crowi, operationId);
  const planContext = operation ? readPlanContext(operation.intent) : null;
  if (!operation || !planContext) return 'no-plan';
  const context = await readAccessChangeExecutionContext(crowi, operation);
  if (!context) return 'unmatched';
  const planId = context.plan._id;
  const executionId = context.plan.execution?.executionId as Types.ObjectId;
  if (!(await attachAccessChangeOperation(crowi, { planId, executionId, operationId: operation._id }))) return 'unmatched';
  if (operation.state === 'pending') return 'attached';
  const settled = await settleAccessChangePlan(crowi, { planId, executionId, state: operation.state === 'succeeded' ? 'completed' : 'failed' });
  return settled ? 'settled' : 'attached';
}

/** The resumer, with the plan settled from the operation after every run, and its evidence inspector made plan-aware. */
export function wrapResumerWithPlanSettlement(resumer: AuthorizationOperationResumer): AuthorizationOperationResumer {
  return {
    inspectDurableIntentEvidence: planEvidenceInspector(resumer.inspectDurableIntentEvidence),
    async resume(crowi, operation, token, context) {
      const outcome = await resumer.resume(crowi, operation, token, context);
      if (readPlanContext(operation.intent) !== null) await settlePlanFromOperation(crowi, operation._id);
      return outcome;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Validation gate
// ---------------------------------------------------------------------------------------------

/** Before the validation latch passes (and before any durable step) a plan operation has taken nothing, so nothing of it can have applied. */
export function planEvidenceInspector(inner: DurableIntentEvidenceInspector): DurableIntentEvidenceInspector {
  return async (crowi, operation) => {
    if (readPlanContext(operation.intent) === null) return inner(crowi, operation);
    const progress = readOperationProgress(operation);
    if (progress.planValidation?.code !== 'passed' && progress.firstDurableStep !== true && progress.applyStarted !== true && progress.domainApplied !== true)
      return { kind: 'absent' };
    return inner(crowi, operation);
  };
}

let validationGateBypass = false;

/** Lets a test run a plan operation's command without the validation gate, for cases that exercise what comes after it. */
export function bypassPlanValidationGateForTests(on: boolean): void {
  if (process.env.NODE_ENV !== 'test' && process.env.JEST_WORKER_ID === undefined) throw new Error('bypassPlanValidationGateForTests is for tests only');
  validationGateBypass = on;
}

/** The validation window opened at acceptance. */
const EXECUTION_WINDOW_MS = 15 * 60 * 1000;

export type PlanFailureCode = 'plan-stale' | 'authorization-lost' | 'no-actionable-manager' | 'evaluation-unavailable';

export type PlanGateOutcome =
  | { kind: 'proceed' }
  | { kind: 'failed'; code: string }
  | { kind: 'pending'; pendingReason: 'evaluation-unavailable'; retryAt: Date }
  | { kind: 'lease-lost' };

/**
 * End a plan operation that has taken nothing. The request that just created it spends its permit; every other holder
 * ends it as a conflict, which the plan-aware inspector proves nothing-applied.
 */
export async function failPlanOperation(
  handle: OperationHandle,
  input: { permit: FreshStartPermit | null; inspector: DurableIntentEvidenceInspector },
  code: PlanFailureCode,
): Promise<PlanGateOutcome> {
  const { crowi, token } = handle;
  let outcome: 'failed' | 'must-resume' | 'lease-lost' = 'must-resume';
  if (input.permit) {
    outcome = await failAuthorizationOperationBeforeStart(crowi, handle.operation, token, input.permit, async () => ({ kind: 'absent' }), { code });
  }
  if (outcome === 'must-resume') {
    outcome = await failAuthorizationOperationAfterConflict(crowi, handle.id, token, planEvidenceInspector(input.inspector), { code });
  }
  if (outcome === 'failed') return { kind: 'failed', code };
  if (outcome === 'lease-lost') return { kind: 'lease-lost' };
  return { kind: 'pending', pendingReason: 'evaluation-unavailable', retryAt: handle.operation.lease?.until ?? new Date() };
}

type Validation =
  | { kind: 'passed'; actorGeneration?: number }
  | { kind: 'fail'; code: PlanFailureCode }
  | { kind: 'unavailable'; reason: 'incomplete' | 'busy' };

/**
 * The post-acceptance validation, once: the stored plan's identity, both parties' rights, the restore source, the
 * evidence and the numbers of people the approver saw (`null` when the approver was shown none).
 */
export async function validateAccessChangeExecution(crowi: Crowi, operation: AuthorizationOperationDocument): Promise<Validation> {
  const context = await readAccessChangeExecutionContext(crowi, operation);
  if (!context) return { kind: 'fail', code: 'plan-stale' };
  const result = await reevaluateAccessChange(crowi, context.plan, context.approverId, { restoreCheck: true });
  switch (result.kind) {
    case 'busy':
      return { kind: 'unavailable', reason: 'busy' };
    case 'incomplete':
    case 'unavailable':
      return { kind: 'unavailable', reason: 'incomplete' };
    case 'lost':
      return { kind: 'fail', code: 'authorization-lost' };
    case 'stale':
      return { kind: 'fail', code: result.reason === 'no-actionable-manager' ? 'no-actionable-manager' : 'plan-stale' };
    case 'ok':
      break;
  }
  const people = asRecord(context.plan.latestReview?.evidence)?.people;
  if (people !== null && people !== peopleKeyOf(result.evaluation.impact.counts)) return { kind: 'fail', code: 'plan-stale' };
  if (context.command.kind === 'membership.add' || context.command.kind === 'membership.remove') {
    const expected = asRecord(context.plan.expected.target)?.roleIds;
    const actor = await readUserAuthorizationState(crowi, new Types.ObjectId(context.command.userId));
    const current = actor.roleIds.map(hex).sort();
    if (!Array.isArray(expected) || JSON.stringify([...expected].sort()) !== JSON.stringify(current)) return { kind: 'fail', code: 'plan-stale' };
    return { kind: 'passed', actorGeneration: actor.generation };
  }
  return { kind: 'passed' };
}

/**
 * The gate every plan operation passes before its command takes anything. A holder that finds the latch passed (or a
 * durable step already taken) goes straight on, whatever the clock says: only an operation that has taken nothing is
 * bound by the validation window. The check runs from the operation's own handle, so the latch it writes is in that
 * handle's progress for every write after it.
 */
export async function runPlanValidationGate(
  handle: OperationHandle,
  input: { permit: FreshStartPermit | null; inspector: DurableIntentEvidenceInspector; beforeLatch?: () => Promise<'ok' | 'busy'> },
): Promise<PlanGateOutcome> {
  const proceed: PlanGateOutcome = { kind: 'proceed' };
  if (validationGateBypass || readPlanContext(handle.operation.intent) === null) return proceed;
  const progress = handle.progress;
  if (progress.planValidation?.code === 'passed' || progress.firstDurableStep === true || progress.applyStarted === true || progress.domainApplied === true)
    return proceed;

  const { crowi } = handle;
  const context = await readAccessChangeExecutionContext(crowi, handle.operation);
  if (!context) return failPlanOperation(handle, input, 'plan-stale');
  const now = await readPrimaryServerTime(crowi);
  if (now.getTime() > context.acceptedAt.getTime() + EXECUTION_WINDOW_MS) return failPlanOperation(handle, input, 'evaluation-unavailable');

  if ((await renewOperation(handle)) === 'lease-lost') return { kind: 'lease-lost' };

  const waitUntil = async (reason: 'incomplete' | 'busy' | 'topology-busy'): Promise<PlanGateOutcome> => {
    const latch: PlanValidationLatch = { code: 'evaluation-unavailable', reason, at: new Date() };
    if ((await advanceOperationProgress(handle, { planValidation: latch })) === 'lease-lost') return { kind: 'lease-lost' };
    const current = await readAuthorizationOperationPrimary(crowi, handle.id);
    return { kind: 'pending', pendingReason: 'evaluation-unavailable', retryAt: current?.lease?.until ?? new Date(Date.now() + 30_000) };
  };

  const validated = await validateAccessChangeExecution(crowi, handle.operation);
  if (validated.kind === 'fail') return failPlanOperation(handle, input, validated.code);
  if (validated.kind === 'unavailable') return waitUntil(validated.reason);
  if (input.beforeLatch && (await input.beforeLatch()) === 'busy') return waitUntil('topology-busy');

  const latch: PlanValidationLatch = {
    code: 'passed',
    at: new Date(),
    ...(validated.actorGeneration !== undefined ? { actorGeneration: validated.actorGeneration } : {}),
  };
  if ((await advanceOperationProgress(handle, { planValidation: latch })) === 'lease-lost') return { kind: 'lease-lost' };
  if ((await renewOperation(handle)) === 'lease-lost') return { kind: 'lease-lost' };
  return proceed;
}
