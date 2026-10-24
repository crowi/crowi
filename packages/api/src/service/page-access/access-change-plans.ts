import { createHash, createHmac } from 'node:crypto';
import {
  type AccessChangeCapabilities,
  type AccessChangeCommand,
  AccessChangeCommandSchema,
  type AccessChangeDiff,
  type AccessChangeErrorCode,
  type AccessChangeExecution,
  type AccessChangeImpact,
  type AccessChangeInheritedSource,
  type AccessChangePlan,
  type AccessChangePlanDetails,
  type AccessChangePreview,
  type AccessChangeRisk,
  type Scope,
  scopeSatisfies,
} from '@crowi/api-contract';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import {
  type AccessChangePlanCredential,
  type AccessChangePlanDocument,
  countOpenAccessChangePlans,
  createAccessChangePlan,
  expireAccessChangePlan,
  readAccessChangePlan,
  readAccessChangePlanByCreationKey,
} from 'src/models/access-change-plan';
import { canonicalJson } from 'src/models/authorization-model-support';
import {
  type AuthorizationOperationDocument,
  readAuthorizationOperationByIdentity,
  readPrimaryServerTime,
  readRepairCorrelation,
} from 'src/models/authorization-operation';
import { objectIdHex } from 'src/models/page-access-canonical';
import { resolveSignedTokenSecret } from 'src/util/signed-token-factory';
import {
  type AccessChangeEvaluation,
  type AccessChangeEvidence,
  type AccessChangeIntent,
  comparisonKey,
  evaluateAccessChangeImpact,
  IMPACT_DISPLAY_PAGES,
  prepareAccessChangeIntent,
  stripPaths,
  type WitnessRule,
} from './access-change-impact';
import { isTopPagePath } from './anchor-resolver';
import { loadLivePageEvidence, readInheritedFrom } from './inherited-from';
import { readPrincipalNames } from './active-roles';
import { readOperationProgress } from './authorization-operations';
import { snapshotOfEvidence } from '../page-authorization';
import { readRequestAuthority } from '../page-authorization-evaluator';
import { authorizePageRead } from '../page-authorization-read';
import { authorizePageMutation } from '../page-authorization-write';

/**
 * Permission-change plans over the service boundary: preview a command, store it as a plan, read the plan's state and
 * ask for its outcome. Nothing here approves or runs a plan. An expected refusal is returned as an
 * `AccessChangeRefusal` value, never thrown; an unexpected failure (a model error) propagates to the handler's
 * guard.
 */

// ---------------------------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------------------------

export type AccessChangeRefusalCode = Exclude<AccessChangeErrorCode, 'INTERNAL_ERROR'>;
export type AccessChangeRefusalStatus = 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 503;

/** The HTTP status of every code a plan route refuses with; a caller never picks one. */
export const ACCESS_CHANGE_REFUSAL_STATUS: Record<AccessChangeRefusalCode, AccessChangeRefusalStatus> = {
  VALIDATION_ERROR: 400,
  AUTHENTICATION_REQUIRED: 401,
  USER_REGISTERED: 403,
  USER_SUSPENDED: 403,
  USER_INVITED: 403,
  INSUFFICIENT_SCOPE: 403,
  ADMIN_REQUIRED: 403,
  PAGE_NOT_GRANTED: 403,
  WEB_APPROVAL_REQUIRED: 403,
  PAGE_NOT_FOUND: 404,
  NOT_FOUND: 404,
  OPERATION_NOT_FOUND: 404,
  APPROVAL_REQUIRED: 409,
  PLAN_STALE: 409,
  PLAN_EXPIRED: 409,
  PLAN_REJECTED: 409,
  REVIEW_STALE: 409,
  IDEMPOTENCY_KEY_CONFLICT: 409,
  ROOT_PAGE_FOLLOWS_DEFAULT: 409,
  RESTORE_CONFLICT: 409,
  AUTHORIZATION_OPERATION_IN_PROGRESS: 409,
  POLICY_MODEL_REQUIRED: 409,
  REQUEST_TOO_LARGE: 413,
  NO_ACTIONABLE_MANAGER: 422,
  IMPACT_INCOMPLETE: 422,
  NO_CHANGES: 422,
  RESTORE_UNAVAILABLE: 422,
  PLAN_LIMIT_EXCEEDED: 429,
  RATE_LIMITED: 429,
  IMPACT_BUSY: 503,
  AUTHORIZATION_UNAVAILABLE: 503,
};

