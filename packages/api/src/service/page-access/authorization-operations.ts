import { randomBytes } from 'node:crypto';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { CREATION_MARKER_KIND } from 'src/models/access-components';
import { guarded, isObjectId } from 'src/models/authorization-model-support';
import {
  AUTHORIZATION_OPERATION_LEASE_MS,
  type AuthorizationOperationDocument,
  type AuthorizationOperationKind,
  type BeginAuthorizationOperationInput,
  beginAuthorizationOperationRow,
  failAuthorizationOperationInvalidIntent as failInvalidIntentRow,
  findExpiredPendingOperations,
  isRecoveryMaintenanceCapability,
  type LeaseOwnerIdentity,
  markRecoveryRequired,
  readAuthorizationOperationPrimary,
  readPrimaryServerTime,
  type RecoveryMaintenanceCapability,
  readRepairCorrelation,
  reclaimExpiredLease,
  recordProgress,
  renewLease,
  terminalize,
  validateEnvelopeField,
} from 'src/models/authorization-operation';
import { isLowercaseObjectIdHex } from 'src/models/page-access-canonical';
import { type ImportStepContext, isImportOperation } from 'src/service/import/authority';
import { readCurrentPolicy, swapHead } from 'src/models/page-access-policy';
import { readSnapshotManifest } from 'src/models/page-access-snapshot-manifest';
import { type AcceptedActorCas, type ActorCasResult, reconcileActorRelations } from 'src/models/user-authorization-state';
import { loadRawPageVersionEvidence, PageEvidenceMalformedError, type PageVersionEvidence } from 'src/service/page-authorization-evaluator';
import { getActivationSnapshot } from './activation-snapshot';
import type {
  AuditAppender,
  AuthorizationOperationPorts,
  DurableIntentEvidence,
  DurableIntentEvidenceInspector,
  HierarchyFinalResolver,
  InvalidationPublisher,
  PointerFinalResolver,
} from './authorization-operation-types';
import { markerFenceMatches, markerOwnedBy, readPageTransitionIntent, repairTerminalPageTransition } from './page-transition';
import { createAuthorizationInvalidationPublisher } from './realtime-invalidation';
import type { CompletePolicySnapshotRef } from './policy-bindings';
import { sweepStagedRevisions } from './revision-staging';

export type { AuthorizationOperationKind, BeginAuthorizationOperationInput, LeaseOwnerIdentity } from 'src/models/authorization-operation';
export type {
  AuditAppender,
  AuthorizationOperationPorts,
  DurableIntentEvidence,
  DurableIntentEvidenceInspector,
  HierarchyFinalResolver,
  InvalidationPublisher,
  PointerFinal,
  PointerFinalResolver,
} from './authorization-operation-types';

/**
 * The audited authorization operation service: accepting an operation exactly once, keeping its lease,
 * driving it to a single terminal result across crashes, and sweeping up what a crash left behind.
 *
 * It never builds a filter or update: persistence goes through the model's sanctioned operations, which
 * return closed results. Domain state (policies, actor snapshots, Roles, Pages) is changed only by each
 * kind's own resumer through that state's own compare-and-set; this module gives the resumers what they
 * have in common — fixed intent, progress that only moves forward, evidence classification, audit and
 * invalidation obligations — and gives an administrator one explicit sweep.
 */

export const AUTHORIZATION_OPERATION_KINDS = [
  'role-write',
  'role-delete',
  'membership-change',
  'claim-change',
  'policy-edit',
  'page-transition',
  'recovery-repair',
] as const satisfies readonly AuthorizationOperationKind[];

/** `satisfies` proves only that every listed kind is known; this fails to compile when a known kind is missing from the list. */
const kindListIsExhaustive: [Exclude<AuthorizationOperationKind, (typeof AUTHORIZATION_OPERATION_KINDS)[number]>] extends [never] ? true : never = true;
void kindListIsExhaustive;

const isKnownKind = (kind: string): kind is AuthorizationOperationKind => (AUTHORIZATION_OPERATION_KINDS as readonly string[]).includes(kind);

// ---------------------------------------------------------------------------------------------
// Begin
// ---------------------------------------------------------------------------------------------

declare const freshStartPermitBrand: unique symbol;
/**
 * Proof that the caller created the operation just now and has issued no domain write since. Only the
 * `created` branch of begin carries one; it is spent the moment a domain compare-and-set matches or
 * might have taken effect, and only an unspent permit lets the operation fail as "never started".
 */
export type FreshStartPermit = { readonly [freshStartPermitBrand]: true };

const permitStates = new WeakMap<object, { consumed: boolean }>();

function mintFreshStartPermit(): FreshStartPermit {
  const permit = Object.freeze({}) as FreshStartPermit;
  permitStates.set(permit, { consumed: false });
  return permit;
}

/** Spend the permit: a domain write matched, or its outcome cannot be ruled out. */
export function consumeFreshStartPermit(permit: FreshStartPermit): void {
  const state = permitStates.get(permit);
  if (state) state.consumed = true;
}

const isFreshStartPermitConsumed = (permit: FreshStartPermit): boolean => permitStates.get(permit)?.consumed !== false;

export type BeginAuthorizationOperationResult =
  | { kind: 'created'; operation: AuthorizationOperationDocument; token: string; freshStartPermit: FreshStartPermit }
  | { kind: 'resume'; operation: AuthorizationOperationDocument; token: string }
  | { kind: 'busy'; operationId: Types.ObjectId; retryAt: Date }
  | { kind: 'replay'; state: 'succeeded' | 'failed'; result: unknown }
  | { kind: 'idempotency-conflict' }
  | { kind: 'invalid-envelope'; code: string };

const FINGERPRINT = /^[0-9a-f]{64}$/;
const hasControlCharacter = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) < 0x20) return true;
  }
  return false;
};
const boundedText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !hasControlCharacter(value);

function validateBeginInput(input: BeginAuthorizationOperationInput): string | null {
  if (!isKnownKind(String(input.kind))) return 'unknown-kind';
  if (!boundedText(input.actorKey, 200)) return 'actor-key';
  if (!boundedText(input.command, 200)) return 'command';
  if (!boundedText(input.idempotencyKey, 256)) return 'idempotency-key';
  if (typeof input.requestFingerprint !== 'string' || !FINGERPRINT.test(input.requestFingerprint)) return 'request-fingerprint';
  if (!boundedText(input.owner, 200)) return 'owner';
  if (input.repairCorrelation && (!isObjectId(input.repairCorrelation.repairOperationId) || input.repairCorrelation.repairMode !== 'maintenance'))
    return 'repair-correlation';
  return validateEnvelopeField(input.intent);
}

/**
 * Accept an operation. The same actor, command and idempotency key with the same request is one
 * operation: the first caller `created` it, a caller that finds it live gets `busy`, one that finds its
 * lease expired and wins the reclaim gets `resume` with a fresh token, one that finds it finished gets the
 * stored `replay`. A different request under the same key is an `idempotency-conflict` and changes nothing.
 * The intent stored at accept time is what every later holder executes; a resend never rewrites it.
 */
export async function beginAuthorizationOperation(crowi: Crowi, input: BeginAuthorizationOperationInput): Promise<BeginAuthorizationOperationResult> {
  const invalid = validateBeginInput(input);
  if (invalid) return { kind: 'invalid-envelope', code: invalid };

  const row = await beginAuthorizationOperationRow(crowi, input);
  switch (row.kind) {
    case 'idempotency-conflict':
    case 'correlation-conflict':
      return { kind: 'idempotency-conflict' };
    case 'replay':
      return { kind: 'replay', state: row.state, result: row.result };
    case 'created': {
      const operation = await readAuthorizationOperationPrimary(crowi, row.id);
      if (!operation) return { kind: 'busy', operationId: row.id, retryAt: await readPrimaryServerTime(crowi) };
      return { kind: 'created', operation, token: row.token, freshStartPermit: mintFreshStartPermit() };
    }
    case 'busy': {
      // A resend of an operation flagged for a person is not a resume: the flag, the token and the lease
      // stay exactly as they are, and the only ways on are the recovery listing and the explicit reclaim.
      const before = await readAuthorizationOperationPrimary(crowi, row.id);
      if (before && before.state !== 'pending') return { kind: 'replay', state: before.state, result: before.result };
      // An operation a recovery repair holds is the same: only that repair's maintenance claim takes it on.
      if (before && isHeldForPerson(before)) return { kind: 'busy', operationId: row.id, retryAt: await busyRetryAt(crowi, before) };
      const reclaimed = await reclaimAuthorizationOperation(crowi, row.id, input.owner);
      if (reclaimed.kind === 'ok') return { kind: 'resume', operation: reclaimed.operation, token: reclaimed.token };
      const current = await readAuthorizationOperationPrimary(crowi, row.id);
      if (current && current.state !== 'pending') return { kind: 'replay', state: current.state, result: current.result };
      return { kind: 'busy', operationId: row.id, retryAt: await busyRetryAt(crowi, current) };
    }
  }
}

async function busyRetryAt(crowi: Crowi, operation: AuthorizationOperationDocument | null): Promise<Date> {
  return operation?.lease?.until ?? new Date((await readPrimaryServerTime(crowi)).getTime() + AUTHORIZATION_OPERATION_LEASE_MS);
}

// ---------------------------------------------------------------------------------------------
// Lease
// ---------------------------------------------------------------------------------------------

