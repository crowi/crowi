import { randomBytes } from 'node:crypto';
import {
  type RecoveryRepairCode,
  RecoveryRepairCommandSchema,
  type RecoveryRepairPreview,
  RecoveryRepairRequestSchema,
  type RecoveryRepairResult,
} from '@crowi/api-contract';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { canonicalJson, isRecord, sha256Hex } from 'src/models/authorization-model-support';
import {
  type AuthorizationOperationDocument,
  mintRecoveryMaintenanceCapability,
  type RecoveryMaintenanceCapability,
  readAuthorizationOperationByIdentity,
  readAuthorizationOperationPrimary,
} from 'src/models/authorization-operation';
import { objectIdHex } from 'src/models/page-access-canonical';
import { PAGE_WRITE_SITE_PROFILES } from 'src/models/page-write-site-keys';
import { readPointerOperationGate, releasePointerOperationGate } from 'src/models/pointer-operation-gate';
import { convergeClosedAdminOperation, createAdminAuthorizationDispatcher, readRepairAuditDescriptor } from './admin-operations';
import {
  type AuthorizationOperationDispatcher,
  advanceOperationProgress,
  beginAuthorizationOperation,
  createOperationHandle,
  type OperationHandle,
  readOperationProgress,
  reclaimAuthorizationOperation,
  renewAuthorizationOperation,
  renewOperation,
} from './authorization-operations';
import { registerBatchMoveExtension } from './batch-move-operations';
import { settleJointChildrenAfterParent } from './joint-hierarchy';
import { convergeClosedClaimOperation } from './mutation-operations';
import { PAGE_WRITE_SITES, type PageWriteSite } from './page-write-registry';
import { extensionOf, finalizePointerOperationRepair, isActiveAdminPrimary, RECOVERY_POINTER_AUTHORIZATION, releasesInPlace } from './pointer-operation';
import {
  buildRecoveryRepairIntent,
  busyRepairResult,
  type ClassifiedRepair,
  claimTargetForRepair,
  classifyRecoveryRepair,
  closedByRepair,
  hasOwnMarkers,
  park,
  type RecoveryRepairProgress,
  type RepairDomainOutcome,
  type RepairMaintenanceDeps,
  readFixedRepair,
  readRepairProgress,
  recordPendingCode,
  releaseStrandedRepairGate,
  repairCommandName,
  repairResultOf,
  resumeTargetUnderRepair,
  runRecoveryRepairDomain,
  runRepairObligations,
  storeRepairSettlement,
  terminalizeClosedUnproven,
} from './recovery-repair';
import { adoptOrphanPageMarker, repairDivergedPageUnderAccessTransition } from './recovery-repair-page';
import { findReachableRevisionRef, findRevisionOwnerRef, isCanonicalPointerRow } from './revision-reachability';

/**
 * The stopped-maintenance entry of the recovery repair (D-9): the only place the maintenance capability is minted, the
 * only place a repair's domain runs, a target is closed as unproven, and a repair's outcome is decided. It is reached
 * from the admin CLI alone, after the operator confirmed on this very invocation that every API replica, worker and
 * other writer is stopped and in-flight I/O drained. Nothing here proves that; the operator's confirmation and the
 * OS / database operator permissions are the trust boundary.
 *
 * Without the confirmation the CLI reaches only the obligation driver in `recovery-repair.ts`, the same one the HTTP
 * route and the sweep use.
 */

export type MaintenanceConfirmation = { maintenance: boolean; confirmQuiesced: boolean };

/**
 * The maintenance capability for one CLI invocation, when the operator gave both stop confirmations; otherwise null.
 * A stored operation's mode or an earlier invocation's flags never stand in for this invocation's own.
 */
export function openRecoveryMaintenance(confirmation: MaintenanceConfirmation): RecoveryMaintenanceCapability | null {
  return confirmation.maintenance === true && confirmation.confirmQuiesced === true ? mintRecoveryMaintenanceCapability() : null;
}

export interface MaintenanceRepairContext {
  actorId: Types.ObjectId;
  idempotencyKey?: string;
  dispatcher?: AuthorizationOperationDispatcher;
}

export type MaintenanceRepairOutcome =
  | { kind: 'result'; result: RecoveryRepairResult }
  /** Refused before any repair operation was created: the preview moved, or the command cannot run now. */
  | { kind: 'refused'; code: RecoveryRepairCode }
  | { kind: 'invalid'; fields: string[] }
  | { kind: 'idempotency-conflict' }
  | { kind: 'not-admin' }
  | { kind: 'not-found' };