/** Not an `Error` on purpose: a refusal is an answer, so it carries no stack and is never caught by accident. */
export class AccessChangeRefusal {
  readonly status: AccessChangeRefusalStatus;
  constructor(
    readonly code: AccessChangeRefusalCode,
    readonly details?: Record<string, unknown>,
  ) {
    this.status = ACCESS_CHANGE_REFUSAL_STATUS[code];
  }
}

const refuse = (code: AccessChangeRefusalCode, details?: Record<string, unknown>) => new AccessChangeRefusal(code, details);

const validationRefusal = (fieldErrors: Record<string, string[]>) => refuse('VALIDATION_ERROR', { fieldErrors, formErrors: [] });

// ---------------------------------------------------------------------------------------------
// Principal and scopes
// ---------------------------------------------------------------------------------------------

export interface AccessChangePrincipal {
  userId: Types.ObjectId;
  /** An active admin: the server authenticated the caller as this user and `user.admin` holds. */
  admin: boolean;
  scopes: ReadonlySet<Scope>;
  credential: AccessChangePlanCredential;
}

export interface AccessChangeProposeRequest {
  command: AccessChangeCommand;
  previewDigest?: string;
}

const isPageCommand = <T extends { kind: string }>(command: T): command is Extract<T, { kind: 'page-policy.replace' | 'page-policy.inherit' }> =>
  command.kind === 'page-policy.replace' || command.kind === 'page-policy.inherit';

const PAGE_SCOPES: readonly Scope[] = ['page-access:propose', 'pages:read'];
const ROLE_SCOPES: readonly Scope[] = ['roles:propose', 'roles:read'];

/** The first scope a command of this kind needs that the caller lacks; each is checked on its own (no propose-implies-read). */
export function missingAccessChangeScope(kind: AccessChangeCommand['kind'], scopes: ReadonlySet<Scope>): Scope | null {
  return (isPageCommand({ kind }) ? PAGE_SCOPES : ROLE_SCOPES).find((scope) => !scopeSatisfies(scope, scopes)) ?? null;
}

const scopeRefusal = (kind: AccessChangeCommand['kind'], principal: AccessChangePrincipal): AccessChangeRefusal | null => {
  const missing = missingAccessChangeScope(kind, principal.scopes);
  return missing ? refuse('INSUFFICIENT_SCOPE', { requiredScope: missing }) : null;
};

export const CREATION_KEY_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

const PLAN_TTL_MS = 15 * 60 * 1000;
const OPEN_PLAN_QUOTA = 20;
const QUOTA_RETRY_MS = 60 * 1000;

const hex = (id: Types.ObjectId): string => objectIdHex(id);

// ---------------------------------------------------------------------------------------------
// Digests
// ---------------------------------------------------------------------------------------------

/** The digest key is derived from the server's signing secret, so a plain hash of a guessed value never matches. */
const digestKey = (): Buffer => createHmac('sha256', resolveSignedTokenSecret()).update('crowi-access-change-digest-v1').digest();

const hmacHex = (text: string): string => createHmac('sha256', digestKey()).update(text).digest('hex');

export interface AccessChangeDigestInput {
  planId: string;
  proposerId: string;
  credential: Pick<AccessChangePlanCredential, 'kind' | 'tokenId' | 'clientId'>;
  command: Record<string, unknown>;
  expected: Record<string, unknown>;
  before: unknown;
  after: unknown;
  diff: AccessChangeDiff;
  impact: AccessChangeImpact;
  risk: AccessChangeRisk;
  expiresAt: Date;
}

/**
 * HMAC of what a plan stores that carries meaning: not the evaluation time, display names, paths, a review or an
 * execution. The hidden counts are inside the stored evidence, so only the key keeps a reader from testing guesses.
 */
export function computeAccessChangeDigest(input: AccessChangeDigestInput): string {
  const { impact } = input;
  return hmacHex(
    canonicalJson({
      version: 1,
      planId: input.planId,
      proposerId: input.proposerId,
      credential: { kind: input.credential.kind, tokenId: input.credential.tokenId ?? null, clientId: input.credential.clientId ?? null },
      command: input.command,
      expected: input.expected,
      before: input.before,
      after: input.after,
      diff: stripPaths(input.diff),
      impact: {
        complete: impact.complete,
        truncated: impact.truncated,
        unstable: impact.unstable,
        counts: impact.counts,
        blockers: impact.blockers,
        alreadyManagerlessPolicyIds: impact.alreadyManagerlessPolicyIds,
      },
      risk: input.risk,
      expiresAt: input.expiresAt.toISOString(),
    }),
  );
}

