import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { PageAccessTransition } from 'src/models/access-components';
import { guarded, isRecord, sha256Hex } from 'src/models/authorization-model-support';
import {
  type AuthorizationOperationDocument,
  listPendingPathPrefixOperations,
  readAuthorizationOperationPrimary,
  readPrimaryServerTime,
} from 'src/models/authorization-operation';
import { canonicalizeBindings, isLowercaseObjectIdHex, type LowercaseObjectIdHex, objectIdHex, type PrincipalKey } from 'src/models/page-access-canonical';
import { readSnapshotGrants } from 'src/models/page-access-grant';
import { insertHeadedPolicy, type PolicySnapshotHead, readCurrentPolicy } from 'src/models/page-access-policy';
import { readSnapshotManifest } from 'src/models/page-access-snapshot-manifest';
import { acquirePointerOperationGate, readPointerOperationGate, releasePointerOperationGate } from 'src/models/pointer-operation-gate';
import { loadRawPageVersionEvidence, PageEvidenceMalformedError, type PageVersionEvidence } from 'src/service/page-authorization-evaluator';
import { runPageEventCommand, toPageHistoryEventSource } from 'src/service/page-history/page-event-command';
import { indexPageInSearchByIdStrict } from 'src/util/page-search-index';
import {
  authorizeStructuralPolicy,
  isWithinSegment,
  type RegionMember,
  readVerifiedBindings,
  resolveNearestAnchor,
  type StructuralTarget,
  scanRegion,
} from './anchor-resolver';
import type { AuthorizationOperationPorts, DurableIntentEvidence, DurableIntentEvidenceInspector, LeaseRenewer } from './authorization-operation-types';
import {
  type AuthorizationOperationDispatcher,
  type AuthorizationOperationResumer,
  advanceOperationProgress,
  completeAuthorizationOperation,
  consumeFreshStartPermit,
  createDefaultAuthorizationPorts,
  createOperationHandle,
  type DispatchContext,
  type FreshStartPermit,
  failAuthorizationOperationAfterConflict,
  failAuthorizationOperationBeforeStart,
  failAuthorizationOperationInvalidIntent,
  type OperationHandle,
  parseCommonIntent,
  type ResumeOutcome,
  readOperationProgress,
  reclaimAuthorizationOperation,
  renewOperation,
  requireRecovery,
  runAuditObligation,
  runInvalidationObligation,
  runPolicyHeadStep,
} from './authorization-operations';
import { fenceProvisionalCreation } from './hierarchy-creation';
import {
  classifyMarkedPage,
  clearPageAccessTransition,
  markerFenceMatches,
  markerOwnedBy,
  type PageTransitionFinal,
  type PageTransitionIntent,
  type PageTransitionKind,
  readPageTransitionIntent,
  setPageAccessTransition,
  writePageUnderAccessTransition,
} from './page-transition';
import {
  type CanonicalBindingDigest,
  type CompletePolicySnapshotRef,
  computeActionableManagers,
  createSnapshot,
  type DestructiveReason,
  type UnvalidatedBinding,
  validatePageAccessBindings,
} from './policy-bindings';

/**
 * The topology coordinator (O): every operation that moves authorization pointers across a region — installing an
 * anchor, removing one, re-pointing one Page, and the path moves that plug in as extensions — runs through one
 * gate and one ordered protocol. Under the gate the operation re-checks what it was accepted on, marks every member
 * of the region (fencing prepared creations instead), re-checks the structural authorization of what it marked,
 * publishes the policy head it owns, writes the fixed final pointer to every marked Page, latches that, and closes
 * the domain — releasing the gate before the slower search barrier, so an unrelated topology can proceed. Then
 * every Page it changed is strictly reindexed, the invalidation is published, the markers are released (the anchor's
 * release carrying its history entry), and the operation finishes.
 *
 * Each step is idempotent and resumable from the operation's own progress; nothing here guesses a success or a
 * failure, and a step that cannot be judged leaves the operation pending and flagged.
 */

const REGION_PASSES = 3;
const PAGE_BATCH = 100;
const HOLDER_RESUME_BUDGET_MS = 5_000;
const PENDING_TOPOLOGY_SCAN = 1_000;

export const POINTER_OPERATION_COMMANDS = ['pages.access.policy.put', 'pages.access.policy.delete'] as const;

