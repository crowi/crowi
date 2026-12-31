import {
  RECOVERY_REPAIR_CODES,
  RECOVERY_REPAIR_EXPECTED_SCHEMAS,
  type RecoveryRepairCode,
  type RecoveryRepairCommand,
  type RecoveryRepairConsequence,
  type RecoveryRepairPreview,
  type RecoveryRepairResult,
} from '@crowi/api-contract';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { nullOrValue } from 'src/models/access-components';
import { type AuthorizationAuditKind, appendAuthorizationAuditEvent, readAuthorizationAuditEventByOperationId } from 'src/models/authorization-audit-event';
import {
  AuthorizationModelValidationError,
  canonicalJson,
  isObjectId,
  isRecord,
  SnapshotIntegrityError,
  sha256Hex,
} from 'src/models/authorization-model-support';
import {
  type AuthorizationOperationDocument,
  claimOperationForRepair,
  claimRepairObligations,
  isRecoveryMaintenanceCapability,
  latchRepairRegionAdoptedAway,
  markRecoveryRequired,
  type RecoveryMaintenanceCapability,
  readAuthorizationOperationByIdentity,
  readAuthorizationOperationPrimary,
  readPrimaryServerTime,
  readRepairCorrelation,
  renewLease,
  terminalize,
  validateEnvelopeField,
} from 'src/models/authorization-operation';
import { isLowercaseObjectIdHex, type LowercaseObjectIdHex, objectIdHex } from 'src/models/page-access-canonical';
import { readCurrentPolicy } from 'src/models/page-access-policy';
import { readSnapshotManifest } from 'src/models/page-access-snapshot-manifest';
import { acquirePointerOperationGate, readPointerOperationGate, releasePointerOperationGate } from 'src/models/pointer-operation-gate';
import { reconcileActorRelations } from 'src/models/user-authorization-state';
import { isImportOperation } from 'src/service/import/authority';
import { loadRawPageVersionEvidence, type PageVersionEvidence, readRequestAuthority } from 'src/service/page-authorization-evaluator';
import { indexPageInSearchByIdStrict } from 'src/util/page-search-index';
import { getActivationSnapshot } from './activation-snapshot';
import { recordRecoveryPolicyHistory } from './anchor-ops';
import { resolveRepairTarget } from './anchor-resolver';
import type { AuthorizationOperationPorts, DurableIntentEvidence, DurableIntentEvidenceInspector } from './authorization-operation-types';
import {
  type AuthorizationOperationDispatcher,
  type AuthorizationOperationResumer,
  advanceOperationProgress,
  completeAuthorizationOperation,
  completeRepairedOperation,
  createDefaultAuthorizationPorts,
  createOperationHandle,
  type DispatchContext,
  type InvalidationTarget,
  inspectPolicySnapshotEvidence,
  type ObligationOutcome,
  type OperationHandle,
  type OperationProgress,
  PortNotRegisteredError,
  type RepairDispatch,
  readOperationProgress,
  reclaimAuthorizationOperation,
  renewOperation,
  runInvalidationObligation,
  runPolicyHeadStep,
} from './authorization-operations';
import { registerBatchMoveExtension } from './batch-move-operations';
import {
  classifyMarkedPage,
  markerFenceMatches,
  markerOwnedBy,
  readPageTransitionIntent,
  readTerminalOutcomeEvidence,
  repairTerminalPageTransition,
  resolveFinalForPage,
  writePageUnderAccessTransition,
} from './page-transition';
import {
  finalizePointerOperationRepair,
  finalizeTerminalGateHolder,
  isPointerOperation,
  readPointerOperationFinal,
  readPreparedPolicySnapshotRef,
  releaseMarkerWithHistory,
  releasesInPlace,
  retirePolicyChangedLinkClaims,
} from './pointer-operation';
import { readUnpublishedImportPageIds } from './hierarchy-creation';
import { createSnapshot, type DestructiveReason, validateRecoveryManagerAddition } from './policy-bindings';
import { accessPolicyFollowedEvent, createPolicySideReader, ownTargetHistory, pointerChangeOf } from './policy-history-sides';
import {
  adoptionSourceOf,
  adoptOrphanPageMarker,
  adoptTargetDigest,
  buildAdoptionMarker,
  contentPointersAreOwn,
  countRepairReaders,
  isCreationMarker,
  isLiveRealPage,
  judgeRepairTargets,
  REPAIR_CHILD_COMMAND,
  type RepairTarget,
  readPointerHealth,
  readRecoveryPageMetadata,
  readRepairEvidence,
  repairDivergedPageUnderAccessTransition,
  repointChildKey,
  repointSinglePage,
} from './recovery-repair-page';

/**
 * The recovery repair coordinator (RFC-0026 §9, D-2 … D-10): previewing a repair, the fixed intent a repair operation
 * (Y) is accepted with, the domain of each of the seven commands, the audit every repair must leave, and the obligation
 * retry. A repair never reads a Page's content as an administrator; it repairs policies, pointers, markers and
 * operations and their leftovers.
 *
 * Every domain change runs from the stopped-maintenance CLI only: the domain entry here takes the maintenance
 * capability and the dispatcher the CLI built (`recovery-repair-maintenance.ts`), and nothing here builds one. The
 * HTTP surface and the sweep reach only `resumeRecoveryRepair` / the resumer, which finish the audit and invalidation
 * of a repair whose result is already stored and never claim, write or end anything else. This module deliberately
 * imports neither the admin operations nor the resumer registration (the registration imports the resumer from here).
 */

export type { RecoveryRepairCommand, RecoveryRepairPreview, RecoveryRepairResult } from '@crowi/api-contract';

export const RECOVERY_REPAIR_PREFIX = 'recovery.';
export const repairCommandName = (kind: RecoveryRepairCommand['kind']): string => `${RECOVERY_REPAIR_PREFIX}${kind}`;

export type RepairResolution = 'applied' | 'applied-then-superseded' | 'never-applied' | 'closed-unproven' | 'relations-reconciled';

/** What a repair stores once its domain is decided, exactly once: the result its operation ends with. */
export type RepairSettlement =
  | { outcome: 'repaired'; resolution: RepairResolution; targetOperationId?: string }
  | { outcome: 'failed'; partial: boolean; targetOperationId?: string };

/** The progress a repair operation keeps besides the common operation progress. */
export interface RecoveryRepairProgress extends OperationProgress {
  /** A close releasing this target's markers in place; kept because the claim clears the flag that allowed it. */
  releasingTargetId?: string;
  targetOperationId?: string;
  repairPhase?: 'claimed' | 'domain' | 'obligations' | 'stopped';
  repairResolution?: RepairResolution;
  repairDomainComplete?: boolean;
  repairDomainStopped?: boolean;
  repairPartial?: boolean;
  afterPageId?: string;
  repairHistoryDone?: boolean;
  repairSettlement?: RepairSettlement;
  repairPolicySnapshot?: RepairPolicyCandidate;
  /** Why the repair is still pending, as one of the closed public codes; null once nothing is pending. */
  repairPendingCode?: RecoveryRepairCode | null;
}

export type RepairPolicyCandidate = {
  policyId: string;
  policyRevision: string;
  expectedHeadRevision: string | null;
  expectedEpoch: number;
  digest: string;
  anchorPageId: string | null;
};

const readRepairProgress = (operation: Pick<AuthorizationOperationDocument, 'progress'>): RecoveryRepairProgress =>
  readOperationProgress(operation) as RecoveryRepairProgress;

const CODE_SET: ReadonlySet<string> = new Set(RECOVERY_REPAIR_CODES);
const isRepairCode = (value: unknown): value is RecoveryRepairCode => typeof value === 'string' && CODE_SET.has(value);

// ---------------------------------------------------------------------------------------------
// The fixed request
// ---------------------------------------------------------------------------------------------

/** The repair part of a repair operation's intent: the command, its expected values, the mode and the confirmation. */
export type FixedRepair = RecoveryRepairCommand & {
  mode: 'maintenance';
  confirmationDigest: string;
  expected: Record<string, string | number | null>;
  /** add-manager: the destructive confirmation the merged bindings needed, exactly as the preview reported it. */
  binding?: { digest: string; reason: DestructiveReason };
  /** repoint-page: the Page's path and the pointer the preview observed. */
  path?: string;
  observedPointer?: string | null;
};

const COMMAND_FIELDS: Record<RecoveryRepairCommand['kind'], readonly string[]> = {
  'add-manager': ['policyId', 'principalType', 'principalId'],
  'repoint-page': ['pageId', 'targetPolicyId'],
  'resume-operation': ['operationId'],
  'repair-marker': ['pageId', 'operationId'],
  'adopt-marker': ['pageId', 'operationId', 'targetPolicyId'],
  'close-unproven-operation': ['operationId'],
  'reconcile-relations': ['userId'],
};

/** Read a stored repair back; `null` when it is not a well-formed repair of a known command. */
export function readFixedRepair(operation: Pick<AuthorizationOperationDocument, 'kind' | 'intent'>): FixedRepair | null {
  if (operation.kind !== 'recovery-repair' || !isRecord(operation.intent) || !isRecord(operation.intent.repair)) return null;
  const raw = operation.intent.repair;
  const kind = raw.kind as RecoveryRepairCommand['kind'];
  const fields = COMMAND_FIELDS[kind];
  if (!fields || raw.mode !== 'maintenance' || typeof raw.confirmationDigest !== 'string' || !isRecord(raw.expected)) return null;
  const command: Record<string, unknown> = { kind };
  for (const field of fields) command[field] = raw[field];
  const expected = RECOVERY_REPAIR_EXPECTED_SCHEMAS[kind].safeParse(raw.expected);
  if (!expected.success) return null;
  for (const field of fields) {
    if (field === 'principalType' ? raw[field] !== 'role' && raw[field] !== 'user' : !isLowercaseObjectIdHex(raw[field])) return null;
  }
  const out = { ...command, mode: 'maintenance', confirmationDigest: raw.confirmationDigest, expected: raw.expected } as FixedRepair;
  if (isRecord(raw.binding) && typeof raw.binding.digest === 'string' && typeof raw.binding.reason === 'string')
    out.binding = { digest: raw.binding.digest, reason: raw.binding.reason as DestructiveReason };
  if (typeof raw.path === 'string') out.path = raw.path;
  if (raw.observedPointer === null || isLowercaseObjectIdHex(raw.observedPointer)) out.observedPointer = raw.observedPointer as string | null;
  return out;
}

/** The confirmation an operator gives: the canonical digest of the version, the command, the expected values and the consequence. */
export const repairConfirmationDigest = (input: {
  command: RecoveryRepairCommand;
  expected: Record<string, unknown>;
  consequence: RecoveryRepairConsequence;
}): string => sha256Hex(canonicalJson({ version: 1, command: input.command, expected: input.expected, consequence: input.consequence }));

// ---------------------------------------------------------------------------------------------
// D-2: preview
// ---------------------------------------------------------------------------------------------

/** What classifying a command found, before it is turned into a DTO: the preview plus what the intent needs. */
export type ClassifiedRepair = {
  preview: RecoveryRepairPreview;
  /** repoint-page: the Page's path and the pointer it holds. */
  path?: string;
  observedPointer?: string | null;
};

const notExecutable = (
  command: RecoveryRepairCommand,
  consequence: RecoveryRepairConsequence,
  code: RecoveryRepairCode,
  expected: Record<string, string | number | null>,
): ClassifiedRepair => ({
  preview: { command, expected, confirmationDigest: repairConfirmationDigest({ command, expected, consequence }), consequence, executable: false, code },
});

const executable = (
  command: RecoveryRepairCommand,
  consequence: RecoveryRepairConsequence,
  expected: Record<string, string | number | null>,
  extra: Partial<RecoveryRepairPreview> = {},
): RecoveryRepairPreview => ({
  command,
  expected,
  confirmationDigest: repairConfirmationDigest({ command, expected, consequence }),
  consequence,
  executable: true,
  ...extra,
});

const arms = (crowi: Crowi) => getActivationSnapshot(crowi).arms;
const id = (hex: string): Types.ObjectId => new Types.ObjectId(hex);

/** The pending operation a command names, and whether a repair other than the one asking holds it. */
async function readTargetOperation(crowi: Crowi, operationId: string): Promise<AuthorizationOperationDocument | null> {
  return readAuthorizationOperationPrimary(crowi, id(operationId));
}

/** Whether a repair other than `self` holds an operation and is still working on it (not parked, not finished). */
async function heldByLiveRepair(crowi: Crowi, operation: AuthorizationOperationDocument, self: Types.ObjectId | null): Promise<boolean> {
  const correlation = readRepairCorrelation(operation);
  if (!correlation || (self && correlation.repairOperationId.equals(self))) return false;
  const holder = await readAuthorizationOperationPrimary(crowi, correlation.repairOperationId);
  if (!holder || holder.state !== 'pending') return false;
  const progress = readRepairProgress(holder);
  return progress.repairDomainStopped !== true && progress.repairDomainComplete !== true;
}