/** What a create compares against the preview: the comparison projection for the reader class the plan is judged for. */
const previewDigestOf = (evaluation: AccessChangeEvaluation, witnessRule: WitnessRule): string => hmacHex(comparisonKey(evaluation, witnessRule));

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

const fingerprintOf = (request: AccessChangeProposeRequest, restoreOfOperationId?: string): string =>
  sha256(
    restoreOfOperationId === undefined
      ? canonicalJson({ command: request.command, previewDigest: request.previewDigest ?? null })
      : canonicalJson({ kind: 'restore', restoreOfOperationId }),
  );

// ---------------------------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------------------------

/** The pure checks of a command (binding shapes); the same ones a handler runs before it spends rate limit. */
export function checkAccessChangeCommandShape(command: AccessChangeCommand): AccessChangeRefusal | null {
  const prepared = prepareAccessChangeIntent(command);
  if (prepared.kind === 'ok') return null;
  if (prepared.kind === 'limit-exceeded') return validationRefusal({ bindings: ['limit-exceeded'] });
  return validationRefusal(Object.fromEntries(prepared.errors.map((e) => [`bindings.${e.index}`, [e.code]])));
}

const witnessRuleOf = (principal: AccessChangePrincipal): WitnessRule => (principal.admin ? 'any' : 'exact-user');

// ---------------------------------------------------------------------------------------------
// Stored shape
// ---------------------------------------------------------------------------------------------

/**
 * What the immutable `before` / `after` fields hold. `before` is the captured evidence the evaluation was computed
 * from; `after` is the part of the verdict that is not in `diff` / `impact` / `risk`. A later review re-derives an
 * evaluation from them without capturing again.
 */
interface StoredBefore {
  evidence: AccessChangeEvidence;
}
interface StoredAfter {
  nonAdminDirection: { expands: boolean; contracts: boolean };
  guard: AccessChangeEvaluation['guard'];
}

const wireCommandOf = (doc: Pick<AccessChangePlanDocument, 'command'>): AccessChangeCommand => {
  const { generatedRoleId: _generated, ...wire } = doc.command;
  return AccessChangeCommandSchema.parse(wire);
};

// ---------------------------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------------------------

const PLAN_STALE_CODES = new Set(['plan-stale', 'policy-revision-stale', 'role-revision-stale', 'role-identity-stale', 'actor-generation-stale']);
const LOST_CODES = new Set(['authorization-lost', 'structural-forbidden', 'page-hidden']);
const NO_MANAGER_CODES = new Set(['no-actionable-manager', 'destructive-confirmation-required']);
const RECOVERY_CLOSED_CODES = new Set(['repair-closed-unproven', 'page-policy-intent-invalid', 'pointer-intent-invalid', 'stale-prepared']);

function failureCodeOf(code: string, kind: string | null): NonNullable<AccessChangeExecution['failureCode']> {
  if (PLAN_STALE_CODES.has(code)) return 'plan-stale';
  if (LOST_CODES.has(code)) return 'authorization-lost';
  if (NO_MANAGER_CODES.has(code)) return 'no-actionable-manager';
  if (code === 'evaluation-unavailable') return 'evaluation-unavailable';
  if (RECOVERY_CLOSED_CODES.has(code) || kind === 'invalid-intent') return 'recovery-closed';
  return 'command-rejected';
}

const asRecord = (value: unknown): Record<string, unknown> | null => (value && typeof value === 'object' ? (value as Record<string, unknown>) : null);

/** The operation the plan's execution started, found by its fixed identity; one that belongs to another execution is not this plan's. */
async function readExecutionOperation(crowi: Crowi, doc: AccessChangePlanDocument): Promise<AuthorizationOperationDocument | null> {
  const execution = doc.execution;
  if (!execution) return null;
  const { approverId, domainCommand, domainKey } = execution as Record<string, unknown>;
  if (!approverId || typeof domainCommand !== 'string' || typeof domainKey !== 'string') return null;
  const operation = await readAuthorizationOperationByIdentity(crowi, { actorKey: String(approverId), command: domainCommand, idempotencyKey: domainKey });
  if (!operation) return null;
  const planContext = asRecord(asRecord(operation.intent)?.planContext);
  return planContext?.executionId === hex(doc.execution?.executionId as Types.ObjectId) ? operation : null;
}