const KEY = /^[\x20-\x7e]{1,256}$/;

const maintenanceOwner = (): string => `repair-maintenance:${randomBytes(8).toString('hex')}`;

function depsOf(crowi: Crowi, capability: RecoveryMaintenanceCapability, dispatcher?: AuthorizationOperationDispatcher): RepairMaintenanceDeps {
  return {
    capability,
    dispatcher: dispatcher ?? createAdminAuthorizationDispatcher(crowi),
    readAuditDescriptor: (operation) => readRepairAuditDescriptor(operation),
  };
}

/** The fingerprint of the request as received: the command name and the canonical request, nothing read from the database. */
export const recoveryRepairFingerprint = (request: { command: { kind: string } } & Record<string, unknown>): string =>
  sha256Hex(canonicalJson({ command: repairCommandName(request.command.kind as never), request }));

/** Read-only preview for the CLI: nothing is written. */
export async function previewMaintenanceRecoveryRepair(crowi: Crowi, command: unknown): Promise<RecoveryRepairPreview | { kind: 'invalid' }> {
  const parsed = RecoveryRepairCommandSchema.safeParse(command);
  if (!parsed.success) return { kind: 'invalid' };
  return (await classifyRecoveryRepair(crowi, parsed.data, { countReaders: true })).preview;
}

/**
 * Apply one repair in the stopped-maintenance run. A resend of the same key and body continues the same repair; a
 * different body under the key is refused. A new repair is accepted only when the preview, rebuilt from the primary
 * right before the begin, still matches what the operator confirmed.
 */
export async function runMaintenanceRecoveryRepair(
  crowi: Crowi,
  context: MaintenanceRepairContext,
  request: unknown,
  capability: RecoveryMaintenanceCapability | null,
): Promise<MaintenanceRepairOutcome> {
  if (!capability) return { kind: 'refused', code: 'REPAIR_MAINTENANCE_REQUIRED' };
  const parsed = RecoveryRepairRequestSchema.safeParse(request);
  const fields = [...(parsed.success ? [] : ['request']), ...(context.idempotencyKey && KEY.test(context.idempotencyKey) ? [] : ['idempotency-key'])];
  if (!parsed.success || fields.length > 0) return { kind: 'invalid', fields };
  if (!(await isActiveAdminPrimary(crowi, context.actorId))) return { kind: 'not-admin' };
  const body = parsed.data;
  const command = repairCommandName(body.command.kind);
  const fingerprint = recoveryRepairFingerprint(body as never);
  const actorKey = objectIdHex(context.actorId);
  const idempotencyKey = context.idempotencyKey as string;
  const deps = depsOf(crowi, capability, context.dispatcher);

  const existing = await readAuthorizationOperationByIdentity(crowi, { actorKey, command, idempotencyKey });
  if (existing) {
    if (existing.requestFingerprint !== fingerprint) return { kind: 'idempotency-conflict' };
    return driveExisting(crowi, existing, deps);
  }

  const classified: ClassifiedRepair = await classifyRecoveryRepair(crowi, body.command);
  const preview = classified.preview;
  if (preview.confirmationDigest !== body.confirmationDigest || canonicalJson(preview.expected) !== canonicalJson(body.expected))
    return { kind: 'refused', code: 'REPAIR_PREVIEW_STALE' };
  if (!preview.executable) return { kind: 'refused', code: preview.code ?? 'REPAIR_PREVIEW_STALE' };
  if (preview.code === 'REPAIR_ACCESS_MAY_WIDEN' && !body.acknowledgeWiden) return { kind: 'refused', code: preview.code };
  if (preview.bindingConfirmationDigest) {
    const confirmed =
      body.confirmDestructive === true &&
      body.bindingConfirmationDigest === preview.bindingConfirmationDigest &&
      body.confirmationReason === preview.confirmationReason;
    if (!confirmed) return { kind: 'refused', code: 'REPAIR_PREVIEW_STALE' };
  } else if (body.confirmDestructive) {
    return { kind: 'refused', code: 'REPAIR_PREVIEW_STALE' };
  }

  const intent = buildRecoveryRepairIntent({
    command: body.command,
    expected: preview.expected,
    confirmationDigest: preview.confirmationDigest,
    actorId: context.actorId,
    at: new Date(),
    ...(preview.bindingConfirmationDigest && preview.confirmationReason
      ? { binding: { digest: preview.bindingConfirmationDigest, reason: preview.confirmationReason } }
      : {}),
    ...(classified.path !== undefined ? { path: classified.path } : {}),
    ...(classified.observedPointer !== undefined ? { observedPointer: classified.observedPointer } : {}),
  });
  const begun = await beginAuthorizationOperation(crowi, {
    kind: 'recovery-repair',
    actorKey,
    command,
    idempotencyKey,
    requestFingerprint: fingerprint,
    intent,
    owner: maintenanceOwner(),
  });
  switch (begun.kind) {
    case 'created':
    case 'resume':
      return { kind: 'result', result: await drive(crowi, createOperationHandle(crowi, begun.operation, begun.token), deps) };
    case 'replay':
    case 'busy': {
      const stored = await readAuthorizationOperationByIdentity(crowi, { actorKey, command, idempotencyKey });
      if (!stored) return { kind: 'refused', code: 'REPAIR_BUSY' };
      return begun.kind === 'busy' ? { kind: 'result', result: busyRepairResult(objectIdHex(stored._id)) } : { kind: 'result', result: repairResultOf(stored) };
    }
    case 'idempotency-conflict':
      return { kind: 'idempotency-conflict' };
    case 'invalid-envelope':
      return { kind: 'invalid', fields: ['request'] };
  }
}