export type PointerOperationMode = 'install' | 'remove' | 'repoint-one';
const CORE_MODES: readonly PointerOperationMode[] = ['install', 'remove', 'repoint-one'];
const isCoreMode = (mode: string): boolean => (CORE_MODES as readonly string[]).includes(mode);

/** The confirmation an operation was accepted with: none, or exactly the digest and reason the caller confirmed. */
export type OperationConfirmation = { destructive: false } | { destructive: true; digest: string; reason: DestructiveReason };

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
  } | null;
  confirmation: OperationConfirmation;
  /** What the request compared against; compared again under the gate before the first marker. */
  expected: {
    anchorPolicyId: Types.ObjectId | null;
    anchorHeadRevision: LowercaseObjectIdHex | null;
    inheritedPolicyId: Types.ObjectId | null;
    inheritedHeadRevision: LowercaseObjectIdHex | null;
  };
  /** For a removal: the inherited source's bindings digest the request confirmed against, when it needed confirming. */
  removalDigest: string | null;
  actorId: Types.ObjectId;
  source: string;
  historyAction: 'install' | 'remove' | null;
}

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
    return { destructive: true, digest: raw.digest, reason: raw.reason as DestructiveReason };
  }
  return null;
}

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
    };
  }
  const historyAction = pointer.historyAction === 'install' || pointer.historyAction === 'remove' ? pointer.historyAction : null;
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
    },
    removalDigest: typeof pointer.removalDigest === 'string' ? pointer.removalDigest : null,
    actorId,
    source: typeof pointer.source === 'string' ? pointer.source : 'system',
    historyAction,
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
   * region is marked, before anything is written (`after-mark`). A refusal there ends the operation unapplied.
   */
  recheck(
    crowi: Crowi,
    operation: AuthorizationOperationDocument,
    phase: 'before-mark' | 'after-mark',
  ): Promise<{ ok: true } | ExtensionRefusal | { ok: 'wait' }>;
  scan(
    crowi: Crowi,
    operation: AuthorizationOperationDocument,
    after: Types.ObjectId | null,
  ): Promise<{ members: RegionMember[]; next: Types.ObjectId | null }>;
  prepare(crowi: Crowi, operation: AuthorizationOperationDocument, member: RegionMember): Promise<PageTransitionFinal | null>;
  /** The fixed final of one marked Page, from the intent's rule and the Page's sealed source; null when it cannot say. */
  finalOf(crowi: Crowi, operation: AuthorizationOperationDocument, page: ExtensionMarkedPage): Promise<PageTransitionFinal | null>;
  apply(
    crowi: Crowi,
    operation: AuthorizationOperationDocument,
    member: { pageId: Types.ObjectId; marker: PageAccessTransition; final: PageTransitionFinal; evidence: PageVersionEvidence; renew: LeaseRenewer },
  ): Promise<'written' | 'already' | 'conflict' | 'pending' | 'lease-lost'>;
  settled(crowi: Crowi, operation: AuthorizationOperationDocument): Promise<boolean>;
  beforeClear(crowi: Crowi, operation: AuthorizationOperationDocument): Promise<'ok' | 'pending'>;
  /** Release one Page this operation marked, at its final: its marker goes at N + 2, with whatever history entry the Page carries. */
  release(
    crowi: Crowi,
    operation: AuthorizationOperationDocument,
    page: ExtensionMarkedPage & { final: PageTransitionFinal; renew: LeaseRenewer },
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
  const Page = crowi.model('Page');
  const out: MarkedPage[] = [];
  let after: Types.ObjectId | null = null;
  for (;;) {
    const filter: Record<string, unknown> = { 'accessPolicyTransition.operationId': operationId };
    if (after) filter._id = { $gt: after };
    const rows = (await guarded('page', () =>
      Page.collection.find(filter, { projection: { _id: 1 }, sort: { _id: 1 }, limit: PAGE_BATCH, readPreference: 'primary' }).toArray(),
    )) as unknown as { _id: Types.ObjectId }[];
    for (const { _id } of rows) {
      let evidence: PageVersionEvidence | null;
      try {
        evidence = await loadRawPageVersionEvidence(crowi, _id);
      } catch (err) {
        if (err instanceof PageEvidenceMalformedError) continue;
        throw err;
      }
      const marker = evidence?.accessPolicyTransition;
      if (evidence && markerOwnedBy(marker, operationId)) out.push({ pageId: _id, evidence, marker });
    }
    if (rows.length < PAGE_BATCH) return out;
    after = rows[rows.length - 1]._id;
  }
}

