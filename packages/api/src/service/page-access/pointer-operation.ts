import type { PageAccessFollowCause } from '@crowi/api-contract';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { PageAccessTransition } from 'src/models/access-components';
import { guarded, isRecord, sha256Hex } from 'src/models/authorization-model-support';
import {
  type AuthorizationOperationDocument,
  isRecoveryMaintenanceCapability,
  listPendingPathPrefixOperations,
  type RecoveryMaintenanceCapability,
  readAuthorizationOperationPrimary,
  readPrimaryServerTime,
  readRepairCorrelation,
  releaseAuthorizationOperationLease,
} from 'src/models/authorization-operation';
import { canonicalizeBindings, isLowercaseObjectIdHex, type LowercaseObjectIdHex, objectIdHex, type PrincipalKey } from 'src/models/page-access-canonical';
import { readSnapshotGrants } from 'src/models/page-access-grant';
import { insertHeadedPolicy, type PolicySnapshotHead, readCurrentPolicy, readPolicyByScope } from 'src/models/page-access-policy';
import { readSnapshotManifest } from 'src/models/page-access-snapshot-manifest';
import type { PageHistoryEventSource, StoredPageHistoryPayloadByKind } from 'src/models/page-history-event';
import { acquirePointerOperationGate, readPointerOperationGate, releasePointerOperationGate } from 'src/models/pointer-operation-gate';
import {
  loadRawPageVersionEvidence,
  loadRawPageVersionEvidenceByAccessTransition,
  loadRawPageVersionEvidenceMany,
  PageEvidenceMalformedError,
  type PageVersionEvidence,
  readRequestAuthority,
} from 'src/service/page-authorization-evaluator';
import { materializePendingPageEvents } from 'src/service/page-history/materialize';
import {
  type MarkerReleaseEventItem,
  runMarkerReleaseEventBatch,
  runPageEventCommand,
  toPageHistoryEventSource,
} from 'src/service/page-history/page-event-command';
import { createLogger } from 'src/util/logger';
import { mapWithConcurrency } from 'src/util/map-with-concurrency';
import { indexPageInSearchByIdStrict, type SearchIndexFailureReason } from 'src/util/page-search-index';
import { checkRestoreSource, newRestoreCheckBudget, runPlanValidationGate } from './access-change-execution';
import {
  authorizeStructuralPolicy,
  isTopPagePath,
  isWithinSegment,
  type RegionMember,
  ROOT_PAGE_FOLLOWS_DEFAULT,
  readVerifiedBindings,
  resolveNearestAnchor,
  resolveRepairTarget,
  type StructuralTarget,
  scanRegion,
} from './anchor-resolver';
import type { AuthorizationOperationPorts, DurableIntentEvidence, DurableIntentEvidenceInspector, LeaseRenewer } from './authorization-operation-types';
import {
  type AuthorizationOperationDispatcher,
  type AuthorizationOperationResumer,
  advanceOperationProgress,
  completeOperationWithReceipt,
  completeRepairedOperation,
  consumeFreshStartPermit,
  createDefaultAuthorizationPorts,
  createOperationHandle,
  type DispatchContext,
  type FreshStartPermit,
  failAuthorizationOperationAfterConflict,
  failAuthorizationOperationBeforeStart,
  failAuthorizationOperationInvalidIntent,
  isRepairContext,
  type OperationHandle,
  type PlanContext,
  parseCommonIntent,
  prepareRepairObligations,
  RESTORE_RECEIPT_MAX_PAGES,
  type RepairDispatch,
  type RestoreReceipt,
  type ResumeOutcome,
  readOperationProgress,
  readPlanContext,
  reclaimAuthorizationOperation,
  renewOperation,
  requireRecovery,
  runAuditObligation,
  runInvalidationObligation,
  runPolicyHeadStep,
} from './authorization-operations';
import { fenceProvisionalCreation } from './hierarchy-creation';
import {
  appliedReleaseExpected,
  classifyMarkedPage,
  clearPageAccessTransition,
  clearPageAccessTransitionsBatch,
  type MarkedPageWrite,
  markerFenceMatches,
  markerOwnedBy,
  type PageTransitionFinal,
  type PageTransitionIntent,
  type PageTransitionKind,
  readPageTransitionIntent,
  readReleaseStates,
  setPageAccessTransition,
  setPageAccessTransitionsBatch,
  writePagesUnderAccessTransitionBatch,
  writePageUnderAccessTransition,
} from './page-transition';
import { POINTER_OPERATION_COMMANDS, USER_HOME_COMMAND } from './pointer-commands';
import {
  type CanonicalBindingDigest,
  type CompletePolicySnapshotRef,
  createSnapshot,
  managerLossReason,
  type PageDestructiveReason,
  type PolicyPublisher,
  type UnvalidatedBinding,
  validateCopiedBindings,
  validatePageAccessBindings,
  validateUserHomeBindings,
} from './policy-bindings';
import {
  accessPolicyChangedEvent,
  accessPolicyFollowedEvent,
  createPolicySideReader,
  ownTargetHistory,
  type PolicyRevisions,
  type PolicySideReader,
  pointerChangeOf,
} from './policy-history-sides';
import { createThrottledRenewer } from './throttled-renew';
import { resolveUserHomeOwner, transitionBlockerOf } from './user-home-access';

/**
 * The topology coordinator (O): every operation that moves authorization pointers across a region — installing an
 * anchor, removing one, re-pointing one Page, and the path moves that plug in as extensions — runs through one
 * gate and one ordered protocol. Under the gate the operation re-checks what it was accepted on, marks every member
 * of the region (fencing prepared creations instead), re-checks the structural authorization of what it marked,
 * publishes the policy head it owns, writes the fixed final pointer to every marked Page, latches that, and closes
 * the domain — releasing the gate before the slower search and release work, so an unrelated topology can proceed.
 * An install, a removal and an extension that batches then publish the invalidation and, 100 Pages at a time, strictly
 * reindex each batch and release its markers; a re-point of one Page and any other extension strictly reindex every
 * Page, publish the invalidation and then release the markers. The anchor's release carries its history entry, and the operation
 * finishes.
 *
 * Each step is idempotent and resumable from the operation's own progress; nothing here guesses a success or a
 * failure, and a step that cannot be judged leaves the operation pending and flagged.
 */

const REGION_PASSES = 3;
/** How long one maintenance repair step may keep starting new Page work before it hands back a cursor. */
const REPAIR_STEP_BUDGET_MS = 5_000;
const PAGE_BATCH = 100;
/** Concurrent strict reindexes within one batch: an interrupted process leaves at most this many search rows held. */
const PAGE_SEARCH_CONCURRENCY = 8;
/** How often a batch release reads a Page again and resends the release that did not match. */
const RELEASE_RETRIES = 3;
const HOLDER_RESUME_BUDGET_MS = 5_000;
const PENDING_TOPOLOGY_SCAN = 1_000;

export { POINTER_OPERATION_COMMANDS, USER_HOME_COMMAND };

export type PointerOperationMode = 'install' | 'remove' | 'repoint-one';
const CORE_MODES: readonly PointerOperationMode[] = ['install', 'remove', 'repoint-one'];
const isCoreMode = (mode: string): boolean => (CORE_MODES as readonly string[]).includes(mode);

/** The confirmation an operation was accepted with: none, or exactly the digest and reason the caller confirmed. */
export type OperationConfirmation = { destructive: false } | { destructive: true; digest: string; reason: PageDestructiveReason };

/** What a pointer operation fixes when it is accepted. The final pointer is fixed here, never resolved anew. */
export interface PointerOperationIntent {
  command: string;
  mode: string;
  transition: PageTransitionIntent;
  anchorPageId: Types.ObjectId;
  anchorPath: string;
  /** The policy every marked Page ends under. */
  targetPolicyId: Types.ObjectId;
  /** The head revision the operation leaves that policy at (its own revision for an install, the inherited head for a removal). */
  targetHeadRevision: LowercaseObjectIdHex | null;
  /** An install publishes a head: its snapshot identity, whether it inserts a new policy row, and the bindings it holds. */
  publish: {
    policyId: Types.ObjectId;
    policyRevision: LowercaseObjectIdHex;
    expectedHeadRevision: LowercaseObjectIdHex | null;
    newPolicy: boolean;
    bindings: UnvalidatedBinding[];
    /** The user page's owner, whose server-added `manage` skips the active-user check. */
    ownerId?: string;
    followsDefault?: boolean;
  } | null;
  confirmation: OperationConfirmation;
  /** What the request compared against; compared again under the gate before the first marker. */
  expected: {
    anchorPolicyId: Types.ObjectId | null;
    anchorHeadRevision: LowercaseObjectIdHex | null;
    inheritedPolicyId: Types.ObjectId | null;
    inheritedHeadRevision: LowercaseObjectIdHex | null;
    /** The root head the request compared, when what it saw was the default composed for a user page. */
    defaultPolicyId?: Types.ObjectId;
    defaultHeadRevision?: LowercaseObjectIdHex | null;
  };
  /** For a removal: the inherited source's bindings digest the request confirmed against, when it needed confirming. */
  removalDigest: string | null;
  actorId: Types.ObjectId;
  source: string;
  historyAction: 'install' | 'remove' | null;
  /**
   * The link-claim rule an install or a removal was accepted with: `policy-changed` retires every Page whose pointer it
   * moves before its marker goes. `null` (an operation accepted before the rule was recorded) retires none there.
   */
  linkClaimRetirement: 'policy-changed' | null;
  /**
   * `recovery-pointer`: a `repoint-one` the stopped-maintenance repair began for one Page whose pointer is broken. It is
   * authorized by RFC §9's metadata repair (an active administrator, the maintenance capability and the repair's own
   * fixed request), never by MANAGE over the broken pointer, and marks with the pointer it observed.
   */
  authorization: 'manage' | typeof RECOVERY_POINTER_AUTHORIZATION | typeof USER_HOME_AUTHORIZATION;
  /** `recovery-pointer` only: the pointer the repair observed, as the marker's source, and the repair that owns it. */
  recovery: { observedPointer: Types.ObjectId | null; repairOperationId: Types.ObjectId; expectedGeneration: number } | null;
  /** Set when the operation executes a stored permission-change plan; null for a raw request. */
  planContext: PlanContext | null;
}

export const RECOVERY_POINTER_AUTHORIZATION = 'recovery-pointer' as const;

/** The server giving a user page its owner's access: it checks who owns the page rather than anyone's MANAGE. */
export const USER_HOME_AUTHORIZATION = 'user-home' as const;

const hexOrNull = (value: unknown): LowercaseObjectIdHex | null => (isLowercaseObjectIdHex(value) ? (value as LowercaseObjectIdHex) : null);
const idOf = (value: unknown): Types.ObjectId | null => (isLowercaseObjectIdHex(value) ? new Types.ObjectId(value as string) : null);

/** A stored intent's bindings; `null` when any entry is malformed. */
export function readIntentBindings(raw: unknown): UnvalidatedBinding[] | null {
  if (!Array.isArray(raw)) return null;
  const out: UnvalidatedBinding[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.principalType !== 'string' || typeof item.principalId !== 'string' || typeof item.level !== 'string') return null;
    out.push({ principalType: item.principalType, principalId: item.principalId, level: item.level });
  }
  return out;
}

/** A stored intent's confirmation; `null` when it is malformed. */
/** An accepted confirmation in the shape `createSnapshot` checks it in. */
export const snapshotConfirmation = (confirmation: OperationConfirmation) =>
  confirmation.destructive
    ? { destructive: true as const, digest: confirmation.digest as CanonicalBindingDigest, reason: confirmation.reason }
    : { destructive: false as const };

export function readIntentConfirmation(raw: unknown): OperationConfirmation | null {
  if (!isRecord(raw)) return null;
  if (raw.destructive === false) return { destructive: false };
  if (raw.destructive === true && typeof raw.digest === 'string' && typeof raw.reason === 'string') {
    return { destructive: true, digest: raw.digest, reason: raw.reason as PageDestructiveReason };
  }
  return null;
}

const publishExtrasOf = (policy: Record<string, unknown>): { ownerId?: string; followsDefault?: boolean } => ({
  ...(isLowercaseObjectIdHex(policy.ownerId) ? { ownerId: policy.ownerId as string } : {}),
  ...(policy.followsDefault === true ? { followsDefault: true } : {}),
});

/** Read a pointer operation's intent back; `null` when anything it needs is missing or malformed. */
export function readPointerOperationIntent(operation: Pick<AuthorizationOperationDocument, 'intent' | 'command'>): PointerOperationIntent | null {
  const intent = operation.intent;
  if (!isRecord(intent)) return null;
  const transition = readPageTransitionIntent({ intent });
  if (!transition || transition.kind !== 'pointer' || transition.region.kind !== 'path-prefix') return null;
  const pointer = intent.pointer;
  if (!isRecord(pointer)) return null;
  const anchorPageId = idOf(pointer.anchorPageId);
  const targetPolicyId = idOf(pointer.targetPolicyId);
  const actorId = idOf(pointer.actorId);
  const confirmation = readIntentConfirmation(intent.confirmation);
  if (!anchorPageId || !targetPolicyId || !actorId || !confirmation || typeof pointer.anchorPath !== 'string' || typeof intent.mode !== 'string') return null;
  const expected = isRecord(pointer.expected) ? pointer.expected : null;
  if (!expected) return null;
  let publish: PointerOperationIntent['publish'] = null;
  if (isRecord(intent.policy)) {
    const policyId = idOf(intent.policy.policyId);
    const policyRevision = hexOrNull(intent.policy.policyRevision);
    const bindings = readIntentBindings(intent.bindings);
    if (!policyId || !policyRevision || !bindings) return null;
    publish = {
      policyId,
      policyRevision,
      expectedHeadRevision: hexOrNull(intent.policy.expectedHeadRevision),
      newPolicy: pointer.newPolicy === true,
      bindings,
      ...publishExtrasOf(intent.policy),
    };
  }
  const historyAction = pointer.historyAction === 'install' || pointer.historyAction === 'remove' ? pointer.historyAction : null;
  let authorization: PointerOperationIntent['authorization'] = 'manage';
  let recovery: PointerOperationIntent['recovery'] = null;
  if (pointer.authorization === RECOVERY_POINTER_AUTHORIZATION) {
    // The variant exists only for one Page re-pointed by a repair; any other shape is not a recovery pointer at all.
    const raw = isRecord(pointer.recovery) ? pointer.recovery : null;
    const repairOperationId = idOf(raw?.repairOperationId);
    const observed = raw?.observedPointer === null ? null : idOf(raw?.observedPointer);
    const generation = raw?.expectedGeneration;
    if (intent.mode !== 'repoint-one' || !raw || !repairOperationId || (raw.observedPointer !== null && !observed)) return null;
    if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0) return null;
    authorization = RECOVERY_POINTER_AUTHORIZATION;
    recovery = { observedPointer: observed, repairOperationId, expectedGeneration: generation };
  } else if (pointer.authorization === USER_HOME_AUTHORIZATION) {
    authorization = USER_HOME_AUTHORIZATION;
  } else if (pointer.authorization !== undefined && pointer.authorization !== 'manage') {
    return null;
  }
  return {
    command: operation.command,
    mode: intent.mode,
    transition,
    anchorPageId,
    anchorPath: pointer.anchorPath,
    targetPolicyId,
    targetHeadRevision: hexOrNull(pointer.targetHeadRevision),
    publish,
    confirmation,
    expected: {
      anchorPolicyId: idOf(expected.anchorPolicyId),
      anchorHeadRevision: hexOrNull(expected.anchorHeadRevision),
      inheritedPolicyId: idOf(expected.inheritedPolicyId),
      inheritedHeadRevision: hexOrNull(expected.inheritedHeadRevision),
      ...(idOf(expected.defaultPolicyId)
        ? { defaultPolicyId: idOf(expected.defaultPolicyId) as Types.ObjectId, defaultHeadRevision: hexOrNull(expected.defaultHeadRevision) }
        : {}),
    },
    removalDigest: typeof pointer.removalDigest === 'string' ? pointer.removalDigest : null,
    actorId,
    source: typeof pointer.source === 'string' ? pointer.source : 'system',
    historyAction,
    linkClaimRetirement: pointer.linkClaimRetirement === 'policy-changed' ? 'policy-changed' : null,
    authorization,
    recovery,
    planContext: readPlanContext(intent),
  };
}

/** The deterministic rule digest a pointer operation's markers are fenced with: what it is, never the values it writes. */
export const pointerTargetDigest = (input: { mode: string; anchorPageId: Types.ObjectId; anchorPath: string; targetPolicyId: Types.ObjectId }): string =>
  sha256Hex(JSON.stringify(['pointer-operation-v1', input.mode, objectIdHex(input.anchorPageId), input.anchorPath, objectIdHex(input.targetPolicyId)]));