/** Continue a stored repair in the stopped-maintenance run: its domain from its progress, then its obligations. */
export async function resumeMaintenanceRecoveryRepair(
  crowi: Crowi,
  context: MaintenanceRepairContext,
  repairOperationId: Types.ObjectId,
  capability: RecoveryMaintenanceCapability | null,
): Promise<MaintenanceRepairOutcome> {
  if (!capability) return { kind: 'refused', code: 'REPAIR_MAINTENANCE_REQUIRED' };
  if (!(await isActiveAdminPrimary(crowi, context.actorId))) return { kind: 'not-admin' };
  const operation = await readAuthorizationOperationPrimary(crowi, repairOperationId);
  if (!operation || operation.kind !== 'recovery-repair') return { kind: 'not-found' };
  return driveExisting(crowi, operation, depsOf(crowi, capability, context.dispatcher));
}

async function driveExisting(crowi: Crowi, operation: AuthorizationOperationDocument, deps: RepairMaintenanceDeps): Promise<MaintenanceRepairOutcome> {
  if (operation.state !== 'pending') {
    await releaseStrandedRepairGate(crowi, operation._id);
    return { kind: 'result', result: repairResultOf(operation) };
  }
  const reclaimed = await reclaimAuthorizationOperation(crowi, operation._id, maintenanceOwner());
  if (reclaimed.kind !== 'ok') return { kind: 'result', result: busyRepairResult(objectIdHex(operation._id)) };
  return { kind: 'result', result: await drive(crowi, createOperationHandle(crowi, reclaimed.operation, reclaimed.token), deps) };
}

/**
 * Run one repair as far as it goes now: its domain (unless its outcome is already stored), its outcome stored exactly
 * once, then its obligations. A domain that cannot finish now stays pending with a closed code; nothing guesses.
 */
async function drive(crowi: Crowi, repair: OperationHandle, deps: RepairMaintenanceDeps): Promise<RecoveryRepairResult> {
  const fixed = readFixedRepair(repair.operation);
  const progress = readRepairProgress(repair.operation);
  if (!isRecord(progress.repairSettlement)) {
    // Every run decides its own pending code: one recorded by an earlier run says nothing about this one.
    if ((await recordPendingCode(repair, null)) === 'lease-lost') return currentResult(crowi, repair);
    const outcome: RepairDomainOutcome =
      fixed?.kind === 'close-unproven-operation'
        ? await closeUnprovenOperation(repair, deps, new Types.ObjectId(fixed.operationId))
        : await runRecoveryRepairDomain(repair, deps);
    if (outcome.kind === 'lease-lost') return currentResult(crowi, repair);
    if (outcome.kind === 'pending') {
      await recordPendingCode(repair, outcome.code);
      return currentResult(crowi, repair);
    }
    if ((await storeRepairSettlement(repair, outcome.settlement)) === 'lease-lost') return currentResult(crowi, repair);
  }
  await releaseStrandedRepairGate(crowi, repair.id);
  const run = await runRepairObligations(repair, { ports: deps.dispatcher.ports, portNotRegistered: () => undefined });
  return run.kind === 'lease-lost' ? currentResult(crowi, repair) : run.result;
}

async function currentResult(crowi: Crowi, repair: OperationHandle): Promise<RecoveryRepairResult> {
  const current = await readAuthorizationOperationPrimary(crowi, repair.id);
  return current ? repairResultOf(current) : busyRepairResult(objectIdHex(repair.id));
}