/** Whether an operation still carries a marker on any Page. */
async function hasOwnMarkers(crowi: Crowi, operationId: Types.ObjectId): Promise<boolean> {
  const row = await crowi
    .model('Page')
    .collection.findOne({ 'accessPolicyTransition.operationId': operationId }, { projection: { _id: 1 }, readPreference: 'primary' });
  return row !== null;
}

/** A finished repair that still holds the gate with none of its markers left has nobody else to give it back. */
export async function releaseStrandedRepairGate(crowi: Crowi, repairId: Types.ObjectId): Promise<void> {
  const gate = await readPointerOperationGate(crowi);
  if (!gate.operationId?.equals(repairId) || (await hasOwnMarkers(crowi, repairId))) return;
  await releasePointerOperationGate(crowi, { operationId: repairId, epoch: gate.epoch });
}

/**
 * Read-only: what applying `command` now would do, the expected values the apply must echo, and the confirmation
 * digest. Nothing is written, claimed or swept; every input is read from the primary.
 */
export async function previewRecoveryRepair(crowi: Crowi, command: RecoveryRepairCommand): Promise<RecoveryRepairPreview> {
  return (await classifyRecoveryRepair(crowi, command, { countReaders: true })).preview;
}

const CONSEQUENCE_OF: Record<RecoveryRepairCommand['kind'], RecoveryRepairConsequence> = {
  'add-manager': 'grant-manage',
  'repoint-page': 'restore-pointer',
  'resume-operation': 'resume-fixed-intent',
  'repair-marker': 'release-marker',
  'adopt-marker': 'restore-pointer',
  'close-unproven-operation': 'preserve-state-retire-unknown',
  'reconcile-relations': 'rebuild-relations',
};

/** `countReaders` is for a preview: the counts are only shown, so the check right before an apply does not read them. */
export type ClassifyOptions = Readonly<{ countReaders?: boolean }>;

export async function classifyRecoveryRepair(crowi: Crowi, command: RecoveryRepairCommand, options: ClassifyOptions = {}): Promise<ClassifiedRepair> {
  try {
    return await classifyCommand(crowi, command, options);
  } catch (err) {
    // A policy whose stored scope pair is corrupt cannot be judged: a fixed code, never a raw failure.
    if (err instanceof SnapshotIntegrityError) return notExecutable(command, CONSEQUENCE_OF[command.kind], 'REPAIR_RESOLVER_UNAVAILABLE', {});
    throw err;
  }
}

async function classifyCommand(crowi: Crowi, command: RecoveryRepairCommand, options: ClassifyOptions): Promise<ClassifiedRepair> {
  switch (command.kind) {
    case 'add-manager':
      return classifyAddManager(crowi, command);
    case 'repoint-page':
      return classifyRepoint(crowi, command, options);
    case 'resume-operation':
      return classifyResume(crowi, command);
    case 'repair-marker':
      return classifyRepairMarker(crowi, command);
    case 'adopt-marker':
      return classifyAdopt(crowi, command, options);
    case 'close-unproven-operation':
      return classifyClose(crowi, command);
    case 'reconcile-relations':
      return classifyReconcile(crowi, command);
  }
}

/** The own policy of a Page an import has not published belongs to that import alone, whatever state its rows are in. */
async function isUnpublishedImportPolicy(crowi: Crowi, head: { anchorPageId: Types.ObjectId | null } | null): Promise<boolean> {
  if (!head?.anchorPageId) return false;
  return (await readUnpublishedImportPageIds(crowi, [head.anchorPageId])).size > 0;
}

async function classifyAddManager(crowi: Crowi, command: Extract<RecoveryRepairCommand, { kind: 'add-manager' }>): Promise<ClassifiedRepair> {
  const consequence = 'grant-manage' as const;
  const head = await readCurrentPolicy(crowi, id(command.policyId)).catch(() => null);
  const expected = { policyRevision: head?.headRevision ?? null, policyEpoch: head?.authorizationEpoch ?? 1 };
  if (await isUnpublishedImportPolicy(crowi, head)) return notExecutable(command, consequence, 'REPAIR_MAINTENANCE_REQUIRED', expected);
  const result = await validateRecoveryManagerAddition(crowi, {
    policyId: id(command.policyId),
    principalType: command.principalType,
    principalId: id(command.principalId),
  });
  switch (result.kind) {
    case 'ok': {
      const extra: Partial<RecoveryRepairPreview> = result.confirmation
        ? { bindingConfirmationDigest: result.confirmation.digest, confirmationReason: result.confirmation.reason }
        : {};
      return { preview: executable(command, consequence, { policyRevision: result.head.headRevision, policyEpoch: result.head.authorizationEpoch }, extra) };
    }
    case 'policy-missing':
    case 'inactive-principal':
      return notExecutable(command, consequence, 'REPAIR_TARGET_MISSING', expected);
    case 'no-witness':
      return notExecutable(command, consequence, 'REPAIR_EVIDENCE_UNPROVEN', expected);
    case 'stale':
      return notExecutable(command, consequence, 'REPAIR_PREVIEW_STALE', expected);
    default:
      return notExecutable(command, consequence, 'SNAPSHOT_REPAIR_REQUIRED', expected);
  }
}

async function classifyRepoint(
  crowi: Crowi,
  command: Extract<RecoveryRepairCommand, { kind: 'repoint-page' }>,
  options: ClassifyOptions,
): Promise<ClassifiedRepair> {
  const consequence = 'restore-pointer' as const;
  const blank = { pageGeneration: null, targetRevision: null, targetEpoch: null };
  if (!arms(crowi)['page-marker-producers']) return notExecutable(command, consequence, 'REPAIR_ARM_REQUIRED', blank);
  const meta = await readRecoveryPageMetadata(crowi, id(command.pageId));
  if (meta.kind === 'missing') return notExecutable(command, consequence, 'REPAIR_TARGET_MISSING', blank);
  if (meta.kind === 'malformed') return notExecutable(command, consequence, 'RESTORE_METADATA_REQUIRED', blank);
  const evidence = meta.evidence;
  const generation = { ...blank, pageGeneration: evidence.accessGeneration };
  if (!isLiveRealPage(evidence)) return notExecutable(command, consequence, 'RESTORE_METADATA_REQUIRED', generation);
  if (meta.markerOperationId || meta.markerMalformed) return notExecutable(command, consequence, 'REPAIR_BUSY', generation);
  if (evidence.historyTransition !== null || meta.creationReceiptState === 'prepared')
    return notExecutable(command, consequence, 'REPAIR_CHILD_PENDING', generation);
  if (!(await contentPointersAreOwn(crowi, evidence))) return notExecutable(command, consequence, 'RESTORE_METADATA_REQUIRED', generation);
  const health = await readPointerHealth(crowi, evidence);
  if (health.kind === 'unknown') return notExecutable(command, consequence, 'REPAIR_RESOLVER_UNAVAILABLE', generation);
  if (health.kind !== 'broken') return notExecutable(command, consequence, 'REPAIR_EVIDENCE_UNPROVEN', generation);
  const choice = await chooseRepairTarget(
    crowi,
    command,
    meta,
    consequence,
    generation,
    (target) => ({
      pageGeneration: evidence.accessGeneration,
      targetRevision: target.headRevision,
      targetEpoch: target.epoch,
      access: target.access,
    }),
    options,
  );
  if (choice.kind === 'refused') return choice.classified;
  return {
    preview: previewOfTarget(command, consequence, choice),
    path: evidence.path,
    observedPointer: evidence.effectiveAccessPolicyId ? objectIdHex(evidence.effectiveAccessPolicyId) : null,
  };
}

type TargetChoice =
  | { kind: 'chosen'; target: RepairTarget; expected: Record<string, string | number | null>; details: Pick<RecoveryRepairPreview, 'targets' | 'evidence'> }
  | { kind: 'refused'; classified: ClassifiedRepair };

/**
 * The target a `repoint-page` / `adopt-marker` command names, among those the Page can take, with the expected values
 * it fixes. A refusal reached this far still carries the targets and the evidence, to preview again with.
 */
async function chooseRepairTarget(
  crowi: Crowi,
  command: Extract<RecoveryRepairCommand, { kind: 'repoint-page' | 'adopt-marker' }>,
  meta: Extract<Awaited<ReturnType<typeof readRecoveryPageMetadata>>, { kind: 'readable' }>,
  consequence: RecoveryRepairConsequence,
  blank: Record<string, string | number | null>,
  expectedOf: (target: RepairTarget) => Record<string, string | number | null>,
  options: ClassifyOptions,
): Promise<TargetChoice> {
  const judged = await judgeRepairTargets(crowi, meta);
  const readers = options.countReaders
    ? await countRepairReaders(
        crowi,
        judged.targets.map((target) => target.bindings),
      )
    : null;
  const details: Pick<RecoveryRepairPreview, 'targets' | 'evidence'> = {
    targets: judged.targets.map((target, index) => ({
      policyId: objectIdHex(target.policyId),
      source: target.source,
      access: target.access,
      bindings: target.bindings ? [...target.bindings] : null,
      ...(readers ? { readers: readers[index] } : {}),
    })),
    evidence: {
      ...(await readRepairEvidence(crowi, { pageId: meta.evidence.pageId, path: meta.evidence.path, ownPolicyId: judged.ownPolicyId })),
      unusableOwnPolicyId: judged.unusableOwnPolicyId ? objectIdHex(judged.unusableOwnPolicyId) : null,
    },
  };
  const refuse = (code: RecoveryRepairCode, expected: Record<string, string | number | null>): TargetChoice => {
    const refused = notExecutable(command, consequence, code, expected);
    return { kind: 'refused', classified: { preview: { ...refused.preview, ...details } } };
  };
  if (judged.refused) return refuse(judged.refused, blank);
  const target = judged.targets.find((candidate) => candidate.policyId.equals(id(command.targetPolicyId)));
  if (target) return { kind: 'chosen', target, expected: expectedOf(target), details };
  // The named target cannot be chosen now: the refusal names the one to preview again with.
  const fallback = judged.targets.find((candidate) => candidate.source === 'inherited') ?? judged.targets[0];
  return refuse('REPAIR_PREVIEW_STALE', { ...expectedOf(fallback), canonicalTargetPolicyId: objectIdHex(fallback.policyId) });
}

const previewOfTarget = (
  command: RecoveryRepairCommand,
  consequence: RecoveryRepairConsequence,
  choice: Extract<TargetChoice, { kind: 'chosen' }>,
): RecoveryRepairPreview =>
  executable(command, consequence, choice.expected, {
    ...choice.details,
    ...(choice.target.access === 'may-widen' ? { code: 'REPAIR_ACCESS_MAY_WIDEN' as const } : {}),
  });

/** Recovery codes of a re-flagged operation that another repair command (an adoption, a metadata restore, a close) must settle. */
const PARK_CODES: ReadonlySet<string> = new Set([
  'marker-value-diverged',
  'marker-source-mismatch',
  'marker-conflict',
  'marker-final-unknown',
  'corrupt-evidence',
  'missing-predecessor',
  'cyclic-predecessor',
  'actor-generation-advanced',
  'actor-generation-behind',
  'external-key-write-uncertain',
  'policy-missing',
  'region-pointer-missing',
  'malformed-page-evidence',
  'snapshot-incomplete',
  'snapshot-invalid',
  'policy-scope-taken',
  'region-not-stable',
  'visibility-domain-write',
  'anchor-history-rejected',
  'region-adopted-away',
]);

async function classifyResume(crowi: Crowi, command: Extract<RecoveryRepairCommand, { kind: 'resume-operation' }>): Promise<ClassifiedRepair> {
  const consequence = 'resume-fixed-intent' as const;
  const expected = { operationId: command.operationId };
  const target = await readTargetOperation(crowi, command.operationId);
  if (!target || target.state !== 'pending') return notExecutable(command, consequence, 'REPAIR_TARGET_MISSING', expected);
  if (target.kind === 'recovery-repair' || isImportOperation(target)) return notExecutable(command, consequence, 'REPAIR_MAINTENANCE_REQUIRED', expected);
  const progress = readRepairProgress(target);
  if (!(AUTHORIZATION_KINDS as readonly string[]).includes(String(target.kind)) || progress.repairRegionAdoptedAway === true)
    return notExecutable(command, consequence, 'REPAIR_EVIDENCE_UNPROVEN', expected);
  if (await heldByLiveRepair(crowi, target, null)) return notExecutable(command, consequence, 'REPAIR_BUSY', expected);
  return { preview: executable(command, consequence, expected) };
}

const AUTHORIZATION_KINDS = ['role-write', 'role-delete', 'membership-change', 'claim-change', 'policy-edit', 'page-transition'] as const;