// ---------------------------------------------------------------------------------------------
// Extensions (spec-b connects the path moves here)
// ---------------------------------------------------------------------------------------------

/** One Page an extension operation marked, as the coordinator hands it over: its marker and its current evidence. */
export interface ExtensionMarkedPage {
  pageId: Types.ObjectId;
  evidence: PageVersionEvidence;
  marker: PageAccessTransition;
}

/** How an extension's own loops reach the lease and the request's deadline. */
export interface ExtensionLeaseControl {
  renew: LeaseRenewer;
}
export interface ExtensionScanControl extends ExtensionLeaseControl {
  /** Whether the request's deadline has passed; never true for a drive without one. */
  expired(): boolean;
}

/** One page of a region scan, or why the pass stopped before it. */
export type RegionScan = { members: RegionMember[]; next: Types.ObjectId | null } | 'pending' | 'lease-lost';

/** A refusal an extension reports before any final was written. `details` go to the first response only. */
export type ExtensionRefusal = { ok: false; code: string; details?: { digest?: string; reason?: string } };

/**
 * A hierarchy operation that plugs into the coordinator under its own `mode`: it says which members its region has,
 * what each ends at, and what must hold before and after the domain closes. The coordinator owns the gate, the
 * markers, the latch, the strict barrier, the release and the terminal; an extension never decides when a marker
 * goes, only how one Page it marked is written and released.
 *
 * An extension intent carries a `hierarchy` transition and no fixed target policy: each marked Page's final is the
 * extension's `finalOf`, computed from the rule its intent fixed and the Page's own marker (its sealed source), so a
 * resume after any step arrives at the same final.
 */
export interface HierarchyOperationExtension {
  readonly mode: string;
  /** The marker kind every marker of this mode carries. */
  readonly markerKind: PageTransitionKind;
  validate(crowi: Crowi, operation: AuthorizationOperationDocument): Promise<{ ok: true } | { ok: false; code: string }>;
  /**
   * Re-check what the request was accepted on: under the gate before the first marker (`before-mark`), and once the
   * region is marked, before anything is written (`after-mark`). A refusal there ends the operation unapplied. It
   * takes no deadline: a re-check cannot be split, so it renews the lease and runs to the end.
   */
  recheck(
    crowi: Crowi,
    operation: AuthorizationOperationDocument,
    phase: 'before-mark' | 'after-mark',
    control: ExtensionLeaseControl,
  ): Promise<{ ok: true } | ExtensionRefusal | { ok: 'wait' }>;
  /** `pending` stops the pass where it is (the deadline passed); `lease-lost` ends this drive. */
  scan(crowi: Crowi, operation: AuthorizationOperationDocument, after: Types.ObjectId | null, control: ExtensionScanControl): Promise<RegionScan>;
  prepare(crowi: Crowi, operation: AuthorizationOperationDocument, member: RegionMember): Promise<PageTransitionFinal | null>;
  /** The fixed final of one marked Page, from the intent's rule and the Page's sealed source; null when it cannot say. */
  finalOf(crowi: Crowi, operation: AuthorizationOperationDocument, page: ExtensionMarkedPage): Promise<PageTransitionFinal | null>;
  apply(
    crowi: Crowi,
    operation: AuthorizationOperationDocument,
    member: {
      pageId: Types.ObjectId;
      marker: PageAccessTransition;
      final: PageTransitionFinal;
      evidence: PageVersionEvidence;
      renew: LeaseRenewer;
      expired(): boolean;
    },
  ): Promise<'written' | 'already' | 'conflict' | 'pending' | 'lease-lost'>;
  settled(crowi: Crowi, operation: AuthorizationOperationDocument): Promise<boolean>;
  /** `renew` is passed by a release that holds the lease; an extension that works long renews with it. */
  beforeClear(crowi: Crowi, operation: AuthorizationOperationDocument, renew?: LeaseRenewer): Promise<'ok' | 'pending'>;
  /**
   * Release one Page this operation marked, at its final: its marker goes at N + 2, with whatever history entry the
   * Page carries, once a Page that follows another policy has lost its link claims. `sides` is the release pass's shared
   * snapshot reader. `pending` leaves this one Page marked for the next resume; the pass goes on with the rest.
   */
  release(
    crowi: Crowi,
    operation: AuthorizationOperationDocument,
    page: ExtensionMarkedPage & { final: PageTransitionFinal; renew: LeaseRenewer; sides: PolicySideReader },
  ): Promise<'released' | 'pending' | 'conflict' | 'lease-lost'>;
  /** Give back one marker of an operation that applied nothing, at its source. */
  abandon(
    crowi: Crowi,
    operation: AuthorizationOperationDocument,
    page: ExtensionMarkedPage,
    renew?: LeaseRenewer,
  ): Promise<'cleared' | 'mismatch' | 'lease-lost'>;
  cleanup(crowi: Crowi, operation: AuthorizationOperationDocument): Promise<'done' | 'pending'>;
  /** The success result the operation terminates with. */
  result(operation: AuthorizationOperationDocument): Record<string, unknown>;
  /**
   * Maintenance only: release every marker of a stopped operation where its Page is now, without moving anything.
   * `left` means some Page could not be judged and stays marked. The coordinator never calls it.
   */
  releaseInPlace?(crowi: Crowi, operation: AuthorizationOperationDocument, renew: LeaseRenewer): Promise<'done' | 'left' | 'pending' | 'lease-lost'>;
  /**
   * Handle a whole operation {@link PAGE_BATCH} Pages at a time: marking, writing and releasing then run as batches, and
   * {@link release} stays for the maintenance paths that drive one Page.
   */
  readonly batch?: HierarchyBatchExtension;
}

export interface HierarchyBatchExtension {
  handles(operation: AuthorizationOperationDocument): boolean;
  /** The fixed finals of one unit of marked Pages by hex Page id; a Page whose final cannot be said is left out. */
  finalsOf(crowi: Crowi, operation: AuthorizationOperationDocument, pages: readonly ExtensionMarkedPage[]): Promise<ReadonlyMap<string, PageTransitionFinal>>;
  apply(
    crowi: Crowi,
    operation: AuthorizationOperationDocument,
    members: readonly (ExtensionMarkedPage & { final: PageTransitionFinal })[],
    renew: LeaseRenewer,
  ): Promise<'written' | 'pending' | 'lease-lost' | { conflict: Types.ObjectId }>;
  /** `deferred`: some Pages stay marked for a resume. */
  release(
    crowi: Crowi,
    operation: AuthorizationOperationDocument,
    pages: readonly (ExtensionMarkedPage & { final: PageTransitionFinal })[],
    context: { renew: LeaseRenewer; sides: PolicySideReader },
  ): Promise<{ kind: 'done'; deferred: boolean } | 'lease-lost' | { conflict: Types.ObjectId }>;
}

const extensions = new Map<string, HierarchyOperationExtension>();

/** Connect an extension. A mode already taken by a core mode or another extension is refused. */
export function registerHierarchyOperationExtension(extension: HierarchyOperationExtension): void {
  if (isCoreMode(extension.mode) || extensions.has(extension.mode)) throw new Error(`hierarchy extension mode taken: ${extension.mode}`);
  extensions.set(extension.mode, extension);
}

/** Test seam: disconnect an extension so a test can observe the unregistered build. Refuses to run outside a test process. */
export function unregisterHierarchyOperationExtensionForTests(mode: string): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('unregisterHierarchyOperationExtensionForTests is only available under test');
  extensions.delete(mode);
}

/** The extension registered for a stored operation's mode, if any. */
export const extensionOf = (operation: Pick<AuthorizationOperationDocument, 'intent'>): HierarchyOperationExtension | null => {
  const intent = operation.intent;
  return isRecord(intent) && typeof intent.mode === 'string' ? (extensions.get(intent.mode) ?? null) : null;
};

/**
 * A stopped operation a maintenance repair may close while its markers and gate remain: its extension releases each
 * Page where it is now, and a person has to look at it (a flag, or a region a repair adopted from).
 */
export function releasesInPlace(operation: Pick<AuthorizationOperationDocument, 'intent' | 'progress'>): boolean {
  if (!extensionOf(operation)?.releaseInPlace) return false;
  const progress = readOperationProgress(operation);
  return progress.recovery === 'required' || progress.repairRegionAdoptedAway === true;
}

export const isHierarchyExtensionRegistered = (mode: string): boolean => extensions.has(mode);

/** Whether the coordinator can drive `mode`: a core mode or a registered extension. */
export const isPointerOperationModeKnown = (mode: string): boolean => isCoreMode(mode) || extensions.has(mode);

// ---------------------------------------------------------------------------------------------
// Extension intents
// ---------------------------------------------------------------------------------------------

/**
 * What an extension operation fixes for the coordinator: its transition, who runs it, and the one policy head it
 * may publish (a move that keeps the root's own grants installs them as the root's snapshot). Everything else —
 * which Pages it marks and what each ends at — is the extension's own rule.
 */
export interface ExtensionOperationIntent {
  command: string;
  mode: string;
  transition: PageTransitionIntent;
  /** The Page a published head is scoped to; null when the operation publishes nothing. */
  anchorPageId: Types.ObjectId | null;
  publish: PointerOperationIntent['publish'];
  confirmation: OperationConfirmation;
  actorId: Types.ObjectId;
  source: string;
}

/** Read an extension operation's intent; `null` when anything it needs is missing or malformed. */
export function readExtensionOperationIntent(
  operation: Pick<AuthorizationOperationDocument, 'intent' | 'command'>,
  extension: HierarchyOperationExtension,
): ExtensionOperationIntent | null {
  const intent = operation.intent;
  if (!isRecord(intent) || intent.mode !== extension.mode) return null;
  const transition = readPageTransitionIntent({ intent });
  if (!transition || transition.kind !== extension.markerKind || transition.region.kind !== 'path-prefix') return null;
  const pointer = intent.pointer;
  if (!isRecord(pointer)) return null;
  const actorId = idOf(pointer.actorId);
  const confirmation = readIntentConfirmation(intent.confirmation);
  if (!actorId || !confirmation) return null;
  const anchorPageId = pointer.anchorPageId === null || pointer.anchorPageId === undefined ? null : idOf(pointer.anchorPageId);
  if (pointer.anchorPageId != null && !anchorPageId) return null;
  let publish: PointerOperationIntent['publish'] = null;
  if (isRecord(intent.policy)) {
    const policyId = idOf(intent.policy.policyId);
    const policyRevision = hexOrNull(intent.policy.policyRevision);
    const bindings = readIntentBindings(intent.bindings);
    if (!policyId || !policyRevision || !bindings || !anchorPageId) return null;
    publish = {
      policyId,
      policyRevision,
      expectedHeadRevision: hexOrNull(intent.policy.expectedHeadRevision),
      newPolicy: pointer.newPolicy === true,
      bindings,
      ...publishExtrasOf(intent.policy),
    };
  }
  return {
    command: operation.command,
    mode: extension.mode,
    transition,
    anchorPageId,
    publish,
    confirmation,
    actorId,
    source: typeof pointer.source === 'string' ? pointer.source : 'system',
  };
}

// ---------------------------------------------------------------------------------------------
// Markers of this operation
// ---------------------------------------------------------------------------------------------

interface MarkedPage {
  pageId: Types.ObjectId;
  evidence: PageVersionEvidence;
  marker: PageAccessTransition;
}

async function loadMarkedPages(crowi: Crowi, operationId: Types.ObjectId): Promise<MarkedPage[]> {
  const out: MarkedPage[] = [];
  let after: Types.ObjectId | null = null;
  do {
    const batch: Awaited<ReturnType<typeof loadRawPageVersionEvidenceByAccessTransition>> = await loadRawPageVersionEvidenceByAccessTransition(crowi, {
      operationId,
      after,
      limit: PAGE_BATCH,
    });
    for (const { pageId, evidence } of batch.pages) {
      const marker = evidence.accessPolicyTransition;
      if (markerOwnedBy(marker, operationId)) out.push({ pageId, evidence, marker });
    }
    after = batch.next;
  } while (after);
  return out;
}

export const unitsOf = <T>(items: readonly T[]): T[][] =>
  Array.from({ length: Math.ceil(items.length / PAGE_BATCH) }, (_, i) => items.slice(i * PAGE_BATCH, (i + 1) * PAGE_BATCH));

/** The fixed final of a core member: the operation's target pointer and the member's own path as its authorization path. */
const coreFinal = (intent: PointerOperationIntent, path: string): PageTransitionFinal => ({
  effectiveAccessPolicyId: intent.targetPolicyId,
  authorizationPath: path,
});

/** The fixed finals of marked Pages by hex id: the core rule, or the extension's own, read a unit at a time when it batches. */
async function finalsFor(
  crowi: Crowi,
  operation: AuthorizationOperationDocument,
  extension: HierarchyOperationExtension | null,
  core: PointerOperationIntent | null,
  pages: readonly MarkedPage[],
): Promise<Map<string, PageTransitionFinal>> {
  const finals = new Map<string, PageTransitionFinal>();
  if (extension?.batch?.handles(operation)) {
    for (const unit of unitsOf(pages)) for (const [id, final] of await extension.batch.finalsOf(crowi, operation, unit)) finals.set(id, final);
    return finals;
  }
  for (const page of pages) {
    const final = extension ? await extension.finalOf(crowi, operation, page) : coreFinal(core as PointerOperationIntent, page.evidence.path);
    if (final) finals.set(objectIdHex(page.pageId), final);
  }
  return finals;
}

// ---------------------------------------------------------------------------------------------
// Evidence
// ---------------------------------------------------------------------------------------------

/**
 * Where a pointer operation stands, from its own markers and progress. Markers before the latch are a partial
 * operation to resume. After the latch every remaining marker must hold its final value.
 */
export const inspectPointerOperationEvidence: DurableIntentEvidenceInspector = async (crowi, operation): Promise<DurableIntentEvidence> => {
  const extension = extensionOf(operation);
  const coreIntent = extension ? null : readPointerOperationIntent(operation);
  if (extension ? !readExtensionOperationIntent(operation, extension) : !coreIntent) return { kind: 'indeterminate', code: 'corrupt-evidence' };
  const progress = readOperationProgress(operation);
  const marked = await loadMarkedPages(crowi, operation._id);
  if (progress.domainApplied !== true) {
    if (marked.length > 0) return { kind: 'prepared-only' };
    return progress.applyStarted === true ? { kind: 'indeterminate', code: 'corrupt-evidence' } : { kind: 'absent' };
  }
  const kind = extension ? extension.markerKind : 'pointer';
  const finals = await finalsFor(crowi, operation, extension, coreIntent, marked);
  for (const page of marked) {
    const final = finals.get(objectIdHex(page.pageId));
    if (!final || classifyMarkedPage(page.evidence, page.marker, kind, final) !== 'final') return { kind: 'indeterminate', code: 'corrupt-evidence' };
  }
  return { kind: 'applied-current' };
};

// ---------------------------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------------------------

type Stopped = { kind: 'stop'; outcome: ResumeOutcome };
type Step = { kind: 'continue' } | Stopped;
const CONTINUE: Step = { kind: 'continue' };
const stop = (outcome: ResumeOutcome): Stopped => ({ kind: 'stop', outcome });

/** The intent an execution runs: a core pointer mode, or a registered extension with its own rule. */
type CoordinatorIntent =
  | ({ extension: null } & PointerOperationIntent)
  | ({ extension: HierarchyOperationExtension } & ExtensionOperationIntent & {
        anchorPath: null;
        historyAction: null;
        linkClaimRetirement: null;
        authorization: 'manage';
        recovery: null;
        planContext: null;
      });

interface Execution {
  handle: OperationHandle;
  context: DispatchContext;
  intent: CoordinatorIntent;
  permit: FreshStartPermit | null;
  /** The first response's details of a refusal: never stored, never replayed. */
  details: { digest?: string; reason?: string } | null;
  /** The batch path's lease renewal, spaced by time. */
  renew: LeaseRenewer;
}

const deadlinePassed = (exec: Execution): boolean => exec.context.deadline !== undefined && Date.now() >= exec.context.deadline;

/** An install or removal, and an extension that asks for it, go a batch at a time; anything else goes Page by Page. */
const isBatched = (exec: Execution): boolean =>
  exec.intent.extension ? exec.intent.extension.batch?.handles(exec.handle.operation) === true : exec.intent.mode !== 'repoint-one';

const markerKindOf = (exec: Execution): PageTransitionKind => (exec.intent.extension ? exec.intent.extension.markerKind : 'pointer');