/**
 * D-9: stop an operation whose past cannot be proven, for good. Its markers, the gate and any creation it fenced must
 * be settled first; its own relations and reservations converge to the current canonical state; then it ends with
 * `repair-closed-unproven`, which says the past is unknown and nothing of it runs again. A known operation that
 * proves it applied (and never had a region adopted away) is resumed by its own owner instead. Its audit is neither
 * invented nor rewritten; this repair's own audit records the close.
 */
export async function closeUnprovenOperation(repair: OperationHandle, deps: RepairMaintenanceDeps, targetId: Types.ObjectId): Promise<RepairDomainOutcome> {
  const crowi = repair.crowi;
  const target = await readAuthorizationOperationPrimary(crowi, targetId);
  const targetOperationId = objectIdHex(targetId);
  if (!target) return { kind: 'settled', settlement: { outcome: 'failed', partial: false } };
  registerBatchMoveExtension();
  if (target.state !== 'pending') {
    // A stop between the close and the settling of an extension's children leaves them to the continued repair.
    if (extensionOf(target)?.releaseInPlace) await settleJointChildrenAfterParent(crowi, target);
    return closedByRepair(target, repair.id)
      ? { kind: 'settled', settlement: { outcome: 'repaired', resolution: 'closed-unproven', targetOperationId } }
      : { kind: 'settled', settlement: { outcome: 'failed', partial: false, targetOperationId } };
  }
  if (target.kind === 'recovery-repair') return { kind: 'settled', settlement: { outcome: 'failed', partial: false, targetOperationId } };
  // The claim clears the target's flag, so a continued repair knows from its own progress that it is releasing it.
  const releasable = releasesInPlace(target) || (repair.progress as RecoveryRepairProgress).releasingTargetId === targetOperationId;
  if (!releasable) {
    if (await hasOwnMarkers(crowi, targetId)) return { kind: 'pending', code: 'REPAIR_CHILD_PENDING' };
    if ((await readPointerOperationGate(crowi)).operationId?.equals(targetId)) return { kind: 'pending', code: 'REPAIR_CHILD_PENDING' };
  }

  const progress = readOperationProgress(target);
  const known = deps.dispatcher.isRegistered(String(target.kind));
  if (!releasable && known && progress.repairRegionAdoptedAway !== true && !isRecord(progress.repairObligationCandidate)) {
    const evidence = await deps.dispatcher.resumers[target.kind as 'role-write'].inspectDurableIntentEvidence(crowi, target).catch(() => null);
    if (evidence && (evidence.kind === 'applied-current' || evidence.kind === 'applied-superseded')) return resumeTargetUnderRepair(repair, deps, targetId);
  }

  // Recorded before the claim: a stop between the two must not leave a target nothing can release.
  if (releasable && (await advanceOperationProgress(repair, { releasingTargetId: targetOperationId })) === 'lease-lost') return { kind: 'lease-lost' };
  const claimed = await claimTargetForRepair(repair, deps, targetId);
  if (claimed.kind === 'busy') return { kind: 'pending', code: 'REPAIR_BUSY' };
  if (claimed.kind === 'missing') return { kind: 'settled', settlement: { outcome: 'failed', partial: false } };
  if (claimed.kind === 'terminal') return closeUnprovenOperation(repair, deps, targetId);
  if ((await advanceOperationProgress(repair, { firstDurableStep: true, targetOperationId, repairPartial: true, repairPhase: 'domain' })) === 'lease-lost')
    return { kind: 'lease-lost' };

  if (releasable) {
    const released = await releaseStoppedTarget(repair, claimed.operation, claimed.token);
    if (released === 'lease-lost') return { kind: 'pending', code: 'REPAIR_BUSY' };
    if (released === 'pending') return { kind: 'pending', code: 'REPAIR_CHILD_PENDING' };
    if (released === 'left') return park(repair, deps, claimed.token, targetId, 'marker-value-diverged');
    const gate = await readPointerOperationGate(crowi);
    if (gate.operationId?.equals(targetId)) await releasePointerOperationGate(crowi, { operationId: targetId, epoch: gate.epoch });
  }

  if (known) {
    if ((await convergeClosedAdminOperation(crowi, claimed.operation)) === 'not-admin') await convergeClosedClaimOperation(crowi, claimed.operation);
  }
  const closed = await terminalizeClosedUnproven(crowi, { targetId, token: claimed.token, repairOperationId: repair.id, capability: deps.capability });
  if (closed === 'lease-lost') return { kind: 'pending', code: 'REPAIR_BUSY' };
  if (releasable) {
    const finished = await readAuthorizationOperationPrimary(crowi, targetId);
    if (finished) await settleJointChildrenAfterParent(crowi, finished);
  }
  return { kind: 'settled', settlement: { outcome: 'repaired', resolution: 'closed-unproven', targetOperationId } };
}