/** The fixed final of a core member: the operation's target pointer and the member's own path as its authorization path. */
const coreFinal = (intent: PointerOperationIntent, path: string): PageTransitionFinal => ({
  effectiveAccessPolicyId: intent.targetPolicyId,
  authorizationPath: path,
});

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
  for (const page of marked) {
    const kind = extension ? extension.markerKind : 'pointer';
    const final = extension ? await extension.finalOf(crowi, operation, page) : coreFinal(coreIntent as PointerOperationIntent, page.evidence.path);
    if (!final || classifyMarkedPage(page.evidence, page.marker, kind, final) !== 'final') return { kind: 'indeterminate', code: 'corrupt-evidence' };
  }
  return { kind: 'applied-current' };
};

// ---------------------------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------------------------

type Step = { kind: 'continue' } | { kind: 'stop'; outcome: ResumeOutcome };
const CONTINUE: Step = { kind: 'continue' };
const stop = (outcome: ResumeOutcome): Step => ({ kind: 'stop', outcome });

/** The intent an execution runs: a core pointer mode, or a registered extension with its own rule. */
type CoordinatorIntent =
  | ({ extension: null } & PointerOperationIntent)
  | ({ extension: HierarchyOperationExtension } & ExtensionOperationIntent & { anchorPath: null; historyAction: null });

interface Execution {
  handle: OperationHandle;
  context: DispatchContext;
  intent: CoordinatorIntent;
  permit: FreshStartPermit | null;
  /** The first response's details of a refusal: never stored, never replayed. */
  details: { digest?: string; reason?: string } | null;
}

const markerKindOf = (exec: Execution): PageTransitionKind => (exec.intent.extension ? exec.intent.extension.markerKind : 'pointer');