async function stopForRecovery(exec: Execution, code: string, pageId?: Types.ObjectId): Promise<Stopped> {
  const marked = await requireRecovery(exec.handle, code, pageId ? { pageId } : {});
  return stop(marked === 'marked' ? 'pending' : 'lease-lost');
}

/** The gate epoch this operation holds, from its progress. */
const heldGateEpoch = (handle: OperationHandle): number | null => {
  const gate = handle.progress.gate;
  return isRecord(gate) && typeof gate.epoch === 'number' && gate.released !== true ? gate.epoch : null;
};

async function releaseGate(exec: Execution): Promise<'released' | 'lease-lost'> {
  const epoch = heldGateEpoch(exec.handle);
  if (epoch === null) return 'released';
  await releasePointerOperationGate(exec.handle.crowi, { operationId: exec.handle.id, epoch });
  const recorded = await advanceOperationProgress(exec.handle, { gate: { epoch, released: true } });
  return recorded === 'recorded' ? 'released' : 'lease-lost';
}

/** End the operation as refused before any marker of it exists: the gate is handed back first. */
async function failBeforeMarkers(exec: Execution, code: string, details?: { digest?: string; reason?: string }): Promise<Step> {
  const { handle } = exec;
  if ((await releaseGate(exec)) === 'lease-lost') return stop('lease-lost');
  let outcome: 'failed' | 'must-resume' | 'lease-lost' = 'must-resume';
  if (exec.permit) {
    outcome = await failAuthorizationOperationBeforeStart(handle.crowi, handle.operation, handle.token, exec.permit, async () => ({ kind: 'absent' }), {
      code,
    });
  }
  if (outcome === 'must-resume')
    outcome = await failAuthorizationOperationAfterConflict(handle.crowi, handle.id, handle.token, inspectPointerOperationEvidence, { code });
  if (outcome === 'failed') {
    exec.details = details ?? null;
    return stop('failed');
  }
  return stop(outcome === 'lease-lost' ? 'lease-lost' : 'pending');
}

/** Give back every marker of this operation at its source, then refuse. Only before any final was written. */
async function abandonMarkers(exec: Execution, code: string, details?: { digest?: string; reason?: string }): Promise<Step> {
  const { handle, intent } = exec;
  if (isBatched(exec)) return abandonMarkerBatches(exec, code, details);
  for (const page of await loadMarkedPages(handle.crowi, handle.id)) {
    if (intent.extension) {
      const given = await intent.extension.abandon(handle.crowi, handle.operation, page, () => renewOperation(handle));
      if (given === 'lease-lost') return stop('lease-lost');
      if (given !== 'cleared') return stopForRecovery(exec, 'marker-source-mismatch', page.pageId);
      continue;
    }
    const cleared = await clearPageAccessTransition(handle.crowi, {
      pageId: page.pageId,
      marker: page.marker,
      targetDigest: intent.transition.targetDigest,
      kind: 'pointer',
      mode: 'never-applied',
      renew: () => renewOperation(handle),
    });
    if (cleared.kind === 'lease-lost') return stop('lease-lost');
    if (cleared.kind !== 'cleared') return stopForRecovery(exec, 'marker-source-mismatch', page.pageId);
  }
  return failBeforeMarkers(exec, code, details);
}

/** How many Pages carry this operation's marker now, unreadable ones included, from the primary. */
export async function countMarkedPages(crowi: Crowi, operationId: Types.ObjectId): Promise<number> {
  return guarded('page', () =>
    crowi.model('Page').collection.countDocuments({ 'accessPolicyTransition.operationId': operationId }, { readPreference: 'primary' }),
  );
}

/** A Page still carrying this operation's marker, whether or not its row can be read. */
async function findMarkedPageId(exec: Execution): Promise<Types.ObjectId | null> {
  const { handle } = exec;
  const row = await guarded('page', () =>
    handle.crowi.model('Page').collection.findOne({ 'accessPolicyTransition.operationId': handle.id }, { projection: { _id: 1 }, readPreference: 'primary' }),
  );
  return (row?._id as Types.ObjectId | undefined) ?? null;
}

/** {@link abandonMarkers} a batch at a time, reading again until no marker of this operation is left. */
async function abandonMarkerBatches(exec: Execution, code: string, details?: { digest?: string; reason?: string }): Promise<Step> {
  const { handle, intent } = exec;
  let failures = 0;
  for (let pass = 1; ; pass++) {
    const marked = await loadMarkedPages(handle.crowi, handle.id);
    if (marked.length === 0) {
      // An unreadable Page is left out of `marked`, and the gate must not be handed back over its marker.
      const stranded = givesUpWhenBlocked(exec) || intent.extension ? await findMarkedPageId(exec) : null;
      return stranded ? stopForRecovery(exec, 'marker-source-mismatch', stranded) : failBeforeMarkers(exec, code, details);
    }
    if (pass > REGION_PASSES) return stop('pending');
    for (const unit of unitsOf(marked)) {
      const cleared = await clearPageAccessTransitionsBatch(handle.crowi, {
        operationId: handle.id,
        kind: markerKindOf(exec),
        targetDigest: intent.transition.targetDigest,
        mode: 'never-applied',
        pages: unit,
        renew: exec.renew,
      });
      if (cleared.kind === 'lease-lost') return stop('lease-lost');
      if (cleared.mismatched) return stopForRecovery(exec, 'marker-source-mismatch', cleared.mismatched);
      if (cleared.threw && ++failures > 1) return stop('pending');
    }
  }
}

/**
 * Every other topology change waits for the gate, so an install or a removal that cannot mark its region gives its
 * markers and the gate back and fails, as long as it has written nothing but markers. One a recovery repair holds is
 * that repair's to judge.
 */
const givesUpWhenBlocked = (exec: Execution): boolean =>
  !exec.intent.extension && isBatched(exec) && exec.handle.progress.applyStarted !== true && readRepairCorrelation(exec.handle.operation) === null;

/** Refuse before the writes began. A resumed operation can find markers already placed, which this takes off too. */
const refuseUnapplied = (exec: Execution, code: string, details?: { digest?: string; reason?: string }): Promise<Step> =>
  givesUpWhenBlocked(exec) ? abandonMarkers(exec, code, details) : failBeforeMarkers(exec, code, details);

async function giveUpRegion(exec: Execution, code: 'region-busy' | 'region-unusable', pageId?: Types.ObjectId): Promise<Stopped> {
  // The page is named to the operator only: a caller may not be allowed to know it exists.
  createLogger('crowi:authorization:pointer-operation').warn('operation gave up on its region', {
    operationId: objectIdHex(exec.handle.id),
    ...(pageId ? { pageId: objectIdHex(pageId) } : {}),
    code,
  });
  const step = await abandonMarkers(exec, code);
  return step.kind === 'stop' ? step : stop('pending');
}

/** A marker or a history move that will clear by itself is worth waiting for; any other needs repair. */
async function giveUpHeldMember(exec: Execution, pageId: Types.ObjectId): Promise<Stopped> {
  const entry = (await loadRawPageVersionEvidenceMany(exec.handle.crowi, [pageId])).get(String(pageId));
  const unusable = entry?.kind === 'malformed' || (entry?.kind === 'evidence' && (await transitionBlockerOf(exec.handle.crowi, entry.evidence)) === 'unusable');
  return giveUpRegion(exec, unusable ? 'region-unusable' : 'region-busy', pageId);
}

/** Whether an unreadable Page carries this operation's marker, which {@link abandonMarkers} would not see. */
async function holdsUnreadableMarker(exec: Execution, pageId: Types.ObjectId): Promise<boolean> {
  const { handle } = exec;
  const marked = await guarded('page', () =>
    handle.crowi.model('Page').collection.countDocuments({ _id: pageId, 'accessPolicyTransition.operationId': handle.id }, { readPreference: 'primary' }),
  );
  return marked > 0;
}

/** {@link giveUpRegion} for a Page that cannot be read. The gate is not handed back over one whose marker cannot be taken off. */
async function giveUpUnreadable(exec: Execution, pageId: Types.ObjectId): Promise<Stopped> {
  if (await holdsUnreadableMarker(exec, pageId)) return stopForRecovery(exec, 'marker-source-mismatch', pageId);
  return giveUpRegion(exec, 'region-unusable', pageId);
}

/** The anchor itself cannot be read. A user page install reports its region; anyone else gets the usual refusal. */
async function refuseUnreadableAnchor(exec: Execution, pageId: Types.ObjectId): Promise<Step> {
  if (!givesUpWhenBlocked(exec)) return failBeforeMarkers(exec, 'page-hidden');
  if (exec.intent.authorization === USER_HOME_AUTHORIZATION) return giveUpUnreadable(exec, pageId);
  if (await holdsUnreadableMarker(exec, pageId)) return stopForRecovery(exec, 'marker-source-mismatch', pageId);
  return abandonMarkers(exec, 'page-hidden');
}

/** O-1: take the gate, or wait. A gate this operation already holds is kept. */
async function holdGate(exec: Execution): Promise<Step> {
  const { handle } = exec;
  if (heldGateEpoch(handle) !== null) return CONTINUE;
  const acquired = await acquirePointerOperationGate(handle.crowi, { operationId: handle.id });
  if (acquired.kind === 'busy') return stop('pending');
  const recorded = await advanceOperationProgress(handle, { gate: { epoch: acquired.epoch, released: false } });
  return recorded === 'recorded' ? CONTINUE : stop('lease-lost');
}

/** Whether the user a user-home operation acts for still owns the range its anchor lies in. */
async function ownsUserHome(crowi: Crowi, intent: { anchorPath: string; actorId: Types.ObjectId }): Promise<boolean> {
  return (await resolveUserHomeOwner(crowi, intent.anchorPath))?.equals(intent.actorId) === true;
}

/** Whether the root head a request compared still is the root's head. */
export async function defaultHeadUnmoved(crowi: Crowi, policyId: Types.ObjectId, headRevision: string | null): Promise<boolean> {
  const root = await readPolicyByScope(crowi, { kind: 'root' });
  return !!root && root._id.equals(policyId) && root.headRevision === headRevision;
}

/** P-2 under the gate: the anchor and the inherited source still are what the request compared against. */
async function recheckExpected(exec: Execution): Promise<Step> {
  const { handle, intent } = exec;
  const crowi = handle.crowi;
  if (intent.extension) {
    if (handle.progress.extensionSealed === true) return CONTINUE;
    const checked = await intent.extension.recheck(crowi, handle.operation, 'before-mark', { renew: () => renewOperation(handle) });
    if (checked.ok === 'wait') return stop('pending');
    if (!checked.ok) return failBeforeMarkers(exec, checked.code, checked.details);
    // The extension sealed what it was accepted on under the gate; a resume never seals again.
    return (await advanceOperationProgress(handle, { extensionSealed: true })) === 'recorded' ? CONTINUE : stop('lease-lost');
  }
  const refuse = (code: string): Promise<Step> => refuseUnapplied(exec, code);
  // An install rooted at `/` from any caller must not reach its region, which is the whole wiki.
  if (intent.mode === 'install' && isTopPagePath(intent.anchorPath)) return refuse(ROOT_PAGE_FOLLOWS_DEFAULT);
  if (intent.authorization === RECOVERY_POINTER_AUTHORIZATION) return recheckRecoveryPointer(exec, 'before-mark');
  if (intent.authorization === USER_HOME_AUTHORIZATION && !(await ownsUserHome(crowi, intent))) return refuse('policy-revision-stale');
  if (intent.expected.defaultPolicyId && !(await defaultHeadUnmoved(crowi, intent.expected.defaultPolicyId, intent.expected.defaultHeadRevision ?? null)))
    return refuse('policy-revision-stale');
  let page: PageVersionEvidence | null;
  try {
    page = await loadRawPageVersionEvidence(crowi, intent.anchorPageId);
  } catch (err) {
    if (!(err instanceof PageEvidenceMalformedError)) throw err;
    return refuseUnreadableAnchor(exec, intent.anchorPageId);
  }
  if (!page || page.redirectTo !== null || page.path !== intent.anchorPath) return refuse('policy-revision-stale');
  const pointer = page.effectiveAccessPolicyId;
  const head = pointer ? await readCurrentPolicy(crowi, pointer) : null;
  const isAnchor = !!head && !!head.anchorPageId?.equals(intent.anchorPageId);
  if (intent.mode === 'install') {
    if (intent.expected.anchorPolicyId) {
      if (!isAnchor || !head?._id.equals(intent.expected.anchorPolicyId) || head.headRevision !== intent.expected.anchorHeadRevision)
        return refuse('policy-revision-stale');
    } else {
      if (isAnchor) return refuse('policy-revision-stale');
      if (
        !head ||
        !intent.expected.inheritedPolicyId ||
        !head._id.equals(intent.expected.inheritedPolicyId) ||
        head.headRevision !== intent.expected.inheritedHeadRevision
      )
        return refuse('policy-revision-stale');
    }
  } else if (intent.mode === 'remove') {
    if (
      !isAnchor ||
      !head ||
      !intent.expected.anchorPolicyId ||
      !head._id.equals(intent.expected.anchorPolicyId) ||
      head.headRevision !== intent.expected.anchorHeadRevision
    )
      return refuse('policy-revision-stale');
    const inherited = await resolveNearestAnchor(crowi, intent.anchorPath, { ignoreAnchorPageIds: [objectIdHex(intent.anchorPageId)] });
    if (
      inherited.kind !== 'ok' ||
      !intent.expected.inheritedPolicyId ||
      !inherited.anchor.policy._id.equals(intent.expected.inheritedPolicyId) ||
      inherited.anchor.policy.headRevision !== intent.expected.inheritedHeadRevision
    ) {
      return refuse('policy-revision-stale');
    }
  }
  return (await checkRestoreSourceUnderGate(exec)) ?? CONTINUE;
}

/**
 * A restore plan's source is checked once under the gate, after the anchor and source comparisons and before the first
 * marker. The pass is recorded before any marker exists, so a resume that finds markers already placed never checks
 * again. A conflict or an unfinished check ends the operation here, with the gate handed back.
 */
async function checkRestoreSourceUnderGate(exec: Execution): Promise<Step | null> {
  const { handle, intent } = exec;
  const restoreOfOperationId = intent.planContext?.restoreOfOperationId ?? null;
  if (restoreOfOperationId === null || (intent.mode !== 'install' && intent.mode !== 'remove')) return null;
  if (handle.progress.restoreGateCheck === 'passed') return null;
  const checked = await checkRestoreSource(handle.crowi, { restoreOfOperationId }, newRestoreCheckBudget());
  if (checked.kind === 'conflict') return refuseUnapplied(exec, 'plan-stale');
  if (checked.kind === 'incomplete') return refuseUnapplied(exec, 'evaluation-unavailable');
  return (await advanceOperationProgress(handle, { restoreGateCheck: 'passed' })) === 'recorded' ? null : stop('lease-lost');
}

/**
 * Who publishes an operation's policy change: the person a manage-authorised install or removal acts for, whose own
 * loss of MANAGE needs confirming; a recovery repair and a move publish as the system and never ask it.
 */
const publisherOf = (intent: Pick<CoordinatorIntent, 'authorization' | 'extension' | 'actorId'>): PolicyPublisher => {
  if (intent.authorization === USER_HOME_AUTHORIZATION) return 'user-home';
  return intent.authorization === 'manage' && !intent.extension ? { actorId: intent.actorId } : 'system';
};

/**
 * The terminal result keeps only a failure's code, never the reason of a missing confirmation. A plan operation that
 * the approver did not acknowledge as losing their own MANAGE is told apart from a manager-less result by the code.
 */
const confirmationFailureCode = (intent: Pick<PointerOperationIntent, 'planContext'>, reason: string): string =>
  intent.planContext !== null && reason === 'caller-loses-manage' ? 'caller-loses-manage' : 'destructive-confirmation-required';