function projectExecution(doc: AccessChangePlanDocument, operation: AuthorizationOperationDocument | null): AccessChangeExecution | null {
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
  const recovery = operation && (readOperationProgress(operation).recovery === 'required' || readRepairCorrelation(operation) !== null);
  return {
    ...operationId,
    outcome: 'pending',
    pendingReason: recovery ? 'recovery-required' : 'in-progress',
    failureCode: null,
    operationFailureCode: null,
    retryAt: !recovery && operation?.lease ? operation.lease.until.toISOString() : null,
  };
}

// ---------------------------------------------------------------------------------------------
// Visibility and projection
// ---------------------------------------------------------------------------------------------

type Relation = 'proposer' | 'approver';

const relationOf = (principal: AccessChangePrincipal, doc: AccessChangePlanDocument): Relation | null => {
  if (doc.proposerId.equals(principal.userId)) return 'proposer';
  const approver = (doc.execution as Record<string, unknown> | null)?.approverId;
  return approver !== undefined && approver !== null && String(approver) === hex(principal.userId) ? 'approver' : null;
};

/**
 * Whether the plan is visible to the caller at all (proposer, or the approver its execution stored), and whether the
 * caller may still see its content: MANAGE on the target for a page plan, an active admin for a Role plan.
 */
export async function authorizeAccessChangeView(
  crowi: Crowi,
  principal: AccessChangePrincipal,
  doc: AccessChangePlanDocument,
): Promise<{ relation: Relation | null; details: boolean }> {
  const relation = relationOf(principal, doc);
  if (!relation) return { relation: null, details: false };
  const command = wireCommandOf(doc);
  if (isPageCommand(command)) {
    const page = await loadLivePageEvidence(crowi, new Types.ObjectId(command.pageId));
    if (!page) return { relation, details: false };
    return { relation, details: (await authorizePageMutation(crowi, snapshotOfEvidence(page), principal.userId, 'manage')) === 'allow' };
  }
  return { relation, details: principal.admin };
}

const NO_CAPABILITIES: AccessChangeCapabilities = { canReview: false, canApprove: false, canResume: false, canReject: false };

const reviewUrlOf = (crowi: Crowi, planId: Types.ObjectId): string | null => {
  const base = crowi.getBaseUrl();
  return base ? `${base.replace(/\/+$/, '')}/_access-change-plans/${hex(planId)}` : null;
};

const NULL_COUNTS: AccessChangeImpact['counts'] = {
  usersLosingRead: null,
  usersGainingRead: null,
  usersLosingManage: null,
  policyUserPairsLosingRead: null,
  policyUserPairsGainingRead: null,
  pageUserPairsLosingRead: null,
  pageUserPairsGainingRead: null,
  governedPageCount: null,
  descendantPageCount: null,
  trashPageCount: null,
  draftPageCount: null,
  retainedChildAnchorCount: null,
  affectedPolicyCount: null,
};

interface EvaluationView {
  command: AccessChangeCommand;
  hasChanges: boolean;
  diff: AccessChangeDiff;
  /** The exact impact and risk, as an admin may see them. */
  impact: AccessChangeImpact;
  risk: AccessChangeRisk;
  nonAdminDirection: { expands: boolean; contracts: boolean };
  approvable: boolean;
  evidence: AccessChangeEvidence;
  proposerId: string;
}

/** The principals a diff names, for the display names that ride beside it. */
function principalsOfDiff(diff: AccessChangeDiff): Array<{ principalType: string; principalId: string }> {
  if (diff.kind === 'page-policy') return [...diff.bindings.before, ...diff.bindings.after];
  if (diff.kind === 'role') return [{ principalType: 'role', principalId: diff.roleId }];
  return [
    { principalType: 'user', principalId: diff.userId },
    { principalType: 'role', principalId: diff.roleId },
    ...[...diff.roleIds.before, ...diff.roleIds.after].map((principalId) => ({ principalType: 'role', principalId })),
  ];
}