export async function renewAuthorizationOperation(crowi: Crowi, operationId: Types.ObjectId, token: string): Promise<'ok' | 'lease-lost'> {
  return (await renewLease(crowi, { id: operationId, token })) === 'renewed' ? 'ok' : 'lease-lost';
}

/** Flagged for a person, or held by a recovery repair: only they move it on, so nothing else takes it over or waits for it. */
export const isHeldForPerson = (operation: AuthorizationOperationDocument): boolean =>
  readOperationProgress(operation).recovery === 'required' || readRepairCorrelation(operation) !== null;

/**
 * Take over an operation whose lease expired. The reclaim itself is one atomic update; afterwards the
 * operation is read back from the primary and only handed over when it names this owner and this token.
 */
export async function reclaimAuthorizationOperation(
  crowi: Crowi,
  operationId: Types.ObjectId,
  owner: LeaseOwnerIdentity,
): Promise<{ kind: 'ok'; operation: AuthorizationOperationDocument; token: string } | { kind: 'not-reclaimable' }> {
  const reclaimed = await reclaimExpiredLease(crowi, { id: operationId, owner });
  if (reclaimed.kind !== 'reclaimed') return { kind: 'not-reclaimable' };
  const operation = await readAuthorizationOperationPrimary(crowi, operationId);
  if (!operation || operation.state !== 'pending' || operation.lease?.owner !== reclaimed.owner || operation.lease?.token !== reclaimed.token)
    return { kind: 'not-reclaimable' };
  return { kind: 'ok', operation, token: reclaimed.token };
}

// ---------------------------------------------------------------------------------------------
// Progress
// ---------------------------------------------------------------------------------------------

export interface OperationProgress {
  /** Latches true once any durable step (domain state, manifest, marker, audit, invalidation) landed; never goes back. */
  firstDurableStep: boolean;
  recovery?: 'required';
  recoveryCode?: string;
  /** The Page a transition could not judge, when one is known. */
  recoveryPageId?: string;
  /** The actor compare-and-set step finished durably. */
  cas?: { completed: boolean; generation?: number };
  audit?: { appended: boolean };
  invalidation?: { accepted: boolean; attempts: number; lastFailureCode?: string };
  /** Page transition: the marking phase is over and the apply phase has begun; never abandoned after this. */
  applyStarted?: boolean;
  /** Pointer and hierarchy operations: the last Page, in `_id` order, the strict reindex has finished. */
  strictCursor?: string;
  /** Page transition: how many Pages were marked when the apply phase began, for the progress a caller reads. */
  markedCount?: number;
  /** Page transition: every marked Page was observed at the final values. The HTTP-visible latch of a visibility change and a link claim. */
  domainApplied?: boolean;
  /** Visibility: the domain write under the marker landed (or was found already at the target). */
  visibilityWritten?: boolean;
  /**
   * Visibility: the removal barrier of each claimant, by lowercase user id — the generation the step expected, the
   * generation the barrier produced, and whether its relations were brought to it.
   */
  claimants?: Record<string, { expectedGeneration: number; generation?: number; applied: boolean }>;
  /** Link claim: the reservation the claim holds, fixed once `reservationAccepted` latched. */
  reservation?: { pageId: string; reservationId: string; sourceGeneration: number };
  /** Link claim: the reservation is held; the operation never goes back to reserving. */
  reservationAccepted?: boolean;
  /** Link claim: the actor's claim and its relation reached their target (or were superseded, with `claimSuperseded`). */
  claimActorDone?: boolean;
  claimSuperseded?: boolean;
  /** Recovery repair (on the repaired operation): the repair that holds it, set only by that repair's claim. */
  repairOperationId?: Types.ObjectId;
  repairMode?: 'maintenance';
  /** Recovery repair (on the repaired operation): a repair began adopting part of its region; it can never succeed afterwards. */
  repairRegionAdoptedAway?: boolean;
  /** Recovery repair (on the repaired operation): its whole domain is done; the result it ends with and the obligations it owes, fixed. */
  repairObligationCandidate?: RepairObligationCandidate;
  /**
   * Plan operation: the one durable latch of the validation done after the plan was accepted. Absent is not yet
   * checked; `passed` lets the command run; `evaluation-unavailable` is a wait that a later passed latch replaces.
   */
  planValidation?: PlanValidationLatch;
  /** Plan operation: the pages a pointer operation re-pointed and each one's previous pointer, written before any marker is released. */
  restoreReceipt?: RestoreReceipt;
  /** Plan operation: the restore source was checked under the gate before the first marker; a resume never checks again. */
  restoreGateCheck?: 'passed';
  [key: string]: unknown;
}

export type PlanValidationLatch =
  | { code: 'passed'; at: Date; actorGeneration?: number }
  | { code: 'evaluation-unavailable'; reason: 'incomplete' | 'busy' | 'topology-busy'; at: Date };

/** Largest number of re-pointed pages a receipt records; more is `bound-exceeded`. */
export const RESTORE_RECEIPT_MAX_PAGES = 4000;

export interface RestoreReceipt {
  version: 1;
  kind: 'replace' | 'install' | 'inherit';
  planId: string;
  anchorPageId: string;
  policyId: string;
  headRevisionBefore: string | null;
  headRevisionAfter: string | null;
  inheritedSource: { policyId: string; headRevision: string } | null;
  repointedStatus: 'complete' | 'unavailable';
  unavailableReason: null | 'bound-exceeded' | 'repair-completed';
  pages: { pageId: string; before: string | null }[];
}

const MONOTONIC_FLAGS = [
  'firstDurableStep',
  'applyStarted',
  'domainApplied',
  'visibilityWritten',
  'reservationAccepted',
  'claimActorDone',
  'repairRegionAdoptedAway',
  'repairDomainComplete',
  'repairDomainStopped',
] as const;

/**
 * D-3: what a repaired operation ends with once its domain is done, stored before any notification is tried and never
 * changed afterwards. The HTTP obligation retry finishes the audit and invalidation from it; only the next maintenance
 * run ends the operation, with exactly this result.
 */