/** P-5 for an install: the snapshot it will publish, confirmed before the first marker. Idempotent per operation. */
async function prepareSnapshot(exec: Execution): Promise<Step> {
  const { handle, intent } = exec;
  const publish = intent.publish;
  if (!publish || !intent.anchorPageId) return CONTINUE;
  // A move publishes a copy of what is stored; an install publishes what was asked for.
  const validation = intent.extension
    ? await validateCopiedBindings(handle.crowi, publish.bindings)
    : intent.authorization === USER_HOME_AUTHORIZATION && publish.ownerId
      ? await validateUserHomeBindings(handle.crowi, publish.bindings, publish.ownerId)
      : await validatePageAccessBindings(handle.crowi, publish.bindings, { ownerId: publish.ownerId });
  if (validation.kind !== 'ok') return refuseUnapplied(exec, 'validation-error');
  if (exec.permit) consumeFreshStartPermit(exec.permit);
  if ((await renewOperation(handle)) === 'lease-lost') return stop('lease-lost');
  const snapshot = await createSnapshot(handle.crowi, {
    policyId: publish.policyId,
    policyRevision: publish.policyRevision,
    ownerOperationId: handle.id,
    expectedHeadRevision: publish.expectedHeadRevision,
    bindings: validation.bindings,
    scope: { kind: 'page', anchorPageId: intent.anchorPageId, publisher: publisherOf(intent) },
    confirmation: snapshotConfirmation(intent.confirmation),
    followsDefault: publish.followsDefault,
  });
  if (snapshot.kind === 'destructive-confirmation-required')
    return refuseUnapplied(exec, confirmationFailureCode(intent, snapshot.reason), { digest: snapshot.digest, reason: snapshot.reason });
  if (snapshot.kind === 'conflict') return refuseUnapplied(exec, 'policy-snapshot-conflict');
  const recorded = await advanceOperationProgress(handle, { snapshot: { complete: true } });
  return recorded === 'recorded' ? CONTINUE : stop('lease-lost');
}

/**
 * A removal's confirmation: the inherited source must keep an actionable manager and leave the caller one, or the
 * caller confirmed exactly its digest for the reason it fails.
 */
async function checkRemovalConfirmation(exec: Execution): Promise<Step> {
  const { handle, intent } = exec;
  if (intent.extension || intent.mode !== 'remove') return CONTINUE;
  const head = await readCurrentPolicy(handle.crowi, intent.targetPolicyId);
  if (!head) return refuseUnapplied(exec, 'policy-revision-stale');
  const bindings = await readVerifiedBindings(handle.crowi, head);
  if (!bindings) return refuseUnapplied(exec, 'policy-unusable');
  const reason = await managerLossReason(handle.crowi, bindings, publisherOf(intent));
  if (!reason) return CONTINUE;
  const digest = canonicalizeBindings(bindings).digest;
  const confirmed = intent.confirmation.destructive && intent.confirmation.digest === digest && intent.confirmation.reason === reason;
  if (!confirmed) return refuseUnapplied(exec, confirmationFailureCode(intent, reason), { digest, reason });
  return CONTINUE;
}

/** The members a core mode marks: the region of the anchor without other anchors' subtrees, or the one Page of a re-point. */
async function scanMembers(exec: Execution, after: Types.ObjectId | null): Promise<RegionScan> {
  const { handle, intent } = exec;
  if (intent.extension) {
    return intent.extension.scan(handle.crowi, handle.operation, after, { renew: () => renewOperation(handle), expired: () => deadlinePassed(exec) });
  }
  if (intent.mode === 'repoint-one') {
    if (after) return { members: [], next: null };
    // A recovery pointer marks with the pointer the repair observed; nothing else gives `repoint-one` a member source.
    const observed = intent.recovery ? intent.recovery.observedPointer : null;
    return {
      members: [{ _id: intent.anchorPageId, kind: 'page', path: intent.anchorPath, governingPath: intent.anchorPath, effectiveAccessPolicyId: observed }],
      next: null,
    };
  }
  return scanRegion(handle.crowi, { rootPath: intent.anchorPath, rootPageId: intent.anchorPageId, excludeNestedAnchors: true, after });
}

/**
 * {@link markRegion} for one batch of members: the Pages are marked in one write, a creation is fenced on its own.
 * A member that cannot be marked stops the operation with every member before it already marked.
 */
async function markBatch(exec: Execution, members: readonly RegionMember[]): Promise<{ kind: 'marked'; placed: number } | Stopped> {
  const { handle, intent } = exec;
  let segment: Types.ObjectId[] = [];
  let placed = 0;
  const flush = async (): Promise<Stopped | null> => {
    if (segment.length === 0) return null;
    const set = await setPageAccessTransitionsBatch(handle.crowi, {
      operationId: handle.id,
      kind: markerKindOf(exec),
      targetDigest: intent.transition.targetDigest,
      pageIds: segment,
      renew: exec.renew,
    });
    segment = [];
    switch (set.kind) {
      case 'done':
        placed += set.placed;
        return null;
      case 'busy':
        return givesUpWhenBlocked(exec) ? await giveUpHeldMember(exec, set.pageId) : { kind: 'stop', outcome: 'pending' };
      case 'pending':
        return { kind: 'stop', outcome: 'pending' };
      case 'lease-lost':
        return { kind: 'stop', outcome: 'lease-lost' };
      case 'malformed':
        return givesUpWhenBlocked(exec) ? await giveUpUnreadable(exec, set.pageId) : await stopForRecovery(exec, 'malformed-page-evidence', set.pageId);
      case 'source-mismatch-exhausted':
        return givesUpWhenBlocked(exec)
          ? await giveUpRegion(exec, 'region-unusable', set.pageId)
          : await stopForRecovery(exec, 'marker-source-mismatch', set.pageId);
    }
  };
  for (const member of members) {
    // An extension hands its members over without a pointer.
    if (!intent.extension && member.kind === 'page' && !member.effectiveAccessPolicyId) {
      return (
        (await flush()) ??
        (givesUpWhenBlocked(exec) ? await giveUpRegion(exec, 'region-unusable', member._id) : await stopForRecovery(exec, 'region-pointer-missing', member._id))
      );
    }
    if (member.kind !== 'creation') {
      segment.push(member._id);
      continue;
    }
    const stopped = await flush();
    if (stopped) return stopped;
    if ((await exec.renew()) === 'lease-lost') return { kind: 'stop', outcome: 'lease-lost' };
    const fenced = await fenceProvisionalCreation(handle.crowi, { pageId: member._id, operationId: handle.id });
    if (fenced.kind === 'contended') return givesUpWhenBlocked(exec) ? giveUpRegion(exec, 'region-busy', member._id) : { kind: 'stop', outcome: 'pending' };
    if ((fenced.kind === 'fenced' && !fenced.replay) || fenced.kind === 'published') placed += 1;
  }
  return (await flush()) ?? { kind: 'marked', placed };
}

/** {@link markBatch}, one member at a time: an extension and a one-Page re-point. */
async function markEach(exec: Execution, members: readonly RegionMember[]): Promise<{ kind: 'marked'; placed: number } | Stopped> {
  const { handle, intent } = exec;
  let placed = 0;
  for (const member of members) {
    if (deadlinePassed(exec)) return stop('pending');
    if ((await renewOperation(handle)) === 'lease-lost') return stop('lease-lost');
    // A recovery pointer exists to repair exactly such a Page: its observed (possibly missing) pointer is its source.
    if (member.kind === 'page' && !member.effectiveAccessPolicyId && !intent.extension && intent.authorization !== RECOVERY_POINTER_AUTHORIZATION) {
      // A member without a pointer under model authority cannot be re-pointed safely: the region needs repair.
      return stopForRecovery(exec, 'region-pointer-missing', member._id);
    }
    if (member.kind === 'creation') {
      const fenced = await fenceProvisionalCreation(handle.crowi, { pageId: member._id, operationId: handle.id });
      if (fenced.kind === 'contended') return stop('pending');
      // A creation that published between the scan and the fence is now an ordinary Page at its requested path:
      // another pass must mark it as a member, or it would keep the pointer it published under.
      if ((fenced.kind === 'fenced' && !fenced.replay) || fenced.kind === 'published') placed += 1;
      continue;
    }
    const set = await setPageAccessTransition(handle.crowi, {
      operationId: handle.id,
      kind: markerKindOf(exec),
      targetDigest: intent.transition.targetDigest,
      pageId: member._id,
    });
    switch (set.kind) {
      case 'set':
        if (!set.replay) placed += 1;
        break;
      case 'missing':
      case 'redirect-stub':
        break;
      case 'busy':
        // Another operation or a history move holds a member: this operation waits, holding what it has.
        return stop('pending');
      case 'malformed':
        return stopForRecovery(exec, 'malformed-page-evidence', member._id);
      case 'source-mismatch-exhausted':
        return stopForRecovery(exec, 'marker-source-mismatch', member._id);
    }
  }
  return { kind: 'marked', placed };
}

/** O-3 / O-4: mark every member, fence every prepared creation, in passes until a pass finds nothing new (at most three). */
async function markRegion(exec: Execution): Promise<Step> {
  if (exec.permit) consumeFreshStartPermit(exec.permit);
  for (let pass = 1; pass <= REGION_PASSES; pass++) {
    let placed = 0;
    let after: Types.ObjectId | null = null;
    for (;;) {
      const batch = await scanMembers(exec, after);
      if (batch === 'lease-lost') return stop('lease-lost');
      if (batch === 'pending') return stop('pending');
      for (const members of isBatched(exec) ? unitsOf(batch.members) : [batch.members]) {
        if (isBatched(exec) && deadlinePassed(exec)) return stop('pending');
        const marked = await (isBatched(exec) ? markBatch(exec, members) : markEach(exec, members));
        if (marked.kind === 'stop') return marked;
        placed += marked.placed;
      }
      if (!batch.next) break;
      after = batch.next;
    }
    if (placed === 0) return CONTINUE;
  }
  // Members kept arriving: the region is not stable yet. What is marked stays and the next resume continues, unless
  // the operation gives up.
  return givesUpWhenBlocked(exec) ? giveUpRegion(exec, 'region-busy') : stop('pending');
}

/** R-3 under the gate: the actor holds MANAGE over every pre-change policy (or legacy ACL) of what this operation marked. */
async function recheckStructure(exec: Execution): Promise<Step> {
  const { handle, intent } = exec;
  if (intent.extension) {
    // An extension decides its own structural targets (the policies its moves change, the stubs it removes) and the
    // set it previewed; every refusal here gives back what was marked.
    const checked = await intent.extension.recheck(handle.crowi, handle.operation, 'after-mark', { renew: () => renewOperation(handle) });
    if (checked.ok === 'wait') return stop('pending');
    return checked.ok ? CONTINUE : abandonMarkers(exec, checked.code, checked.details);
  }
  if (intent.authorization === RECOVERY_POINTER_AUTHORIZATION) return recheckRecoveryPointer(exec, 'after-mark');
  const marked = await loadMarkedPages(handle.crowi, handle.id);
  // A region that left out its own anchor would publish a policy nothing follows and still report it applied.
  if ((intent.mode === 'install' || intent.mode === 'remove') && !marked.some((page) => page.pageId.equals(intent.anchorPageId))) {
    return abandonMarkers(exec, 'policy-revision-stale');
  }
  if (intent.authorization === USER_HOME_AUTHORIZATION) {
    return (await ownsUserHome(handle.crowi, intent)) ? CONTINUE : abandonMarkers(exec, 'policy-revision-stale');
  }
  const targets: StructuralTarget[] = [];
  const heads = new Map<string, PolicySnapshotHead>();
  for (const { evidence, marker } of marked) {
    const source = marker.sourceDigestInputs.effectiveAccessPolicyId;
    const policyId = source.present ? source.value : null;
    if (policyId) {
      const key = objectIdHex(policyId);
      let head = heads.get(key);
      if (!head) {
        const read = await readCurrentPolicy(handle.crowi, policyId);
        if (!read) return abandonMarkers(exec, 'policy-unusable');
        head = read;
        heads.set(key, head);
      }
      targets.push({ policy: head });
    }
    targets.push({ legacy: { grant: evidence.grant, creator: evidence.creator, grantedUsers: evidence.grantedUsers } });
  }
  const decided = await authorizeStructuralPolicy(handle.crowi, { actorId: intent.actorId, targets });
  if (decided.kind === 'unavailable') return abandonMarkers(exec, 'policy-unusable');
  if (decided.kind === 'deny') return abandonMarkers(exec, decided.decision === 'deny-forbidden' ? 'structural-forbidden' : 'page-hidden');
  return CONTINUE;
}

/**
 * P-6: the complete snapshot an operation prepared, read back from its manifest and verified against what the
 * operation fixed — its owner, its predecessor — and its grant rows against the manifest's count and digest. A
 * resume publishes from this ref and from nothing it was handed. `null` when it is not complete or not this owner's.
 */
export async function readPreparedPolicySnapshotRef(
  crowi: Crowi,
  input: {
    policyId: Types.ObjectId;
    policyRevision: LowercaseObjectIdHex;
    ownerOperationId: Types.ObjectId;
    expectedHeadRevision: LowercaseObjectIdHex | null;
  },
): Promise<CompletePolicySnapshotRef | null> {
  const manifest = await readSnapshotManifest(crowi, { policyId: input.policyId, policyRevision: input.policyRevision });
  if (!manifest || manifest.state !== 'complete' || !manifest.ownerOperationId?.equals(input.ownerOperationId)) return null;
  if (manifest.expectedPredecessorRevision !== input.expectedHeadRevision) return null;
  const grants = await readSnapshotGrants(crowi, { policyId: input.policyId, policyRevision: input.policyRevision });
  const canonical = canonicalizeBindings(grants);
  if (grants.length !== manifest.bindingCount || canonical.digest !== manifest.bindingDigest) return null;
  return {
    policyId: input.policyId,
    policyRevision: input.policyRevision,
    expectedHeadRevision: input.expectedHeadRevision,
    digest: manifest.bindingDigest as CanonicalBindingDigest,
    principalKeys: manifest.principalSummary as readonly PrincipalKey[],
    bindingCount: manifest.bindingCount,
  };
}

/** Publish the head an install owns: a new headed policy, or the next head of the retained one. */
async function publishHead(exec: Execution): Promise<Step> {
  const { handle, intent } = exec;
  const publish = intent.publish;
  if (!publish || !intent.anchorPageId || handle.progress.headPublished === true) return CONTINUE;
  if ((await renewOperation(handle)) === 'lease-lost') return stop('lease-lost');
  const ref = await readPreparedPolicySnapshotRef(handle.crowi, {
    policyId: publish.policyId,
    policyRevision: publish.policyRevision,
    ownerOperationId: handle.id,
    expectedHeadRevision: publish.expectedHeadRevision,
  });
  if (!ref) return stopForRecovery(exec, 'snapshot-incomplete');
  if (publish.newPolicy) {
    const inserted = await insertHeadedPolicy(handle.crowi, {
      policyId: publish.policyId,
      scope: { kind: 'page', anchorPageId: intent.anchorPageId },
      snapshotRef: ref,
    });
    const owned = inserted.kind === 'inserted' || (inserted.kind === 'duplicate-scope' && inserted.policy?._id.equals(publish.policyId) === true);
    if (!owned) return stopForRecovery(exec, inserted.kind === 'invalid-snapshot' ? 'snapshot-invalid' : 'policy-scope-taken');
  } else {
    const step = await runPolicyHeadStep(handle, { policyId: publish.policyId, expectedHeadRevision: publish.expectedHeadRevision, ref });
    if (step.kind === 'lease-lost') return stop('lease-lost');
    if (step.kind === 'stale-prepared') return abandonMarkers(exec, 'policy-revision-stale');
    if (step.kind === 'invalid-snapshot' || step.kind === 'recovery-required')
      return stopForRecovery(exec, step.kind === 'invalid-snapshot' ? 'snapshot-invalid' : step.code);
  }
  const recorded = await advanceOperationProgress(handle, { firstDurableStep: true, headPublished: true });
  return recorded === 'recorded' ? CONTINUE : stop('lease-lost');
}

/** The fixed final of one marked Page: the core rule, or the extension's own. `null` when the extension cannot say. */
const finalOf = async (exec: Execution, page: MarkedPage): Promise<PageTransitionFinal | null> =>
  exec.intent.extension ? exec.intent.extension.finalOf(exec.handle.crowi, exec.handle.operation, page) : coreFinal(exec.intent, page.evidence.path);

/** The core writes of {@link applyFinals}, a batch at a time. */
async function applyFinalBatches(exec: Execution): Promise<Step> {
  const { handle, intent } = exec;
  for (const unit of unitsOf(await loadMarkedPages(handle.crowi, handle.id))) {
    if (deadlinePassed(exec)) return stop('pending');
    const writes: MarkedPageWrite[] = [];
    let refused: { code: string; pageId: Types.ObjectId } | null = null;
    for (const page of unit) {
      if (!markerFenceMatches(page.marker, { kind: 'pointer', targetDigest: intent.transition.targetDigest, pageId: page.pageId })) {
        refused = { code: 'marker-conflict', pageId: page.pageId };
        break;
      }
      const final = await finalOf(exec, page);
      if (!final) {
        refused = { code: 'marker-final-unknown', pageId: page.pageId };
        break;
      }
      const state = classifyMarkedPage(page.evidence, page.marker, 'pointer', final);
      if (state === 'diverged') {
        refused = { code: 'marker-value-diverged', pageId: page.pageId };
        break;
      }
      if (state === 'source') writes.push({ pageId: page.pageId, marker: page.marker, final });
    }
    const written = await writePagesUnderAccessTransitionBatch(handle.crowi, {
      kind: 'pointer',
      targetDigest: intent.transition.targetDigest,
      pages: writes,
      renew: exec.renew,
    });
    if (written.kind === 'lease-lost') return stop('lease-lost');
    if (written.kind === 'pending') return stop('pending');
    if (written.kind === 'mismatch') return stopForRecovery(exec, 'marker-source-mismatch', written.pageId);
    if (refused) return stopForRecovery(exec, refused.code, refused.pageId);
  }
  return CONTINUE;
}