async function classifyRepairMarker(crowi: Crowi, command: Extract<RecoveryRepairCommand, { kind: 'repair-marker' }>): Promise<ClassifiedRepair> {
  const consequence = 'release-marker' as const;
  const meta = await readRecoveryPageMetadata(crowi, id(command.pageId));
  const blank = { pageGeneration: null, operationId: command.operationId };
  if (meta.kind === 'missing') return notExecutable(command, consequence, 'REPAIR_TARGET_MISSING', blank);
  if (meta.kind === 'malformed') return notExecutable(command, consequence, 'RESTORE_METADATA_REQUIRED', blank);
  const expected = { pageGeneration: meta.evidence.accessGeneration, operationId: command.operationId };
  if (!meta.markerOperationId || objectIdHex(meta.markerOperationId) !== command.operationId)
    return notExecutable(command, consequence, 'REPAIR_PREVIEW_STALE', expected);
  if (meta.markerMalformed || !meta.marker) return notExecutable(command, consequence, 'REPAIR_EVIDENCE_UNPROVEN', expected);
  if (isCreationMarker(meta.marker)) return notExecutable(command, consequence, 'REPAIR_CHILD_PENDING', expected);
  const target = await readTargetOperation(crowi, command.operationId);
  if (!target) return notExecutable(command, consequence, 'REPAIR_TARGET_MISSING', expected);
  if (target.kind === 'recovery-repair' || target.state === 'pending') return notExecutable(command, consequence, 'REPAIR_MAINTENANCE_REQUIRED', expected);
  const judged = await judgeTerminalMarker(crowi, target, meta.evidence);
  if (judged.kind !== 'repairable') return notExecutable(command, consequence, judged.code, expected);
  return { preview: executable(command, consequence, expected) };
}

type TerminalMarkerJudgement = { kind: 'repairable'; how: 'never-applied' | 'applied' } | { kind: 'refused'; code: RecoveryRepairCode };

/**
 * Whether a finished operation's marker on one Page can be released by `repair-marker`: never applied (a failure that
 * latched nothing, the Page still at its source), or applied (the Page at the operation's fixed final). A Page that is
 * neither, or an operation whose result proves neither, is for the adoption.
 */
async function judgeTerminalMarker(crowi: Crowi, operation: AuthorizationOperationDocument, evidence: PageVersionEvidence): Promise<TerminalMarkerJudgement> {
  if (!(AUTHORIZATION_KINDS as readonly string[]).includes(String(operation.kind))) return { kind: 'refused', code: 'REPAIR_EVIDENCE_UNPROVEN' };
  const marker = evidence.accessPolicyTransition;
  const intent = readPageTransitionIntent(operation);
  if (!marker || !markerOwnedBy(marker, operation._id) || !intent) return { kind: 'refused', code: 'REPAIR_EVIDENCE_UNPROVEN' };
  const proven = readTerminalOutcomeEvidence(operation);
  if (proven === 'unproven') return { kind: 'refused', code: 'REPAIR_EVIDENCE_UNPROVEN' };
  if (proven === 'never-applied') {
    return classifyMarkedPage(evidence, marker, intent.kind, null) === 'source'
      ? { kind: 'repairable', how: 'never-applied' }
      : { kind: 'refused', code: 'REPAIR_EVIDENCE_UNPROVEN' };
  }
  const final = isPointerOperation(operation)
    ? await readPointerOperationFinal(crowi, operation, { pageId: evidence.pageId, evidence, marker })
    : (await resolveFinalForPage(crowi, intent, { _id: evidence.pageId, path: evidence.path }, createDefaultAuthorizationPorts())).final;
  if (!final) return { kind: 'refused', code: 'REPAIR_RESOLVER_UNAVAILABLE' };
  return classifyMarkedPage(evidence, marker, intent.kind, final) === 'final'
    ? { kind: 'repairable', how: 'applied' }
    : { kind: 'refused', code: 'REPAIR_EVIDENCE_UNPROVEN' };
}

/**
 * Whether a marker is one the adoption is for: its operation is missing, of a kind this build does not know, finished
 * without proving the Page's state, or the marker is not the one its operation's rule produces. A recovery repair's own
 * marker and a creation's never are.
 */
async function adoptionPremise(
  crowi: Crowi,
  meta: Extract<Awaited<ReturnType<typeof readRecoveryPageMetadata>>, { kind: 'readable' }>,
  target: AuthorizationOperationDocument | null,
  self: Types.ObjectId | null,
): Promise<RecoveryRepairCode | null> {
  if (!target) return null;
  if (target.kind === 'recovery-repair') return 'REPAIR_MAINTENANCE_REQUIRED';
  if (!(AUTHORIZATION_KINDS as readonly string[]).includes(String(target.kind))) return null;
  if (meta.markerMalformed || !meta.marker) return null;
  const intent = readPageTransitionIntent(target);
  if (!intent) return null;
  if (!markerFenceMatches(meta.marker, { kind: intent.kind, targetDigest: intent.targetDigest, pageId: meta.evidence.pageId })) return null;
  const progress = readRepairProgress(target);
  if (target.state === 'pending') {
    if (isRecord(progress.repairObligationCandidate)) return 'REPAIR_BUSY';
    if (await heldByLiveRepair(crowi, target, self)) return 'REPAIR_BUSY';
    // A pending operation is adopted from only once a person must look at it, or once a repair began adopting its region.
    return progress.recovery === 'required' || progress.repairRegionAdoptedAway === true ? null : 'REPAIR_BUSY';
  }
  const judged = await judgeTerminalMarker(crowi, target, meta.evidence);
  return judged.kind === 'repairable' ? 'REPAIR_EVIDENCE_UNPROVEN' : null;
}

async function classifyAdopt(
  crowi: Crowi,
  command: Extract<RecoveryRepairCommand, { kind: 'adopt-marker' }>,
  options: ClassifyOptions,
): Promise<ClassifiedRepair> {
  const consequence = 'restore-pointer' as const;
  const blank = { pageGeneration: null, operationId: command.operationId, targetRevision: null, targetEpoch: null };
  if (!arms(crowi)['page-marker-producers']) return notExecutable(command, consequence, 'REPAIR_ARM_REQUIRED', blank);
  const meta = await readRecoveryPageMetadata(crowi, id(command.pageId));
  if (meta.kind === 'missing') return notExecutable(command, consequence, 'REPAIR_TARGET_MISSING', blank);
  if (meta.kind === 'malformed') return notExecutable(command, consequence, 'RESTORE_METADATA_REQUIRED', blank);
  const evidence = meta.evidence;
  const generation = { ...blank, pageGeneration: evidence.accessGeneration };
  if (!meta.markerOperationId || objectIdHex(meta.markerOperationId) !== command.operationId)
    return notExecutable(command, consequence, 'REPAIR_PREVIEW_STALE', generation);
  if (isCreationMarker(meta.marker)) return notExecutable(command, consequence, 'REPAIR_CHILD_PENDING', generation);
  if (!Number.isSafeInteger(evidence.accessGeneration + 2)) return notExecutable(command, consequence, 'RESTORE_METADATA_REQUIRED', generation);
  const target = await readTargetOperation(crowi, command.operationId);
  const premise = await adoptionPremise(crowi, meta, target, null);
  if (premise) return notExecutable(command, consequence, premise, generation);
  if (!isLiveRealPage(evidence)) return notExecutable(command, consequence, 'RESTORE_METADATA_REQUIRED', generation);
  if (evidence.historyTransition !== null || meta.creationReceiptState === 'prepared')
    return notExecutable(command, consequence, 'REPAIR_CHILD_PENDING', generation);
  if (!(await contentPointersAreOwn(crowi, evidence))) return notExecutable(command, consequence, 'RESTORE_METADATA_REQUIRED', generation);
  const choice = await chooseRepairTarget(
    crowi,
    command,
    meta,
    consequence,
    generation,
    (target) => ({
      pageGeneration: evidence.accessGeneration,
      operationId: command.operationId,
      targetRevision: target.headRevision,
      targetEpoch: target.epoch,
      access: target.access,
    }),
    options,
  );
  if (choice.kind === 'refused') return choice.classified;
  const gate = await readPointerOperationGate(crowi);
  if (gate.operationId && !gate.operationId.equals(id(command.operationId))) {
    return { preview: { ...notExecutable(command, consequence, 'REPAIR_BUSY', choice.expected).preview, ...choice.details } };
  }
  return { preview: previewOfTarget(command, consequence, choice) };
}

async function classifyClose(crowi: Crowi, command: Extract<RecoveryRepairCommand, { kind: 'close-unproven-operation' }>): Promise<ClassifiedRepair> {
  const consequence = 'preserve-state-retire-unknown' as const;
  const expected = { operationId: command.operationId };
  const target = await readTargetOperation(crowi, command.operationId);
  if (!target || target.state !== 'pending') return notExecutable(command, consequence, 'REPAIR_TARGET_MISSING', expected);
  if (target.kind === 'recovery-repair' || isImportOperation(target)) return notExecutable(command, consequence, 'REPAIR_MAINTENANCE_REQUIRED', expected);
  registerBatchMoveExtension();
  if (!releasesInPlace(target)) {
    if (await hasOwnMarkers(crowi, target._id)) return notExecutable(command, consequence, 'REPAIR_CHILD_PENDING', expected);
    const gate = await readPointerOperationGate(crowi);
    if (gate.operationId?.equals(target._id)) return notExecutable(command, consequence, 'REPAIR_CHILD_PENDING', expected);
  }
  if (await heldByLiveRepair(crowi, target, null)) return notExecutable(command, consequence, 'REPAIR_BUSY', expected);
  return { preview: executable(command, consequence, expected) };
}

async function classifyReconcile(crowi: Crowi, command: Extract<RecoveryRepairCommand, { kind: 'reconcile-relations' }>): Promise<ClassifiedRepair> {
  const consequence = 'rebuild-relations' as const;
  const expected = { userId: command.userId };
  const user = await crowi.model('User').findById(id(command.userId)).select('_id').read('primary').lean().exec();
  if (!user) return notExecutable(command, consequence, 'REPAIR_TARGET_MISSING', expected);
  return { preview: executable(command, consequence, expected) };
}

// ---------------------------------------------------------------------------------------------
// D-3: the intent, the audit template and the invalidation
// ---------------------------------------------------------------------------------------------

type AuditTargetHex = { policyId?: string; pageId?: string; operationId?: string; userId?: string };

const auditTargetOf = (command: RecoveryRepairCommand): AuditTargetHex => {
  switch (command.kind) {
    case 'add-manager':
      return { policyId: command.policyId };
    case 'repoint-page':
      return { pageId: command.pageId, policyId: command.targetPolicyId };
    case 'resume-operation':
    case 'close-unproven-operation':
      return { operationId: command.operationId };
    case 'repair-marker':
      return { pageId: command.pageId, operationId: command.operationId };
    case 'adopt-marker':
      return { pageId: command.pageId, operationId: command.operationId, policyId: command.targetPolicyId };
    case 'reconcile-relations':
      return { userId: command.userId };
  }
};

const invalidationOf = (command: RecoveryRepairCommand): InvalidationTarget => {
  switch (command.kind) {
    case 'add-manager':
      return { kind: 'policy', policyId: command.policyId };
    case 'repoint-page':
    case 'repair-marker':
    case 'adopt-marker':
      return { kind: 'page', pageId: command.pageId };
    case 'reconcile-relations':
      return { kind: 'actor', userId: command.userId };
    case 'resume-operation':
    case 'close-unproven-operation':
      return { kind: 'page-transition-operation', operationId: command.operationId };
  }
};

/**
 * The fixed intent a repair operation is accepted with. The audit template is server-built and complete except for
 * the outcome, which only the stored settlement decides; `audit: null` keeps the generic appender away from it, never
 * meaning the repair owes no audit. An adoption fixes its own Page transition here, before anything is written.
 */
export function buildRecoveryRepairIntent(input: {
  command: RecoveryRepairCommand;
  expected: Record<string, string | number | null>;
  confirmationDigest: string;
  actorId: Types.ObjectId;
  at: Date;
  binding?: { digest: string; reason: DestructiveReason };
  path?: string;
  observedPointer?: string | null;
}): Record<string, unknown> {
  const { command } = input;
  const repair: Record<string, unknown> = {
    ...command,
    expected: input.expected,
    mode: 'maintenance',
    confirmationDigest: input.confirmationDigest,
    ...(input.binding ? { binding: input.binding } : {}),
    ...(input.path !== undefined ? { path: input.path } : {}),
    ...(input.observedPointer !== undefined ? { observedPointer: input.observedPointer } : {}),
  };
  const intent: Record<string, unknown> = {
    repair,
    audit: null,
    repairAudit: {
      at: input.at.toISOString(),
      actorId: objectIdHex(input.actorId),
      kind: 'recovery.repair',
      target: auditTargetOf(command),
      detail: command.kind,
    },
    invalidation: invalidationOf(command),
  };
  if (command.kind === 'adopt-marker') {
    const expected = input.expected as { pageGeneration: number; targetRevision: string; targetEpoch: number };
    intent.transition = {
      kind: 'pointer',
      region: { kind: 'pages', pageIds: [command.pageId] },
      targetDigest: adoptTargetDigest({
        pageId: id(command.pageId),
        oldOperationId: id(command.operationId),
        targetPolicyId: id(command.targetPolicyId),
        expectedRevision: expected.targetRevision,
        expectedEpoch: expected.targetEpoch,
        expectedGeneration: expected.pageGeneration,
      }),
    };
  }
  return intent;
}