async function stopForRecovery(exec: Execution, code: string, pageId?: Types.ObjectId): Promise<Step> {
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

/** O-1: take the gate, or wait. A gate this operation already holds is kept. */
async function holdGate(exec: Execution): Promise<Step> {
  const { handle } = exec;
  if (heldGateEpoch(handle) !== null) return CONTINUE;
  const acquired = await acquirePointerOperationGate(handle.crowi, { operationId: handle.id });
  if (acquired.kind === 'busy') return stop('pending');
  const recorded = await advanceOperationProgress(handle, { gate: { epoch: acquired.epoch, released: false } });
  return recorded === 'recorded' ? CONTINUE : stop('lease-lost');
}

/** P-2 under the gate: the anchor and the inherited source still are what the request compared against. */
async function recheckExpected(exec: Execution): Promise<Step> {
  const { handle, intent } = exec;
  const crowi = handle.crowi;
  if (intent.extension) {
    if (handle.progress.extensionSealed === true) return CONTINUE;
    const checked = await intent.extension.recheck(crowi, handle.operation, 'before-mark');
    if (checked.ok === 'wait') return stop('pending');
    if (!checked.ok) return failBeforeMarkers(exec, checked.code, checked.details);
    // The extension sealed what it was accepted on under the gate; a resume never seals again.
    return (await advanceOperationProgress(handle, { extensionSealed: true })) === 'recorded' ? CONTINUE : stop('lease-lost');
  }
  let page: PageVersionEvidence | null;
  try {
    page = await loadRawPageVersionEvidence(crowi, intent.anchorPageId);
  } catch (err) {
    if (err instanceof PageEvidenceMalformedError) return failBeforeMarkers(exec, 'page-hidden');
    throw err;
  }
  if (!page || page.redirectTo !== null || page.path !== intent.anchorPath) return failBeforeMarkers(exec, 'policy-revision-stale');
  const pointer = page.effectiveAccessPolicyId;
  const head = pointer ? await readCurrentPolicy(crowi, pointer) : null;
  const isAnchor = !!head && !!head.anchorPageId?.equals(intent.anchorPageId);
  if (intent.mode === 'install') {
    if (intent.expected.anchorPolicyId) {
      if (!isAnchor || !head?._id.equals(intent.expected.anchorPolicyId) || head.headRevision !== intent.expected.anchorHeadRevision)
        return failBeforeMarkers(exec, 'policy-revision-stale');
    } else {
      if (isAnchor) return failBeforeMarkers(exec, 'policy-revision-stale');
      if (
        !head ||
        !intent.expected.inheritedPolicyId ||
        !head._id.equals(intent.expected.inheritedPolicyId) ||
        head.headRevision !== intent.expected.inheritedHeadRevision
      )
        return failBeforeMarkers(exec, 'policy-revision-stale');
    }
  } else if (intent.mode === 'remove') {
    if (
      !isAnchor ||
      !head ||
      !intent.expected.anchorPolicyId ||
      !head._id.equals(intent.expected.anchorPolicyId) ||
      head.headRevision !== intent.expected.anchorHeadRevision
    )
      return failBeforeMarkers(exec, 'policy-revision-stale');
    const inherited = await resolveNearestAnchor(crowi, intent.anchorPath, { ignoreAnchorPageIds: [objectIdHex(intent.anchorPageId)] });
    if (
      inherited.kind !== 'ok' ||
      !intent.expected.inheritedPolicyId ||
      !inherited.anchor.policy._id.equals(intent.expected.inheritedPolicyId) ||
      inherited.anchor.policy.headRevision !== intent.expected.inheritedHeadRevision
    ) {
      return failBeforeMarkers(exec, 'policy-revision-stale');
    }
  }
  return CONTINUE;
}

/** P-5 for an install: the snapshot it will publish, confirmed before the first marker. Idempotent per operation. */
async function prepareSnapshot(exec: Execution): Promise<Step> {
  const { handle, intent } = exec;
  const publish = intent.publish;
  if (!publish || !intent.anchorPageId) return CONTINUE;
  const validation = await validatePageAccessBindings(handle.crowi, publish.bindings);
  if (validation.kind !== 'ok') return failBeforeMarkers(exec, 'validation-error');
  if (exec.permit) consumeFreshStartPermit(exec.permit);
  if ((await renewOperation(handle)) === 'lease-lost') return stop('lease-lost');
  const snapshot = await createSnapshot(handle.crowi, {
    policyId: publish.policyId,
    policyRevision: publish.policyRevision,
    ownerOperationId: handle.id,
    expectedHeadRevision: publish.expectedHeadRevision,
    bindings: validation.bindings,
    scope: { kind: 'page', anchorPageId: intent.anchorPageId },
    confirmation: snapshotConfirmation(intent.confirmation),
  });
  if (snapshot.kind === 'destructive-confirmation-required')
    return failBeforeMarkers(exec, 'destructive-confirmation-required', { digest: snapshot.digest, reason: snapshot.reason });
  if (snapshot.kind === 'conflict') return failBeforeMarkers(exec, 'policy-snapshot-conflict');
  const recorded = await advanceOperationProgress(handle, { snapshot: { complete: true } });
  return recorded === 'recorded' ? CONTINUE : stop('lease-lost');
}

/** A removal's confirmation: the inherited source must keep an actionable manager, or the caller confirmed exactly its digest. */
async function checkRemovalConfirmation(exec: Execution): Promise<Step> {
  const { handle, intent } = exec;
  if (intent.extension || intent.mode !== 'remove') return CONTINUE;
  const head = await readCurrentPolicy(handle.crowi, intent.targetPolicyId);
  if (!head) return failBeforeMarkers(exec, 'policy-revision-stale');
  const bindings = await readVerifiedBindings(handle.crowi, head);
  if (!bindings) return failBeforeMarkers(exec, 'policy-unusable');
  if ((await computeActionableManagers(handle.crowi, bindings)).length > 0) return CONTINUE;
  const digest = canonicalizeBindings(bindings).digest;
  const confirmed = intent.confirmation.destructive && intent.confirmation.digest === digest && intent.confirmation.reason === 'no-actionable-manager';
  if (!confirmed) return failBeforeMarkers(exec, 'destructive-confirmation-required', { digest, reason: 'no-actionable-manager' });
  return CONTINUE;
}

/** The members a core mode marks: the region of the anchor without other anchors' subtrees, or the one Page of a re-point. */
async function scanMembers(exec: Execution, after: Types.ObjectId | null): Promise<{ members: RegionMember[]; next: Types.ObjectId | null }> {
  const { handle, intent } = exec;
  if (intent.extension) return intent.extension.scan(handle.crowi, handle.operation, after);
  if (intent.mode === 'repoint-one') {
    if (after) return { members: [], next: null };
    return {
      members: [{ _id: intent.anchorPageId, kind: 'page', path: intent.anchorPath, governingPath: intent.anchorPath, effectiveAccessPolicyId: null }],
      next: null,
    };
  }
  return scanRegion(handle.crowi, { rootPath: intent.anchorPath, rootPageId: intent.anchorPageId, excludeNestedAnchors: true, after });
}

/** O-3 / O-4: mark every member, fence every prepared creation, in passes until a pass finds nothing new (at most three). */
async function markRegion(exec: Execution): Promise<Step> {
  const { handle, intent } = exec;
  if (exec.permit) consumeFreshStartPermit(exec.permit);
  for (let pass = 1; pass <= REGION_PASSES; pass++) {
    let placed = 0;
    let after: Types.ObjectId | null = null;
    for (;;) {
      const batch = await scanMembers(exec, after);
      for (const member of batch.members) {
        if ((await renewOperation(handle)) === 'lease-lost') return stop('lease-lost');
        if (member.kind === 'page' && !member.effectiveAccessPolicyId && !intent.extension) {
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
      if (!batch.next) break;
      after = batch.next;
    }
    if (placed === 0) return CONTINUE;
  }
  // Members kept arriving: the region is not stable yet. What is marked stays; the next resume continues.
  return stop('pending');
}

/** R-3 under the gate: the actor holds MANAGE over every pre-change policy (or legacy ACL) of what this operation marked. */
async function recheckStructure(exec: Execution): Promise<Step> {
  const { handle, intent } = exec;
  if (intent.extension) {
    // An extension decides its own structural targets (the policies its moves change, the stubs it removes) and the
    // set it previewed; every refusal here gives back what was marked.
    const checked = await intent.extension.recheck(handle.crowi, handle.operation, 'after-mark');
    if (checked.ok === 'wait') return stop('pending');
    return checked.ok ? CONTINUE : abandonMarkers(exec, checked.code, checked.details);
  }
  const marked = await loadMarkedPages(handle.crowi, handle.id);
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

/** Write every marked Page's fixed final under its marker. An extension writes through its own `apply`. */
async function applyFinals(exec: Execution): Promise<Step> {
  const { handle, intent } = exec;
  const kind = markerKindOf(exec);
  for (const page of await loadMarkedPages(handle.crowi, handle.id)) {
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
  // The latch: every marked Page holds its final; only then may anything after it run.
  for (const page of await loadMarkedPages(handle.crowi, handle.id)) {
    const final = await finalOf(exec, page);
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
  for (const page of await loadMarkedPages(handle.crowi, handle.id)) {
    const result = await indexPageInSearchByIdStrict(handle.crowi, objectIdHex(page.pageId));
    if (!result.ok) {
      const recorded = await advanceOperationProgress(handle, { strictFailure: { pageId: objectIdHex(page.pageId), reason: result.reason } });
      return stop(recorded === 'recorded' ? 'pending' : 'lease-lost');
    }
  }
  const recorded = await advanceOperationProgress(handle, { strictDone: true, strictFailure: null });
  return recorded === 'recorded' ? CONTINUE : stop('lease-lost');
}

/** Release every marker at N + 2. The anchor's release carries its history entry in the same write (S-3). */
async function releaseMarkers(exec: Execution): Promise<Step> {
  const { handle, intent } = exec;
  const extension = intent.extension;
  if (extension && (await extension.beforeClear(handle.crowi, handle.operation)) === 'pending') return stop('pending');
  for (const page of await loadMarkedPages(handle.crowi, handle.id)) {
    const final = await finalOf(exec, page);
    if (!final) return stopForRecovery(exec, 'marker-final-unknown', page.pageId);
    if ((await renewOperation(handle)) === 'lease-lost') return stop('lease-lost');
    if (extension) {
      const released = await extension.release(handle.crowi, handle.operation, { ...page, final, renew: () => renewOperation(handle) });
      if (released === 'lease-lost') return stop('lease-lost');
      if (released === 'pending') return stop('pending');
      if (released === 'conflict') return stopForRecovery(exec, 'marker-source-mismatch', page.pageId);
      continue;
    }
    if (page.pageId.equals(intent.anchorPageId) && intent.historyAction) {
      const recorded = await runPageEventCommand(handle.crowi, {
        pageId: page.pageId,
        actor: intent.actorId,
        source: toPageHistoryEventSource(intent.source),
        operationId: objectIdHex(handle.id),
        marker: {
          'accessPolicyTransition.operationId': handle.id,
          'accessPolicyTransition.fence': page.marker.fence,
          'accessPolicyTransition.kind': 'pointer',
          accessGeneration: page.marker.sourceDigestInputs.sourceGeneration + 1,
        },
        clearMarker: true,
        plan: () => ({
          decision: 'write',
          expected: { redirectTo: null, effectiveAccessPolicyId: final.effectiveAccessPolicyId ?? null, authorizationPath: final.authorizationPath ?? null },
          set: {},
          event: { kind: 'access_policy_changed', payload: { action: intent.historyAction as 'install' | 'remove', operationId: objectIdHex(handle.id) } },
        }),
      });
      if (recorded.status === 'committed') continue;
      // A lost race or a busy outbox is transient: the next resume tries the same write again.
      if (recorded.status === 'contended') return stop('pending');
      return stopForRecovery(exec, 'anchor-history-rejected', page.pageId);
    }
    const cleared = await clearPageAccessTransition(handle.crowi, {
      pageId: page.pageId,
      marker: page.marker,
      targetDigest: intent.transition.targetDigest,
      kind: 'pointer',
      mode: 'applied',
      final,
      renew: () => renewOperation(handle),
    });
    if (cleared.kind === 'lease-lost') return stop('lease-lost');
    if (cleared.kind !== 'cleared') return stopForRecovery(exec, 'marker-source-mismatch', page.pageId);
  }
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

async function execute(exec: Execution): Promise<ResumeOutcome> {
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
      async () => ((await advanceOperationProgress(handle, { firstDurableStep: true, applyStarted: true })) === 'recorded' ? CONTINUE : stop('lease-lost')),
    );
  }
  if (handle.progress.domainApplied !== true)
    steps.push(
      () => publishHead(exec),
      () => applyFinals(exec),
    );
  steps.push(
    () => closeDomain(exec),
    () => strictBarrier(exec),
    async () => ((await runInvalidationObligation(handle, context)) === 'lease-lost' ? stop('lease-lost') : CONTINUE),
    () => releaseMarkers(exec),
  );
  for (const step of steps) {
    const result = await step();
    if (result.kind === 'stop') return result.outcome;
  }
  const audit = await runAuditObligation(handle, context);
  if (audit === 'lease-lost') return 'lease-lost';
  const fresh = await readAuthorizationOperationPrimary(handle.crowi, handle.id);
  if (!fresh || readOperationProgress(fresh).invalidation?.accepted !== true || audit !== 'done') return 'pending';
  const done = await completeAuthorizationOperation(handle.crowi, handle.id, handle.token, successResult(exec));
  if (done === 'lease-lost') return 'lease-lost';
  return done === 'succeeded' ? 'completed' : 'pending';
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
    return read ? { ...read, extension, anchorPath: null, historyAction: null } : { invalid: 'pointer-intent-invalid' };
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
  const exec: Execution = { handle: createOperationHandle(crowi, operation, token), context: effective, intent, permit, details: null };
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
export async function resumeExpiredHierarchyHolder(crowi: Crowi, dispatcher: AuthorizationOperationDispatcher): Promise<'resumed' | 'live' | 'none'> {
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
  await dispatcher.dispatch(reclaimed.operation, reclaimed.token);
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
 * O-4: a pending topology whose region overlaps `path` (either contains the other at a segment boundary). A new
 * topology over it is answered busy before any operation is created; one over a disjoint region proceeds even while
 * the pending one waits on its strict barrier. Pending operations are few, so one bounded read covers them.
 */
export async function findOverlappingPendingTopology(crowi: Crowi, path: string): Promise<Types.ObjectId | null> {
  for (const pending of await listPendingPathPrefixOperations(crowi, { limit: PENDING_TOPOLOGY_SCAN })) {
    if (isWithinSegment(path, pending.prefix) || isWithinSegment(pending.prefix, path)) return pending.id;
  }
  return null;
}