/** {@link applyFinalBatches} for an extension that batches: each unit is written through its own `apply`. */
async function applyExtensionBatches(exec: Execution): Promise<Step> {
  const { handle, intent } = exec;
  const batch = intent.extension?.batch as HierarchyBatchExtension;
  const kind = markerKindOf(exec);
  for (const unit of unitsOf(await loadMarkedPages(handle.crowi, handle.id))) {
    if (deadlinePassed(exec)) return stop('pending');
    for (const page of unit) {
      if (!markerFenceMatches(page.marker, { kind, targetDigest: intent.transition.targetDigest, pageId: page.pageId }))
        return stopForRecovery(exec, 'marker-conflict', page.pageId);
    }
    const finals = await batch.finalsOf(handle.crowi, handle.operation, unit);
    const members: (MarkedPage & { final: PageTransitionFinal })[] = [];
    for (const page of unit) {
      const final = finals.get(objectIdHex(page.pageId));
      if (!final) return stopForRecovery(exec, 'marker-final-unknown', page.pageId);
      members.push({ ...page, final });
    }
    if (exec.permit) consumeFreshStartPermit(exec.permit);
    const applied = await batch.apply(handle.crowi, handle.operation, members, exec.renew);
    if (applied === 'lease-lost') return stop('lease-lost');
    if (applied === 'pending') return stop('pending');
    if (typeof applied === 'object') return stopForRecovery(exec, 'marker-source-mismatch', applied.conflict);
  }
  return CONTINUE;
}

/** {@link applyFinalBatches}, one Page at a time: an extension writes through its own `apply`. */
async function applyFinalEach(exec: Execution): Promise<Step> {
  const { handle, intent } = exec;
  const kind = markerKindOf(exec);
  for (const page of await loadMarkedPages(handle.crowi, handle.id)) {
    if (deadlinePassed(exec)) return stop('pending');
    if (!markerFenceMatches(page.marker, { kind, targetDigest: intent.transition.targetDigest, pageId: page.pageId }))
      return stopForRecovery(exec, 'marker-conflict', page.pageId);
    const final = await finalOf(exec, page);
    if (!final) return stopForRecovery(exec, 'marker-final-unknown', page.pageId);
    if (intent.extension) {
      if (exec.permit) consumeFreshStartPermit(exec.permit);
      const applied = await intent.extension.apply(handle.crowi, handle.operation, {
        pageId: page.pageId,
        marker: page.marker,
        final,
        evidence: page.evidence,
        renew: () => renewOperation(handle),
        expired: () => deadlinePassed(exec),
      });
      if (applied === 'lease-lost') return stop('lease-lost');
      if (applied === 'pending') return stop('pending');
      if (applied === 'conflict') return stopForRecovery(exec, 'marker-source-mismatch', page.pageId);
      continue;
    }
    const state = classifyMarkedPage(page.evidence, page.marker, 'pointer', final);
    if (state === 'final') continue;
    if (state === 'diverged') return stopForRecovery(exec, 'marker-value-diverged', page.pageId);
    const written = await writePageUnderAccessTransition(handle.crowi, {
      pageId: page.pageId,
      marker: page.marker,
      targetDigest: intent.transition.targetDigest,
      kind: 'pointer',
      final,
      renew: () => renewOperation(handle),
    });
    if (written.kind === 'lease-lost') return stop('lease-lost');
    if (written.kind !== 'written') return stopForRecovery(exec, 'marker-source-mismatch', page.pageId);
  }
  return CONTINUE;
}

/** Write every marked Page's fixed final under its marker. An extension writes through its own `apply`. */
async function applyFinals(exec: Execution): Promise<Step> {
  const { handle } = exec;
  const kind = markerKindOf(exec);
  const batched = exec.intent.extension ? applyExtensionBatches : applyFinalBatches;
  const written = await (isBatched(exec) ? batched(exec) : applyFinalEach(exec));
  if (written.kind === 'stop') return written;
  // The latch: every marked Page holds its final; only then may anything after it run.
  const marked = await loadMarkedPages(handle.crowi, handle.id);
  const finals = await finalsFor(handle.crowi, handle.operation, exec.intent.extension, exec.intent.extension ? null : exec.intent, marked);
  for (const page of marked) {
    const final = finals.get(objectIdHex(page.pageId));
    if (!final || classifyMarkedPage(page.evidence, page.marker, kind, final) !== 'final') return stopForRecovery(exec, 'marker-value-diverged', page.pageId);
  }
  const recorded = await advanceOperationProgress(handle, { firstDurableStep: true, domainApplied: true });
  return recorded === 'recorded' ? CONTINUE : stop('lease-lost');
}

/** O-4: the domain is closed once every write and the extension's own children are final; the gate goes back before the strict barrier. */
async function closeDomain(exec: Execution): Promise<Step> {
  const { handle, intent } = exec;
  if (handle.progress.domainClosed !== true) {
    if (intent.extension && !(await intent.extension.settled(handle.crowi, handle.operation))) return stop('pending');
    if ((await advanceOperationProgress(handle, { domainClosed: true })) === 'lease-lost') return stop('lease-lost');
  }
  return (await releaseGate(exec)) === 'released' ? CONTINUE : stop('lease-lost');
}

/** I-1: every Page whose pointer this operation changed is reindexed strictly before its marker goes. A failure keeps the markers. */
async function strictBarrier(exec: Execution): Promise<Step> {
  const { handle } = exec;
  if (handle.progress.strictDone === true) return CONTINUE;
  // Marked Pages come in `_id` order, which lowercase hex keeps, so the cursor names everything already indexed.
  const cursor = handle.progress.strictCursor;
  for (const page of await loadMarkedPages(handle.crowi, handle.id)) {
    const pageId = objectIdHex(page.pageId);
    if (cursor !== undefined && pageId <= cursor) continue;
    if (deadlinePassed(exec)) return stop('pending');
    if ((await renewOperation(handle)) === 'lease-lost') return stop('lease-lost');
    const result = await indexPageInSearchByIdStrict(handle.crowi, pageId);
    if (!result.ok) {
      const recorded = await advanceOperationProgress(handle, { strictFailure: { pageId, reason: result.reason } });
      return stop(recorded === 'recorded' ? 'pending' : 'lease-lost');
    }
    if ((await advanceOperationProgress(handle, { strictCursor: pageId })) === 'lease-lost') return stop('lease-lost');
  }
  const recorded = await advanceOperationProgress(handle, { strictDone: true, strictFailure: null });
  return recorded === 'recorded' ? CONTINUE : stop('lease-lost');
}

/**
 * The anchor's install or removal entry and the bindings it records: an install goes from the inherited policy the
 * request compared against to the head it published, a removal from the anchor's own head to the inherited head it
 * lands on.
 */
function pointerHistoryEvent(
  crowi: Crowi,
  intent: Pick<PointerOperationIntent, 'expected' | 'targetPolicyId' | 'targetHeadRevision'>,
  action: 'install' | 'remove',
  operationId: string,
) {
  const install = action === 'install';
  const before = install
    ? { policyId: intent.expected.inheritedPolicyId, policyRevision: intent.expected.inheritedHeadRevision }
    : { policyId: intent.expected.anchorPolicyId, policyRevision: intent.expected.anchorHeadRevision };
  return accessPolicyChangedEvent(crowi, {
    action,
    operationId,
    before: { ...before, own: !install },
    after: { policyId: intent.targetPolicyId, policyRevision: intent.targetHeadRevision, own: install },
  });
}

/** The policy revisions a core operation fixed when it was accepted: the anchor's own head, the inherited head and the target head. */
function coreRevisions(intent: PointerOperationIntent): PolicyRevisions {
  const revisions = new Map<string, LowercaseObjectIdHex>();
  const fix = (policyId: Types.ObjectId | null, revision: LowercaseObjectIdHex | null) => {
    if (policyId && revision) revisions.set(objectIdHex(policyId), revision);
  };
  fix(intent.expected.inheritedPolicyId, intent.expected.inheritedHeadRevision);
  fix(intent.expected.anchorPolicyId, intent.expected.anchorHeadRevision);
  fix(intent.targetPolicyId, intent.targetHeadRevision);
  return revisions;
}

/** Why a core operation re-points a Page other than its anchor, and the anchor that caused it (none for a repair). */
const coreFollowCause = (intent: PointerOperationIntent): { cause: PageAccessFollowCause; causePageId: Types.ObjectId | null } =>
  intent.mode === 'install'
    ? { cause: 'install', causePageId: intent.anchorPageId }
    : intent.mode === 'remove'
      ? { cause: 'remove', causePageId: intent.anchorPageId }
      : { cause: 'recovery', causePageId: null };

/**
 * What a history command's `contended` means for a marked Page: the command cannot tell a busy outbox from a release
 * CAS that no longer matches, so the Page is read again. Still marked by this operation but not at its final is a
 * divergence (`mismatch`, recovery's business); a marker already gone was released by an earlier holder; anything
 * else is a busy outbox that a later attempt retries.
 */
async function judgeContendedRelease(
  crowi: Crowi,
  input: { pageId: Types.ObjectId; operationId: Types.ObjectId; marker: PageAccessTransition; kind: PageTransitionKind; final: PageTransitionFinal },
): Promise<'released' | 'contended' | 'mismatch'> {
  let current: PageVersionEvidence | null;
  try {
    current = await loadRawPageVersionEvidence(crowi, input.pageId);
  } catch (err) {
    if (err instanceof PageEvidenceMalformedError) return 'mismatch';
    throw err;
  }
  if (!current) return 'mismatch';
  const held = current.accessPolicyTransition;
  if (!markerOwnedBy(held, input.operationId)) return 'released';
  if (held?.fence !== input.marker.fence) return 'mismatch';
  return classifyMarkedPage(current, input.marker, input.kind, input.final) === 'final' ? 'contended' : 'mismatch';
}

/** What a marker release that also records a Page's history entry answers. */
export type HistoryReleaseOutcome = 'released' | 'contended' | 'mismatch' | 'lease-lost';

/**
 * Release one marked Page at its fixed final, recording `event` in the same write when there is one (S-3): the entry
 * and the end of the marker land together, so a resumed release finds the Page released and never writes it twice.
 * The CAS pins exactly what a release without an entry pins. A Page that records no history (not tracked) is released
 * without the entry. `contended` (a busy outbox, a lost race) leaves the marker for the next attempt.
 */
export async function releaseMarkerWithHistory(
  crowi: Crowi,
  input: {
    pageId: Types.ObjectId;
    marker: PageAccessTransition;
    kind: PageTransitionKind;
    targetDigest: string;
    final: PageTransitionFinal;
    renew: LeaseRenewer;
    actor: Types.ObjectId;
    source: PageHistoryEventSource;
    operationId: Types.ObjectId;
    event: { kind: 'access_policy_changed'; payload: StoredPageHistoryPayloadByKind['access_policy_changed'] } | null;
  },
): Promise<HistoryReleaseOutcome> {
  const { event } = input;
  if (!event) {
    const cleared = await clearPageAccessTransition(crowi, {
      pageId: input.pageId,
      marker: input.marker,
      targetDigest: input.targetDigest,
      kind: input.kind,
      mode: 'applied',
      final: input.final,
      renew: input.renew,
    });
    return cleared.kind === 'cleared' ? 'released' : cleared.kind === 'lease-lost' ? 'lease-lost' : 'mismatch';
  }
  if (!markerFenceMatches(input.marker, { kind: input.kind, targetDigest: input.targetDigest, pageId: input.pageId })) return 'mismatch';
  if ((await input.renew()) === 'lease-lost') return 'lease-lost';
  const expected = appliedReleaseExpected(input.pageId, input.marker, input.kind, input.final);
  const recorded = await runPageEventCommand(crowi, {
    pageId: input.pageId,
    actor: input.actor,
    source: input.source,
    operationId: objectIdHex(input.operationId),
    marker: releaseMarkerPin(input.operationId, input.marker, input.kind),
    clearMarker: true,
    plan: (snapshot) => ({
      decision: 'write',
      expected,
      set: {},
      event: snapshot.historyTracking?.state === 'ready' ? event : null,
    }),
  });
  if (recorded.status === 'committed') return 'released';
  if (recorded.status !== 'contended') return 'mismatch';
  return judgeContendedRelease(crowi, { pageId: input.pageId, operationId: input.operationId, marker: input.marker, kind: input.kind, final: input.final });
}

/**
 * Retire the link share and claims of a Page that follows another policy, before its marker is released: a resumed
 * release revisits only the Pages still marked, so a retirement left for after the release would be lost by a stop.
 * Retiring under the marker opens no window, since a marked Page is not readable and a claim's removal never writes
 * the Page. `false` (some were left, or the attempt threw) keeps the marker for a later attempt to retire again.
 */
export async function retirePolicyChangedLinkClaims(
  crowi: Crowi,
  input: { pageId: Types.ObjectId; actorId: Types.ObjectId; renew?: LeaseRenewer },
): Promise<boolean> {
  return (await retireClaimsBeforeRelease(crowi, { pageIds: [input.pageId], actorId: input.actorId, renew: input.renew })).size === 0;
}

/** {@link retirePolicyChangedLinkClaims} for many Pages: the hex ids of the ones that keep their marker. */
export async function retireClaimsBeforeRelease(
  crowi: Crowi,
  input: { pageIds: readonly Types.ObjectId[]; actorId: Types.ObjectId; renew?: LeaseRenewer },
): Promise<ReadonlySet<string>> {
  try {
    const { retireLinkClaims } = await import('./link-share');
    const retired = await retireLinkClaims(crowi, { pageIds: input.pageIds, rule: 'policy-changed', actorId: input.actorId, renew: input.renew });
    if (retired.kind === 'complete') return new Set();
    return new Set((retired.remaining ?? input.pageIds).map(objectIdHex));
  } catch (err) {
    createLogger('crowi:authorization:link-share').warn('link claim retirement failed before a release', {
      errorName: err instanceof Error ? err.name : 'unknown',
      pageId: objectIdHex(input.pageIds[0]),
    });
    return new Set(input.pageIds.map(objectIdHex));
  }
}

/**
 * Whether a release first retires the Page's link claims: only for a Page whose pointer moves, under model authority.
 * A repair's re-point always retires; an install or a removal only when its intent recorded the rule.
 */
const retiresLinkClaims = (
  crowi: Crowi,
  intent: Pick<PointerOperationIntent, 'mode' | 'linkClaimRetirement'>,
  change: ReturnType<typeof pointerChangeOf>,
): boolean => !!change && (intent.mode === 'repoint-one' || intent.linkClaimRetirement === 'policy-changed') && readRequestAuthority(crowi).mode === 'model';

/** The marker a release pins, at the generation the install left. */
export const releaseMarkerPin = (operationId: Types.ObjectId, marker: PageAccessTransition, kind: PageTransitionKind) => ({
  'accessPolicyTransition.operationId': operationId,
  'accessPolicyTransition.fence': marker.fence,
  'accessPolicyTransition.kind': kind,
  accessGeneration: marker.sourceDigestInputs.sourceGeneration + 1,
});

/** What releasing one core-operation Page answers; `rejected` is the anchor's own entry refused. */
type CoreReleaseOutcome = HistoryReleaseOutcome | 'rejected';

/**
 * Release one Page a core operation marked. The anchor's release carries its install or removal entry; any other Page
 * whose pointer the operation changed carries a `follow` entry; a Page whose pointer it left alone carries none.
 */