// ---------------------------------------------------------------------------------------------
// D-3: the audit, compared with the stored row
// ---------------------------------------------------------------------------------------------

/** An audit descriptor as it is compared: ids lowercase hex, the time an ISO string, a missing detail as null. */
export type ComparableAuditDescriptor = {
  at: string;
  /** `null` only on a data import's system row. */
  actorId: string | null;
  kind: string;
  target: Record<string, string>;
  outcome: string;
  detail?: string | null;
};

export type AuditEvidenceOutcome = 'done' | 'conflict' | 'pending' | 'port-not-registered' | 'unproven';

const normalizeTarget = (target: Record<string, unknown>): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(target)) {
    if (value === undefined || value === null) continue;
    out[key] = isObjectId(value) ? objectIdHex(value) : String(value);
  }
  return out;
};

const sameTarget = (a: Record<string, string>, b: Record<string, string>): boolean =>
  canonicalJson(Object.fromEntries(Object.entries(a).sort())) === canonicalJson(Object.fromEntries(Object.entries(b).sort()));

/**
 * D-3: the audit row an operation id names must be exactly the descriptor this operation's owner fixed. A row already
 * there is compared field by field (time, actor, kind, target, outcome, detail); a row missing is appended and read
 * back from the primary before it counts, so neither a latch nor an `existing` answer stands in for the row itself.
 */
export async function ensureRecoveryAuditEvidence(
  crowi: Crowi,
  input: { operationId: string; descriptor: ComparableAuditDescriptor | null; append: () => Promise<void> },
): Promise<AuditEvidenceOutcome> {
  if (!input.descriptor) return 'unproven';
  const descriptor = input.descriptor;
  const matches = (row: Awaited<ReturnType<typeof readAuthorizationAuditEventByOperationId>>): boolean =>
    !!row &&
    row.at.toISOString() === descriptor.at &&
    (row.actorId === null ? descriptor.actorId === null : objectIdHex(row.actorId) === descriptor.actorId) &&
    row.kind === descriptor.kind &&
    sameTarget(normalizeTarget(row.target as Record<string, unknown>), normalizeTarget(descriptor.target)) &&
    row.outcome === descriptor.outcome &&
    (row.detail ?? null) === (descriptor.detail ?? null);
  const existing = await readAuthorizationAuditEventByOperationId(crowi, input.operationId);
  if (existing) return matches(existing) ? 'done' : 'conflict';
  try {
    await input.append();
  } catch (err) {
    return err instanceof PortNotRegisteredError ? 'port-not-registered' : 'pending';
  }
  const reread = await readAuthorizationAuditEventByOperationId(crowi, input.operationId);
  if (!reread) return 'pending';
  return matches(reread) ? 'done' : 'conflict';
}

/** The repair's own audit descriptor: the template fixed at accept time and the outcome its settlement decided. */
function repairAuditDescriptor(operation: AuthorizationOperationDocument, settlement: RepairSettlement): ComparableAuditDescriptor | null {
  const intent = isRecord(operation.intent) ? operation.intent : null;
  const template = intent && isRecord(intent.repairAudit) ? intent.repairAudit : null;
  if (!template || typeof template.at !== 'string' || !isLowercaseObjectIdHex(template.actorId) || template.kind !== 'recovery.repair') return null;
  if (!isRecord(template.target) || typeof template.detail !== 'string') return null;
  for (const value of Object.values(template.target)) if (!isLowercaseObjectIdHex(value)) return null;
  return {
    at: template.at,
    actorId: template.actorId,
    kind: 'recovery.repair',
    target: template.target as Record<string, string>,
    outcome: settlement.outcome === 'repaired' ? 'succeeded' : 'failed',
    detail: template.detail,
  };
}

const appendRepairAudit = (crowi: Crowi, operationId: string, descriptor: ComparableAuditDescriptor) => async () => {
  const target: Record<string, Types.ObjectId> = {};
  for (const [key, value] of Object.entries(descriptor.target)) target[key] = id(value);
  await appendAuthorizationAuditEvent(crowi, {
    operationId,
    at: new Date(descriptor.at),
    actorId: descriptor.actorId === null ? null : id(descriptor.actorId),
    kind: descriptor.kind as AuthorizationAuditKind,
    target,
    outcome: descriptor.outcome as 'succeeded' | 'failed',
    ...(descriptor.detail ? { detail: descriptor.detail } : {}),
  });
};

/** An admin descriptor as stored in an intent or a candidate, in comparable form; null when it is not one. */
export function comparableDescriptorOf(raw: unknown): ComparableAuditDescriptor | null {
  if (!isRecord(raw) || typeof raw.at !== 'string' || (raw.actorId !== null && typeof raw.actorId !== 'string') || typeof raw.kind !== 'string') return null;
  if (!isRecord(raw.target)) return null;
  if (typeof raw.outcome !== 'string') return null;
  const target: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw.target)) if (typeof value === 'string') target[key] = value;
  return { at: raw.at, actorId: raw.actorId, kind: raw.kind, target, outcome: raw.outcome, detail: typeof raw.detail === 'string' ? raw.detail : null };
}

// ---------------------------------------------------------------------------------------------
// The stored result
// ---------------------------------------------------------------------------------------------

const resultOfSettlement = (settlement: RepairSettlement): Record<string, unknown> =>
  settlement.outcome === 'repaired'
    ? { kind: 'repaired', resolution: settlement.resolution, ...(settlement.targetOperationId ? { targetOperationId: settlement.targetOperationId } : {}) }
    : {
        kind: 'failed',
        failure: { kind: 'conflict', code: 'repair-incomplete' },
        partial: settlement.partial,
        ...(settlement.targetOperationId ? { targetOperationId: settlement.targetOperationId } : {}),
      };

const RESOLUTIONS: readonly RepairResolution[] = ['applied', 'applied-then-superseded', 'never-applied', 'closed-unproven', 'relations-reconciled'];