/** The evaluation for one reader: counts only for an admin, paths and pages only where the reader may READ now. */
async function projectEvaluation(
  crowi: Crowi,
  viewer: AccessChangePrincipal,
  view: EvaluationView,
  review: { impact: AccessChangeImpact; risk: AccessChangeRisk } | null,
): Promise<AccessChangePlanDetails | AccessChangeRefusal> {
  const names = await readPrincipalNames(crowi, principalsOfDiff(view.diff));
  if (!names) return refuse('AUTHORIZATION_UNAVAILABLE');
  const source = review ?? { impact: view.impact, risk: view.risk };
  const seesProposerState = viewer.admin || view.proposerId === hex(viewer.userId);

  let diff = view.diff;
  if (diff.kind === 'page-policy') {
    const page = await loadLivePageEvidence(crowi, new Types.ObjectId(diff.pageId));
    const readable = !!page && (await authorizePageRead(crowi, snapshotOfEvidence(page), viewer.userId, 'read')) === 'allow';
    const anchorOf = (policyId: string) => view.evidence.policies.find((p) => p.policyId === policyId)?.anchorPageId ?? null;
    const sourceOfPolicy = async (inherited: AccessChangeInheritedSource | null) => {
      if (!inherited) return null;
      const anchor = anchorOf(inherited.policyId);
      const from = await readInheritedFrom(crowi, anchor ? new Types.ObjectId(anchor) : null, viewer.userId);
      return { policyId: inherited.policyId, kind: from.kind, path: from.path };
    };
    diff = {
      ...diff,
      path: readable && page ? page.path : null,
      inheritedSource: { before: await sourceOfPolicy(diff.inheritedSource.before), after: await sourceOfPolicy(diff.inheritedSource.after) },
    };
  }

  const candidates = [...view.evidence.pages]
    .sort((a, b) => (a.pageId < b.pageId ? -1 : 1))
    .filter((p) => p.policyId !== null)
    .slice(0, IMPACT_DISPLAY_PAGES);
  const visible: Array<{ pageId: string; path: string }> = [];
  for (const candidate of candidates) {
    const page = await loadLivePageEvidence(crowi, new Types.ObjectId(candidate.pageId));
    if (page && (await authorizePageRead(crowi, snapshotOfEvidence(page), viewer.userId, 'read')) === 'allow')
      visible.push({ pageId: candidate.pageId, path: page.path });
  }

  const impact: AccessChangeImpact = {
    ...source.impact,
    countsVisibility: viewer.admin ? 'admin' : 'admin-only',
    counts: viewer.admin ? source.impact.counts : NULL_COUNTS,
    pages: visible,
    hiddenCount: candidates.length - visible.length,
  };
  const risk: AccessChangeRisk = {
    ...source.risk,
    expands: viewer.admin ? source.risk.expands : view.nonAdminDirection.expands,
    contracts: viewer.admin ? source.risk.contracts : view.nonAdminDirection.contracts,
    proposerLosesManage: seesProposerState ? source.risk.proposerLosesManage : null,
    approverLosesManage: review ? source.risk.approverLosesManage : null,
  };
  return { command: view.command, hasChanges: view.hasChanges, diff, impact, risk, approvable: view.approvable, ...names };
}

const viewOfDocument = (doc: AccessChangePlanDocument): EvaluationView => {
  const stored = doc.before as StoredBefore;
  const after = doc.after as StoredAfter;
  return {
    command: wireCommandOf(doc),
    hasChanges: !(doc.impact as unknown as AccessChangeImpact).blockers.some((b) => 'code' in b && b.code === 'NO_CHANGES'),
    diff: doc.diff as unknown as AccessChangeDiff,
    impact: doc.impact as unknown as AccessChangeImpact,
    risk: doc.risk as unknown as AccessChangeRisk,
    nonAdminDirection: after.nonAdminDirection,
    approvable: (doc.impact as unknown as AccessChangeImpact).blockers.length === 0 && (doc.impact as unknown as AccessChangeImpact).complete,
    evidence: stored.evidence,
    proposerId: hex(doc.proposerId),
  };
};

/** The review a reader who is the stored execution's approver sees instead of the proposal's own evaluation. */
function reviewOf(doc: AccessChangePlanDocument, principal: AccessChangePrincipal): { impact: AccessChangeImpact; risk: AccessChangeRisk } | null {
  const review = doc.latestReview;
  if (!review || String(review.approverId) !== hex(principal.userId)) return null;
  const impact = asRecord(review.impact);
  const risk = asRecord(review.risk);
  if (!impact || !risk) return null;
  const evaluatedAt = review.evaluatedAt instanceof Date ? review.evaluatedAt.toISOString() : (impact.evaluatedAt as string);
  return { impact: { ...(impact as unknown as AccessChangeImpact), evaluatedAt }, risk: risk as unknown as AccessChangeRisk };
}

/** `proposed` past its expiry reads as `expired`; nothing is written by projecting. */
const projectedState = (doc: AccessChangePlanDocument, now: Date): AccessChangePlanDocument['state'] =>
  doc.state === 'proposed' && now.getTime() >= doc.expiresAt.getTime() ? 'expired' : doc.state;