async function releaseCoreMember(
  crowi: Crowi,
  input: {
    intent: PointerOperationIntent;
    operationId: Types.ObjectId;
    page: MarkedPage;
    final: PageTransitionFinal;
    sides: PolicySideReader;
    renew: LeaseRenewer;
  },
): Promise<CoreReleaseOutcome> {
  const { intent, operationId, page, final } = input;
  const operationHex = objectIdHex(operationId);
  const change = pointerChangeOf(page.marker, final);
  // Retired under the marker, before any release, so a stop leaves a marked Page to retire again.
  if (retiresLinkClaims(crowi, intent, change)) {
    if (!(await retirePolicyChangedLinkClaims(crowi, { pageId: page.pageId, actorId: intent.actorId, renew: input.renew }))) return 'contended';
  }
  if (page.pageId.equals(intent.anchorPageId) && intent.historyAction) {
    const event = await pointerHistoryEvent(crowi, intent, intent.historyAction, operationHex);
    const recorded = await runPageEventCommand(crowi, {
      pageId: page.pageId,
      actor: intent.actorId,
      source: toPageHistoryEventSource(intent.source),
      operationId: operationHex,
      marker: releaseMarkerPin(operationId, page.marker, 'pointer'),
      clearMarker: true,
      plan: () => ({
        decision: 'write',
        expected: { redirectTo: null, effectiveAccessPolicyId: final.effectiveAccessPolicyId ?? null, authorizationPath: final.authorizationPath ?? null },
        set: {},
        event,
      }),
    });
    if (recorded.status === 'committed') return 'released';
    if (recorded.status !== 'contended') return 'rejected';
    return judgeContendedRelease(crowi, { pageId: page.pageId, operationId, marker: page.marker, kind: 'pointer', final });
  }
  const event = change
    ? await accessPolicyFollowedEvent(input.sides, {
        operationId: operationHex,
        ...coreFollowCause(intent),
        change,
        ...(intent.recovery
          ? await ownTargetHistory(crowi, { pageId: page.pageId, change, revisions: coreRevisions(intent) })
          : { revisions: coreRevisions(intent) }),
      })
    : null;
  return releaseMarkerWithHistory(crowi, {
    pageId: page.pageId,
    marker: page.marker,
    kind: 'pointer',
    targetDigest: intent.transition.targetDigest,
    final,
    renew: input.renew,
    actor: intent.actorId,
    source: toPageHistoryEventSource(intent.source),
    operationId,
    event,
  });
}

/**
 * R-10: the Pages this operation re-pointed and each one's previous pointer, read from the markers still standing.
 * Past the page bound, or on an operation a repair holds, only the unavailability is recorded: a repair may adopt or
 * re-point the region again, so a receipt would no longer say what the operation did.
 */
async function buildRestoreReceipt(exec: Execution, intent: PointerOperationIntent, plan: PlanContext): Promise<RestoreReceipt> {
  const { handle } = exec;
  const inherit = intent.mode === 'remove';
  const publish = intent.publish;
  const source = inherit
    ? { policyId: intent.targetPolicyId, headRevision: intent.targetHeadRevision }
    : { policyId: intent.expected.inheritedPolicyId, headRevision: intent.expected.inheritedHeadRevision };
  const base = {
    version: 1 as const,
    kind: inherit ? ('inherit' as const) : ('install' as const),
    planId: plan.planId,
    anchorPageId: objectIdHex(intent.anchorPageId),
    policyId: objectIdHex(inherit ? (intent.expected.anchorPolicyId ?? intent.targetPolicyId) : (publish?.policyId ?? intent.targetPolicyId)),
    headRevisionBefore: inherit ? intent.expected.anchorHeadRevision : (publish?.expectedHeadRevision ?? null),
    headRevisionAfter: inherit ? null : (publish?.policyRevision ?? null),
    inheritedSource: source.policyId && source.headRevision ? { policyId: objectIdHex(source.policyId), headRevision: source.headRevision } : null,
  };
  const unavailable = (reason: 'bound-exceeded' | 'repair-completed'): RestoreReceipt => ({
    ...base,
    repointedStatus: 'unavailable',
    unavailableReason: reason,
    pages: [],
  });
  if (readRepairCorrelation(handle.operation) !== null) return unavailable('repair-completed');
  const pages: RestoreReceipt['pages'] = [];
  for (const page of await loadMarkedPages(handle.crowi, handle.id)) {
    const final = await finalOf(exec, page);
    const change = final ? pointerChangeOf(page.marker, final) : null;
    if (!change) continue;
    if (pages.length >= RESTORE_RECEIPT_MAX_PAGES) return unavailable('bound-exceeded');
    pages.push({ pageId: objectIdHex(page.pageId), before: change.before?.toHexString() ?? null });
  }
  return { ...base, repointedStatus: 'complete', unavailableReason: null, pages };
}

/** The markers carry each Page's previous pointer and vanish as they are released, so the receipt is durable first. */
async function recordRestoreReceipt(exec: Execution): Promise<'recorded' | 'lease-lost'> {
  const { handle, intent } = exec;
  if (intent.extension || intent.planContext === null || isRecord(handle.progress.restoreReceipt)) return 'recorded';
  return advanceOperationProgress(handle, { restoreReceipt: await buildRestoreReceipt(exec, intent, intent.planContext) });
}

/**
 * `fn` over `items`, at most {@link PAGE_SEARCH_CONCURRENCY} at once, renewing the lease before each. After a failure, a
 * lost lease or a throw no new one starts; the ones in flight finish before the outcome, or the first error, comes back.
 */
export async function mapHalting<T, F>(
  items: readonly T[],
  renew: LeaseRenewer,
  fn: (item: T) => Promise<F | null>,
): Promise<{ done: T[]; failure: F | null; leaseLost: boolean }> {
  let failure: F | null = null;
  let leaseLost = false;
  let thrown: { error: unknown } | null = null;
  const halted = () => failure !== null || leaseLost || thrown !== null;
  const results = await mapWithConcurrency(items, PAGE_SEARCH_CONCURRENCY, async (item) => {
    try {
      if (halted()) return false;
      if ((await renew()) === 'lease-lost') leaseLost = true;
      if (halted()) return false;
      const failed = await fn(item);
      if (failed === null) return true;
      failure ??= failed;
    } catch (error) {
      thrown ??= { error };
    }
    return false;
  });
  if (thrown) throw (thrown as { error: unknown }).error;
  return { done: items.filter((_, i) => results[i]), failure, leaseLost };
}

/** The strict reindex of one batch: only the Pages that were indexed are answered. */
async function reindexBatch(
  exec: Execution,
  pages: readonly MarkedPage[],
): Promise<{ indexed: MarkedPage[]; failure: { pageId: string; reason: SearchIndexFailureReason } | null; leaseLost: boolean }> {
  const { done, failure, leaseLost } = await mapHalting(pages, exec.renew, async (page) => {
    const pageId = objectIdHex(page.pageId);
    const result = await indexPageInSearchByIdStrict(exec.handle.crowi, pageId);
    return result.ok ? null : { pageId, reason: result.reason };
  });
  return { indexed: done, failure, leaseLost };
}

/** One Page of a batch release: its marker, the final it holds, and the history entry it takes if its pointer moved. */
type BatchRelease = MarkedPage & { final: PageTransitionFinal; history: MarkerReleaseEventItem | null };

export type MarkerReleaseItem = {
  pageId: Types.ObjectId;
  marker: PageAccessTransition;
  final: PageTransitionFinal;
  history: MarkerReleaseEventItem | null;
};

/**
 * Release a unit of marked Pages at their finals: a plain clear for a Page without a history entry, one write with
 * its entry for any other, each resent for those that did not match. `pending` stays marked; `mismatched` can never
 * match; `abandoned` is a write that threw twice. The staged entries are left for the caller to materialize.
 */
export async function sendMarkerReleases<T extends MarkerReleaseItem>(
  crowi: Crowi,
  input: {
    operationId: Types.ObjectId;
    kind: PageTransitionKind;
    targetDigest: string;
    actorId: Types.ObjectId;
    source: PageHistoryEventSource;
    eventOperationId: string;
    releases: readonly T[];
    renew: LeaseRenewer;
  },
): Promise<{ kind: 'sent'; pending: T[]; mismatched: Types.ObjectId | null; abandoned: boolean } | { kind: 'lease-lost' }> {
  let pending = [...input.releases];
  let failures = 0;
  let mismatched: Types.ObjectId | null = null;
  let abandoned = false;
  for (let attempt = 0; attempt <= RELEASE_RETRIES && pending.length > 0 && !mismatched; attempt++) {
    const remaining: T[] = [];
    let threw = false;

    const plain = pending.filter((release) => !release.history);
    const cleared = await clearPageAccessTransitionsBatch(crowi, {
      operationId: input.operationId,
      kind: input.kind,
      targetDigest: input.targetDigest,
      mode: 'applied',
      pages: plain,
      renew: input.renew,
    });
    if (cleared.kind === 'lease-lost') return { kind: 'lease-lost' };
    remaining.push(...cleared.remaining);
    mismatched = cleared.mismatched;
    threw = cleared.threw;

    const tracked = pending.filter((release) => release.history);
    if (tracked.length > 0) {
      const recorded = await runMarkerReleaseEventBatch(crowi, {
        actor: input.actorId,
        source: input.source,
        operationId: input.eventOperationId,
        items: tracked.map((release) => release.history as MarkerReleaseEventItem),
        renew: input.renew,
      });
      if (recorded.kind === 'lease-lost') return { kind: 'lease-lost' };
      if (!recorded.complete) {
        const states = await readReleaseStates(crowi, { operationId: input.operationId, kind: input.kind, mode: 'applied', pages: tracked });
        remaining.push(...states.remaining);
        mismatched ??= states.mismatched;
      }
      threw ||= recorded.threw;
    }

    pending = remaining;
    if (threw && ++failures > 1) {
      abandoned = true;
      break;
    }
  }
  return { kind: 'sent', pending, mismatched, abandoned };
}

/**
 * Release one batch of a core operation: link claims first, then the anchor by itself with its own entry, then
 * every other Page in one write per shape, and last the history events. `deferred` leaves some Pages marked for a
 * resume.
 */
async function releaseCoreBatch(
  exec: Execution,
  intent: PointerOperationIntent,
  pages: readonly MarkedPage[],
  sides: PolicySideReader,
): Promise<{ kind: 'done'; deferred: boolean } | Stopped> {
  const { handle } = exec;
  const crowi = handle.crowi;
  const operationId = handle.id;
  const operationHex = objectIdHex(operationId);
  const changes = pages.map((page) => ({ page, final: coreFinal(intent, page.evidence.path) }));
  const isAnchor = (page: MarkedPage) => page.pageId.equals(intent.anchorPageId);
  let deferred = false;

  const retiring = changes.filter(({ page, final }) => !isAnchor(page) && retiresLinkClaims(crowi, intent, pointerChangeOf(page.marker, final)));
  const blocked =
    retiring.length > 0
      ? await retireClaimsBeforeRelease(crowi, { pageIds: retiring.map(({ page }) => page.pageId), actorId: intent.actorId, renew: exec.renew })
      : new Set<string>();
  if (blocked.size > 0) deferred = true;

  const releases: BatchRelease[] = [];
  for (const { page, final } of changes) {
    if (isAnchor(page)) {
      if ((await exec.renew()) === 'lease-lost') return { kind: 'stop', outcome: 'lease-lost' };
      const released = await releaseCoreMember(crowi, { intent, operationId, page, final, sides, renew: exec.renew });
      if (released === 'lease-lost') return { kind: 'stop', outcome: 'lease-lost' };
      if (released === 'contended') deferred = true;
      if (released === 'rejected') return await stopForRecovery(exec, 'anchor-history-rejected', page.pageId);
      if (released === 'mismatch') return await stopForRecovery(exec, 'marker-source-mismatch', page.pageId);
      continue;
    }
    if (blocked.has(objectIdHex(page.pageId))) continue;
    const change = pointerChangeOf(page.marker, final);
    let history: MarkerReleaseEventItem | null = null;
    if (change) {
      if (!markerFenceMatches(page.marker, { kind: 'pointer', targetDigest: intent.transition.targetDigest, pageId: page.pageId })) {
        return await stopForRecovery(exec, 'marker-source-mismatch', page.pageId);
      }
      history = {
        pageId: page.pageId,
        marker: releaseMarkerPin(operationId, page.marker, 'pointer'),
        expected: appliedReleaseExpected(page.pageId, page.marker, 'pointer', final),
        event: await accessPolicyFollowedEvent(sides, {
          operationId: operationHex,
          ...coreFollowCause(intent),
          revisions: coreRevisions(intent),
          change,
        }),
      };
    }
    releases.push({ ...page, final, history });
  }

  const sent = await sendMarkerReleases(crowi, {
    operationId,
    kind: 'pointer',
    targetDigest: intent.transition.targetDigest,
    actorId: intent.actorId,
    source: toPageHistoryEventSource(intent.source),
    eventOperationId: operationHex,
    releases,
    renew: exec.renew,
  });
  if (sent.kind === 'lease-lost') return { kind: 'stop', outcome: 'lease-lost' };

  await materializePendingPageEvents(
    crowi,
    releases.filter((release) => release.history).map((release) => release.pageId),
  );
  if (sent.mismatched) return await stopForRecovery(exec, 'marker-source-mismatch', sent.mismatched);
  if (sent.abandoned) return { kind: 'stop', outcome: 'pending' };
  return { kind: 'done', deferred: deferred || sent.pending.length > 0 };
}

/**
 * The strict barrier and the release of a core operation, a batch at a time: a batch is reindexed, its link claims
 * retired and its markers released before the next begins, so its Pages are readable while the rest still wait. A
 * reindex failure releases what was indexed and stops.
 */
async function releaseCoreBatches(exec: Execution): Promise<Step> {
  const { handle } = exec;
  const intent = exec.intent as PointerOperationIntent;
  if ((await recordRestoreReceipt(exec)) === 'lease-lost') return stop('lease-lost');
  const sides = createPolicySideReader(handle.crowi);
  let deferred = false;
  for (const unit of unitsOf(await loadMarkedPages(handle.crowi, handle.id))) {
    if (deadlinePassed(exec)) return stop('pending');
    let releasable: readonly MarkedPage[] = unit;
    let failure: { pageId: string; reason: SearchIndexFailureReason } | null = null;
    if (handle.progress.strictDone !== true) {
      const reindexed = await reindexBatch(exec, unit);
      if (reindexed.leaseLost) return stop('lease-lost');
      releasable = reindexed.indexed;
      failure = reindexed.failure;
    }
    const released = await releaseCoreBatch(exec, intent, releasable, sides);
    if (released.kind === 'stop') return released;
    deferred ||= released.deferred;
    if (failure) {
      const recorded = await advanceOperationProgress(handle, { strictFailure: failure });
      return stop(recorded === 'recorded' ? 'pending' : 'lease-lost');
    }
  }
  if (handle.progress.strictDone !== true && (await advanceOperationProgress(handle, { strictDone: true, strictFailure: null })) === 'lease-lost')
    return stop('lease-lost');
  return deferred ? stop('pending') : CONTINUE;
}

/**
 * The release of an extension that batches: the invalidation has gone out, so the deleted-Page cleanup runs first, then
 * each unit is reindexed and released before the next begins. The strict barrier is recorded even when no marker is left
 * to release, and only then does the extension end its own records.
 */
async function releaseExtensionBatches(exec: Execution): Promise<Step> {
  const { handle } = exec;
  const extension = exec.intent.extension as HierarchyOperationExtension;
  const batch = extension.batch as HierarchyBatchExtension;
  if ((await extension.beforeClear(handle.crowi, handle.operation, exec.renew)) === 'pending') return stop('pending');
  const sides = createPolicySideReader(handle.crowi);
  let deferred = false;
  const reindexedIds: Types.ObjectId[] = [];
  for (const unit of unitsOf(await loadMarkedPages(handle.crowi, handle.id))) {
    if (deadlinePassed(exec)) return stop('pending');
    let releasable: readonly MarkedPage[] = unit;
    let failure: { pageId: string; reason: SearchIndexFailureReason } | null = null;
    if (handle.progress.strictDone !== true) {
      const reindexed = await reindexBatch(exec, unit);
      if (reindexed.leaseLost) return stop('lease-lost');
      releasable = reindexed.indexed;
      failure = reindexed.failure;
      reindexedIds.push(...reindexed.indexed.map((page) => page.pageId));
    }
    if (releasable.length > 0) {
      const finals = await batch.finalsOf(handle.crowi, handle.operation, releasable);
      const pages: (MarkedPage & { final: PageTransitionFinal })[] = [];
      for (const page of releasable) {
        const final = finals.get(objectIdHex(page.pageId));
        if (!final) return stopForRecovery(exec, 'marker-final-unknown', page.pageId);
        pages.push({ ...page, final });
      }
      const released = await batch.release(handle.crowi, handle.operation, pages, { renew: exec.renew, sides });
      if (released === 'lease-lost') return stop('lease-lost');
      if ('conflict' in released) return stopForRecovery(exec, 'marker-source-mismatch', released.conflict);
      deferred ||= released.deferred;
    }
    if (failure) {
      const recorded = await advanceOperationProgress(handle, { strictFailure: failure });
      return stop(recorded === 'recorded' ? 'pending' : 'lease-lost');
    }
  }
  if (handle.progress.strictDone !== true) {
    // A marked row that could not be read was not indexed: with the latch set, its release would skip the reindex.
    const unindexed = await handle.crowi
      .model('Page')
      .collection.findOne(
        { 'accessPolicyTransition.operationId': handle.id, _id: { $nin: reindexedIds } },
        { projection: { _id: 1 }, readPreference: 'primary' },
      );
    if (unindexed) return stop('pending');
    if ((await advanceOperationProgress(handle, { strictDone: true, strictFailure: null })) === 'lease-lost') return stop('lease-lost');
  }
  if (deferred) return stop('pending');
  return (await extension.cleanup(handle.crowi, handle.operation)) === 'pending' ? stop('pending') : CONTINUE;
}