/** The public DTO of a repair operation, from its stored state alone: nothing of its intent, and only closed codes. */
export function repairResultOf(operation: AuthorizationOperationDocument): RecoveryRepairResult {
  const operationId = objectIdHex(operation._id);
  const result = isRecord(operation.result) ? operation.result : {};
  if (operation.state === 'succeeded' && result.kind === 'repaired' && RESOLUTIONS.includes(result.resolution as RepairResolution)) {
    return {
      operationId,
      outcome: 'repaired',
      resolution: result.resolution as RepairResolution,
      ...(isLowercaseObjectIdHex(result.targetOperationId) ? { targetOperationId: result.targetOperationId } : {}),
    };
  }
  if (operation.state !== 'pending') return { operationId, outcome: 'failed', code: 'REPAIR_INCOMPLETE', partial: result.partial !== false };
  const progress = readRepairProgress(operation);
  // A repair that stopped without repairing answers `pending` until its notification is sent: say how it will end.
  const ends = readSettlement(progress)?.outcome === 'failed' ? { expectedOutcome: 'failed' as const } : {};
  if (progress.repairPendingCode && isRepairCode(progress.repairPendingCode))
    return { operationId, outcome: 'pending', code: progress.repairPendingCode, ...ends };
  if (isRecord(progress.repairSettlement)) return { operationId, outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING', ...ends };
  return { operationId, outcome: 'pending', code: 'REPAIR_MAINTENANCE_REQUIRED' };
}

/** A stored repair, by id, as its public DTO; `null` for an id that names no repair. */
/** A repair still pending because another run holds it. */
export const busyRepairResult = (operationId: string): RecoveryRepairResult => ({ operationId, outcome: 'pending', code: 'REPAIR_BUSY' });

export async function readRecoveryRepairResult(crowi: Crowi, repairOperationId: Types.ObjectId): Promise<RecoveryRepairResult | null> {
  const operation = await readAuthorizationOperationPrimary(crowi, repairOperationId);
  if (!operation || operation.kind !== 'recovery-repair') return null;
  return repairResultOf(operation);
}

const readSettlement = (progress: RecoveryRepairProgress): RepairSettlement | null => {
  const raw = progress.repairSettlement;
  if (!isRecord(raw)) return null;
  if (raw.outcome === 'repaired' && RESOLUTIONS.includes(raw.resolution as RepairResolution)) return raw as RepairSettlement;
  if (raw.outcome === 'failed' && typeof raw.partial === 'boolean') return raw as RepairSettlement;
  return null;
};

/** Record why the repair is still pending, as a closed code; a settled repair's code is cleared. */
export async function recordPendingCode(handle: OperationHandle, code: RecoveryRepairCode | null): Promise<'recorded' | 'lease-lost'> {
  if (((handle.progress as RecoveryRepairProgress).repairPendingCode ?? null) === code) return 'recorded';
  return advanceOperationProgress(handle, { repairPendingCode: code });
}

/**
 * Store the repair's outcome exactly once, with the latch that says which it is: the domain completed, or it stopped
 * (which is not a success). A settlement already stored is kept, whatever this caller would have decided.
 */
export async function storeRepairSettlement(handle: OperationHandle, settlement: RepairSettlement): Promise<'stored' | 'lease-lost'> {
  const progress = handle.progress as RecoveryRepairProgress;
  if (readSettlement(progress)) return 'stored';
  const patch: Partial<RecoveryRepairProgress> =
    settlement.outcome === 'repaired'
      ? {
          repairSettlement: settlement,
          repairDomainComplete: true,
          repairResolution: settlement.resolution,
          repairPhase: 'obligations',
          repairPendingCode: null,
        }
      : { repairSettlement: settlement, repairDomainStopped: true, repairPartial: settlement.partial, repairPhase: 'stopped', repairPendingCode: null };
  return (await advanceOperationProgress(handle, { firstDurableStep: true, ...patch })) === 'recorded' ? 'stored' : 'lease-lost';
}

// ---------------------------------------------------------------------------------------------
// D-3 / D-9: the obligation-only driver (HTTP, sweep, flag-less CLI)
// ---------------------------------------------------------------------------------------------

export type ObligationRun = { kind: 'done'; result: RecoveryRepairResult } | { kind: 'pending'; result: RecoveryRepairResult } | { kind: 'lease-lost' };

/**
 * Finish what a repair whose outcome is stored still owes: its own audit (always compared with the stored row) and its
 * invalidation, then its stored result. A repair whose domain is not decided gets nothing here but, when its target
 * operation carries an obligation candidate this repair fixed, that operation's audit and invalidation — never its
 * terminal result, which only the next maintenance run writes.
 */
export async function runRepairObligations(handle: OperationHandle, context: DispatchContext): Promise<ObligationRun> {
  const crowi = handle.crowi;
  const progress = handle.progress as RecoveryRepairProgress;
  const settlement = readSettlement(progress);
  if (!settlement) {
    // The domain is the maintenance run's: only a candidate this repair fixed on its target gets its obligations here.
    await runCandidateObligations(crowi, handle, context);
    return { kind: 'pending', result: { operationId: objectIdHex(handle.id), outcome: 'pending', code: 'REPAIR_MAINTENANCE_REQUIRED' } };
  }
  const descriptor = repairAuditDescriptor(handle.operation, settlement);
  const yHex = objectIdHex(handle.id);
  const audit = await ensureRecoveryAuditEvidence(crowi, {
    operationId: yHex,
    descriptor,
    append: descriptor ? appendRepairAudit(crowi, yHex, descriptor) : async () => undefined,
  });
  if (audit !== 'done') {
    const code: RecoveryRepairCode =
      audit === 'conflict' ? 'REPAIR_AUDIT_CONFLICT' : audit === 'unproven' ? 'REPAIR_EVIDENCE_UNPROVEN' : 'AUTHORIZATION_INVALIDATION_PENDING';
    if ((await recordPendingCode(handle, code)) === 'lease-lost') return { kind: 'lease-lost' };
    return { kind: 'pending', result: repairResultOf(handle.operation) };
  }
  if (progress.audit?.appended !== true && (await advanceOperationProgress(handle, { audit: { appended: true } })) === 'lease-lost')
    return { kind: 'lease-lost' };
  const invalidation = await runInvalidationObligation(handle, context);
  if (invalidation === 'lease-lost') return { kind: 'lease-lost' };
  if (invalidation !== 'done') {
    if ((await recordPendingCode(handle, 'AUTHORIZATION_INVALIDATION_PENDING')) === 'lease-lost') return { kind: 'lease-lost' };
    return { kind: 'pending', result: repairResultOf(handle.operation) };
  }
  if ((await recordPendingCode(handle, null)) === 'lease-lost') return { kind: 'lease-lost' };
  const done = await completeAuthorizationOperation(crowi, handle.id, handle.token, resultOfSettlement(settlement));
  if (done === 'lease-lost') return { kind: 'lease-lost' };
  const after = await readAuthorizationOperationPrimary(crowi, handle.id);
  if (!after) return { kind: 'lease-lost' };
  return done === 'succeeded' ? { kind: 'done', result: repairResultOf(after) } : { kind: 'pending', result: repairResultOf(after) };
}

/**
 * The audit and invalidation of the target operation this repair fixed a candidate on, under that operation's own
 * obligation-only lease. Its domain, its correlation and its recovery flag are left exactly as they are.
 */
async function runCandidateObligations(crowi: Crowi, repair: OperationHandle, context: DispatchContext): Promise<void> {
  const targetHex = (repair.progress as RecoveryRepairProgress).targetOperationId;
  if (!isLowercaseObjectIdHex(targetHex)) return;
  const claimed = await claimRepairObligations(crowi, {
    id: id(targetHex),
    repairOperationId: repair.id,
    owner: `repair-obligations:${objectIdHex(repair.id)}`,
  });
  if (claimed.kind !== 'claimed') return;
  const target = createOperationHandle(crowi, claimed.operation, claimed.token);
  const candidate = target.progress.repairObligationCandidate;
  if (!isRecord(candidate) || candidate.repairOperationId !== objectIdHex(repair.id) || candidate.version !== 1) return;
  if (candidate.audit !== null && target.progress.audit?.appended !== true) {
    const descriptor = comparableDescriptorOf(candidate.audit);
    const outcome = await ensureRecoveryAuditEvidence(crowi, {
      operationId: targetHex,
      descriptor,
      append: () => context.ports.auditAppender(crowi, { operationId: targetHex, audit: candidate.audit }),
    });
    if (outcome !== 'done') {
      if (outcome === 'conflict') await recordPendingCode(repair, 'REPAIR_AUDIT_CONFLICT');
      return;
    }
    if ((await advanceOperationProgress(target, { firstDurableStep: true, audit: { appended: true } })) === 'lease-lost') return;
  }
  await runInvalidationObligation(target, context);
}

/**
 * The HTTP and flag-less CLI entry: take the repair's lease (an expired one; a live one is busy) and run the
 * obligation-only driver once. `null` for an id that names no repair.
 */
export async function resumeRecoveryRepair(
  crowi: Crowi,
  context: { ports: AuthorizationOperationPorts; owner?: string },
  repairOperationId: Types.ObjectId,
): Promise<RecoveryRepairResult | null> {
  const operation = await readAuthorizationOperationPrimary(crowi, repairOperationId);
  if (!operation || operation.kind !== 'recovery-repair') return null;
  if (operation.state !== 'pending') return repairResultOf(operation);
  const reclaimed = await reclaimAuthorizationOperation(crowi, repairOperationId, context.owner ?? `repair-obligations:${objectIdHex(new Types.ObjectId())}`);
  if (reclaimed.kind !== 'ok') {
    const current = await readAuthorizationOperationPrimary(crowi, repairOperationId);
    if (!current) return null;
    const dto = repairResultOf(current);
    return dto.outcome === 'pending' ? busyRepairResult(dto.operationId) : dto;
  }
  const handle = createOperationHandle(crowi, reclaimed.operation, reclaimed.token);
  const run = await runRepairObligations(handle, { ports: context.ports, portNotRegistered: () => undefined });
  if (run.kind === 'lease-lost') {
    const current = await readAuthorizationOperationPrimary(crowi, repairOperationId);
    return current ? repairResultOf(current) : null;
  }
  return run.result;
}

/**
 * The `recovery-repair` resumer every dispatcher registers: the obligation-only driver and nothing else. A domain
 * resume is never reachable from a dispatcher; it needs the maintenance entry.
 */
export function createRecoveryRepairResumer(options: { ports?: AuthorizationOperationPorts } = {}): AuthorizationOperationResumer {
  return {
    inspectDurableIntentEvidence: async (): Promise<DurableIntentEvidence> => ({ kind: 'absent' }),
    async resume(crowi, operation, token, context) {
      const effective: DispatchContext = context ?? { ports: options.ports ?? createDefaultAuthorizationPorts(), portNotRegistered: () => undefined };
      const run = await runRepairObligations(createOperationHandle(crowi, operation, token), effective);
      if (run.kind === 'lease-lost') return 'lease-lost';
      if (run.kind === 'done') return run.result.outcome === 'failed' ? 'failed' : 'completed';
      return 'pending';
    },
  };
}

// ---------------------------------------------------------------------------------------------
// D-6: the add-manager evidence
// ---------------------------------------------------------------------------------------------

const readPolicyCandidate = (progress: RecoveryRepairProgress): RepairPolicyCandidate | null => {
  const raw = progress.repairPolicySnapshot;
  if (!isRecord(raw) || !isLowercaseObjectIdHex(raw.policyId) || !isLowercaseObjectIdHex(raw.policyRevision) || typeof raw.digest !== 'string') return null;
  if (raw.expectedHeadRevision !== null && !isLowercaseObjectIdHex(raw.expectedHeadRevision)) return null;
  return raw as RepairPolicyCandidate;
};

/**
 * Where an add-manager repair's own snapshot stands: the repair kind, its fixed candidate, and a complete manifest this
 * repair owns with the candidate's digest are required before the chain is asked; a repair with no candidate yet has
 * written nothing. The repair intent is never dressed up as a policy edit.
 */
export const inspectRecoveryPolicyEvidence: DurableIntentEvidenceInspector = async (crowi, operation) => {
  const fixed = readFixedRepair(operation);
  if (!fixed || fixed.kind !== 'add-manager') return { kind: 'indeterminate', code: 'corrupt-evidence' };
  const candidate = readPolicyCandidate(readRepairProgress(operation));
  if (!candidate || candidate.policyId !== fixed.policyId) return candidate ? { kind: 'indeterminate', code: 'corrupt-evidence' } : { kind: 'absent' };
  const manifest = await readSnapshotManifest(crowi, { policyId: id(candidate.policyId), policyRevision: candidate.policyRevision as LowercaseObjectIdHex });
  if (manifest && (!manifest.ownerOperationId?.equals(operation._id) || (manifest.state === 'complete' && manifest.bindingDigest !== candidate.digest)))
    return { kind: 'indeterminate', code: 'corrupt-evidence' };
  if (manifest && manifest.state !== 'complete') return { kind: 'prepared-only' };
  return inspectPolicySnapshotEvidence(crowi, {
    operationId: operation._id,
    policyId: id(candidate.policyId),
    policyRevision: candidate.policyRevision,
    expectedHeadRevision: candidate.expectedHeadRevision,
  });
};

// ---------------------------------------------------------------------------------------------
// The domain (maintenance only)
// ---------------------------------------------------------------------------------------------

/** What the maintenance entry hands the coordinator. Built only by `recovery-repair-maintenance.ts`. */
export interface RepairMaintenanceDeps {
  readonly capability: RecoveryMaintenanceCapability;
  readonly dispatcher: AuthorizationOperationDispatcher;
  /** The audit a known target operation must leave, checked by its owner's own rule. */
  readAuditDescriptor(operation: AuthorizationOperationDocument): { kind: 'descriptor'; descriptor: unknown } | { kind: 'none' } | { kind: 'invalid' };
}

export type RepairDomainOutcome = { kind: 'settled'; settlement: RepairSettlement } | { kind: 'pending'; code: RecoveryRepairCode } | { kind: 'lease-lost' };

const settled = (settlement: RepairSettlement): RepairDomainOutcome => ({ kind: 'settled', settlement });
const pending = (code: RecoveryRepairCode): RepairDomainOutcome => ({ kind: 'pending', code });
const LEASE_LOST: RepairDomainOutcome = { kind: 'lease-lost' };

/**
 * The repair dispatch a target operation's owner is driven with: the repair, the capability, and the audit checked
 * against the stored row through the owner's own descriptor rule.
 */
export function repairDispatchFor(repair: OperationHandle, deps: RepairMaintenanceDeps): RepairDispatch {
  return {
    repairOperationId: repair.id,
    capability: deps.capability,
    async ensureAudit(target, descriptor): Promise<ObligationOutcome> {
      const own = deps.readAuditDescriptor(target.operation);
      if (own.kind !== 'descriptor' || canonicalJson(own.descriptor) !== canonicalJson(descriptor)) {
        await recordPendingCode(repair, 'REPAIR_EVIDENCE_UNPROVEN');
        return 'pending';
      }
      const targetHex = objectIdHex(target.id);
      const outcome = await ensureRecoveryAuditEvidence(target.crowi, {
        operationId: targetHex,
        descriptor: comparableDescriptorOf(descriptor),
        append: () => deps.dispatcher.ports.auditAppender(target.crowi, { operationId: targetHex, audit: descriptor }),
      });
      if (outcome === 'port-not-registered') return 'port-not-registered';
      if (outcome !== 'done') {
        if (outcome === 'conflict') await recordPendingCode(repair, 'REPAIR_AUDIT_CONFLICT');
        return 'pending';
      }
      return (await advanceOperationProgress(target, { firstDurableStep: true, audit: { appended: true } })) === 'recorded' ? 'done' : 'lease-lost';
    },
  };
}

const repairContextOf = (repair: OperationHandle, deps: RepairMaintenanceDeps): DispatchContext => ({
  ports: deps.dispatcher.ports,
  portNotRegistered: () => undefined,
  repair: repairDispatchFor(repair, deps),
});

export type TargetClaim =
  | { kind: 'claimed'; operation: AuthorizationOperationDocument; token: string }
  | { kind: 'terminal'; operation: AuthorizationOperationDocument }
  | { kind: 'missing' }
  | { kind: 'busy' };

/**
 * D-4: take a target operation for this repair. A target another repair holds is handed over only when that repair is
 * parked, finished, or done with its domain, and neither holds a live lease; a live one keeps it.
 */
export async function claimTargetForRepair(repair: OperationHandle, deps: RepairMaintenanceDeps, targetId: Types.ObjectId): Promise<TargetClaim> {
  const crowi = repair.crowi;
  const current = await readAuthorizationOperationPrimary(crowi, targetId);
  if (!current) return { kind: 'missing' };
  if (current.state !== 'pending') return { kind: 'terminal', operation: current };
  if (isImportOperation(current)) return { kind: 'busy' };
  const correlation = readRepairCorrelation(current);
  let replace: Types.ObjectId | undefined;
  if (correlation && !correlation.repairOperationId.equals(repair.id)) {
    const holder = await readAuthorizationOperationPrimary(crowi, correlation.repairOperationId);
    if (holder && holder.state === 'pending') {
      const progress = readRepairProgress(holder);
      if (progress.repairDomainStopped !== true && progress.repairDomainComplete !== true) return { kind: 'busy' };
      const now = await readPrimaryServerTime(crowi);
      if (holder.lease && holder.lease.until.getTime() > now.getTime()) return { kind: 'busy' };
    }
    replace = correlation.repairOperationId;
  }
  if ((await renewOperation(repair)) === 'lease-lost') return { kind: 'busy' };
  const claimed = await claimOperationForRepair(crowi, {
    id: targetId,
    repairOperationId: repair.id,
    owner: `repair:${objectIdHex(repair.id)}`,
    capability: deps.capability,
    ...(replace ? { replaceRepairOperationId: replace } : {}),
  });
  switch (claimed.kind) {
    case 'claimed':
      return { kind: 'claimed', operation: claimed.operation, token: claimed.token };
    case 'terminal':
      return { kind: 'terminal', operation: claimed.operation };
    case 'missing':
      return { kind: 'missing' };
    default:
      return { kind: 'busy' };
  }
}

/**
 * What a finished target operation's result says this repair resolved. A failure is reported as never applied only
 * when its own evidence proves it; one that applied anything, or proves nothing, is a partial failure.
 */
function resolutionOfTarget(operation: AuthorizationOperationDocument): RepairSettlement {
  const targetOperationId = objectIdHex(operation._id);
  const result = isRecord(operation.result) ? operation.result : {};
  if (operation.state === 'succeeded') {
    return { outcome: 'repaired', resolution: result.kind === 'applied-then-superseded' ? 'applied-then-superseded' : 'applied', targetOperationId };
  }
  const failure = isRecord(result.failure) ? result.failure : {};
  if (failure.code === 'repair-closed-unproven') return { outcome: 'repaired', resolution: 'closed-unproven', targetOperationId };
  if (readTerminalOutcomeEvidence(operation) === 'never-applied') return { outcome: 'repaired', resolution: 'never-applied', targetOperationId };
  return { outcome: 'failed', partial: true, targetOperationId };
}

const recordTarget = async (repair: OperationHandle, targetId: Types.ObjectId): Promise<boolean> =>
  (repair.progress as RecoveryRepairProgress).targetOperationId === objectIdHex(targetId) ||
  (await advanceOperationProgress(repair, { targetOperationId: objectIdHex(targetId), repairPhase: 'claimed' })) === 'recorded';

/** Run the domain of one repair from where its progress stands. Maintenance only: the capability is checked first. */
export async function runRecoveryRepairDomain(repair: OperationHandle, deps: RepairMaintenanceDeps): Promise<RepairDomainOutcome> {
  if (!isRecoveryMaintenanceCapability(deps.capability)) return pending('REPAIR_MAINTENANCE_REQUIRED');
  const fixed = readFixedRepair(repair.operation);
  if (!fixed) return settled({ outcome: 'failed', partial: false });
  switch (fixed.kind) {
    case 'reconcile-relations':
      return reconcileRelations(repair, fixed);
    case 'add-manager':
      return addManager(repair, fixed);
    case 'repoint-page':
      return repointPage(repair, deps, fixed);
    case 'resume-operation':
      return resumeOwnedOperation(repair, deps, id(fixed.operationId));
    case 'repair-marker':
      return repairMarker(repair, deps, fixed);
    case 'adopt-marker':
      return adoptMarker(repair, deps, fixed);
    case 'close-unproven-operation':
      // The maintenance entry closes an operation itself; reaching here means its own step decided nothing.
      return pending('REPAIR_MAINTENANCE_REQUIRED');
  }
}

async function reconcileRelations(repair: OperationHandle, fixed: Extract<FixedRepair, { kind: 'reconcile-relations' }>): Promise<RepairDomainOutcome> {
  if ((await renewOperation(repair)) === 'lease-lost') return LEASE_LOST;
  await reconcileActorRelations(repair.crowi, id(fixed.userId));
  return settled({ outcome: 'repaired', resolution: 'relations-reconciled' });
}

async function addManager(repair: OperationHandle, fixed: Extract<FixedRepair, { kind: 'add-manager' }>): Promise<RepairDomainOutcome> {
  const crowi = repair.crowi;
  const expected = fixed.expected as { policyRevision: string | null; policyEpoch: number };
  const policyId = id(fixed.policyId);
  const finish = async (resolution: RepairResolution, candidate: RepairPolicyCandidate): Promise<RepairDomainOutcome> => {
    const history = await recordRecoveryPolicyHistory(repair, {
      policyId,
      anchorPageId: candidate.anchorPageId ? id(candidate.anchorPageId) : null,
      actorId: id(repair.operation.actorKey),
      expectedHeadRevision: candidate.expectedHeadRevision as LowercaseObjectIdHex | null,
      policyRevision: candidate.policyRevision as LowercaseObjectIdHex,
    });
    if (history === 'lease-lost') return LEASE_LOST;
    if (history === 'pending') return pending('REPAIR_CHILD_PENDING');
    return settled({ outcome: 'repaired', resolution });
  };

  if (await isUnpublishedImportPolicy(crowi, await readCurrentPolicy(crowi, policyId))) return pending('REPAIR_MAINTENANCE_REQUIRED');

  // Own evidence first: an applied snapshot of this repair is never published again, whatever the head reads now.
  const own = await inspectRecoveryPolicyEvidence(crowi, repair.operation);
  const stored = readPolicyCandidate(repair.progress as RecoveryRepairProgress);
  if ((own.kind === 'applied-current' || own.kind === 'applied-superseded') && stored)
    return finish(own.kind === 'applied-current' ? 'applied' : 'applied-then-superseded', stored);
  if (own.kind === 'indeterminate') return pending('REPAIR_EVIDENCE_UNPROVEN');

  let candidate = stored;
  const validated = await validateRecoveryManagerAddition(crowi, {
    policyId,
    expectedRevision: (candidate ? candidate.expectedHeadRevision : expected.policyRevision) as LowercaseObjectIdHex | null,
    expectedEpoch: candidate ? candidate.expectedEpoch : expected.policyEpoch,
    principalType: fixed.principalType,
    principalId: id(fixed.principalId),
  });
  if (validated.kind !== 'ok') {
    // The head moved under a candidate that is complete already: its own manifest still publishes over the fixed predecessor.
    if (!candidate) return settled({ outcome: 'failed', partial: false });
  } else if (
    validated.confirmation &&
    (!fixed.binding || fixed.binding.digest !== validated.confirmation.digest || fixed.binding.reason !== validated.confirmation.reason)
  ) {
    return settled({ outcome: 'failed', partial: false });
  }
  if (!candidate) {
    if (validated.kind !== 'ok') return settled({ outcome: 'failed', partial: false });
    candidate = {
      policyId: fixed.policyId,
      policyRevision: objectIdHex(new Types.ObjectId()),
      expectedHeadRevision: validated.head.headRevision,
      expectedEpoch: validated.head.authorizationEpoch,
      digest: validated.digest,
      anchorPageId: validated.head.anchorPageId ? objectIdHex(validated.head.anchorPageId) : null,
    };
    if ((await advanceOperationProgress(repair, { firstDurableStep: true, repairPolicySnapshot: candidate, repairPhase: 'domain' })) === 'lease-lost')
      return LEASE_LOST;
  }
  let ref = await readPreparedPolicySnapshotRef(crowi, {
    policyId,
    policyRevision: candidate.policyRevision as LowercaseObjectIdHex,
    ownerOperationId: repair.id,
    expectedHeadRevision: candidate.expectedHeadRevision as LowercaseObjectIdHex | null,
  });
  if (!ref) {
    // A half-written snapshot resumes only from the fixed predecessor and the selected principal, at the same digest.
    if (validated.kind !== 'ok' || validated.digest !== candidate.digest) return settled({ outcome: 'failed', partial: false });
    if ((await renewOperation(repair)) === 'lease-lost') return LEASE_LOST;
    const snapshot = await createSnapshot(crowi, {
      policyId,
      policyRevision: candidate.policyRevision as LowercaseObjectIdHex,
      ownerOperationId: repair.id,
      expectedHeadRevision: candidate.expectedHeadRevision as LowercaseObjectIdHex | null,
      bindings: validated.bindings,
      scope: validated.scope,
      confirmation: validated.confirmation
        ? { destructive: true, digest: validated.confirmation.digest, reason: validated.confirmation.reason }
        : { destructive: false },
    });
    if (snapshot.kind !== 'complete') return settled({ outcome: 'failed', partial: false });
    ref = snapshot.ref;
  }
  const head = await readCurrentPolicy(crowi, policyId);
  if (!head) return pending('REPAIR_TARGET_MISSING');
  if (head.headRevision === candidate.expectedHeadRevision && head.authorizationEpoch !== candidate.expectedEpoch)
    return settled({ outcome: 'failed', partial: false });
  if ((await renewOperation(repair)) === 'lease-lost') return LEASE_LOST;
  const step = await runPolicyHeadStep(
    repair,
    { policyId, expectedHeadRevision: candidate.expectedHeadRevision, ref },
    { inspect: inspectRecoveryPolicyEvidence },
  );
  switch (step.kind) {
    case 'published':
      return finish('applied', candidate);
    case 'applied-superseded':
      return finish('applied-then-superseded', candidate);
    case 'stale-prepared':
    case 'invalid-snapshot':
      return settled({ outcome: 'failed', partial: false });
    case 'recovery-required':
      return pending('REPAIR_EVIDENCE_UNPROVEN');
    case 'lease-lost':
      return LEASE_LOST;
  }
}

async function repointPage(
  repair: OperationHandle,
  deps: RepairMaintenanceDeps,
  fixed: Extract<FixedRepair, { kind: 'repoint-page' }>,
): Promise<RepairDomainOutcome> {
  const crowi = repair.crowi;
  const expected = fixed.expected as { pageGeneration: number; targetRevision: string; targetEpoch: number; access?: string };
  const known = (repair.progress as RecoveryRepairProgress).targetOperationId;
  if (isLowercaseObjectIdHex(known)) {
    const child = await readAuthorizationOperationPrimary(crowi, id(known));
    if (child && child.state !== 'pending') return settleRepointChild(child);
  }
  if (typeof fixed.path !== 'string' || fixed.observedPointer === undefined) return settled({ outcome: 'failed', partial: false });
  // An access confirmed without the acknowledgement is judged again before the child begins.
  const unjudged = expected.access !== 'may-widen' && !(await hasRepointChild(crowi, repair));
  if (unjudged && !(await mayApplyUnacknowledged(crowi, id(fixed.pageId), id(fixed.targetPolicyId)))) return settled({ outcome: 'failed', partial: false });
  const context = repairContextOf(repair, deps);
  const outcome = await repointSinglePage(crowi, {
    repair,
    pageId: id(fixed.pageId),
    path: fixed.path,
    observedPointer: fixed.observedPointer ? id(fixed.observedPointer) : null,
    expectedGeneration: expected.pageGeneration,
    target: { policyId: id(fixed.targetPolicyId), headRevision: expected.targetRevision },
    actorId: id(repair.operation.actorKey),
    capability: deps.capability,
    context,
    claim: (childId) => claimTargetForRepair(repair, deps, childId),
  });
  switch (outcome.kind) {
    case 'lease-lost':
      return LEASE_LOST;
    case 'terminal':
      return settleRepointChild(outcome.operation);
    case 'pending': {
      const child = isLowercaseObjectIdHex((repair.progress as RecoveryRepairProgress).targetOperationId)
        ? await readAuthorizationOperationPrimary(crowi, id((repair.progress as RecoveryRepairProgress).targetOperationId as string))
        : null;
      // A child that finished with its obligations already done is ended here, by this maintenance run.
      if (child && child.state === 'pending' && isRecord(readOperationProgress(child).repairObligationCandidate)) {
        const ended = await endCandidateTarget(repair, deps, child._id);
        if (ended) return ended;
        return pending('AUTHORIZATION_INVALIDATION_PENDING');
      }
      return pending(
        outcome.code === 'resolver-unavailable'
          ? 'REPAIR_RESOLVER_UNAVAILABLE'
          : outcome.code === 'obligations'
            ? 'AUTHORIZATION_INVALIDATION_PENDING'
            : 'REPAIR_BUSY',
      );
    }
  }
}

/** Whether this repair already began its re-point: the child's identity is derived from the repair, recorded or not. */
async function hasRepointChild(crowi: Crowi, repair: OperationHandle): Promise<boolean> {
  if (isLowercaseObjectIdHex((repair.progress as RecoveryRepairProgress).targetOperationId)) return true;
  const child = await readAuthorizationOperationByIdentity(crowi, {
    actorKey: repair.operation.actorKey,
    command: REPAIR_CHILD_COMMAND,
    idempotencyKey: repointChildKey(repair.id),
  });
  return child !== null;
}

/** Whether a target an older repair fixed can still be chosen and does not widen who can read the Page. */
async function mayApplyUnacknowledged(crowi: Crowi, pageId: Types.ObjectId, targetPolicyId: Types.ObjectId): Promise<boolean> {
  const meta = await readRecoveryPageMetadata(crowi, pageId);
  if (meta.kind !== 'readable') return false;
  const judged = await judgeRepairTargets(crowi, meta);
  return judged.targets.some((target) => target.policyId.equals(targetPolicyId) && target.access !== 'may-widen');
}

function settleRepointChild(child: AuthorizationOperationDocument): RepairDomainOutcome {
  const targetOperationId = objectIdHex(child._id);
  if (child.state === 'succeeded') return settled({ outcome: 'repaired', resolution: 'applied', targetOperationId });
  // Refused before its marker (the Page or the target moved, the actor is no longer an administrator): nothing applied.
  const progress = readOperationProgress(child);
  const partial = progress.firstDurableStep === true || progress.applyStarted === true;
  return settled({ outcome: 'failed', partial, targetOperationId });
}

/**
 * End a target operation whose domain is done and whose candidate's obligations are met, with exactly the candidate.
 * `null` when it cannot be ended now (its obligations are still owed, or its lease is live).
 */
async function endCandidateTarget(repair: OperationHandle, deps: RepairMaintenanceDeps, targetId: Types.ObjectId): Promise<RepairDomainOutcome | null> {
  const claimed = await claimTargetForRepair(repair, deps, targetId);
  if (claimed.kind === 'terminal') return settled(resolutionOfTarget(claimed.operation));
  if (claimed.kind !== 'claimed') return null;
  const target = createOperationHandle(repair.crowi, claimed.operation, claimed.token);
  const context = repairContextOf(repair, deps);
  const audit = target.progress.repairObligationCandidate?.audit;
  if (audit !== null && audit !== undefined && target.progress.audit?.appended !== true) {
    const outcome = await context.repair?.ensureAudit(target, audit);
    if (outcome !== 'done') return null;
  }
  if (target.progress.invalidation?.accepted !== true) {
    const invalidation = await runInvalidationObligation(target, context);
    if (invalidation !== 'done') return null;
  }
  const done = await completeRepairedOperation(target, context.repair as RepairDispatch);
  if (done === 'lease-lost') return LEASE_LOST;
  if (done !== 'succeeded') return null;
  const after = await readAuthorizationOperationPrimary(repair.crowi, targetId);
  return after && after.state !== 'pending' ? settled(resolutionOfTarget(after)) : null;
}

/** An audit refusal this run recorded while driving a target's owner: it outranks the generic pending code. */
const auditCodeOf = (repair: OperationHandle): RecoveryRepairCode | null => {
  const code = (repair.progress as RecoveryRepairProgress).repairPendingCode;
  return code === 'REPAIR_AUDIT_CONFLICT' || code === 'REPAIR_EVIDENCE_UNPROVEN' ? code : null;
};

/**
 * D-4 / D-5 / D-7: resume a known pending operation with its own owner under this repair. A diverged Page of a pointer
 * or hierarchy operation is first written to its fixed final under its own marker; anything that needs another
 * command parks this repair so the next one can take the operation over. Maintenance only.
 */
async function resumeOwnedOperation(repair: OperationHandle, deps: RepairMaintenanceDeps, targetId: Types.ObjectId): Promise<RepairDomainOutcome> {
  const crowi = repair.crowi;
  const before = await readAuthorizationOperationPrimary(crowi, targetId);
  if (!before) return settled({ outcome: 'failed', partial: false });
  if (before.state !== 'pending') {
    return (repair.progress as RecoveryRepairProgress).targetOperationId === objectIdHex(targetId)
      ? settled(resolutionOfTarget(before))
      : settled({ outcome: 'failed', partial: false, targetOperationId: objectIdHex(targetId) });
  }
  const beforeProgress = readOperationProgress(before);
  if (before.kind === 'recovery-repair' || beforeProgress.repairRegionAdoptedAway === true)
    return settled({ outcome: 'failed', partial: false, targetOperationId: objectIdHex(targetId) });
  if (isRecord(beforeProgress.repairObligationCandidate)) {
    const ended = await endCandidateTarget(repair, deps, targetId);
    return ended ?? pending(auditCodeOf(repair) ?? 'AUTHORIZATION_INVALIDATION_PENDING');
  }
  const claimed = await claimTargetForRepair(repair, deps, targetId);
  if (claimed.kind === 'terminal') return settled(resolutionOfTarget(claimed.operation));
  if (claimed.kind === 'missing') return settled({ outcome: 'failed', partial: false });
  if (claimed.kind === 'busy') return pending('REPAIR_BUSY');
  if (!(await recordTarget(repair, targetId))) return LEASE_LOST;
  if ((await advanceOperationProgress(repair, { firstDurableStep: true, repairPartial: true })) === 'lease-lost') return LEASE_LOST;

  // D-5: one diverged Page of a pointer or hierarchy operation, written to its fixed final under its own marker.
  if (beforeProgress.recoveryCode === 'marker-value-diverged' && isLowercaseObjectIdHex(beforeProgress.recoveryPageId)) {
    const intent = readPageTransitionIntent(before);
    if (intent && (intent.kind === 'pointer' || intent.kind === 'hierarchy') && isPointerOperation(before)) {
      const pageId = id(beforeProgress.recoveryPageId);
      const observed = await loadRawPageVersionEvidence(crowi, pageId).catch(() => null);
      if (observed) {
        const written = await repairDivergedPageUnderAccessTransition(crowi, {
          operationId: targetId,
          token: claimed.token,
          pageId,
          observed,
          capability: deps.capability,
        });
        if (written === 'lease-lost') return LEASE_LOST;
        if (written === 'resolver-unavailable') return pending('REPAIR_RESOLVER_UNAVAILABLE');
        if (written !== 'written') return park(repair, deps, claimed.token, targetId, 'marker-value-diverged');
      }
    }
  }

  const dispatched = await deps.dispatcher.dispatchForRepair(claimed.operation, claimed.token, repairDispatchFor(repair, deps));
  if (dispatched.kind === 'unknown-operation-kind' || dispatched.kind === 'resumer-not-registered')
    return settled({ outcome: 'failed', partial: true, targetOperationId: objectIdHex(targetId) });
  const after = await readAuthorizationOperationPrimary(crowi, targetId);
  if (!after) return settled({ outcome: 'failed', partial: true, targetOperationId: objectIdHex(targetId) });
  if (after.state !== 'pending') return settled(resolutionOfTarget(after));
  const progress = readOperationProgress(after);
  if (isRecord(progress.repairObligationCandidate)) return pending(auditCodeOf(repair) ?? 'AUTHORIZATION_INVALIDATION_PENDING');
  if (progress.recovery === 'required') {
    if (PARK_CODES.has(String(progress.recoveryCode))) return parkStopped(repair, targetId);
    return pending(progress.recoveryCode === 'pointer-final-unavailable' ? 'REPAIR_RESOLVER_UNAVAILABLE' : 'REPAIR_BUSY');
  }
  return pending('REPAIR_BUSY');
}

/**
 * D-4: park a repair whose target needs another command. The target is flagged again under this repair's
 * correlation; this repair owns no marker, gate or child of its own, so it stops (a failure that may have changed
 * something) and keeps only its own audit and invalidation to finish. The next repair takes the target over.
 */
export async function park(
  repair: OperationHandle,
  _deps: RepairMaintenanceDeps,
  token: string,
  targetId: Types.ObjectId,
  code: string,
): Promise<RepairDomainOutcome> {
  const marked = await markRecoveryRequired(repair.crowi, { id: targetId, token, code });
  if (marked === 'lease-lost') return LEASE_LOST;
  return parkStopped(repair, targetId);
}

async function parkStopped(repair: OperationHandle, targetId: Types.ObjectId): Promise<RepairDomainOutcome> {
  const target = await readAuthorizationOperationPrimary(repair.crowi, targetId);
  const correlation = target ? readRepairCorrelation(target) : null;
  if (!target || target.state !== 'pending' || !correlation?.repairOperationId.equals(repair.id) || readOperationProgress(target).recovery !== 'required')
    return pending('REPAIR_BUSY');
  if (await hasOwnMarkers(repair.crowi, repair.id)) return pending('REPAIR_CHILD_PENDING');
  return settled({ outcome: 'failed', partial: (repair.progress as RecoveryRepairProgress).repairPartial !== false, targetOperationId: objectIdHex(targetId) });
}

async function repairMarker(
  repair: OperationHandle,
  deps: RepairMaintenanceDeps,
  fixed: Extract<FixedRepair, { kind: 'repair-marker' }>,
): Promise<RepairDomainOutcome> {
  const crowi = repair.crowi;
  const targetId = id(fixed.operationId);
  const pageId = id(fixed.pageId);
  const target = await readAuthorizationOperationPrimary(crowi, targetId);
  if (!target || target.state === 'pending' || target.kind === 'recovery-repair') return settled({ outcome: 'failed', partial: false });
  const meta = await readRecoveryPageMetadata(crowi, pageId);
  const progress = repair.progress as RecoveryRepairProgress;
  if (meta.kind !== 'readable') return settled({ outcome: 'failed', partial: progress.repairPartial === true });
  const stillMarked = !!meta.marker && markerOwnedBy(meta.marker, targetId);
  if (!stillMarked) {
    // Released by this repair before a crash, or by someone else: only this repair's own record makes it a success.
    return progress.repairPartial === true
      ? settled({ outcome: 'repaired', resolution: progress.repairResolution ?? 'applied', targetOperationId: fixed.operationId })
      : settled({ outcome: 'failed', partial: false });
  }
  const judged = await judgeTerminalMarker(crowi, target, meta.evidence);
  if (judged.kind !== 'repairable') return settled({ outcome: 'failed', partial: progress.repairPartial === true });
  if (
    (await advanceOperationProgress(repair, { firstDurableStep: true, repairPartial: true, repairResolution: judged.how, repairPhase: 'domain' })) ===
    'lease-lost'
  )
    return LEASE_LOST;

  if (judged.how === 'applied' && isPointerOperation(target)) {
    const finalized = await finalizePointerOperationRepair(crowi, { operation: target, repair, capability: deps.capability });
    if (finalized.kind === 'lease-lost') return LEASE_LOST;
    if (finalized.kind === 'pending') return pending(finalized.code === 'budget' ? 'REPAIR_BUSY' : 'REPAIR_CHILD_PENDING');
    if (finalized.kind === 'not-repairable') return settled({ outcome: 'failed', partial: true, targetOperationId: fixed.operationId });
    return settled({ outcome: 'repaired', resolution: 'applied', targetOperationId: fixed.operationId });
  }
  const intent = readPageTransitionIntent(target);
  if (!intent) return settled({ outcome: 'failed', partial: true });
  if ((await renewOperation(repair)) === 'lease-lost') return LEASE_LOST;
  const repaired = await repairTerminalPageTransition(crowi, { operation: target, intent, evidence: meta.evidence, ports: deps.dispatcher.ports });
  if (repaired.kind !== 'cleared') return settled({ outcome: 'failed', partial: true, targetOperationId: fixed.operationId });
  // A coordinator that never applied may still hold the gate: O-6 gives it back once its markers are gone.
  if (isPointerOperation(target)) await finalizeTerminalGateHolder(crowi);
  return settled({ outcome: 'repaired', resolution: repaired.mode === 'applied' ? 'applied' : 'never-applied', targetOperationId: fixed.operationId });
}

type AdoptReceipt = {
  pageId: string;
  oldOperationId: string;
  observedGeneration: number;
  final: { policyId: string; headRevision: string; authorizationPath: string };
  source: Record<string, unknown>;
  /**
   * Whether the Page followed the final policy both before the adopted operation and when it was adopted. Only then are
   * its link claims kept; a receipt without it retires them.
   */
  keepsLinkClaims?: boolean;
};

const readAdoptReceipt = (progress: RecoveryRepairProgress): AdoptReceipt | null => {
  const stored = progress.adopt;
  if (!isRecord(stored)) return null;
  // The sealed source sits beside the receipt: inside it, a Page's `grantedUsers` array is deeper than the envelope takes.
  // A receipt that holds its own source is one written before that.
  const raw: Record<string, unknown> = { ...stored, source: progress.adoptSource ?? stored.source };
  if (!isRecord(raw) || !isLowercaseObjectIdHex(raw.pageId) || !isLowercaseObjectIdHex(raw.oldOperationId) || typeof raw.observedGeneration !== 'number')
    return null;
  if (!isRecord(raw.final) || !isRecord(raw.source)) return null;
  return raw as unknown as AdoptReceipt;
};

/**
 * Whether a marked Page followed `policyId` before the operation that marked it and still does: the stored pointer and
 * the marker's sealed source both name it. An unreadable marker proves nothing about the policy before.
 */
const followsBeforeAndNow = (meta: Extract<Awaited<ReturnType<typeof readRecoveryPageMetadata>>, { kind: 'readable' }>, policyId: Types.ObjectId): boolean => {
  const raw = meta.marker?.sourceDigestInputs.effectiveAccessPolicyId;
  const before = isRecord(raw) ? nullOrValue(raw) : null;
  return !!meta.evidence.effectiveAccessPolicyId?.equals(policyId) && isObjectId(before) && before.equals(policyId);
};

const adoptSteps = (progress: RecoveryRepairProgress): Record<string, unknown> => (isRecord(progress.adoptSteps) ? progress.adoptSteps : {});

/**
 * D-8: take over a marker no known operation can finish, in the order the spec fixes: the receipt and (for a pending
 * owner) the adopted-away latch before any Page changes, one compare-and-set from the old marker to this repair's own,
 * the pointer write, the strict reindex, an invalidation attempt, and the release. A finished owner is never claimed,
 * flagged or written; a pending one is flagged again under this repair once its Page is done.
 */
async function adoptMarker(
  repair: OperationHandle,
  deps: RepairMaintenanceDeps,
  fixed: Extract<FixedRepair, { kind: 'adopt-marker' }>,
): Promise<RepairDomainOutcome> {
  const crowi = repair.crowi;
  const pageId = id(fixed.pageId);
  const oldId = id(fixed.operationId);
  const expected = fixed.expected as { pageGeneration: number; targetRevision: string; targetEpoch: number; access?: string };
  const transition = readPageTransitionIntent(repair.operation);
  if (!transition) return settled({ outcome: 'failed', partial: false });
  const renew = () => renewOperation(repair);
  const step = async (patch: Record<string, unknown>): Promise<boolean> =>
    (await advanceOperationProgress(repair, { firstDurableStep: true, adoptSteps: { ...adoptSteps(repair.progress as RecoveryRepairProgress), ...patch } })) ===
    'recorded';
  const stopped = (partial: boolean) => settled({ outcome: 'failed', partial, targetOperationId: fixed.operationId });

  let receipt = readAdoptReceipt(repair.progress as RecoveryRepairProgress);
  let ownerToken: string | null = null;
  const owner = await readAuthorizationOperationPrimary(crowi, oldId);
  const ownerPending = !!owner && owner.state === 'pending';
  if (owner?.kind === 'recovery-repair') return stopped(false);
  const ownerRecoveryCode = owner && readOperationProgress(owner).recovery === 'required' ? readOperationProgress(owner).recoveryCode : undefined;

  // Nothing is written before the receipt, so a stop there gives back what this repair took: the gate, and the waiting
  // flag its claim removed from the old owner.
  const abandon = async (): Promise<RepairDomainOutcome> => {
    const held = await readAuthorizationOperationPrimary(crowi, oldId);
    if (held?.state === 'pending' && readRepairCorrelation(held)?.repairOperationId.equals(repair.id) && readOperationProgress(held).recovery !== 'required') {
      if (!ownerToken) {
        const claimed = await claimTargetForRepair(repair, deps, oldId);
        if (claimed.kind !== 'claimed') return pending('REPAIR_BUSY');
        ownerToken = claimed.token;
      }
      const code = ownerRecoveryCode ?? 'marker-source-mismatch';
      if ((await markRecoveryRequired(crowi, { id: oldId, token: ownerToken, code })) === 'lease-lost') return pending('REPAIR_BUSY');
    }
    const gate = await readPointerOperationGate(crowi);
    if (gate.operationId?.equals(repair.id)) await releasePointerOperationGate(crowi, { operationId: repair.id, epoch: gate.epoch });
    return stopped(false);
  };

  // An access confirmed without the acknowledgement is judged again: what the Page followed may have changed since.
  if (!receipt && expected.access !== 'may-widen' && !(await mayApplyUnacknowledged(crowi, pageId, id(fixed.targetPolicyId)))) return abandon();

  if (ownerPending) {
    const claimed = await claimTargetForRepair(repair, deps, oldId);
    if (claimed.kind === 'busy') return pending('REPAIR_BUSY');
    if (claimed.kind === 'claimed') {
      if (isRecord(readOperationProgress(claimed.operation).repairObligationCandidate)) return stopped(false);
      ownerToken = claimed.token;
      if (!(await recordTarget(repair, oldId))) return LEASE_LOST;
    }
  }

  if (!receipt) {
    const meta = await readRecoveryPageMetadata(crowi, pageId);
    if (meta.kind !== 'readable') return abandon();
    if (!meta.markerOperationId?.equals(oldId) || meta.evidence.accessGeneration !== expected.pageGeneration) return abandon();
    if (!isLiveRealPage(meta.evidence) || meta.evidence.historyTransition !== null || meta.creationReceiptState === 'prepared') return abandon();
    if (!(await contentPointersAreOwn(crowi, meta.evidence))) return abandon();
    const premise = await adoptionPremise(crowi, meta, owner, repair.id);
    if (premise && !(ownerPending && ownerToken)) return abandon();
    const target = await resolveRepairTarget(crowi, { pageId, path: meta.evidence.path, policyId: id(fixed.targetPolicyId) });
    if (target.kind !== 'ok' || !target.policy._id.equals(id(fixed.targetPolicyId)) || target.policy.headRevision !== expected.targetRevision) return abandon();
    receipt = {
      pageId: fixed.pageId,
      oldOperationId: fixed.operationId,
      observedGeneration: meta.evidence.accessGeneration,
      final: { policyId: fixed.targetPolicyId, headRevision: expected.targetRevision, authorizationPath: meta.evidence.path },
      source: adoptionSourceOf(meta.evidence, meta.evidence.accessGeneration) as unknown as Record<string, unknown>,
      keepsLinkClaims: followsBeforeAndNow(meta, id(fixed.targetPolicyId)),
    };
    const { source, ...adopt } = receipt;
    const record = { firstDurableStep: true, adopt, adoptSource: source, repairPartial: true, repairPhase: 'domain' as const };
    // A receipt the envelope refuses is found before the gate is taken: a gate held with no receipt stops the whole Wiki.
    if (validateEnvelopeField({ ...repair.progress, ...record, adoptGate: { epoch: 0, holder: 'self' } })) return abandon();

    // The gate: free, or the old owner's (kept while this maintenance run works); anyone else's is never taken.
    const gate = await readPointerOperationGate(crowi);
    let gateRecord: { epoch: number; holder: 'self' | 'owner' } | null = null;
    if (!gate.operationId) {
      if ((await renew()) === 'lease-lost') return LEASE_LOST;
      const acquired = await acquirePointerOperationGate(crowi, { operationId: repair.id });
      if (acquired.kind !== 'acquired') return pending('REPAIR_BUSY');
      gateRecord = { epoch: acquired.epoch, holder: 'self' };
    } else if (gate.operationId.equals(oldId)) {
      gateRecord = { epoch: gate.epoch, holder: 'owner' };
    } else if (gate.operationId.equals(repair.id)) {
      // Taken by an earlier run of this repair that stopped before its receipt.
      gateRecord = { epoch: gate.epoch, holder: 'self' };
    } else {
      return pending('REPAIR_BUSY');
    }
    try {
      const recorded = await advanceOperationProgress(repair, { ...record, ...(gateRecord ? { adoptGate: gateRecord } : {}) });
      if (recorded === 'lease-lost') return LEASE_LOST;
    } catch (err) {
      if (err instanceof AuthorizationModelValidationError) return abandon();
      throw err;
    }
  }

  // The latch on a pending owner precedes the Page compare-and-set, and is confirmed on the primary.
  const steps = adoptSteps(repair.progress as RecoveryRepairProgress);
  if (ownerPending && steps.latched !== true) {
    if (!ownerToken) return pending('REPAIR_BUSY');
    if ((await latchRepairRegionAdoptedAway(crowi, { id: oldId, token: ownerToken, repairOperationId: repair.id })) === 'lease-lost')
      return pending('REPAIR_BUSY');
    const confirmed = await readAuthorizationOperationPrimary(crowi, oldId);
    if (!confirmed || readOperationProgress(confirmed).repairRegionAdoptedAway !== true) return pending('REPAIR_BUSY');
    if (!(await step({ latched: true }))) return LEASE_LOST;
  }

  const marker = buildAdoptionMarker({
    repairOperationId: repair.id,
    pageId,
    targetDigest: transition.targetDigest,
    source: receipt.source as unknown as Parameters<typeof buildAdoptionMarker>[0]['source'],
  });
  if (adoptSteps(repair.progress as RecoveryRepairProgress).adopted !== true) {
    const adopted = await adoptOrphanPageMarker(crowi, {
      pageId,
      oldOperationId: oldId,
      observedGeneration: receipt.observedGeneration,
      marker,
      capability: deps.capability,
      renew,
    });
    if (adopted === 'lease-lost') return LEASE_LOST;
    if (adopted === 'zero-match') return stopped(ownerPending);
    if (!(await step({ adopted: true }))) return LEASE_LOST;
  }

  const final = { effectiveAccessPolicyId: id(receipt.final.policyId), authorizationPath: receipt.final.authorizationPath };
  const current = await loadRawPageVersionEvidence(crowi, pageId);
  const held = current?.accessPolicyTransition;
  if (current && held && markerOwnedBy(held, repair.id)) {
    if (adoptSteps(repair.progress as RecoveryRepairProgress).written !== true) {
      if (classifyMarkedPage(current, held, 'pointer', final) !== 'final') {
        const written = await writePageUnderAccessTransition(crowi, {
          pageId,
          marker: held,
          targetDigest: transition.targetDigest,
          kind: 'pointer',
          final,
          renew,
        });
        if (written.kind === 'lease-lost') return LEASE_LOST;
        if (written.kind !== 'written') return pending('REPAIR_BUSY');
      }
      if (!(await step({ written: true }))) return LEASE_LOST;
    }
    if (adoptSteps(repair.progress as RecoveryRepairProgress).strict !== true) {
      const indexed = await indexPageInSearchByIdStrict(crowi, fixed.pageId);
      if (!indexed.ok) return pending('REPAIR_CHILD_PENDING');
      if (!(await step({ strict: true }))) return LEASE_LOST;
    }
    // Claims taken under the policy before are retired while the marker is still held, so a stop cannot skip them. Under
    // the legacy authority no claim grants and the step is not recorded, so an adoption resumed after the cutover retires.
    if (
      receipt.keepsLinkClaims !== true &&
      readRequestAuthority(crowi).mode === 'model' &&
      adoptSteps(repair.progress as RecoveryRepairProgress).linkClaimsRetired !== true
    ) {
      if (!(await retirePolicyChangedLinkClaims(crowi, { pageId, actorId: id(repair.operation.actorKey) })))
        return pending('AUTHORIZATION_INVALIDATION_PENDING');
      if (!(await step({ linkClaimsRetired: true }))) return LEASE_LOST;
    }
    // At least one invalidation attempt before the release; whether it was accepted is the obligation's own business.
    if ((await runInvalidationObligation(repair, repairContextOf(repair, deps))) === 'lease-lost') return LEASE_LOST;
    const reread = await loadRawPageVersionEvidence(crowi, pageId);
    const ownMarker = reread?.accessPolicyTransition;
    if (reread && ownMarker && markerOwnedBy(ownMarker, repair.id)) {
      // A Page the adoption re-pointed records it, in the release, as a repair's entry: no Page caused it.
      const change = pointerChangeOf(ownMarker, final);
      const event = change
        ? await accessPolicyFollowedEvent(createPolicySideReader(crowi), {
            operationId: objectIdHex(repair.id),
            cause: 'recovery',
            causePageId: null,
            change,
            ...(await ownTargetHistory(crowi, {
              pageId,
              change,
              revisions: new Map([[receipt.final.policyId, receipt.final.headRevision as LowercaseObjectIdHex]]),
            })),
          })
        : null;
      const released = await releaseMarkerWithHistory(crowi, {
        pageId,
        marker: ownMarker,
        kind: 'pointer',
        targetDigest: transition.targetDigest,
        final,
        renew,
        actor: id(repair.operation.actorKey),
        source: 'system',
        operationId: repair.id,
        event,
      });
      if (released === 'lease-lost') return LEASE_LOST;
      if (released !== 'released') return pending('REPAIR_BUSY');
    }
    if (!(await step({ cleared: true }))) return LEASE_LOST;
  } else if (adoptSteps(repair.progress as RecoveryRepairProgress).cleared !== true) {
    // Past the reindex only this repair's release removes its marker: a stop before the step was recorded is finished here.
    if (adoptSteps(repair.progress as RecoveryRepairProgress).strict !== true || !current || held) return stopped(true);
    if (!(await step({ cleared: true }))) return LEASE_LOST;
  }

  // A pending owner goes back to waiting for a person, under this repair: it is never resumed to a success.
  if (ownerPending && adoptSteps(repair.progress as RecoveryRepairProgress).ownerFlagged !== true) {
    if (!ownerToken) return pending('REPAIR_BUSY');
    if ((await renewLease(crowi, { id: oldId, token: ownerToken })) === 'lease-lost') return pending('REPAIR_BUSY');
    if ((await markRecoveryRequired(crowi, { id: oldId, token: ownerToken, code: 'region-adopted-away' })) === 'lease-lost') return pending('REPAIR_BUSY');
    if (!(await step({ ownerFlagged: true }))) return LEASE_LOST;
  }

  // The gate this repair took is given back by it; the old owner's only once none of its markers is left.
  // A receipt that names no gate can still belong to a repair that holds it (one resumed before this was recorded).
  const holding = await readPointerOperationGate(crowi);
  const gate = isRecord((repair.progress as RecoveryRepairProgress).adoptGate)
    ? ((repair.progress as RecoveryRepairProgress).adoptGate as { epoch: number; holder: string })
    : holding.operationId?.equals(repair.id)
      ? { epoch: holding.epoch, holder: 'self' }
      : null;
  if (gate && adoptSteps(repair.progress as RecoveryRepairProgress).gateReleased !== true) {
    if (gate.holder === 'self') {
      await releasePointerOperationGate(crowi, { operationId: repair.id, epoch: gate.epoch });
      if (!(await step({ gateReleased: true }))) return LEASE_LOST;
    } else if (!(await hasOwnMarkers(crowi, oldId))) {
      await releasePointerOperationGate(crowi, { operationId: oldId, epoch: gate.epoch });
      if (!(await step({ gateReleased: true }))) return LEASE_LOST;
    }
  }
  return settled({ outcome: 'repaired', resolution: 'applied', targetOperationId: fixed.operationId });
}

/**
 * D-9: a close whose known target proves it applied (and no region of it was adopted away) is not closed: it is
 * resumed by its own owner under this repair instead. Maintenance only.
 */
export async function resumeTargetUnderRepair(repair: OperationHandle, deps: RepairMaintenanceDeps, targetId: Types.ObjectId): Promise<RepairDomainOutcome> {
  if (!isRecoveryMaintenanceCapability(deps.capability)) return pending('REPAIR_MAINTENANCE_REQUIRED');
  return resumeOwnedOperation(repair, deps, targetId);
}

/** Whether a terminal operation was closed as unproven by this very repair. */
export const closedByRepair = (operation: AuthorizationOperationDocument, repairId: Types.ObjectId): boolean => {
  const result = isRecord(operation.result) ? operation.result : {};
  const failure = isRecord(result.failure) ? result.failure : {};
  return operation.state === 'failed' && failure.code === 'repair-closed-unproven' && result.repairOperationId === objectIdHex(repairId);
};

/** Close a claimed operation as unproven: its stored result says the past is unknown and it will never run again. */
export async function terminalizeClosedUnproven(
  crowi: Crowi,
  input: { targetId: Types.ObjectId; token: string; repairOperationId: Types.ObjectId; capability: RecoveryMaintenanceCapability },
): Promise<'closed' | 'lease-lost'> {
  if (!isRecoveryMaintenanceCapability(input.capability)) return 'lease-lost';
  const outcome = await terminalize(crowi, {
    id: input.targetId,
    token: input.token,
    result: { kind: 'failed', failure: { kind: 'conflict', code: 'repair-closed-unproven' }, repairOperationId: objectIdHex(input.repairOperationId) },
  });
  return outcome === 'terminalized' ? 'closed' : 'lease-lost';
}

export { hasOwnMarkers, PARK_CODES, readRepairProgress };