export type RepairObligationCandidate = {
  version: 1;
  repairOperationId: string;
  result: Record<string, unknown>;
  audit: Record<string, unknown> | null;
  invalidation: InvalidationTarget;
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export function readOperationProgress(operation: Pick<AuthorizationOperationDocument, 'progress'>): OperationProgress {
  const raw = isRecord(operation.progress) ? operation.progress : {};
  return { ...raw, firstDurableStep: raw.firstDurableStep === true } as OperationProgress;
}

/**
 * A lease holder's view of one operation: the row it acquired, its token, and the progress it has
 * written. Threaded through a resumer so every step advances the same progress and none can go backwards.
 */
export interface OperationHandle {
  readonly crowi: Crowi;
  readonly id: Types.ObjectId;
  readonly token: string;
  operation: AuthorizationOperationDocument;
  progress: OperationProgress;
}

export function createOperationHandle(crowi: Crowi, operation: AuthorizationOperationDocument, token: string): OperationHandle {
  return { crowi, id: operation._id, token, operation, progress: readOperationProgress(operation) };
}

export const renewOperation = (handle: OperationHandle): Promise<'ok' | 'lease-lost'> => renewAuthorizationOperation(handle.crowi, handle.id, handle.token);

/** Merge `patch` into the progress and write it. The monotonic flags keep every `true` they ever had. */
export async function advanceOperationProgress(handle: OperationHandle, patch: Partial<OperationProgress>): Promise<'recorded' | 'lease-lost'> {
  const merged: OperationProgress = { ...handle.progress, ...patch };
  for (const flag of MONOTONIC_FLAGS) {
    if (handle.progress[flag] === true) merged[flag] = true;
  }
  const outcome = await recordProgress(handle.crowi, { id: handle.id, token: handle.token, progress: merged });
  if (outcome === 'lease-lost') return 'lease-lost';
  handle.progress = merged;
  handle.operation = { ...handle.operation, progress: merged };
  return 'recorded';
}

/**
 * Keep the operation pending and flagged for a person to look at; `code` is a closed sanitized code. A Page
 * transition names the Page that could not be judged, so the sweep can report that Page and only that one.
 */
export async function requireRecovery(handle: OperationHandle, code: string, detail: { pageId?: Types.ObjectId } = {}): Promise<'marked' | 'lease-lost'> {
  const outcome = await markRecoveryRequired(handle.crowi, { id: handle.id, token: handle.token, code });
  if (outcome !== 'marked') return outcome;
  handle.progress = { ...handle.progress, recovery: 'required', recoveryCode: code };
  if (detail.pageId) {
    const recorded = await advanceOperationProgress(handle, { recoveryPageId: detail.pageId.toHexString() });
    if (recorded === 'lease-lost') return 'lease-lost';
  }
  return 'marked';
}

// ---------------------------------------------------------------------------------------------
// Intent
// ---------------------------------------------------------------------------------------------

/** The invalidation a version-changing step must publish. Large targets are named by id and a cursor, never expanded. */
export type InvalidationTarget =
  | { kind: 'page'; pageId: string }
  | { kind: 'actor'; userId: string }
  | { kind: 'policy'; policyId: string }
  /** Every actor and policy context that refers to the Role. */
  | { kind: 'role'; roleId: string }
  | { kind: 'page-transition-operation'; operationId: string };

export interface CommonIntent {
  /** The audit descriptor, or null when the kind needs no audit row. */
  audit: Record<string, unknown> | null;
  invalidation: InvalidationTarget;
}

export type CommonIntentResult =
  | { ok: true; value: CommonIntent }
  | { ok: false; code: 'audit-descriptor-missing' | 'invalidation-descriptor-missing' | 'plan-context-invalid' };

/**
 * Where an operation came from when it executes a stored permission-change plan. HTTP never supplies it: the approval
 * flow writes it into the intent it fixes at approval, and its presence is what makes an operation a plan operation.
 */
export interface PlanContext {
  planId: string;
  digest: string;
  executionId: string;
  restoreOfOperationId: string | null;
}

const PLAN_DIGEST = /^[0-9a-f]{64}$/;

export type PlanContextRead = { kind: 'absent' } | { kind: 'invalid' } | { kind: 'ok'; value: PlanContext };

export function parsePlanContext(intent: unknown): PlanContextRead {
  if (!isRecord(intent) || intent.planContext === undefined) return { kind: 'absent' };
  const raw = intent.planContext;
  if (!isRecord(raw)) return { kind: 'invalid' };
  const restore = raw.restoreOfOperationId;
  if (!isLowercaseObjectIdHex(raw.planId) || !isLowercaseObjectIdHex(raw.executionId)) return { kind: 'invalid' };
  if (typeof raw.digest !== 'string' || !PLAN_DIGEST.test(raw.digest)) return { kind: 'invalid' };
  if (restore !== null && !isLowercaseObjectIdHex(restore)) return { kind: 'invalid' };
  return { kind: 'ok', value: { planId: raw.planId, digest: raw.digest, executionId: raw.executionId, restoreOfOperationId: restore } };
}

/** The plan context of a stored operation intent, or null for a raw request (or an unreadable context, which the common parse already refused). */
export const readPlanContext = (intent: unknown): PlanContext | null => {
  const read = parsePlanContext(intent);
  return read.kind === 'ok' ? read.value : null;
};

/** Every kind's intent states whether it audits and what it invalidates; an intent that does not is refused before any state changes. */
export function parseCommonIntent(intent: unknown): CommonIntentResult {
  if (!isRecord(intent) || !('audit' in intent) || !(intent.audit === null || isRecord(intent.audit))) return { ok: false, code: 'audit-descriptor-missing' };
  const invalidation = intent.invalidation;
  const valid =
    isRecord(invalidation) &&
    ((invalidation.kind === 'page' && isLowercaseObjectIdHex(invalidation.pageId)) ||
      (invalidation.kind === 'actor' && isLowercaseObjectIdHex(invalidation.userId)) ||
      (invalidation.kind === 'policy' && isLowercaseObjectIdHex(invalidation.policyId)) ||
      (invalidation.kind === 'role' && isLowercaseObjectIdHex(invalidation.roleId)) ||
      (invalidation.kind === 'page-transition-operation' && isLowercaseObjectIdHex(invalidation.operationId)));
  if (!valid) return { ok: false, code: 'invalidation-descriptor-missing' };
  if (parsePlanContext(intent).kind === 'invalid') return { ok: false, code: 'plan-context-invalid' };
  return { ok: true, value: { audit: intent.audit as Record<string, unknown> | null, invalidation: invalidation as unknown as InvalidationTarget } };
}

// ---------------------------------------------------------------------------------------------
// Failing and completing
// ---------------------------------------------------------------------------------------------

/**
 * Finish an operation whose intent cannot be executed, before any state changed. Safe from every
 * acquired branch (created, resume, reclaim): no domain write was issued, and the immutable intent fails
 * the same way for every holder. The same key's next begin replays this failure instead of reporting busy.
 */
export async function failAuthorizationOperationInvalidIntent(
  crowi: Crowi,
  operation: Pick<AuthorizationOperationDocument, '_id'>,
  token: string,
  reason: string,
): Promise<'failed' | 'lease-lost'> {
  return failInvalidIntentRow(crowi, { id: operation._id, token, code: reason });
}

const failureCodeOf = (result: unknown): string => {
  const code = isRecord(result) ? result.code : undefined;
  return typeof code === 'string' && /^[a-z0-9-]{1,64}$/.test(code) ? code : 'unspecified';
};

async function terminalFailure(
  crowi: Crowi,
  id: Types.ObjectId,
  token: string,
  kind: 'conflict' | 'before-start',
  code: string,
): Promise<'failed' | 'lease-lost'> {
  const outcome = await terminalize(crowi, { id, token, result: { kind: 'failed', failure: { kind, code } } });
  return outcome === 'terminalized' ? 'failed' : 'lease-lost';
}

/**
 * Fail a freshly created operation as "never started". Refused (`must-resume`) when the permit was spent
 * — a domain write matched or may have — or when the durable evidence shows the operation left a trace.
 */
export async function failAuthorizationOperationBeforeStart(
  crowi: Crowi,
  operation: AuthorizationOperationDocument,
  token: string,
  permit: FreshStartPermit,
  inspect: DurableIntentEvidenceInspector,
  result: unknown,
): Promise<'failed' | 'must-resume' | 'lease-lost'> {
  if (isFreshStartPermitConsumed(permit)) return 'must-resume';
  const evidence = await inspect(crowi, operation);
  if (evidence.kind !== 'absent') return 'must-resume';
  return terminalFailure(crowi, operation._id, token, 'before-start', failureCodeOf(result));
}

/**
 * Fail an operation whose domain compare-and-set is known not to have taken effect (a conflict). Only
 * evidence that nothing was applied — nothing at all, or a prepared snapshot that never became current —
 * allows it; anything applied, or unclear, must be resumed instead.
 */
export async function failAuthorizationOperationAfterConflict(
  crowi: Crowi,
  operationId: Types.ObjectId,
  token: string,
  inspect: DurableIntentEvidenceInspector,
  result: unknown,
): Promise<'failed' | 'must-resume' | 'lease-lost'> {
  const operation = await readAuthorizationOperationPrimary(crowi, operationId);
  if (!operation) return 'lease-lost';
  const evidence = await inspect(crowi, operation);
  if (evidence.kind !== 'absent' && evidence.kind !== 'prepared-only') return 'must-resume';
  return terminalFailure(crowi, operationId, token, 'conflict', failureCodeOf(result));
}

/**
 * Write the success result — only once the audit row and the invalidation attempt are durable. Until then
 * `obligations-pending`: the operation stays pending and the next resumer continues from the progress.
 */
export async function completeAuthorizationOperation(
  crowi: Crowi,
  operationId: Types.ObjectId,
  token: string,
  result: unknown,
): Promise<'succeeded' | 'obligations-pending' | 'lease-lost'> {
  const operation = await readAuthorizationOperationPrimary(crowi, operationId);
  if (!operation || operation.state !== 'pending' || operation.lease?.token !== token) return 'lease-lost';
  const common = parseCommonIntent(operation.intent);
  const progress = readOperationProgress(operation);
  if (!common.ok) return 'obligations-pending';
  // A repaired operation ends only with the candidate its repair fixed, and only from the maintenance run.
  if (readRepairCorrelation(operation) !== null && !repairCompletionAllowed(operation, result)) return 'obligations-pending';
  if (common.value.audit !== null && progress.audit?.appended !== true) return 'obligations-pending';
  if (progress.invalidation?.accepted !== true) return 'obligations-pending';
  const outcome = await terminalize(crowi, { id: operationId, token, result });
  return outcome === 'terminalized' ? 'succeeded' : outcome === 'adopted-away' ? 'obligations-pending' : 'lease-lost';
}

/**
 * The identifying part of a restore receipt, rebuilt from a page policy plan's stored intent. A repair that finishes an
 * operation before its executor wrote a receipt still has to report, in the shape a receipt has, that none is usable.
 */
function repairReceiptFromIntent(intent: unknown): Omit<RestoreReceipt, 'repointedStatus' | 'unavailableReason' | 'pages'> | null {
  const plan = readPlanContext(intent);
  if (!plan || !isRecord(intent)) return null;
  const hex = (value: unknown): string | null => (isLowercaseObjectIdHex(value) ? value : null);
  const base = { version: 1 as const, planId: plan.planId };
  if (intent.mode === 'replace' && isRecord(intent.anchor) && isRecord(intent.policy)) {
    const anchorPageId = hex(intent.anchor.pageId);
    const policyId = hex(intent.policy.policyId);
    if (!anchorPageId || !policyId) return null;
    return {
      ...base,
      kind: 'replace',
      anchorPageId,
      policyId,
      headRevisionBefore: hex(intent.policy.expectedHeadRevision),
      headRevisionAfter: hex(intent.policy.policyRevision),
      inheritedSource: null,
    };
  }
  if ((intent.mode === 'install' || intent.mode === 'remove') && isRecord(intent.pointer) && isRecord(intent.pointer.expected)) {
    const pointer = intent.pointer;
    const expected = pointer.expected as Record<string, unknown>;
    const anchorPageId = hex(pointer.anchorPageId);
    const install = intent.mode === 'install';
    const policy = isRecord(intent.policy) ? intent.policy : null;
    const policyId = install ? hex(policy?.policyId ?? pointer.targetPolicyId) : (hex(expected.anchorPolicyId) ?? hex(pointer.targetPolicyId));
    if (!anchorPageId || !policyId) return null;
    const sourceId = install ? hex(expected.inheritedPolicyId) : hex(pointer.targetPolicyId);
    const sourceRevision = install ? hex(expected.inheritedHeadRevision) : hex(pointer.targetHeadRevision);
    return {
      ...base,
      kind: install ? 'install' : 'inherit',
      anchorPageId,
      policyId,
      headRevisionBefore: install ? hex(policy?.expectedHeadRevision) : hex(expected.anchorHeadRevision),
      headRevisionAfter: install ? hex(policy?.policyRevision) : null,
      inheritedSource: sourceId && sourceRevision ? { policyId: sourceId, headRevision: sourceRevision } : null,
    };
  }
  return null;
}

/**
 * Complete a plan operation with the restore receipt its executor wrote to the progress. The receipt rides on the
 * terminal result only (never on a repair candidate, whose nesting would exceed the envelope depth).
 */
export function completeOperationWithReceipt(
  handle: OperationHandle,
  result: Record<string, unknown>,
): Promise<'succeeded' | 'obligations-pending' | 'lease-lost'> {
  const receipt = handle.progress.restoreReceipt;
  return completeAuthorizationOperation(handle.crowi, handle.id, handle.token, isRecord(receipt) ? { ...result, restoreReceipt: receipt } : result);
}

/** Results a maintenance run may end a repaired operation with: exactly its stored candidate. */
const repairCompletionTokens = new WeakSet<object>();

/**
 * Mark `result` as the stored candidate the maintenance run is allowed to complete a repaired operation with. Only
 * `completeRepairedOperation` below creates such a marking, after it checked the capability and the candidate.
 */
function repairCompletionAllowed(operation: AuthorizationOperationDocument, result: unknown): boolean {
  if (typeof result !== 'object' || result === null || !repairCompletionTokens.has(result)) return false;
  return readOperationProgress(operation).repairRegionAdoptedAway !== true;
}

/**
 * D-3: end a repaired operation with the candidate its repair fixed. Only the maintenance capability, a candidate
 * naming that repair, its audit and invalidation done, and no adopted-away region allow it.
 */
export async function completeRepairedOperation(
  handle: OperationHandle,
  repair: Pick<RepairDispatch, 'repairOperationId' | 'capability'>,
): Promise<'succeeded' | 'obligations-pending' | 'lease-lost'> {
  if (!isRecoveryMaintenanceCapability(repair.capability)) return 'obligations-pending';
  const candidate = handle.progress.repairObligationCandidate;
  if (!isRecord(candidate) || candidate.repairOperationId !== repair.repairOperationId.toHexString() || !isRecord(candidate.result))
    return 'obligations-pending';
  if (handle.progress.repairRegionAdoptedAway === true) return 'obligations-pending';
  const result: Record<string, unknown> = { ...(candidate.result as Record<string, unknown>) };
  // A repair may have re-adopted the region, so a receipt written before it is no longer a restore source.
  const receipt = isRecord(handle.progress.restoreReceipt) ? handle.progress.restoreReceipt : repairReceiptFromIntent(handle.operation.intent);
  if (receipt) result.restoreReceipt = { ...receipt, repointedStatus: 'unavailable', unavailableReason: 'repair-completed', pages: [] };
  repairCompletionTokens.add(result);
  return completeAuthorizationOperation(handle.crowi, handle.id, handle.token, result);
}

/**
 * D-3: fix what a repaired operation ends with before any of its notifications is tried. An operation whose region a
 * repair adopted away never gets a candidate (it can only be closed as unproven); one already fixed is kept as it is.
 */
export async function prepareRepairObligations(
  handle: OperationHandle,
  context: DispatchContext,
  result: Record<string, unknown>,
): Promise<'prepared' | 'refused' | 'lease-lost'> {
  if (!isRepairContext(context, handle.operation)) return 'refused';
  if (handle.progress.repairRegionAdoptedAway === true) return 'refused';
  if (isRecord(handle.progress.repairObligationCandidate)) return 'prepared';
  const common = parseCommonIntent(handle.operation.intent);
  if (!common.ok) return 'refused';
  const candidate: RepairObligationCandidate = {
    version: 1,
    repairOperationId: (context.repair as RepairDispatch).repairOperationId.toHexString(),
    result,
    audit: common.value.audit,
    invalidation: common.value.invalidation,
  };
  const recorded = await advanceOperationProgress(handle, { firstDurableStep: true, repairObligationCandidate: candidate });
  return recorded === 'recorded' ? 'prepared' : 'lease-lost';
}

// ---------------------------------------------------------------------------------------------
// Ports and the dispatcher
// ---------------------------------------------------------------------------------------------

/** Raised by a default port that nothing has replaced: the obligation stays pending and the dispatcher reports it. */
export class PortNotRegisteredError extends Error {
  readonly port: 'audit' | 'invalidation';

  constructor(port: 'audit' | 'invalidation') {
    super(`authorization operation port not registered: ${port}`);
    this.name = 'PortNotRegisteredError';
    this.port = port;
  }
}

/**
 * The defaults every dispatcher starts from: nothing can say where a pointer belongs and nothing appends audit. The
 * invalidation port is the production one wherever a realtime invalidation runtime exists: it looks the runtime up on
 * the `crowi` of each call, so every dispatcher — admin routes and sweep, page hierarchy operations, visibility and link
 * claims, resumers — reaches the same runtime without being handed it. A process with no runtime (the CLI, a test that
 * never starts the server) still answers `PortNotRegisteredError`.
 */
export function createDefaultAuthorizationPorts(): AuthorizationOperationPorts {
  const pointerFinalResolver: PointerFinalResolver = async () => ({ kind: 'unavailable' as const });
  const hierarchyFinalResolver: HierarchyFinalResolver = async () => ({ kind: 'unavailable' as const });
  const auditAppender: AuditAppender = async () => {
    throw new PortNotRegisteredError('audit');
  };
  const production = createAuthorizationInvalidationPublisher();
  const invalidationPublisher: InvalidationPublisher = async (crowi, target) => {
    if (!crowi.authorizationInvalidation) throw new PortNotRegisteredError('invalidation');
    await production(crowi, target);
  };
  return { pointerFinalResolver, hierarchyFinalResolver, auditAppender, invalidationPublisher };
}

export type ResumeOutcome = 'completed' | 'failed' | 'pending' | 'lease-lost';

/** What the dispatcher hands a resumer besides the operation: the ports, and a way to say a default port was reached. */
export interface DispatchContext {
  readonly ports: AuthorizationOperationPorts;
  portNotRegistered(port: 'audit' | 'invalidation'): void;
  /** Present only when the stopped-maintenance repair drives an operation correlated with it. */
  readonly repair?: RepairDispatch;
  /** Present only when a data import step drives its own operation; without it no import operation advances. */
  readonly importStep?: ImportStepContext;
  /**
   * Epoch milliseconds after which a request's drive stops between Pages, gives its lease back and answers pending.
   * The sweep and the repair give none.
   */
  readonly deadline?: number;
}

/**
 * How a recovery repair drives the owner of an operation it holds: the repair's id, the maintenance capability, and the
 * checked audit the repair requires (the stored row is compared with the descriptor, never assumed from a latch).
 */
export interface RepairDispatch {
  readonly repairOperationId: Types.ObjectId;
  readonly capability: RecoveryMaintenanceCapability;
  ensureAudit(handle: OperationHandle, descriptor: Record<string, unknown>): Promise<ObligationOutcome>;
}

/** Whether a context carries a genuine maintenance repair for this operation. */
export const isRepairContext = (context: DispatchContext | undefined, operation: Pick<AuthorizationOperationDocument, 'progress'>): boolean => {
  const repair = context?.repair;
  const correlation = readRepairCorrelation(operation);
  return !!repair && isRecoveryMaintenanceCapability(repair.capability) && !!correlation && correlation.repairOperationId.equals(repair.repairOperationId);
};

export interface AuthorizationOperationResumer {
  inspectDurableIntentEvidence: DurableIntentEvidenceInspector;
  resume(crowi: Crowi, operation: AuthorizationOperationDocument, token: string, context?: DispatchContext): Promise<ResumeOutcome>;
}

/** Every known kind has a resumer; a kind added to the union without one does not compile. */
export type AuthorizationOperationResumerMap = { [K in AuthorizationOperationKind]: AuthorizationOperationResumer };

const defaultResumers = new WeakSet<object>();

function createDefaultResumer(): AuthorizationOperationResumer {
  const resumer: AuthorizationOperationResumer = {
    inspectDurableIntentEvidence: async () => ({ kind: 'absent' }),
    resume: async () => 'pending',
  };
  defaultResumers.add(resumer);
  return resumer;
}

/** Phase 1: every known kind, including `recovery-repair`, has a resumer that changes nothing and says it is not registered. */
export function createDefaultResumerMap(): AuthorizationOperationResumerMap {
  // One explicit key per kind, with no cast: a kind added to the union without a resumer here does not compile.
  return {
    'role-write': createDefaultResumer(),
    'role-delete': createDefaultResumer(),
    'membership-change': createDefaultResumer(),
    'claim-change': createDefaultResumer(),
    'policy-edit': createDefaultResumer(),
    'page-transition': createDefaultResumer(),
    'recovery-repair': createDefaultResumer(),
  };
}

export type DispatchResult =
  | { kind: 'resumed'; operationId: Types.ObjectId; outcome: ResumeOutcome }
  /** A recovery repair holds the operation: no ordinary resumer drives it. */
  | { kind: 'repair-correlated'; operationId: Types.ObjectId }
  | { kind: 'unknown-operation-kind'; operationId: Types.ObjectId; storedKind: string }
  | { kind: 'resumer-not-registered'; operationId: Types.ObjectId }
  | { kind: 'port-not-registered'; operationId: Types.ObjectId; port: 'audit' | 'invalidation' };

export interface AuthorizationOperationDispatcher {
  readonly resumers: AuthorizationOperationResumerMap;
  readonly ports: AuthorizationOperationPorts;
  /** Whether a kind has a real resumer: known, and not the phase 1 placeholder. */
  isRegistered(kind: string): boolean;
  /** Run the resumer of an operation whose lease this caller holds. A kind this code does not know is reported and left untouched. */
  dispatch(operation: AuthorizationOperationDocument, token: string, options?: { deadline?: number }): Promise<DispatchResult>;
  /** The stopped-maintenance repair drives an operation correlated with it through that operation's own resumer. */
  dispatchForRepair(operation: AuthorizationOperationDocument, token: string, repair: RepairDispatch): Promise<DispatchResult>;
}

/**
 * Build the dispatcher the admin sweep and every route share. Kinds without a registered resumer keep the
 * placeholder, and ports left out keep their fail-closed defaults, so nothing is silently skipped.
 */
export function createAuthorizationOperationDispatcher(
  crowi: Crowi,
  input: { resumers?: Partial<AuthorizationOperationResumerMap>; ports?: Partial<AuthorizationOperationPorts> } = {},
): AuthorizationOperationDispatcher {
  const resumers = { ...createDefaultResumerMap(), ...input.resumers } as AuthorizationOperationResumerMap;
  const ports: AuthorizationOperationPorts = { ...createDefaultAuthorizationPorts(), ...input.ports };
  const isRegistered = (kind: string): boolean => isKnownKind(kind) && !defaultResumers.has(resumers[kind]);

  const run = async (
    operation: AuthorizationOperationDocument,
    token: string,
    repair: RepairDispatch | undefined,
    deadline?: number,
  ): Promise<DispatchResult> => {
    if (!isKnownKind(String(operation.kind))) return { kind: 'unknown-operation-kind', operationId: operation._id, storedKind: String(operation.kind) };
    if (!isRegistered(operation.kind)) return { kind: 'resumer-not-registered', operationId: operation._id };
    let unregistered: 'audit' | 'invalidation' | null = null;
    const context: DispatchContext = {
      ports,
      portNotRegistered: (port) => {
        unregistered = unregistered ?? port;
      },
      ...(repair ? { repair } : {}),
      ...(deadline !== undefined ? { deadline } : {}),
    };
    const outcome = await resumers[operation.kind as AuthorizationOperationKind].resume(crowi, operation, token, context);
    if (unregistered !== null) return { kind: 'port-not-registered', operationId: operation._id, port: unregistered };
    return { kind: 'resumed', operationId: operation._id, outcome };
  };

  return {
    resumers,
    ports,
    isRegistered,
    async dispatch(operation, token, options) {
      // An operation a recovery repair holds is isolated from every ordinary resume path, whoever reached it.
      if (operation.kind !== 'recovery-repair' && readRepairCorrelation(operation) !== null) return { kind: 'repair-correlated', operationId: operation._id };
      return run(operation, token, undefined, options?.deadline);
    },
    async dispatchForRepair(operation, token, repair) {
      const correlation = readRepairCorrelation(operation);
      if (!isRecoveryMaintenanceCapability(repair.capability) || !correlation || !correlation.repairOperationId.equals(repair.repairOperationId))
        return { kind: 'repair-correlated', operationId: operation._id };
      return run(operation, token, repair);
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Audit and invalidation obligations
// ---------------------------------------------------------------------------------------------

export type ObligationOutcome = 'done' | 'pending' | 'port-not-registered' | 'lease-lost';

/**
 * Append the audit row once the domain state reached its target. The operation id is the row's identity,
 * so a replay after a crash converges on one row. A failed append or progress write leaves the operation
 * pending; success is reported only after the append is recorded.
 */
export async function runAuditObligation(handle: OperationHandle, context: DispatchContext): Promise<ObligationOutcome> {
  const common = parseCommonIntent(handle.operation.intent);
  if (!common.ok) return 'pending';
  if (common.value.audit === null) return 'done';
  // Under a repair the stored row itself is the evidence: compared before the latch can short-circuit anything.
  if (isRepairContext(context, handle.operation)) return (context.repair as RepairDispatch).ensureAudit(handle, common.value.audit);
  if (handle.progress.audit?.appended === true) return 'done';
  try {
    await context.ports.auditAppender(handle.crowi, { operationId: handle.id.toHexString(), audit: common.value.audit });
  } catch (err) {
    if (err instanceof PortNotRegisteredError) {
      context.portNotRegistered('audit');
      return 'port-not-registered';
    }
    return 'pending';
  }
  const recorded = await advanceOperationProgress(handle, { firstDurableStep: true, audit: { appended: true } });
  return recorded === 'recorded' ? 'done' : 'lease-lost';
}

/**
 * Publish the invalidation of the version that just changed and record that it was accepted. Delivery to
 * every replica is not a condition of success — the durable versions and the Page compare-and-set are what
 * stop a stale save — so a failure is recorded as a count and a closed code and the operation stays pending.
 */
export async function runInvalidationObligation(handle: OperationHandle, context: DispatchContext): Promise<ObligationOutcome> {
  const common = parseCommonIntent(handle.operation.intent);
  if (!common.ok) return 'pending';
  if (handle.progress.invalidation?.accepted === true) return 'done';
  const attempts = (handle.progress.invalidation?.attempts ?? 0) + 1;
  try {
    await context.ports.invalidationPublisher(handle.crowi, common.value.invalidation);
  } catch (err) {
    if (err instanceof PortNotRegisteredError) {
      context.portNotRegistered('invalidation');
      return 'port-not-registered';
    }
    const recorded = await advanceOperationProgress(handle, { invalidation: { accepted: false, attempts, lastFailureCode: 'publish-failed' } });
    return recorded === 'recorded' ? 'pending' : 'lease-lost';
  }
  const recorded = await advanceOperationProgress(handle, { firstDurableStep: true, invalidation: { accepted: true, attempts } });
  return recorded === 'recorded' ? 'done' : 'lease-lost';
}

// ---------------------------------------------------------------------------------------------
// Evidence
// ---------------------------------------------------------------------------------------------

export type SettleOptions = {
  /** What a `prepared-only` result means for this kind: a stale failure (a policy snapshot that never became head) or a state to resume (a Page transition with its own markers standing). */
  preparedOnly: 'stale-failure' | 'resume';
  /**
   * The result stored when the operation applied and stayed current, and when it applied and was later superseded.
   * Either may be deferred: a result that depends on how the operation was judged (a superseded one reporting the
   * state after it) is built only once the evidence has said which it is, after the obligations are met.
   */
  results?: { applied: SettleResult; appliedSuperseded: SettleResult };
};

export type SettleResult = Record<string, unknown> | (() => Promise<Record<string, unknown>>);

const resolveSettleResult = async (result: SettleResult | undefined, fallback: Record<string, unknown>): Promise<Record<string, unknown>> =>
  result === undefined ? fallback : typeof result === 'function' ? result() : result;

export type SettleOutcome =
  | { kind: 'succeeded'; superseded: boolean }
  | { kind: 'failed'; code: string }
  | { kind: 'pending'; reason: 'obligations' | 'resume' | 'port-not-registered' }
  | { kind: 'recovery-required'; code: string }
  | { kind: 'lease-lost' };

/**
 * Turn what the durable state says into the operation's fate. Applied (current or since superseded) is
 * one accepted mutation: finish its audit and invalidation, then succeed once — a superseded one with its
 * own result. A prepared snapshot that never became head is a stale failure for a policy and a state to
 * resume for a Page transition. Nothing yet means run the steps; evidence that cannot be judged keeps the
 * operation pending and flagged, and never guesses a success or a failure.
 */
export async function settleOperationFromEvidence(
  handle: OperationHandle,
  context: DispatchContext,
  inspect: DurableIntentEvidenceInspector,
  options: SettleOptions,
): Promise<SettleOutcome> {
  // A region a repair adopted away was never this operation's own application: nothing here may settle it a success.
  if (handle.progress.repairRegionAdoptedAway === true) return { kind: 'recovery-required', code: 'region-adopted-away' };
  const evidence: DurableIntentEvidence = await inspect(handle.crowi, handle.operation);
  switch (evidence.kind) {
    case 'applied-current':
    case 'applied-superseded': {
      const superseded = evidence.kind === 'applied-superseded';
      const recorded = await advanceOperationProgress(handle, { firstDurableStep: true });
      if (recorded === 'lease-lost') return { kind: 'lease-lost' };
      if (isRepairContext(context, handle.operation)) return settleRepairedFromEvidence(handle, context, options, superseded);
      const audit = await runAuditObligation(handle, context);
      if (audit === 'lease-lost') return { kind: 'lease-lost' };
      if (audit === 'port-not-registered') return { kind: 'pending', reason: 'port-not-registered' };
      if (audit !== 'done') return { kind: 'pending', reason: 'obligations' };
      const invalidation = await runInvalidationObligation(handle, context);
      if (invalidation === 'lease-lost') return { kind: 'lease-lost' };
      if (invalidation === 'port-not-registered') return { kind: 'pending', reason: 'port-not-registered' };
      if (invalidation !== 'done') return { kind: 'pending', reason: 'obligations' };
      const result = superseded
        ? await resolveSettleResult(options.results?.appliedSuperseded, { kind: 'applied-then-superseded' })
        : await resolveSettleResult(options.results?.applied, { kind: 'applied' });
      const done = await completeOperationWithReceipt(handle, result);
      if (done === 'lease-lost') return { kind: 'lease-lost' };
      return done === 'succeeded' ? { kind: 'succeeded', superseded } : { kind: 'pending', reason: 'obligations' };
    }
    case 'prepared-only': {
      if (options.preparedOnly === 'resume') return { kind: 'pending', reason: 'resume' };
      const failed = await terminalFailure(handle.crowi, handle.id, handle.token, 'conflict', 'stale-prepared');
      return failed === 'failed' ? { kind: 'failed', code: 'stale-prepared' } : { kind: 'lease-lost' };
    }
    case 'absent':
      return { kind: 'pending', reason: 'resume' };
    case 'indeterminate': {
      const marked = await requireRecovery(handle, evidence.code);
      return marked === 'marked' ? { kind: 'recovery-required', code: evidence.code } : { kind: 'lease-lost' };
    }
  }
}

/**
 * The repaired counterpart of the applied branch: the owner's result is resolved first and fixed as the candidate,
 * then the audit (checked against the stored row) and the invalidation are tried, and only the maintenance run ends
 * the operation with the candidate.
 */
async function settleRepairedFromEvidence(
  handle: OperationHandle,
  context: DispatchContext,
  options: SettleOptions,
  superseded: boolean,
): Promise<SettleOutcome> {
  const fixed = handle.progress.repairObligationCandidate;
  const result =
    isRecord(fixed) && isRecord(fixed.result)
      ? (fixed.result as Record<string, unknown>)
      : superseded
        ? await resolveSettleResult(options.results?.appliedSuperseded, { kind: 'applied-then-superseded' })
        : await resolveSettleResult(options.results?.applied, { kind: 'applied' });
  const prepared = await prepareRepairObligations(handle, context, result);
  if (prepared === 'lease-lost') return { kind: 'lease-lost' };
  if (prepared === 'refused') return { kind: 'recovery-required', code: 'repair-candidate-refused' };
  const audit = await runAuditObligation(handle, context);
  if (audit === 'lease-lost') return { kind: 'lease-lost' };
  if (audit === 'port-not-registered') return { kind: 'pending', reason: 'port-not-registered' };
  if (audit !== 'done') return { kind: 'pending', reason: 'obligations' };
  const invalidation = await runInvalidationObligation(handle, context);
  if (invalidation === 'lease-lost') return { kind: 'lease-lost' };
  if (invalidation === 'port-not-registered') return { kind: 'pending', reason: 'port-not-registered' };
  if (invalidation !== 'done') return { kind: 'pending', reason: 'obligations' };
  const done = await completeRepairedOperation(handle, context.repair as RepairDispatch);
  if (done === 'lease-lost') return { kind: 'lease-lost' };
  return done === 'succeeded' ? { kind: 'succeeded', superseded } : { kind: 'pending', reason: 'obligations' };
}

/** What a policy-edit operation's intent must name for its evidence to be judged. */
export interface PolicyEditEvidenceIntent {
  policyId: Types.ObjectId;
  /** The snapshot revision this operation owns. */
  policyRevision: string;
  expectedHeadRevision: string | null;
}

export function readPolicyEditIntent(operation: Pick<AuthorizationOperationDocument, 'intent'>): PolicyEditEvidenceIntent | null {
  const policy = isRecord(operation.intent) ? operation.intent.policy : undefined;
  if (!isRecord(policy)) return null;
  const { policyId, policyRevision, expectedHeadRevision } = policy;
  if (!isLowercaseObjectIdHex(policyId) || !isLowercaseObjectIdHex(policyRevision)) return null;
  if (expectedHeadRevision !== null && !isLowercaseObjectIdHex(expectedHeadRevision)) return null;
  return { policyId: new Types.ObjectId(policyId), policyRevision, expectedHeadRevision: expectedHeadRevision as string | null };
}

const POLICY_CHAIN_LIMIT = 10_000;

/**
 * Where an operation's policy snapshot stands, from the manifest it owns and the immutable chain of
 * published revisions behind the current head. The target being the head is `applied-current`; being
 * behind it on the chain is `applied-superseded`; a manifest that never reached the chain is
 * `prepared-only`; no trace at all is `absent`. A chain with a hole or a loop cannot be judged.
 */
export const inspectPolicyIntentEvidence: DurableIntentEvidenceInspector = async (crowi, operation) => {
  const policy = readPolicyEditIntent(operation);
  if (!policy) return { kind: 'indeterminate', code: 'corrupt-evidence' };
  return inspectPolicySnapshotEvidence(crowi, {
    operationId: operation._id,
    policyId: policy.policyId,
    policyRevision: policy.policyRevision,
    expectedHeadRevision: policy.expectedHeadRevision,
  });
};

/**
 * Where one owned policy snapshot stands on its policy's chain, from explicit identifiers: the snapshot revision an
 * operation owns, the policy it belongs to and the operation that must own its manifest.
 */
export async function inspectPolicySnapshotEvidence(
  crowi: Crowi,
  input: { operationId: Types.ObjectId; policyId: Types.ObjectId; policyRevision: string; expectedHeadRevision: string | null },
): Promise<DurableIntentEvidence> {
  // No manifest of its own means the operation never reached the chain, whatever the chain looks like:
  // a broken predecessor elsewhere must not turn a never-started edit into one nobody can settle.
  const targetManifest = await readSnapshotManifest(crowi, { policyId: input.policyId, policyRevision: input.policyRevision as never });
  if (!targetManifest) return { kind: 'absent' };
  if (!targetManifest.ownerOperationId?.equals(input.operationId)) return { kind: 'indeterminate', code: 'corrupt-evidence' };

  const head = await readCurrentPolicy(crowi, input.policyId);
  if (head?.headRevision === input.policyRevision) return { kind: 'applied-current' };

  const seen = new Set<string>();
  let cursor: string | null = head?.headRevision ?? null;
  while (cursor !== null) {
    if (seen.has(cursor)) return { kind: 'indeterminate', code: 'cyclic-predecessor' };
    if (seen.size >= POLICY_CHAIN_LIMIT) return { kind: 'indeterminate', code: 'corrupt-evidence' };
    seen.add(cursor);
    const manifest = await readSnapshotManifest(crowi, { policyId: input.policyId, policyRevision: cursor as never });
    if (!manifest) return { kind: 'indeterminate', code: 'missing-predecessor' };
    cursor = manifest.expectedPredecessorRevision;
    if (cursor === input.policyRevision) return { kind: 'applied-superseded' };
  }
  return { kind: 'prepared-only' };
}

export type PolicyHeadStepOutcome =
  | { kind: 'published' }
  | { kind: 'applied-superseded' }
  | { kind: 'stale-prepared' }
  | { kind: 'invalid-snapshot' }
  | { kind: 'recovery-required'; code: string }
  | { kind: 'lease-lost' };

/**
 * Move a policy's head to a complete snapshot and classify what happened. A lost race is not guessed at:
 * the chain says whether this operation's revision became head (an idempotent replay), was published and
 * then superseded (an accepted mutation, superseded), or never became head (a stale failure). The head
 * publication is repeated by a resumer after a crash, so it is safe to run again.
 */
export async function runPolicyHeadStep(
  handle: OperationHandle,
  step: { policyId: Types.ObjectId; expectedHeadRevision: string | null; ref: CompletePolicySnapshotRef },
  options: { inspect?: DurableIntentEvidenceInspector } = {},
): Promise<PolicyHeadStepOutcome> {
  const swapped = await swapHead(handle.crowi, step.policyId, step.expectedHeadRevision as never, step.ref);
  if (swapped === 'ok') {
    const recorded = await advanceOperationProgress(handle, { firstDurableStep: true });
    return recorded === 'recorded' ? { kind: 'published' } : { kind: 'lease-lost' };
  }
  if (swapped === 'invalid-snapshot') return { kind: 'invalid-snapshot' };
  if (swapped === 'missing') {
    const marked = await requireRecovery(handle, 'policy-missing');
    return marked === 'marked' ? { kind: 'recovery-required', code: 'policy-missing' } : { kind: 'lease-lost' };
  }

  const evidence = await (options.inspect ?? inspectPolicyIntentEvidence)(handle.crowi, handle.operation);
  switch (evidence.kind) {
    case 'applied-current': {
      const recorded = await advanceOperationProgress(handle, { firstDurableStep: true });
      return recorded === 'recorded' ? { kind: 'published' } : { kind: 'lease-lost' };
    }
    case 'applied-superseded': {
      const recorded = await advanceOperationProgress(handle, { firstDurableStep: true });
      return recorded === 'recorded' ? { kind: 'applied-superseded' } : { kind: 'lease-lost' };
    }
    case 'prepared-only':
      return { kind: 'stale-prepared' };
    case 'absent':
    case 'indeterminate': {
      const code = evidence.kind === 'indeterminate' ? evidence.code : 'corrupt-evidence';
      const marked = await requireRecovery(handle, code);
      return marked === 'marked' ? { kind: 'recovery-required', code } : { kind: 'lease-lost' };
    }
  }
}

export type ActorStateStepOutcome =
  /** The compare-and-set is accepted (fresh, or a replay of exactly this change); the capability may be passed to the relation writer. */
  | { kind: 'accepted'; accepted: AcceptedActorCas }
  /** The compare-and-set was refused for a domain reason; nothing was written. */
  | { kind: 'rejected'; reason: string }
  /** Exactly one generation on with a different set: another change won. Nothing of this operation applied. */
  | { kind: 'foreign-winner'; generation: number }
  /** This operation's own change had landed and was superseded; the relation rows were brought to the current snapshot. */
  | { kind: 'superseded-applied'; generation: number }
  /** Two or more generations on and no record that this operation applied: it may have been applied and superseded. Relations were reconciled and the operation flagged. */
  | { kind: 'indeterminate'; generation: number }
  | { kind: 'lease-lost' };

/**
 * Run one actor-state compare-and-set and classify its outcome. Exactly one generation ahead with a
 * different set is another operation's win — a failure. Two or more ahead is not: this operation's change
 * may have been applied and then superseded, so it is treated as applied only when its own completion was
 * recorded, and otherwise left pending for a person. In both of those cases the relation views are brought
 * to the current snapshot without a capability, since none can be minted from a read.
 */
export async function runActorStateStep(
  handle: OperationHandle,
  step: { userId: Types.ObjectId; expectedGeneration: number; cas: () => Promise<ActorCasResult>; importStep?: ImportStepContext },
): Promise<ActorStateStepOutcome> {
  const result = await step.cas();
  if (result.kind === 'accepted') {
    const recorded = await advanceOperationProgress(handle, { firstDurableStep: true, cas: { completed: true, generation: result.accepted.generation } });
    return recorded === 'recorded' ? { kind: 'accepted', accepted: result.accepted } : { kind: 'lease-lost' };
  }
  if (result.kind !== 'stale') return { kind: 'rejected', reason: result.kind === 'rejected' ? result.reason : 'destructive-confirmation-required' };

  const generation = result.generation;
  // An import never rebuilds another pair's relation rows: it stops and lets its step judge the state.
  if (step.importStep) return { kind: 'foreign-winner', generation };
  if (generation === step.expectedGeneration + 1) return { kind: 'foreign-winner', generation };
  if (generation >= step.expectedGeneration + 2) {
    await reconcileActorRelations(handle.crowi, step.userId);
    if (handle.progress.cas?.completed === true) return { kind: 'superseded-applied', generation };
    const marked = await requireRecovery(handle, 'actor-generation-advanced');
    return marked === 'marked' ? { kind: 'indeterminate', generation } : { kind: 'lease-lost' };
  }
  const marked = await requireRecovery(handle, 'actor-generation-behind');
  return marked === 'marked' ? { kind: 'indeterminate', generation } : { kind: 'lease-lost' };
}

// ---------------------------------------------------------------------------------------------
// The sweep
// ---------------------------------------------------------------------------------------------

export type SweepStageCursor<T> = { done: false; after: T | null } | { done: true };

export type AuthorizationSweepCursorV1 = {
  version: 1;
  operations: SweepStageCursor<{ until: string; id: string }>;
  markers: SweepStageCursor<{ operationId: Types.ObjectId; pageId: Types.ObjectId }>;
  revisions: SweepStageCursor<{ pageId: Types.ObjectId; revisionId: Types.ObjectId }>;
};

export type AuthorizationSweepOptions = { cursor?: AuthorizationSweepCursorV1; batchSize?: number };

export type AuthorizationSweepIssue =
  | { code: 'unknown-operation-kind'; operationId: string }
  | { code: 'resumer-not-registered' | 'port-not-registered'; operationId: string }
  | {
      code:
        | 'orphan-marker'
        | 'marker-conflict'
        | 'marker-source-mismatch'
        | 'marker-value-diverged'
        | 'marker-of-terminal-operation'
        | 'marker-of-recovery-required-operation';
      operationId: string;
      pageId: string;
    }
  | { code: 'stage-corrupt' | 'stage-conflict' | 'import-stage-pending'; pageId?: string; revisionId?: string };

export type AuthorizationSweepResult = {
  counts: { resumed: number; completed: number; pending: number; publishedRevisions: number; issues: number };
  issues: AuthorizationSweepIssue[];
  issue?: 'sweep-not-quiescent';
  nextCursor: AuthorizationSweepCursorV1 | null;
};

/** The sweep was asked to continue from a cursor it cannot use. Nothing was written. */
export class AuthorizationSweepCursorError extends Error {
  readonly code = 'sweep-cursor-invalid';

  constructor() {
    super('authorization sweep cursor is invalid');
    this.name = 'AuthorizationSweepCursorError';
  }
}

const SWEEP_DEFAULT_BATCH = 100;
const SWEEP_MAX_PASSES = 3;

const isValidIsoDate = (value: unknown): value is string =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;

function validateStageCursor(value: unknown, valid: (after: unknown) => boolean): void {
  if (!isRecord(value)) throw new AuthorizationSweepCursorError();
  if (value.done === true) return;
  if (value.done !== false) throw new AuthorizationSweepCursorError();
  if (value.after !== null && !valid(value.after)) throw new AuthorizationSweepCursorError();
}

/** Reject a malformed or unknown-version cursor before any write, including an operations cursor whose date or id is unusable. */
export function validateSweepCursor(cursor: unknown): AuthorizationSweepCursorV1 {
  if (!isRecord(cursor) || cursor.version !== 1) throw new AuthorizationSweepCursorError();
  validateStageCursor(cursor.operations, (after) => isRecord(after) && isValidIsoDate(after.until) && isLowercaseObjectIdHex(after.id));
  validateStageCursor(cursor.markers, (after) => isRecord(after) && isObjectId(after.operationId) && isObjectId(after.pageId));
  validateStageCursor(cursor.revisions, (after) => isRecord(after) && isObjectId(after.pageId) && isObjectId(after.revisionId));
  return cursor as unknown as AuthorizationSweepCursorV1;
}

export const freshSweepCursor = (): AuthorizationSweepCursorV1 => ({
  version: 1,
  operations: { done: false, after: null },
  markers: { done: false, after: null },
  revisions: { done: false, after: null },
});

const newSweepOwner = (): LeaseOwnerIdentity => `sweep:${randomBytes(8).toString('hex')}`;

interface SweepState {
  crowi: Crowi;
  dispatcher: AuthorizationOperationDispatcher;
  owner: LeaseOwnerIdentity;
  batchSize: number;
  counts: AuthorizationSweepResult['counts'];
  issues: AuthorizationSweepIssue[];
}

const pushIssue = (state: SweepState, issue: AuthorizationSweepIssue): void => {
  state.issues.push(issue);
  state.counts.issues += 1;
};

/** Reclaim one expired, resumable operation and run its resumer once. Returns whether the reclaim succeeded. */
async function resumeExpiredOperation(state: SweepState, operation: AuthorizationOperationDocument): Promise<boolean> {
  const reclaimed = await reclaimAuthorizationOperation(state.crowi, operation._id, state.owner);
  if (reclaimed.kind !== 'ok') return false;
  state.counts.resumed += 1;
  const result = await state.dispatcher.dispatch(reclaimed.operation, reclaimed.token);
  if (result.kind === 'resumed') {
    if (result.outcome === 'completed' || result.outcome === 'failed') state.counts.completed += 1;
    else state.counts.pending += 1;
  } else if (result.kind === 'port-not-registered') {
    pushIssue(state, { code: 'port-not-registered', operationId: operation._id.toHexString() });
    state.counts.pending += 1;
  }
  return true;
}

async function sweepOperationsStage(
  state: SweepState,
  cursor: SweepStageCursor<{ until: string; id: string }>,
): Promise<SweepStageCursor<{ until: string; id: string }> & { notQuiescent?: true }> {
  if (cursor.done) return cursor;
  const reported = new Set<string>();

  for (let pass = 1; pass <= SWEEP_MAX_PASSES; pass++) {
    const now = await readPrimaryServerTime(state.crowi);
    let after = pass === 1 && cursor.after ? { until: new Date(cursor.after.until), id: new Types.ObjectId(cursor.after.id) } : null;
    let reclaimedThisPass = 0;

    for (;;) {
      const page = await findExpiredPendingOperations(state.crowi, { after, limit: state.batchSize, now });
      for (const operation of page.items) {
        const id = operation._id.toHexString();
        if (!isKnownKind(String(operation.kind))) {
          if (!reported.has(id)) pushIssue(state, { code: 'unknown-operation-kind', operationId: id });
          reported.add(id);
          continue;
        }
        if (!state.dispatcher.isRegistered(operation.kind)) {
          if (!reported.has(id)) pushIssue(state, { code: 'resumer-not-registered', operationId: id });
          reported.add(id);
          continue;
        }
        // Flagged for a person, held by a recovery repair, or a data import's own (only its run resumes it): never reclaimed here.
        if (
          isImportOperation(operation) ||
          readOperationProgress(operation).recovery === 'required' ||
          (operation.kind !== 'recovery-repair' && readRepairCorrelation(operation) !== null)
        ) {
          if (!reported.has(id)) state.counts.pending += 1;
          reported.add(id);
          continue;
        }
        if (await resumeExpiredOperation(state, operation)) reclaimedThisPass += 1;
      }
      if (!page.next) break;
      after = page.next;
    }
    if (reclaimedThisPass === 0) return { done: true };
  }
  return { done: false, after: null, notQuiescent: true };
}

async function sweepMarkersStage(
  state: SweepState,
  cursor: SweepStageCursor<{ operationId: Types.ObjectId; pageId: Types.ObjectId }>,
): Promise<SweepStageCursor<{ operationId: Types.ObjectId; pageId: Types.ObjectId }>> {
  if (cursor.done) return cursor;
  const Page = state.crowi.model('Page');
  // A creation marker names its creation, not an operation: the creation's own sweep handles it, never the generic repair.
  const filter: Record<string, unknown> = {
    'accessPolicyTransition.operationId': { $exists: true },
    'accessPolicyTransition.kind': { $ne: CREATION_MARKER_KIND },
  };
  if (cursor.after) {
    filter.$or = [
      { 'accessPolicyTransition.operationId': { $gt: cursor.after.operationId } },
      { 'accessPolicyTransition.operationId': cursor.after.operationId, _id: { $gt: cursor.after.pageId } },
    ];
  }
  const rows = (await guarded('page', () =>
    Page.collection
      .find(filter, {
        projection: { _id: 1, 'accessPolicyTransition.operationId': 1 },
        sort: { 'accessPolicyTransition.operationId': 1, _id: 1 },
        limit: state.batchSize + 1,
        readPreference: 'primary',
      })
      .toArray(),
  )) as unknown as { _id: Types.ObjectId; accessPolicyTransition: { operationId: Types.ObjectId } }[];
  const batch = rows.slice(0, state.batchSize);

  const byOperation = new Map<string, { operationId: Types.ObjectId; pageIds: Types.ObjectId[] }>();
  for (const row of batch) {
    const key = row.accessPolicyTransition.operationId.toHexString();
    const group = byOperation.get(key) ?? { operationId: row.accessPolicyTransition.operationId, pageIds: [] };
    group.pageIds.push(row._id);
    byOperation.set(key, group);
  }

  const now = await readPrimaryServerTime(state.crowi);
  for (const group of byOperation.values()) await sweepMarkerGroup(state, group, now);

  const last = batch[batch.length - 1];
  if (rows.length <= state.batchSize || !last) return { done: true };
  return { done: false, after: { operationId: last.accessPolicyTransition.operationId, pageId: last._id } };
}

async function sweepMarkerGroup(state: SweepState, group: { operationId: Types.ObjectId; pageIds: Types.ObjectId[] }, now: Date): Promise<void> {
  const operationHex = group.operationId.toHexString();
  const issueFor = (code: Extract<AuthorizationSweepIssue, { pageId: string }>['code'], pageId: Types.ObjectId) =>
    pushIssue(state, { code, operationId: operationHex, pageId: pageId.toHexString() });

  const operation = await readAuthorizationOperationPrimary(state.crowi, group.operationId);
  if (!operation) {
    for (const pageId of group.pageIds) issueFor('orphan-marker', pageId);
    return;
  }
  if (!isKnownKind(String(operation.kind))) {
    pushIssue(state, { code: 'unknown-operation-kind', operationId: operationHex });
    return;
  }
  // A recovery repair's own markers carry the transition its intent fixed (D-8), read exactly like a Page transition's.
  const intent = operation.kind === 'page-transition' || operation.kind === 'recovery-repair' ? readPageTransitionIntent(operation) : null;
  const repairDomain = operation.kind === 'recovery-repair' || readRepairCorrelation(operation) !== null;

  // Load every marked Page of this operation once; a marker whose fence or kind is not the one the
  // operation's intent produces is never touched.
  const loaded: { pageId: Types.ObjectId; evidence: PageVersionEvidence }[] = [];
  for (const pageId of group.pageIds) {
    let evidence: PageVersionEvidence | null;
    try {
      evidence = await loadRawPageVersionEvidence(state.crowi, pageId);
    } catch (err) {
      if (!(err instanceof PageEvidenceMalformedError)) throw err;
      issueFor('marker-conflict', pageId);
      continue;
    }
    const marker = evidence?.accessPolicyTransition;
    if (!evidence || !marker) continue;
    // The Page was listed under this operation and is read again: if another operation took the marker over in
    // between, it is that operation's now (its own group reports it), and nothing here may act on it.
    if (!markerOwnedBy(marker, group.operationId)) continue;
    if (!intent || !markerFenceMatches(marker, { kind: intent.kind, targetDigest: intent.targetDigest, pageId })) {
      issueFor('marker-conflict', pageId);
      continue;
    }
    loaded.push({ pageId, evidence });
  }
  if (loaded.length === 0 || !intent) return;

  if (operation.state === 'pending') {
    // A flagged operation, or one a recovery repair holds, is left to the person or the maintenance run.
    if (readOperationProgress(operation).recovery === 'required' || (operation.kind !== 'recovery-repair' && readRepairCorrelation(operation) !== null)) {
      for (const { pageId } of loaded) issueFor('marker-of-recovery-required-operation', pageId);
      return;
    }
    // A live lease belongs to a holder that is still working: leave the markers and say nothing.
    if (operation.lease && operation.lease.until.getTime() > now.getTime()) return;
    if (!state.dispatcher.isRegistered(operation.kind)) {
      pushIssue(state, { code: 'resumer-not-registered', operationId: operationHex });
      return;
    }
    if (await resumeExpiredOperation(state, operation)) {
      // A resume that could not settle a Page says which one: the marker of that Page is reported, and nothing else is.
      const after = await readAuthorizationOperationPrimary(state.crowi, group.operationId);
      const progress = after ? readOperationProgress(after) : null;
      const code = progress?.recovery === 'required' ? progress.recoveryCode : undefined;
      if ((code === 'marker-value-diverged' || code === 'marker-source-mismatch') && progress?.recoveryPageId) {
        pushIssue(state, { code, operationId: operationHex, pageId: progress.recoveryPageId });
      }
    }
    return;
  }

  // A finished repair, or a finished operation a repair held: what is left is the maintenance run's, never released online.
  if (repairDomain) {
    for (const { pageId } of loaded) issueFor('marker-of-terminal-operation', pageId);
    return;
  }
  // A finished operation: release what its stored result and progress prove, or say why it cannot.
  for (const { pageId, evidence } of loaded) {
    const repaired = await repairTerminalPageTransition(state.crowi, { operation, intent, evidence, ports: state.dispatcher.ports });
    switch (repaired.kind) {
      case 'cleared':
        state.counts.completed += 1;
        break;
      case 'marker-conflict':
        issueFor('marker-conflict', pageId);
        break;
      case 'marker-of-terminal-operation':
      case 'recovery-required':
        issueFor('marker-of-terminal-operation', pageId);
        break;
      default:
        break;
    }
  }
}

/**
 * One bounded batch of the staged-Revision scan: a canonical staged Revision whose publish was lost is published
 * under its own stage id; any other staged row stays invisible and is never deleted here.
 */
async function sweepRevisionsStage(
  state: SweepState,
  cursor: SweepStageCursor<{ pageId: Types.ObjectId; revisionId: Types.ObjectId }>,
): Promise<SweepStageCursor<{ pageId: Types.ObjectId; revisionId: Types.ObjectId }>> {
  if (cursor.done) return cursor;
  const batch = await sweepStagedRevisions(state.crowi, { after: cursor.after, batchSize: state.batchSize });
  state.counts.publishedRevisions += batch.published;
  for (const issue of batch.issues) pushIssue(state, issue);
  return batch.next ? { done: false, after: batch.next } : { done: true };
}

/**
 * One administrator-invoked pass over the three things a crash can leave behind: expired operations,
 * Page markers, and staged Revisions. Nothing calls it at boot or on a timer. The operation stage walks
 * the whole expired set in `(lease.until, _id)` order against a database-clock snapshot, and repeats from
 * the start (a fresh snapshot each time) until a full pass reclaims nothing, at most three passes; if work
 * keeps appearing it says so and hands back a cursor that still carries the other stages' progress. The
 * marker stage advances one batch per invocation, and so does the Revision stage — which has nothing to do, and
 * reports done, unless the `revision-staging` arm is on.
 */
export async function sweepAuthorizationOperations(
  crowi: Crowi,
  dispatcher: AuthorizationOperationDispatcher,
  options: AuthorizationSweepOptions = {},
): Promise<AuthorizationSweepResult> {
  // The arms this process booted with decide the Revision stage; an unloaded snapshot refuses before any stage runs.
  const staging = getActivationSnapshot(crowi).arms['revision-staging'];
  const cursor = options.cursor === undefined ? freshSweepCursor() : validateSweepCursor(options.cursor);
  const batchSize = options.batchSize ?? SWEEP_DEFAULT_BATCH;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > SWEEP_DEFAULT_BATCH) throw new AuthorizationSweepCursorError();

  const state: SweepState = {
    crowi,
    dispatcher,
    owner: newSweepOwner(),
    batchSize,
    counts: { resumed: 0, completed: 0, pending: 0, publishedRevisions: 0, issues: 0 },
    issues: [],
  };

  const operations = await sweepOperationsStage(state, cursor.operations);
  const markers = await sweepMarkersStage(state, cursor.markers);
  // Revisions are staged only under the `revision-staging` arm this process booted with; without it there is
  // nothing staged to publish and the stage is done.
  const revisions = staging ? await sweepRevisionsStage(state, cursor.revisions) : ({ done: true } as const);

  const notQuiescent = 'notQuiescent' in operations && operations.notQuiescent === true;
  const nextOperations: SweepStageCursor<{ until: string; id: string }> = operations.done ? { done: true } : { done: false, after: operations.after };
  const allDone = nextOperations.done && markers.done && revisions.done;
  return {
    counts: state.counts,
    issues: state.issues,
    ...(notQuiescent ? { issue: 'sweep-not-quiescent' as const } : {}),
    nextCursor: allDone ? null : { version: 1, operations: nextOperations, markers, revisions },
  };
}