/**
 * Release every marker at N + 2, each with the history entry its Page carries (S-3). A Page whose entry cannot be
 * written yet (a busy outbox), or whose link claims are not all retired yet, stays marked while the rest are released,
 * and the operation stays pending until a resume releases it: one busy Page neither holds the region back nor loses
 * its entry or its retirement.
 */
async function releaseMarkers(exec: Execution): Promise<Step> {
  const { handle, intent } = exec;
  const extension = intent.extension;
  if (extension && (await extension.beforeClear(handle.crowi, handle.operation)) === 'pending') return stop('pending');
  if ((await recordRestoreReceipt(exec)) === 'lease-lost') return stop('lease-lost');
  const sides = createPolicySideReader(handle.crowi);
  const renew = () => renewOperation(handle);
  let deferred = false;
  for (const page of await loadMarkedPages(handle.crowi, handle.id)) {
    if (deadlinePassed(exec)) return stop('pending');
    const final = await finalOf(exec, page);
    if (!final) return stopForRecovery(exec, 'marker-final-unknown', page.pageId);
    if ((await renewOperation(handle)) === 'lease-lost') return stop('lease-lost');
    if (extension) {
      const released = await extension.release(handle.crowi, handle.operation, { ...page, final, renew, sides });
      if (released === 'lease-lost') return stop('lease-lost');
      if (released === 'pending') deferred = true;
      if (released === 'conflict') return stopForRecovery(exec, 'marker-source-mismatch', page.pageId);
      continue;
    }
    const released = await releaseCoreMember(handle.crowi, { intent, operationId: handle.id, page, final, sides, renew });
    if (released === 'lease-lost') return stop('lease-lost');
    if (released === 'contended') deferred = true;
    if (released === 'rejected') return stopForRecovery(exec, 'anchor-history-rejected', page.pageId);
    if (released === 'mismatch') return stopForRecovery(exec, 'marker-source-mismatch', page.pageId);
  }
  if (deferred) return stop('pending');
  if (extension && (await extension.cleanup(handle.crowi, handle.operation)) === 'pending') return stop('pending');
  return CONTINUE;
}

function successResult(exec: Execution): Record<string, unknown> {
  const { intent, handle } = exec;
  if (intent.extension) return intent.extension.result(handle.operation);
  return {
    kind: 'applied',
    operationId: objectIdHex(handle.id),
    action: intent.mode === 'remove' ? 'delete' : 'put',
    policyId: objectIdHex(intent.targetPolicyId),
    policyRevision: intent.targetHeadRevision,
  };
}

/** A plan's install or removal cannot start while another topology holds the gate or still owes work over its region. */
async function topologyBusy(exec: Execution): Promise<'ok' | 'busy'> {
  const { handle, intent } = exec;
  if ((await readPointerOperationGate(handle.crowi)).operationId) return 'busy';
  if (intent.extension || !intent.anchorPath) return 'ok';
  return (await findOverlappingPendingTopology(handle.crowi, intent.anchorPath)) ? 'busy' : 'ok';
}

/**
 * After an install or a removal released its markers: retire the claims of the Pages that follow the applied policy
 * and no longer share by link, whether or not this operation marked them. It runs on every completion, so a resume
 * completes what a stopped run left; some left over do not keep the operation open, as the next change that shares
 * by link retires them first.
 */
async function retireClaimsOfAppliedPolicy(exec: Execution): Promise<void> {
  const { handle, intent } = exec;
  if (intent.extension || (intent.mode !== 'install' && intent.mode !== 'remove')) return;
  if (!(POINTER_OPERATION_COMMANDS as readonly string[]).includes(intent.command) || readRepairCorrelation(handle.operation) !== null) return;
  const { retireDisabledLinkClaimsUnder } = await import('./link-share');
  await retireDisabledLinkClaimsUnder(handle.crowi, {
    policyId: intent.targetPolicyId,
    regionPath: intent.mode === 'remove' ? intent.anchorPath : null,
    actorId: intent.actorId,
    renew: exec.renew,
  });
}

/**
 * A drive that stops pending past the request's deadline, for whatever reason, gives its lease back so a resend takes
 * over at once.
 */
async function execute(exec: Execution): Promise<ResumeOutcome> {
  const outcome = await runSteps(exec);
  if (outcome === 'pending' && deadlinePassed(exec)) {
    await releaseAuthorizationOperationLease(exec.handle.crowi, { id: exec.handle.id, token: exec.handle.token });
  }
  return outcome;
}

async function runSteps(exec: Execution): Promise<ResumeOutcome> {
  const { handle, context } = exec;
  const steps: Array<() => Promise<Step>> = [];
  if (handle.progress.applyStarted !== true) {
    steps.push(
      () => holdGate(exec),
      () => recheckExpected(exec),
      () => checkRemovalConfirmation(exec),
      () => (isRecord(handle.progress.snapshot) ? Promise.resolve(CONTINUE) : prepareSnapshot(exec)),
      () => markRegion(exec),
      () => recheckStructure(exec),
      async () => {
        const markedCount = exec.intent.extension ? undefined : await countMarkedPages(handle.crowi, handle.id);
        const recorded = await advanceOperationProgress(handle, {
          firstDurableStep: true,
          applyStarted: true,
          ...(markedCount === undefined ? {} : { markedCount }),
        });
        return recorded === 'recorded' ? CONTINUE : stop('lease-lost');
      },
    );
  }
  if (handle.progress.domainApplied !== true)
    steps.push(
      () => (exec.intent.authorization === RECOVERY_POINTER_AUTHORIZATION ? recheckRecoveryPointer(exec, 'before-write') : Promise.resolve(CONTINUE)),
      () => publishHead(exec),
      () => applyFinals(exec),
    );
  const invalidate = async () => ((await runInvalidationObligation(handle, context)) === 'lease-lost' ? stop('lease-lost') : CONTINUE);
  // A batched release reindexes each batch just before releasing it, so the invalidation goes out first: a recheck
  // it causes still finds the markers.
  steps.push(
    () => closeDomain(exec),
    ...(isBatched(exec)
      ? [invalidate, () => (exec.intent.extension ? releaseExtensionBatches(exec) : releaseCoreBatches(exec))]
      : [() => strictBarrier(exec), invalidate, () => releaseMarkers(exec)]),
  );
  // A region a repair adopted away is never this operation's own to finish: only the maintenance repair settles it.
  if (handle.progress.repairRegionAdoptedAway === true) return 'pending';
  // An operation a repair holds is driven only by that repair's maintenance run.
  if (readRepairCorrelation(handle.operation) !== null && !isRepairContext(context, handle.operation)) return 'pending';
  // A plan operation takes no gate, snapshot or marker before its post-acceptance validation has passed. Install and
  // removal also wait while another topology holds the gate or overlaps; the gate holder is not resumed from here.
  const planned = exec.intent.planContext !== null;
  const gate = await runPlanValidationGate(handle, {
    permit: exec.permit,
    inspector: inspectPointerOperationEvidence,
    ...(planned && !exec.intent.extension && (exec.intent.mode === 'install' || exec.intent.mode === 'remove')
      ? { beforeLatch: () => topologyBusy(exec) }
      : {}),
  });
  if (gate.kind === 'failed') return 'failed';
  if (gate.kind === 'pending') return 'pending';
  if (gate.kind === 'lease-lost') return 'lease-lost';
  for (const step of steps) {
    const result = await step();
    if (result.kind === 'stop') return result.outcome;
  }
  await retireClaimsOfAppliedPolicy(exec);
  if (isRepairContext(context, handle.operation)) {
    // The whole domain is done (markers released, strict reindex, history): fix the result before any notification.
    const prepared = await prepareRepairObligations(handle, context, successResult(exec));
    if (prepared !== 'prepared') return prepared === 'lease-lost' ? 'lease-lost' : 'pending';
  }
  const audit = await runAuditObligation(handle, context);
  if (audit === 'lease-lost') return 'lease-lost';
  const fresh = await readAuthorizationOperationPrimary(handle.crowi, handle.id);
  if (!fresh || readOperationProgress(fresh).invalidation?.accepted !== true || audit !== 'done') return 'pending';
  if (isRepairContext(context, handle.operation)) {
    handle.progress = readOperationProgress(fresh);
    const repaired = await completeRepairedOperation(handle, context.repair as RepairDispatch);
    if (repaired === 'lease-lost') return 'lease-lost';
    return repaired === 'succeeded' ? 'completed' : 'pending';
  }
  const done = await completeOperationWithReceipt(handle, successResult(exec));
  if (done === 'lease-lost') return 'lease-lost';
  return done === 'succeeded' ? 'completed' : 'pending';
}

// ---------------------------------------------------------------------------------------------
// The recovery pointer (RFC §9 metadata repair of one broken pointer)
// ---------------------------------------------------------------------------------------------

/** Whether `userId` is an active administrator, read from the primary. */
export async function isActiveAdminPrimary(crowi: Crowi, userId: Types.ObjectId): Promise<boolean> {
  return guarded('user', async () => {
    const User = crowi.model('User');
    const row = await User.findOne({ _id: userId, status: User.STATUS_ACTIVE, admin: true }).select('_id').read('primary').lean().exec();
    return row != null;
  });
}

/**
 * The fixed request a recovery pointer was begun for: a pending recovery repair of kind `repoint-page` over exactly this
 * Page and target, read from the primary. The child's correlation names the same repair.
 */
async function recoveryRequestHolds(exec: Execution): Promise<boolean> {
  const { handle, intent } = exec;
  const recovery = intent.recovery;
  if (!recovery || intent.extension) return false;
  const correlation = readRepairCorrelation(handle.operation);
  if (!correlation || !correlation.repairOperationId.equals(recovery.repairOperationId)) return false;
  if (!isRepairContext(exec.context, handle.operation)) return false;
  const repair = await readAuthorizationOperationPrimary(handle.crowi, recovery.repairOperationId);
  if (!repair || repair.kind !== 'recovery-repair' || repair.state !== 'pending' || !isRecord(repair.intent)) return false;
  const fixed = isRecord(repair.intent.repair) ? repair.intent.repair : null;
  return (
    !!fixed &&
    fixed.kind === 'repoint-page' &&
    fixed.pageId === objectIdHex(intent.anchorPageId) &&
    fixed.targetPolicyId === objectIdHex(intent.targetPolicyId) &&
    repair.actorKey === objectIdHex(intent.actorId)
  );
}

/**
 * The target a recovery pointer re-points to can still be chosen: the Page's own policy, or else the nearest anchor
 * above the Page (its own broken pointer ignored), is exactly the fixed target at the fixed head, and the head verifies.
 */
async function recoveryTargetHolds(exec: Execution): Promise<'ok' | 'moved' | 'unavailable'> {
  const { handle } = exec;
  const intent = exec.intent;
  if (intent.extension) return 'unavailable';
  const resolved = await resolveRepairTarget(handle.crowi, { pageId: intent.anchorPageId, path: intent.anchorPath, policyId: intent.targetPolicyId });
  if (resolved.kind !== 'ok') return 'unavailable';
  if (!resolved.policy._id.equals(intent.targetPolicyId) || resolved.policy.headRevision !== intent.targetHeadRevision) return 'moved';
  return 'ok';
}

/**
 * The limited authorization of a recovery pointer, checked under the gate before the marker, again once it is placed,
 * and before every domain write: the maintenance capability, an active administrator, the repair's fixed request and
 * the canonical target. A Page whose generation moved since the preview (and that this operation has not marked) is
 * refused; one it already marked is pinned by its own marker and fence instead. Before the marker a refusal ends the
 * operation unapplied; after it the markers stay and the operation waits for the same target to hold again.
 */
async function recheckRecoveryPointer(exec: Execution, phase: 'before-mark' | 'after-mark' | 'before-write'): Promise<Step> {
  const { handle } = exec;
  const intent = exec.intent;
  if (intent.extension) return stop('pending');
  const recovery = intent.recovery;
  const marked = await loadMarkedPages(handle.crowi, handle.id);
  const refuse = (code: string): Promise<Step> =>
    phase === 'before-mark' && marked.length === 0 ? failBeforeMarkers(exec, code) : stopForRecovery(exec, code, intent.anchorPageId);
  if (!recovery) return refuse('pointer-intent-invalid');
  if (!(await recoveryRequestHolds(exec))) return refuse('repair-request-mismatch');
  if (!(await isActiveAdminPrimary(handle.crowi, intent.actorId))) return refuse('repair-actor-not-admin');
  const target = await recoveryTargetHolds(exec);
  if (target !== 'ok') return refuse(target === 'unavailable' ? 'repair-target-unavailable' : 'policy-revision-stale');
  if (phase === 'before-mark' && marked.length === 0) {
    let page: PageVersionEvidence | null;
    try {
      page = await loadRawPageVersionEvidence(handle.crowi, intent.anchorPageId);
    } catch (err) {
      if (err instanceof PageEvidenceMalformedError) return failBeforeMarkers(exec, 'malformed-page-evidence');
      throw err;
    }
    if (!page || page.redirectTo !== null || page.path !== intent.anchorPath || page.accessGeneration !== recovery.expectedGeneration)
      return failBeforeMarkers(exec, 'policy-revision-stale');
    const observed = page.effectiveAccessPolicyId;
    if (!(observed === null ? recovery.observedPointer === null : recovery.observedPointer?.equals(observed)))
      return failBeforeMarkers(exec, 'policy-revision-stale');
  }
  return CONTINUE;
}

/** The repair-owned fields of a recovery pointer child's intent. A `repoint-one` under the coordinator, authorized by RFC §9. */
export function buildRecoveryPointerIntent(input: {
  pageId: Types.ObjectId;
  path: string;
  observedPointer: Types.ObjectId | null;
  expectedGeneration: number;
  target: { policyId: Types.ObjectId; headRevision: string };
  actorId: Types.ObjectId;
  repairOperationId: Types.ObjectId;
}): Record<string, unknown> {
  const mode = 'repoint-one';
  const pageHex = objectIdHex(input.pageId);
  const targetHex = objectIdHex(input.target.policyId);
  return {
    version: 1,
    mode,
    transition: {
      kind: 'pointer',
      targetDigest: pointerTargetDigest({ mode, anchorPageId: input.pageId, anchorPath: input.path, targetPolicyId: input.target.policyId }),
      region: { kind: 'path-prefix', prefix: input.path },
    },
    pointer: {
      anchorPageId: pageHex,
      anchorPath: input.path,
      targetPolicyId: targetHex,
      targetHeadRevision: input.target.headRevision,
      newPolicy: false,
      expected: { anchorPolicyId: null, anchorHeadRevision: null, inheritedPolicyId: targetHex, inheritedHeadRevision: input.target.headRevision },
      removalDigest: null,
      actorId: objectIdHex(input.actorId),
      source: 'system',
      historyAction: null,
      authorization: RECOVERY_POINTER_AUTHORIZATION,
      recovery: {
        observedPointer: input.observedPointer ? objectIdHex(input.observedPointer) : null,
        repairOperationId: objectIdHex(input.repairOperationId),
        expectedGeneration: input.expectedGeneration,
      },
    },
    confirmation: { destructive: false },
    audit: null,
    invalidation: { kind: 'page', pageId: pageHex },
  };
}

/**
 * The fixed final of one Page a coordinator operation marked: the core rule (the operation's target pointer and the
 * Page's own path) or the extension's `finalOf` from its sealed rule. Never resolved from the Page's current path.
 */