/** One stored plan as the caller sees it now: its state, execution outcome and, while the caller holds the right, the evaluation. */
export async function projectAccessChangePlan(
  crowi: Crowi,
  principal: AccessChangePrincipal,
  doc: AccessChangePlanDocument,
  options: { now: Date; replay: boolean },
): Promise<AccessChangePlan | AccessChangeRefusal> {
  const view = await authorizeAccessChangeView(crowi, principal, doc);
  let details: AccessChangePlanDetails | null = null;
  if (view.details) {
    const projected = await projectEvaluation(crowi, principal, viewOfDocument(doc), reviewOf(doc, principal));
    if (projected instanceof AccessChangeRefusal) return projected;
    details = projected;
  }
  const operation = await readExecutionOperation(crowi, doc);
  return {
    planId: hex(doc._id),
    state: projectedState(doc, options.now),
    staleReason: doc.staleReason,
    proposerId: hex(doc.proposerId),
    createdAt: doc.createdAt.toISOString(),
    expiresAt: doc.expiresAt.toISOString(),
    reviewUrl: reviewUrlOf(crowi, doc._id),
    creationKey: doc.creationKey,
    replay: options.replay,
    digest: doc.digest,
    restoreOfOperationId: doc.restoreOfOperationId,
    execution: projectExecution(doc, operation),
    capabilities: NO_CAPABILITIES,
    details,
  };
}

// ---------------------------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------------------------

/** R-8 (e): the target's READ, then MANAGE, in the order a policy write decides them; then the top page. */
async function authorizeTarget(crowi: Crowi, principal: AccessChangePrincipal, command: AccessChangeCommand): Promise<AccessChangeRefusal | null> {
  if (isPageCommand(command)) {
    const page = await loadLivePageEvidence(crowi, new Types.ObjectId(command.pageId));
    if (!page) return refuse('PAGE_NOT_FOUND');
    const snapshot = snapshotOfEvidence(page);
    if ((await authorizePageMutation(crowi, snapshot, principal.userId, 'read')) !== 'allow') return refuse('PAGE_NOT_FOUND');
    const manage = await authorizePageMutation(crowi, snapshot, principal.userId, 'manage');
    if (manage === 'deny-forbidden') return refuse('PAGE_NOT_GRANTED');
    if (manage !== 'allow') return refuse('PAGE_NOT_FOUND');
    return isTopPagePath(page.path) ? refuse('ROOT_PAGE_FOLLOWS_DEFAULT') : null;
  }
  return principal.admin ? null : refuse('ADMIN_REQUIRED');
}

type Evaluated = { evaluation: AccessChangeEvaluation; evidence: AccessChangeEvidence; intent: AccessChangeIntent; witnessRule: WitnessRule };

async function evaluateCommand(
  crowi: Crowi,
  principal: AccessChangePrincipal,
  intent: AccessChangeIntent,
  now: Date,
): Promise<Evaluated | AccessChangeRefusal> {
  const witnessRule = witnessRuleOf(principal);
  const outcome = await evaluateAccessChangeImpact(crowi, { intent, proposerId: principal.userId, witnessRule, now });
  switch (outcome.kind) {
    case 'evaluated':
      return { evaluation: outcome.evaluation, evidence: outcome.evidence, intent, witnessRule };
    case 'busy':
      return refuse('IMPACT_BUSY');
    case 'not-found':
      return refuse('NOT_FOUND');
    case 'target-unavailable':
      return refuse(isPageCommand(intent) ? 'PAGE_NOT_FOUND' : 'NOT_FOUND');
    case 'unavailable':
      return refuse('AUTHORIZATION_UNAVAILABLE');
    case 'forbidden':
      return refuse('PAGE_NOT_GRANTED');
    case 'region-incomplete':
      return refuse('IMPACT_INCOMPLETE', { blockers: [{ code: 'IMPACT_INCOMPLETE', limit: outcome.limit }] });
    case 'invalid-bindings':
      return validationRefusal(Object.fromEntries(outcome.errors.map((e) => [`bindings.${e.index}`, [e.code]])));
  }
}

const viewOfEvaluation = (command: AccessChangeCommand, evaluated: Evaluated, proposerId: Types.ObjectId): EvaluationView => ({
  command,
  hasChanges: evaluated.evaluation.hasChanges,
  diff: evaluated.evaluation.diff,
  impact: evaluated.evaluation.impact,
  risk: evaluated.evaluation.risk,
  nonAdminDirection: evaluated.evaluation.nonAdminDirection,
  approvable: evaluated.evaluation.approvable,
  evidence: evaluated.evidence,
  proposerId: hex(proposerId),
});