/** Release every Page of a stopped operation where it is now, renewing both the repair's and the target's lease. */
async function releaseStoppedTarget(
  repair: OperationHandle,
  target: AuthorizationOperationDocument,
  token: string,
): Promise<'done' | 'left' | 'pending' | 'lease-lost'> {
  const release = extensionOf(target)?.releaseInPlace;
  if (!release) return 'pending';
  return release(repair.crowi, target, async () => {
    if ((await renewOperation(repair)) === 'lease-lost') return 'lease-lost';
    return renewAuthorizationOperation(repair.crowi, target._id, token);
  });
}

// ---------------------------------------------------------------------------------------------
// D-11: the closure
// ---------------------------------------------------------------------------------------------

const RECOVERY_SITES = [
  'service/page-access/recovery-repair-page.ts#repairDivergedPageUnderAccessTransition',
  'service/page-access/recovery-repair-page.ts#adoptOrphanPageMarker',
] as const;

export interface RecoveryRepairClosureInputs {
  /** Whether a dispatcher of this build registers the `recovery-repair` obligation resumer. */
  readonly resumerRegistered: boolean;
  /** Whether the maintenance entry and its terminal finalizer exist in this build. */
  readonly maintenanceEntry: boolean;
  readonly pointerFinalizer: boolean;
  /** Whether the coordinator knows the `recovery-pointer` authorization variant. */
  readonly recoveryPointerVariant: boolean;
  /** Whether the leaf 6 Revision reachability helpers are present. */
  readonly reachabilityHelpers: boolean;
  readonly sites: readonly Pick<PageWriteSite, 'key' | 'landed' | 'interlocked' | 'ownerLeaf' | 'reachability'>[];
  readonly profiles: Readonly<Record<string, { readonly $set?: readonly string[] }>>;
}

const EXPECTED_PROFILES: Record<(typeof RECOVERY_SITES)[number], readonly string[]> = {
  'service/page-access/recovery-repair-page.ts#repairDivergedPageUnderAccessTransition': ['effectiveAccessPolicyId', 'authorizationPath', 'path', 'status'],
  'service/page-access/recovery-repair-page.ts#adoptOrphanPageMarker': ['accessPolicyTransition', 'accessGeneration'],
};

/** The pure verdict of the `recovery-repair-resumer` closure, from this build's typed declarations only. */
export function evaluateRecoveryRepairClosure(inputs: RecoveryRepairClosureInputs): boolean {
  if (!inputs.resumerRegistered || !inputs.maintenanceEntry || !inputs.pointerFinalizer || !inputs.recoveryPointerVariant || !inputs.reachabilityHelpers)
    return false;
  const byKey = new Map(inputs.sites.map((site) => [site.key, site]));
  return RECOVERY_SITES.every((key) => {
    const site = byKey.get(key);
    const profile = inputs.profiles[key]?.$set ?? [];
    return (
      !!site &&
      site.landed &&
      site.interlocked === true &&
      site.reachability === 'maintenance' &&
      site.ownerLeaf === 'feature-rbac-phase5-recovery-repair' &&
      [...profile].sort().join() === [...EXPECTED_PROFILES[key]].sort().join()
    );
  });
}

/** `recovery-repair-resumer`: whether this build can run every recovery repair. Never throws and writes nothing. */
export async function isRecoveryRepairReady(crowi: Crowi): Promise<boolean> {
  try {
    return evaluateRecoveryRepairClosure({
      resumerRegistered: createAdminAuthorizationDispatcher(crowi).isRegistered('recovery-repair'),
      maintenanceEntry: typeof runMaintenanceRecoveryRepair === 'function' && typeof closeUnprovenOperation === 'function',
      pointerFinalizer:
        typeof finalizePointerOperationRepair === 'function' &&
        typeof repairDivergedPageUnderAccessTransition === 'function' &&
        typeof adoptOrphanPageMarker === 'function',
      recoveryPointerVariant: RECOVERY_POINTER_AUTHORIZATION === 'recovery-pointer',
      reachabilityHelpers:
        typeof findRevisionOwnerRef === 'function' && typeof findReachableRevisionRef === 'function' && typeof isCanonicalPointerRow === 'function',
      sites: PAGE_WRITE_SITES,
      profiles: PAGE_WRITE_SITE_PROFILES as unknown as RecoveryRepairClosureInputs['profiles'],
    });
  } catch {
    return false;
  }
}