export async function readPointerOperationFinal(
  crowi: Crowi,
  operation: AuthorizationOperationDocument,
  page: { pageId: Types.ObjectId; evidence: PageVersionEvidence; marker: PageAccessTransition },
): Promise<PageTransitionFinal | null> {
  const intent = readCoordinatorIntent(operation);
  if (intent === 'unknown-mode' || 'invalid' in intent) return null;
  if (intent.extension) return intent.extension.finalOf(crowi, operation, page);
  return coreFinal(intent, page.evidence.path);
}

export type PointerRepairFinalization =
  | { kind: 'finalized'; gate: 'released' | 'none' }
  | { kind: 'pending'; code: 'strict-pending' | 'history-pending' | 'extension-pending' | 'gate-pending' | 'budget' }
  | { kind: 'lease-lost' }
  /** The finished operation's result and progress do not prove the domain applied, or a marked Page is not at its fixed final. */
  | { kind: 'not-repairable'; code: 'unproven' | 'final-unknown' | 'diverged' | 'intent-invalid' };

/**
 * D-5: release what a finished coordinator operation left marked, in the stopped maintenance run. Every remaining Page
 * must be at the fixed final (the core rule or the extension's `finalOf`), the strict reindex must have acknowledged
 * (the operation's own `strictDone`, or this repair's, recorded in the repair's progress), the anchor history goes in
 * the anchor's release, and an extension releases and cleans up its own Pages. The finished operation itself is never
 * claimed or written: renewals and step latches are the repair's. The gate is handed back by O-6 first; when O-6 keeps
 * it (the strict evidence is the repair's, or the holder failed after applying), it is released by the holder and the
 * epoch read here, only once every marker of the holder is gone.
 */
export async function finalizePointerOperationRepair(
  crowi: Crowi,
  input: { operation: AuthorizationOperationDocument; repair: OperationHandle; capability: RecoveryMaintenanceCapability; budgetMs?: number },
): Promise<PointerRepairFinalization> {
  const started = Date.now();
  const budget = input.budgetMs ?? REPAIR_STEP_BUDGET_MS;
  const overBudget = () => Date.now() - started > budget;
  if (!isRecoveryMaintenanceCapability(input.capability)) return { kind: 'not-repairable', code: 'intent-invalid' };
  const operation = input.operation;
  const intent = readCoordinatorIntent(operation);
  if (intent === 'unknown-mode' || 'invalid' in intent) return { kind: 'not-repairable', code: 'intent-invalid' };
  const progress = readOperationProgress(operation);
  const applied =
    progress.repairRegionAdoptedAway !== true &&
    (operation.state === 'succeeded' || (operation.state === 'failed' && (progress.domainApplied === true || progress.headPublished === true)));
  if (!applied) return { kind: 'not-repairable', code: 'unproven' };
  const repair = input.repair;
  const renew = () => renewOperation(repair);
  const kind: PageTransitionKind = intent.extension ? intent.extension.markerKind : 'pointer';
  const xHex = objectIdHex(operation._id);
  // The repair's own step latches for this finished operation, read fresh at every write so none is dropped.
  const latch = (): Record<string, unknown> => {
    const stored = isRecord(repair.progress.repairFinalize) ? (repair.progress.repairFinalize as Record<string, unknown>) : {};
    return stored.operationId === xHex ? stored : {};
  };
  const latched = (key: string) => latch()[key] === true;
  const record = async (key: string): Promise<boolean> =>
    (await advanceOperationProgress(repair, { repairFinalize: { ...latch(), operationId: xHex, [key]: true } })) === 'recorded';

  // Every Page still marked must be at its fixed final before anything is released.
  let marked = await loadMarkedPages(crowi, operation._id);
  for (const page of marked) {
    if (!markerFenceMatches(page.marker, { kind, targetDigest: intent.transition.targetDigest, pageId: page.pageId }))
      return { kind: 'not-repairable', code: 'diverged' };
    const final = await readPointerOperationFinal(crowi, operation, page);
    if (!final) return { kind: 'not-repairable', code: 'final-unknown' };
    if (classifyMarkedPage(page.evidence, page.marker, kind, final) !== 'final') return { kind: 'not-repairable', code: 'diverged' };
  }

  // The strict reindex: the operation's own acknowledgement, or this repair's.
  if (progress.strictDone !== true && !latched('strictDone')) {
    for (const page of marked) {
      if ((await renew()) === 'lease-lost') return { kind: 'lease-lost' };
      const indexed = await indexPageInSearchByIdStrict(crowi, objectIdHex(page.pageId));
      if (!indexed.ok) return { kind: 'pending', code: 'strict-pending' };
    }
    if (!(await record('strictDone'))) return { kind: 'lease-lost' };
  }
  // An extension's children (a joint history move, a stub cleanup) settle before any of its markers is released.
  if (intent.extension && !(await intent.extension.settled(crowi, operation))) return { kind: 'pending', code: 'extension-pending' };

  // A step that ran out of budget recorded where it stopped: the next one starts there and comes round to the rest.
  const cursor = typeof repair.progress.afterPageId === 'string' && latch().operationId === xHex ? repair.progress.afterPageId : null;
  const ordered = cursor
    ? [...marked.filter((page) => objectIdHex(page.pageId) >= cursor), ...marked.filter((page) => objectIdHex(page.pageId) < cursor)]
    : marked;
  const sides = createPolicySideReader(crowi);
  for (const page of ordered) {
    // A step starts no new Page once its budget is spent: the repair continues from here on its next run.
    if (overBudget()) {
      const recorded = await advanceOperationProgress(repair, {
        afterPageId: objectIdHex(page.pageId),
        repairFinalize: { ...latch(), operationId: xHex },
      });
      return recorded === 'recorded' ? { kind: 'pending', code: 'budget' } : { kind: 'lease-lost' };
    }
    const final = (await readPointerOperationFinal(crowi, operation, page)) as PageTransitionFinal;
    if ((await renew()) === 'lease-lost') return { kind: 'lease-lost' };
    if (intent.extension) {
      const released = await intent.extension.release(crowi, operation, { ...page, final, renew, sides });
      if (released === 'lease-lost') return { kind: 'lease-lost' };
      if (released === 'pending') return { kind: 'pending', code: 'extension-pending' };
      if (released === 'conflict') return { kind: 'not-repairable', code: 'diverged' };
      continue;
    }
    // The repair releases in order and stops at the first Page whose entry cannot be written yet or whose link claims are
    // not all retired: the Page it was asked about stays marked until every Page before it is released, so its next run
    // finds the work still to do.
    const released = await releaseCoreMember(crowi, { intent, operationId: operation._id, page, final, sides, renew });
    if (released === 'lease-lost') return { kind: 'lease-lost' };
    if (released === 'contended' || released === 'rejected') return { kind: 'pending', code: 'history-pending' };
    if (released === 'mismatch') {
      // A clear whose answer was lost, or that another holder already did, counts once the marker is gone on the primary.
      const current = await loadRawPageVersionEvidence(crowi, page.pageId).catch(() => null);
      if (current && markerOwnedBy(current.accessPolicyTransition, operation._id)) return { kind: 'not-repairable', code: 'diverged' };
    }
  }
  if (intent.extension) {
    if ((await renew()) === 'lease-lost') return { kind: 'lease-lost' };
    if ((await intent.extension.cleanup(crowi, operation)) === 'pending') return { kind: 'pending', code: 'extension-pending' };
  }
  marked = await loadMarkedPages(crowi, operation._id);
  if (marked.length > 0) return { kind: 'pending', code: 'gate-pending' };

  // The gate: O-6 first, then this holder's own epoch when O-6 keeps it for want of the repair's evidence.
  const gate = await readPointerOperationGate(crowi);
  if (!gate.operationId || !gate.operationId.equals(operation._id)) return { kind: 'finalized', gate: 'none' };
  const o6 = await finalizeTerminalGateHolder(crowi);
  if (o6 === 'released') return { kind: 'finalized', gate: 'released' };
  if ((await renew()) === 'lease-lost') return { kind: 'lease-lost' };
  const released = await releasePointerOperationGate(crowi, { operationId: operation._id, epoch: gate.epoch });
  if (released.kind === 'released') return { kind: 'finalized', gate: 'released' };
  const after = await readPointerOperationGate(crowi);
  return after.operationId?.equals(operation._id) ? { kind: 'pending', code: 'gate-pending' } : { kind: 'finalized', gate: 'released' };
}

export type PointerExecution = { outcome: ResumeOutcome; details: { digest?: string; reason?: string } | null };

/** The intent an execution runs, or the code an unreadable one fails with. A mode nothing registered is not read at all. */
function readCoordinatorIntent(operation: AuthorizationOperationDocument): CoordinatorIntent | { invalid: string } | 'unknown-mode' {
  const intent = operation.intent;
  const mode = isRecord(intent) && typeof intent.mode === 'string' ? intent.mode : null;
  if (mode !== null && !isPointerOperationModeKnown(mode)) return 'unknown-mode';
  const extension = extensionOf(operation);
  if (extension) {
    const read = readExtensionOperationIntent(operation, extension);
    return read
      ? {
          ...read,
          extension,
          anchorPath: null,
          historyAction: null,
          linkClaimRetirement: null,
          authorization: 'manage' as const,
          recovery: null,
          planContext: null,
        }
      : { invalid: 'pointer-intent-invalid' };
  }
  const core = readPointerOperationIntent(operation);
  return core ? { ...core, extension: null } : { invalid: 'pointer-intent-invalid' };
}

async function run(
  crowi: Crowi,
  operation: AuthorizationOperationDocument,
  token: string,
  context: DispatchContext | undefined,
  permit: FreshStartPermit | null,
): Promise<PointerExecution> {
  const intent = readCoordinatorIntent(operation);
  // An extension mode this build has not registered stays pending: nothing here knows what it would write.
  if (intent === 'unknown-mode') return { outcome: 'pending', details: null };
  const common = parseCommonIntent(operation.intent);
  if ('invalid' in intent || !common.ok) {
    const failed = await failAuthorizationOperationInvalidIntent(
      crowi,
      operation,
      token,
      'invalid' in intent ? intent.invalid : common.ok ? 'intent-invalid' : common.code,
    );
    return { outcome: failed === 'failed' ? 'failed' : 'lease-lost', details: null };
  }
  if (intent.extension) {
    const valid = await intent.extension.validate(crowi, operation);
    if (!valid.ok) {
      const failed = await failAuthorizationOperationInvalidIntent(crowi, operation, token, valid.code);
      return { outcome: failed === 'failed' ? 'failed' : 'lease-lost', details: null };
    }
  }
  const effective: DispatchContext = context ?? { ports: createDefaultAuthorizationPorts(), portNotRegistered: () => undefined };
  const handle = createOperationHandle(crowi, operation, token);
  const renew = createThrottledRenewer(() => renewOperation(handle));
  const exec: Execution = { handle, context: effective, intent, permit, details: null, renew };
  const outcome = await execute(exec);
  return { outcome, details: exec.details };
}

/** Drive a pointer operation the request just created. Refusals before the first marker end as never started. */
export function beginPointerOperation(
  crowi: Crowi,
  operation: AuthorizationOperationDocument,
  token: string,
  permit: FreshStartPermit,
  context?: DispatchContext,
): Promise<PointerExecution> {
  return run(crowi, operation, token, context, permit);
}

/** Drive a pointer operation this caller holds again (a resend, a reclaim, the sweep). */
export function reconcilePointerOperation(
  crowi: Crowi,
  operation: AuthorizationOperationDocument,
  token: string,
  context?: DispatchContext,
): Promise<PointerExecution> {
  return run(crowi, operation, token, context, null);
}

/** The resumer the dispatcher registers for pointer and hierarchy operations. */
export function createHierarchyOperationResumer(_options: { ports?: AuthorizationOperationPorts } = {}): AuthorizationOperationResumer {
  return {
    inspectDurableIntentEvidence: inspectPointerOperationEvidence,
    async resume(crowi, operation, token, context) {
      return (await reconcilePointerOperation(crowi, operation, token, context)).outcome;
    },
  };
}

/** Whether a stored operation belongs to the coordinator: a pointer command, or a page transition whose mode is a registered extension. */
export function isPointerOperation(operation: Pick<AuthorizationOperationDocument, 'command' | 'intent'>): boolean {
  if ((POINTER_OPERATION_COMMANDS as readonly string[]).includes(operation.command)) return true;
  const intent = operation.intent;
  return isRecord(intent) && typeof intent.mode === 'string' && isRecord(intent.pointer);
}

/**
 * O-5: give the gate's holder one bounded chance to move on. When the operation holding the gate is pending with an
 * expired lease, reclaim it and run it once (a single dispatch, started within the step budget). A live lease is
 * never taken over, and nothing else is resumed here.
 */
export async function resumeExpiredHierarchyHolder(
  crowi: Crowi,
  dispatcher: AuthorizationOperationDispatcher,
  options?: { deadline?: number },
): Promise<'resumed' | 'live' | 'none'> {
  const started = Date.now();
  const gate = await readPointerOperationGate(crowi);
  if (!gate.operationId) return 'none';
  const holder = await readAuthorizationOperationPrimary(crowi, gate.operationId);
  if (!holder) return 'none';
  if (holder.state !== 'pending') {
    await finalizeTerminalGateHolder(crowi);
    return 'none';
  }
  const now = await readPrimaryServerTime(crowi);
  if (holder.lease && holder.lease.until.getTime() > now.getTime()) return 'live';
  if (Date.now() - started > HOLDER_RESUME_BUDGET_MS) return 'live';
  const reclaimed = await reclaimAuthorizationOperation(crowi, holder._id, `topology:${objectIdHex(new Types.ObjectId())}`);
  if (reclaimed.kind !== 'ok') return 'live';
  await dispatcher.dispatch(reclaimed.operation, reclaimed.token, options);
  return 'resumed';
}

export type TerminalGateFinalization = 'none' | 'released' | 'kept';

/**
 * O-6: hand back a gate its holder still names after the holder became terminal. A succeeded holder releases only
 * when every obligation it owed already holds again on the primary — no marker of it left, its strict barrier done,
 * an extension settled. A failed holder that never applied gives back its own markers that still sit at their
 * source and then releases; one that applied anything, or whose markers no longer match their source, is diverged
 * and keeps the gate for the repair. A holder that is missing or not a pointer operation is never guessed at. The
 * release names the holder and the epoch it read, so it can never clear another operation's gate.
 */
export async function finalizeTerminalGateHolder(crowi: Crowi): Promise<TerminalGateFinalization> {
  const gate = await readPointerOperationGate(crowi);
  if (!gate.operationId) return 'none';
  const holder = await readAuthorizationOperationPrimary(crowi, gate.operationId);
  if (!holder || holder.state === 'pending') return 'kept';
  // A holder a recovery repair held, or a repair itself, is the maintenance run's to release.
  if (holder.kind === 'recovery-repair' || readRepairCorrelation(holder) !== null) return 'kept';
  const intent = readCoordinatorIntent(holder);
  if (intent === 'unknown-mode' || 'invalid' in intent) return 'kept';
  const progress = readOperationProgress(holder);
  const marked = await loadMarkedPages(crowi, holder._id);
  if (holder.state === 'succeeded') {
    if (marked.length > 0 || progress.strictDone !== true) return 'kept';
    if (intent.extension && !(await intent.extension.settled(crowi, holder))) return 'kept';
  } else {
    if (progress.domainApplied === true || progress.headPublished === true) return 'kept';
    for (const page of marked) {
      if (intent.extension) {
        if ((await intent.extension.abandon(crowi, holder, page)) !== 'cleared') return 'kept';
        continue;
      }
      const cleared = await clearPageAccessTransition(crowi, {
        pageId: page.pageId,
        marker: page.marker,
        targetDigest: intent.transition.targetDigest,
        kind: 'pointer',
        mode: 'never-applied',
      });
      if (cleared.kind !== 'cleared') return 'kept';
    }
  }
  const released = await releasePointerOperationGate(crowi, { operationId: holder._id, epoch: gate.epoch });
  return released.kind === 'released' ? 'released' : 'kept';
}

/**
 * O-4: a pending topology whose region overlaps any of `paths` (either contains the other at a segment boundary). A new
 * topology over it is answered busy before any operation is created; one over a disjoint region proceeds even while
 * the pending one waits on its strict barrier. Pending operations are few, so one bounded read covers them.
 */
export async function findOverlappingPendingTopology(crowi: Crowi, paths: string | readonly string[]): Promise<Types.ObjectId | null> {
  const wanted = typeof paths === 'string' ? [paths] : paths;
  for (const pending of await listPendingPathPrefixOperations(crowi, { limit: PENDING_TOPOLOGY_SCAN })) {
    if (pending.prefixes.some((prefix) => wanted.some((path) => isWithinSegment(path, prefix) || isWithinSegment(prefix, path)))) return pending.id;
  }
  return null;
}