/** Authority, input and target checks every preview and create shares, in R-8's order. */
async function admit(crowi: Crowi, command: AccessChangeCommand): Promise<AccessChangeRefusal | null> {
  const shape = checkAccessChangeCommandShape(command);
  if (shape) return shape;
  if (readRequestAuthority(crowi).mode !== 'model') return refuse('POLICY_MODEL_REQUIRED');
  return null;
}

// ---------------------------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------------------------

/** Evaluate one command for the caller without storing anything. */
export async function previewAccessChange(
  crowi: Crowi,
  principal: AccessChangePrincipal,
  request: AccessChangeProposeRequest,
): Promise<AccessChangePreview | AccessChangeRefusal> {
  const refused = await admit(crowi, request.command);
  if (refused) return refused;
  const targetRefusal = await authorizeTarget(crowi, principal, request.command);
  if (targetRefusal) return targetRefusal;
  const prepared = prepareAccessChangeIntent(request.command);
  if (prepared.kind !== 'ok') return checkAccessChangeCommandShape(request.command) ?? refuse('VALIDATION_ERROR');
  const now = await readPrimaryServerTime(crowi);
  const evaluated = await evaluateCommand(crowi, principal, prepared.intent, now);
  if (evaluated instanceof AccessChangeRefusal) return evaluated;
  const details = await projectEvaluation(crowi, principal, viewOfEvaluation(request.command, evaluated, principal.userId), null);
  if (details instanceof AccessChangeRefusal) return details;
  return { ...details, previewDigest: previewDigestOf(evaluated.evaluation, evaluated.witnessRule) };
}

// ---------------------------------------------------------------------------------------------
// Propose
// ---------------------------------------------------------------------------------------------

/** The stored plan an earlier request with the same key made, as a replay: current state and current rights, no new evaluation. */
async function replayOf(
  crowi: Crowi,
  principal: AccessChangePrincipal,
  existing: AccessChangePlanDocument,
  fingerprint: string,
): Promise<AccessChangePlan | AccessChangeRefusal> {
  if (existing.requestFingerprint !== fingerprint) return refuse('IDEMPOTENCY_KEY_CONFLICT', { creationKey: existing.creationKey });
  const now = await readPrimaryServerTime(crowi);
  let doc = existing;
  if (doc.state === 'proposed' && now.getTime() >= doc.expiresAt.getTime()) {
    await expireAccessChangePlan(crowi, { planId: doc._id, now });
    doc = (await readAccessChangePlan(crowi, doc._id)) ?? doc;
  }
  return projectAccessChangePlan(crowi, principal, doc, { now, replay: true });
}

/** Store one command as a plan. A resent key returns the stored plan before anything about the present is evaluated. */
export async function proposeAccessChange(
  crowi: Crowi,
  principal: AccessChangePrincipal,
  request: AccessChangeProposeRequest,
  creationKey: string,
  options?: { restoreOfOperationId: string },
): Promise<AccessChangePlan | AccessChangeRefusal> {
  if (!CREATION_KEY_PATTERN.test(creationKey)) return validationRefusal({ 'idempotency-key': ['invalid'] });
  const refused = await admit(crowi, request.command);
  if (refused) return refused;

  const fingerprint = fingerprintOf(request, options?.restoreOfOperationId);
  const lookup = { proposerId: principal.userId, creationKey };
  const existing = await readAccessChangePlanByCreationKey(crowi, lookup);
  if (existing) return replayOf(crowi, principal, existing, fingerprint);

  const targetRefusal = await authorizeTarget(crowi, principal, request.command);
  if (targetRefusal) return targetRefusal;

  const now = await readPrimaryServerTime(crowi);
  if ((await countOpenAccessChangePlans(crowi, principal.userId, now)) >= OPEN_PLAN_QUOTA) {
    return refuse('PLAN_LIMIT_EXCEEDED', { retryAt: new Date(now.getTime() + QUOTA_RETRY_MS).toISOString() });
  }

  const prepared = prepareAccessChangeIntent(request.command);
  if (prepared.kind !== 'ok') return checkAccessChangeCommandShape(request.command) ?? refuse('VALIDATION_ERROR');
  const evaluated = await evaluateCommand(crowi, principal, prepared.intent, now);
  if (evaluated instanceof AccessChangeRefusal) return evaluated;
  const { evaluation, evidence, witnessRule } = evaluated;
  if (evaluation.guard.violations.length > 0) return refuse('NO_ACTIONABLE_MANAGER', { blockers: evaluation.guard.violations });
  if (request.previewDigest !== undefined && request.previewDigest !== previewDigestOf(evaluation, witnessRule)) return refuse('PLAN_STALE');

  const planId = new Types.ObjectId();
  const expiresAt = new Date(now.getTime() + PLAN_TTL_MS);
  const storedCommand: Record<string, unknown> = {
    ...request.command,
    ...(prepared.intent.kind === 'role.create' ? { generatedRoleId: prepared.intent.generatedRoleId } : {}),
  };
  const before: StoredBefore = { evidence };
  const after: StoredAfter = { nonAdminDirection: evaluation.nonAdminDirection, guard: evaluation.guard };
  const doc: AccessChangePlanDocument = {
    version: 1,
    _id: planId,
    proposerId: principal.userId,
    credential: principal.credential,
    creationKey,
    requestFingerprint: fingerprint,
    command: storedCommand,
    expected: { ...evaluation.expected },
    before,
    after,
    diff: evaluation.diff as unknown as Record<string, unknown>,
    impact: evaluation.impact as unknown as Record<string, unknown>,
    risk: evaluation.risk as unknown as Record<string, unknown>,
    digest: computeAccessChangeDigest({
      planId: hex(planId),
      proposerId: hex(principal.userId),
      credential: principal.credential,
      command: storedCommand,
      expected: { ...evaluation.expected },
      before,
      after,
      diff: evaluation.diff,
      impact: evaluation.impact,
      risk: evaluation.risk,
      expiresAt,
    }),
    createdAt: now,
    expiresAt,
    restoreOfOperationId: options?.restoreOfOperationId ?? null,
    state: 'proposed',
    latestReview: null,
    execution: null,
    rejection: null,
    staleReason: null,
  };
  if ((await createAccessChangePlan(crowi, doc)) === 'duplicate-key') {
    const winner = await readAccessChangePlanByCreationKey(crowi, lookup);
    return winner ? replayOf(crowi, principal, winner, fingerprint) : refuse('AUTHORIZATION_UNAVAILABLE');
  }
  return projectAccessChangePlan(crowi, principal, doc, { now, replay: false });
}

// ---------------------------------------------------------------------------------------------
// Status and apply
// ---------------------------------------------------------------------------------------------

/** The plan row if the caller may know it exists, else the same 404 an unknown id gets; the command's scopes are checked after that. */
async function loadVisiblePlan(crowi: Crowi, principal: AccessChangePrincipal, planId: string): Promise<AccessChangePlanDocument | AccessChangeRefusal> {
  const doc = Types.ObjectId.isValid(planId) ? await readAccessChangePlan(crowi, new Types.ObjectId(planId)) : null;
  if (!doc || !relationOf(principal, doc)) return refuse('NOT_FOUND');
  return scopeRefusal(wireCommandOf(doc).kind, principal) ?? doc;
}

/** Read a plan: its state, execution outcome and, while the caller holds the right, its evaluation. Writes nothing. */
export async function readAccessChangeStatus(crowi: Crowi, principal: AccessChangePrincipal, planId: string): Promise<AccessChangePlan | AccessChangeRefusal> {
  const doc = await loadVisiblePlan(crowi, principal, planId);
  if (doc instanceof AccessChangeRefusal) return doc;
  return projectAccessChangePlan(crowi, principal, doc, { now: await readPrimaryServerTime(crowi), replay: false });
}

/** Ask for a plan's outcome. Nothing is run: a plan that has not been approved answers what it is waiting for. */
export async function applyAccessChangeRequest(
  crowi: Crowi,
  principal: AccessChangePrincipal,
  planId: string,
): Promise<AccessChangePlan | AccessChangeRefusal> {
  const found = await loadVisiblePlan(crowi, principal, planId);
  if (found instanceof AccessChangeRefusal) return found;
  const now = await readPrimaryServerTime(crowi);
  let doc = found;
  if (doc.state === 'proposed' && now.getTime() >= doc.expiresAt.getTime()) {
    await expireAccessChangePlan(crowi, { planId: doc._id, now });
    doc = (await readAccessChangePlan(crowi, doc._id)) ?? doc;
  }
  const details = { planId: hex(doc._id) };
  switch (projectedState(doc, now)) {
    case 'expired':
      return refuse('PLAN_EXPIRED', details);
    case 'proposed':
      return refuse('APPROVAL_REQUIRED', { ...details, reviewUrl: reviewUrlOf(crowi, doc._id) });
    case 'stale':
      return refuse('PLAN_STALE', details);
    case 'rejected':
      return refuse('PLAN_REJECTED', details);
    default:
      return projectAccessChangePlan(crowi, principal, doc, { now, replay: false });
  }
}
