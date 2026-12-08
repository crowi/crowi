import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { PageAccessTransition } from 'src/models/access-components';
import { guarded } from 'src/models/authorization-model-support';
import { type AuthorizationOperationDocument, readAuthorizationOperationPrimary, readRepairCorrelation } from 'src/models/authorization-operation';
import { objectIdHex } from 'src/models/page-access-canonical';
import { loadRawPageVersionEvidence, type PageVersionEvidence } from 'src/service/page-authorization-evaluator';
import { segmentRegex } from './anchor-resolver';
import type { AuthorizationOperationPorts, DurableIntentEvidence, DurableIntentEvidenceInspector } from './authorization-operation-types';
import {
  type AuthorizationOperationResumer,
  advanceOperationProgress,
  completeAuthorizationOperation,
  completeRepairedOperation,
  createDefaultAuthorizationPorts,
  createOperationHandle,
  type DispatchContext,
  type FreshStartPermit,
  failAuthorizationOperationAfterConflict,
  isRepairContext,
  prepareRepairObligations,
  type RepairDispatch,
  failAuthorizationOperationBeforeStart,
  failAuthorizationOperationInvalidIntent,
  type OperationHandle,
  parseCommonIntent,
  type ResumeOutcome,
  readOperationProgress,
  renewOperation,
  requireRecovery,
  runAuditObligation,
  runInvalidationObligation,
  settleOperationFromEvidence,
} from './authorization-operations';
import {
  classifyMarkedPage,
  clearPageAccessTransition,
  markerFenceMatches,
  markerOwnedBy,
  type PageTransitionFinal,
  type PageTransitionIntent,
  readPageTransitionIntent,
  resolveFinalForPage,
  setPageAccessTransition,
  writePageUnderAccessTransition,
} from './page-transition';

/**
 * The reusable driver for `page-transition` operations: mark every Page of the region, start applying,
 * move each Page to its final values under its marker, confirm the whole region, latch that durably,
 * publish the invalidation, release the markers, then audit and finish. It carries no policy of its own.
 * What a pointer or hierarchy Page ends at comes from the resolvers in the ports it is given; with the
 * fail-closed defaults nothing can be written, and the operation stays pending and flagged.
 *
 * It is not registered in the production dispatcher by this leaf. The kind's producers (phase 3 and 4)
 * register it with their own resolvers, so a `page-transition` operation is never driven by code that does
 * not know how to resolve what it writes.
 *
 * Every step is safe to run again after a crash: progress only moves forward, the marker install and the
 * clear are idempotent against the Page's own state, and the Page's marker — not the lease — decides who
 * may write.
 */

export type PageTransitionBranch = { kind: 'created'; permit: FreshStartPermit } | { kind: 'resume' };

const REGION_BATCH = 100;
const REGION_MAX_PASSES = 5;

/** One batch of Page ids matching `filter`, in `_id` order, after `after`. Read from the primary. */
async function findPageIdBatch(crowi: Crowi, filter: Record<string, unknown>, after: Types.ObjectId | null): Promise<Types.ObjectId[]> {
  const Page = crowi.model('Page');
  const rows = (await guarded('page', () =>
    Page.collection
      .find(after ? { ...filter, _id: { $gt: after } } : filter, { projection: { _id: 1 }, sort: { _id: 1 }, limit: REGION_BATCH, readPreference: 'primary' })
      .toArray(),
  )) as unknown as { _id: Types.ObjectId }[];
  return rows.map((row) => row._id);
}

/** Whether a marker read from a Page is the one the operation's intent places on it: a marker of another kind must not be classified or released by this intent's kind. */
const isIntentMarker = (marker: PageAccessTransition, intent: PageTransitionIntent, pageId: Types.ObjectId): boolean =>
  markerFenceMatches(marker, { kind: intent.kind, targetDigest: intent.targetDigest, pageId });

interface MarkedPage {
  pageId: Types.ObjectId;
  evidence: PageVersionEvidence;
  /** The operation's own marker, as read with `evidence`. */
  marker: PageAccessTransition;
}

async function loadMarkedPages(crowi: Crowi, operationId: Types.ObjectId): Promise<MarkedPage[]> {
  const out: MarkedPage[] = [];
  let after: Types.ObjectId | null = null;
  for (;;) {
    const ids = await findPageIdBatch(crowi, { 'accessPolicyTransition.operationId': operationId }, after);
    for (const pageId of ids) {
      const evidence = await loadRawPageVersionEvidence(crowi, pageId);
      const marker = evidence?.accessPolicyTransition;
      // The Page is read again after it was listed: a marker that another operation took over in between is not this operation's.
      if (evidence && markerOwnedBy(marker, operationId)) out.push({ pageId, evidence, marker });
    }
    if (ids.length < REGION_BATCH) return out;
    after = ids[ids.length - 1];
  }
}

export async function listRegionPageIds(crowi: Crowi, intent: PageTransitionIntent, after: Types.ObjectId | null): Promise<Types.ObjectId[]> {
  if (intent.region.kind === 'pages') {
    const ids = [...intent.region.pageIds].sort().map((id) => new Types.ObjectId(id));
    return after ? ids.filter((id) => objectIdHex(id) > objectIdHex(after)).slice(0, REGION_BATCH) : ids.slice(0, REGION_BATCH);
  }
  // A region is a segment: `/a/b`, its portal twin `/a/b/` and what lies below `/a/b/`, never `/a/bc`.
  return findPageIdBatch(crowi, { path: { $regex: segmentRegex(intent.region.prefix) }, redirectTo: null }, after);
}

/** Every Page of the region, in `_id` order, batch by batch. */
async function* regionPageIds(crowi: Crowi, intent: PageTransitionIntent): AsyncGenerator<Types.ObjectId> {
  let after: Types.ObjectId | null = null;
  for (;;) {
    const batch = await listRegionPageIds(crowi, intent, after);
    for (const id of batch) yield id;
    if (batch.length < REGION_BATCH) return;
    after = batch[batch.length - 1];
  }
}

/**
 * Where the operation stands, from its own markers and its progress. Markers standing before the latch
 * are a partial operation to resume, never a stale one. After the latch the region must hold the final
 * values (or have been cleared), and a marker-held value that is neither its source nor the final is a
 * value the resumer cannot judge.
 */
export function createPageTransitionEvidenceInspector(ports: AuthorizationOperationPorts): DurableIntentEvidenceInspector {
  return async (crowi, operation): Promise<DurableIntentEvidence> => {
    const intent = readPageTransitionIntent(operation);
    if (!intent) return { kind: 'indeterminate', code: 'corrupt-evidence' };
    const progress = readOperationProgress(operation);
    const marked = await loadMarkedPages(crowi, operation._id);
    if (progress.domainApplied !== true) {
      if (marked.length > 0) return { kind: 'prepared-only' };
      return progress.applyStarted === true ? { kind: 'indeterminate', code: 'corrupt-evidence' } : { kind: 'absent' };
    }
    for (const { pageId, evidence, marker } of marked) {
      const resolved = await resolveFinalForPage(crowi, intent, { _id: pageId, path: evidence.path }, ports);
      if (resolved.unavailable || !resolved.final) return { kind: 'indeterminate', code: 'corrupt-evidence' };
      if (classifyMarkedPage(evidence, marker, intent.kind, resolved.final) !== 'final') return { kind: 'indeterminate', code: 'corrupt-evidence' };
    }
    return { kind: 'applied-current' };
  };
}

type Phase<T = void> = { kind: 'continue'; value: T } | { kind: 'stop'; outcome: ResumeOutcome };
const next = <T>(value: T): Phase<T> => ({ kind: 'continue', value });
const stop = (outcome: ResumeOutcome): Phase<never> => ({ kind: 'stop', outcome });

/** A failure attempt ends `failed` or `lease-lost`; `must-resume` means the evidence shows the operation left a trace, so it stays pending. */
const stopAfterFailureAttempt = (outcome: 'failed' | 'must-resume' | 'lease-lost'): Phase<never> => stop(outcome === 'must-resume' ? 'pending' : outcome);

/** Flag the operation for a person to look at and stop: pending, or lease-lost when the flag itself could not be written. */
async function stopForRecovery(handle: OperationHandle, code: string, detail?: { pageId?: Types.ObjectId }): Promise<Phase<never>> {
  const flagged = await requireRecovery(handle, code, detail);
  return stop(flagged === 'marked' ? 'pending' : 'lease-lost');
}

interface Execution {
  handle: OperationHandle;
  context: DispatchContext;
  branch: PageTransitionBranch;
  intent: PageTransitionIntent;
  inspect: DurableIntentEvidenceInspector;
}

/** End the operation as failed before anything durable was written by this operation. */
async function failWithoutMarkers(exec: Execution, code: string): Promise<Phase<never>> {
  const { handle, branch, inspect } = exec;
  const outcome =
    branch.kind === 'created'
      ? await failAuthorizationOperationBeforeStart(handle.crowi, handle.operation, handle.token, branch.permit, inspect, { code })
      : await failAuthorizationOperationAfterConflict(handle.crowi, handle.id, handle.token, inspect, { code });
  return stopAfterFailureAttempt(outcome);
}

/** Release every marker this operation placed, back to the source, then fail as a marker contention. */
async function abandonMarkers(exec: Execution): Promise<Phase<never>> {
  const { handle, intent, inspect } = exec;
  const marked = await loadMarkedPages(handle.crowi, handle.id);
  for (const { pageId, marker } of marked) {
    const cleared = await clearPageAccessTransition(handle.crowi, {
      pageId,
      marker,
      targetDigest: intent.targetDigest,
      kind: intent.kind,
      mode: 'never-applied',
      renew: () => renewOperation(handle),
    });
    if (cleared.kind === 'lease-lost') return stop('lease-lost');
    if (cleared.kind !== 'cleared') return stopForRecovery(handle, 'marker-source-mismatch');
  }
  const failed = await failAuthorizationOperationAfterConflict(handle.crowi, handle.id, handle.token, inspect, { code: 'marker-contention' });
  return stopAfterFailureAttempt(failed);
}

/** The marking phase: place the operation's marker on every Page of the region, then start applying. */
async function markRegion(exec: Execution): Promise<Phase> {
  const { handle, intent } = exec;
  let markersPlaced = (await loadMarkedPages(handle.crowi, handle.id)).length;
  const marked = new Set<string>();
  let sample: string | null = null;

  for (let pass = 1; pass <= REGION_MAX_PASSES; pass++) {
    let placedThisPass = 0;
    for await (const pageId of regionPageIds(handle.crowi, intent)) {
      if (marked.has(objectIdHex(pageId))) continue;
      if ((await renewOperation(handle)) === 'lease-lost') return stop('lease-lost');
      const placed = await setPageAccessTransition(handle.crowi, { operationId: handle.id, kind: intent.kind, targetDigest: intent.targetDigest, pageId });
      switch (placed.kind) {
        case 'set':
          marked.add(objectIdHex(pageId));
          sample ??= objectIdHex(pageId);
          if (!placed.replay) {
            markersPlaced += 1;
            placedThisPass += 1;
          }
          break;
        case 'missing':
          marked.add(objectIdHex(pageId));
          break;
        case 'redirect-stub':
          if (markersPlaced === 0) return failWithoutMarkers(exec, 'redirect-stub');
          marked.add(objectIdHex(pageId));
          break;
        case 'malformed':
          return stopForRecovery(handle, 'malformed-page-evidence');
        case 'source-mismatch-exhausted':
          if (markersPlaced === 0) return failWithoutMarkers(exec, 'busy');
          return stopForRecovery(handle, 'marker-source-mismatch', { pageId });
        case 'busy': {
          if (placed.heldBy === 'history') return stop('pending');
          const other = await readAuthorizationOperationPrimary(handle.crowi, placed.heldBy.operationId);
          // The older operation keeps its place; the newer one gives its markers back. A holder that is
          // not a pending operation is not a contender: this operation waits for it to be repaired.
          if (other && other.state === 'pending' && objectIdHex(other._id) < objectIdHex(handle.id)) return abandonMarkers(exec);
          return stop('pending');
        }
      }
    }
    if (placedThisPass === 0) break;
    if (pass === REGION_MAX_PASSES) return stopForRecovery(handle, 'region-not-stable');
  }

  const recorded = await advanceOperationProgress(handle, { firstDurableStep: true, applyStarted: true, transition: { markers: marked.size, sample } });
  return recorded === 'recorded' ? next(undefined) : stop('lease-lost');
}

/** Move every marked Page to its final values under its marker. */
async function applyRegion(exec: Execution): Promise<Phase> {
  const { handle, intent, context } = exec;
  const marked = await loadMarkedPages(handle.crowi, handle.id);
  for (const { pageId, evidence, marker } of marked) {
    if (!isIntentMarker(marker, intent, pageId)) return stopForRecovery(handle, 'marker-conflict');
    const resolved = await resolveFinalForPage(handle.crowi, intent, { _id: pageId, path: evidence.path }, context.ports);
    if (resolved.unavailable || !resolved.final) return stopForRecovery(handle, 'pointer-final-unavailable');
    const state = classifyMarkedPage(evidence, marker, intent.kind, resolved.final);
    if (state === 'final') continue;
    if (state === 'diverged') return stopForRecovery(handle, 'marker-value-diverged', { pageId });
    const written = await writePageUnderAccessTransition(handle.crowi, {
      pageId,
      marker,
      targetDigest: intent.targetDigest,
      kind: intent.kind,
      final: resolved.final,
      renew: () => renewOperation(handle),
    });
    if (written.kind === 'lease-lost') return stop('lease-lost');
    if (written.kind === 'marker-conflict' || written.kind === 'zero-match') {
      // Another Page's source state moved under a marker this operation holds: it cannot be settled
      // automatically, and it is never turned into a terminal failure.
      return stopForRecovery(handle, 'marker-source-mismatch', { pageId });
    }
  }
  return next(undefined);
}

/** Confirm the whole region holds the final values, then latch that durably; only then may a marker be released. */
async function confirmAndLatch(exec: Execution): Promise<Phase> {
  const { handle, intent, context } = exec;
  const marked = await loadMarkedPages(handle.crowi, handle.id);
  for (const { pageId, evidence, marker } of marked) {
    if (!isIntentMarker(marker, intent, pageId)) return stopForRecovery(handle, 'marker-conflict', { pageId });
    const resolved = await resolveFinalForPage(handle.crowi, intent, { _id: pageId, path: evidence.path }, context.ports);
    if (resolved.unavailable || !resolved.final) return stopForRecovery(handle, 'pointer-final-unavailable');
    const state = classifyMarkedPage(evidence, marker, intent.kind, resolved.final);
    if (state === 'final') continue;
    return stopForRecovery(handle, state === 'diverged' ? 'marker-value-diverged' : 'marker-source-mismatch', { pageId });
  }
  const recorded = await advanceOperationProgress(handle, { firstDurableStep: true, domainApplied: true });
  return recorded === 'recorded' ? next(undefined) : stop('lease-lost');
}

/** Release every marker at N + 2. Only reachable after the latch, so a clear can never outrun the write it depends on. */
async function releaseMarkers(exec: Execution): Promise<Phase> {
  const { handle, intent, context } = exec;
  const marked = await loadMarkedPages(handle.crowi, handle.id);
  for (const { pageId, evidence, marker } of marked) {
    const resolved = await resolveFinalForPage(handle.crowi, intent, { _id: pageId, path: evidence.path }, context.ports);
    if (resolved.unavailable || !resolved.final) return stopForRecovery(handle, 'pointer-final-unavailable');
    const cleared = await clearPageAccessTransition(handle.crowi, {
      pageId,
      marker,
      targetDigest: intent.targetDigest,
      kind: intent.kind,
      mode: 'applied',
      final: resolved.final,
      renew: () => renewOperation(handle),
    });
    if (cleared.kind === 'cleared') continue;
    if (cleared.kind === 'lease-lost') return stop('lease-lost');
    const unreleased = await stopIfMarkerStillHeld(exec, pageId, cleared.kind, resolved.final);
    if (unreleased) return unreleased;
  }
  return next(undefined);
}

/**
 * A clear that did not release the marker counts as released only when the Page, read again from the primary, no
 * longer carries this operation's marker (another holder cleared it, or the Page is gone). A marker still standing
 * is an unresolved release: the operation stays pending and flagged, never completed over it.
 */
async function stopIfMarkerStillHeld(
  exec: Execution,
  pageId: Types.ObjectId,
  cleared: 'zero-match' | 'marker-conflict',
  final: PageTransitionFinal,
): Promise<Phase<never> | null> {
  const { handle, intent } = exec;
  const current = await loadRawPageVersionEvidence(handle.crowi, pageId);
  const held = current?.accessPolicyTransition;
  if (!current || !markerOwnedBy(held, handle.id)) return null;
  if (cleared === 'marker-conflict' || !isIntentMarker(held, intent, pageId)) return stopForRecovery(handle, 'marker-conflict', { pageId });
  const state = classifyMarkedPage(current, held, intent.kind, final);
  return stopForRecovery(handle, state === 'diverged' ? 'marker-value-diverged' : 'marker-source-mismatch', { pageId });
}

async function execute(exec: Execution): Promise<ResumeOutcome> {
  const { handle, context, inspect } = exec;
  const repairing = isRepairContext(context, handle.operation);
  // An operation a repair holds is driven only by that repair's maintenance run, and a region a repair adopted away is
  // never applied, confirmed or completed by its own owner again.
  if (readRepairCorrelation(handle.operation) !== null && !repairing) return 'pending';
  if (handle.progress.repairRegionAdoptedAway === true) return 'pending';

  const evidence = await inspect(handle.crowi, handle.operation);
  if (evidence.kind === 'indeterminate') {
    const settled = await settleOperationFromEvidence(handle, context, inspect, { preparedOnly: 'resume' });
    return settled.kind === 'lease-lost' ? 'lease-lost' : 'pending';
  }
  const markersRemain = (await loadMarkedPages(handle.crowi, handle.id)).length > 0;
  if ((evidence.kind === 'applied-current' || evidence.kind === 'applied-superseded') && !markersRemain) {
    const settled = await settleOperationFromEvidence(handle, context, inspect, { preparedOnly: 'resume' });
    if (settled.kind === 'succeeded') return 'completed';
    return settled.kind === 'lease-lost' ? 'lease-lost' : 'pending';
  }

  if (handle.progress.applyStarted !== true) {
    const marking = await markRegion(exec);
    if (marking.kind === 'stop') return marking.outcome;
  }
  if (handle.progress.domainApplied !== true) {
    const applying = await applyRegion(exec);
    if (applying.kind === 'stop') return applying.outcome;
    const latching = await confirmAndLatch(exec);
    if (latching.kind === 'stop') return latching.outcome;
  }

  // The invalidation is tried at least once before any marker is released; whether it was accepted does
  // not keep a Page hidden, because the Page's own version and pointer stop a stale save on their own.
  const invalidation = await runInvalidationObligation(handle, context);
  if (invalidation === 'lease-lost') return 'lease-lost';

  const releasing = await releaseMarkers(exec);
  if (releasing.kind === 'stop') return releasing.outcome;

  if (repairing) {
    // Every marker is released: fix the result before the audit and the invalidation decide whether this is pending.
    const prepared = await prepareRepairObligations(handle, context, { kind: 'applied' });
    if (prepared !== 'prepared') return prepared === 'lease-lost' ? 'lease-lost' : 'pending';
  }
  const audit = await runAuditObligation(handle, context);
  if (audit === 'lease-lost') return 'lease-lost';
  if (audit !== 'done' || invalidation !== 'done') return 'pending';
  if (repairing) {
    const repaired = await completeRepairedOperation(handle, context.repair as RepairDispatch);
    if (repaired === 'lease-lost') return 'lease-lost';
    return repaired === 'succeeded' ? 'completed' : 'pending';
  }
  const done = await completeAuthorizationOperation(handle.crowi, handle.id, handle.token, { kind: 'applied' });
  if (done === 'lease-lost') return 'lease-lost';
  return done === 'succeeded' ? 'completed' : 'pending';
}

async function prepare(
  crowi: Crowi,
  operation: AuthorizationOperationDocument,
  token: string,
  context: DispatchContext | undefined,
  branch: PageTransitionBranch,
): Promise<Execution | 'failed' | 'lease-lost'> {
  const handle = createOperationHandle(crowi, operation, token);
  const intent = readPageTransitionIntent(operation);
  const common = parseCommonIntent(operation.intent);
  if (!intent || !common.ok) {
    const failed = await failAuthorizationOperationInvalidIntent(
      crowi,
      operation,
      token,
      !intent ? 'transition-intent-invalid' : common.ok ? 'intent-invalid' : common.code,
    );
    return failed === 'failed' ? 'failed' : 'lease-lost';
  }
  const effective: DispatchContext = context ?? { ports: createDefaultAuthorizationPorts(), portNotRegistered: () => undefined };
  return { handle, context: effective, branch, intent, inspect: createPageTransitionEvidenceInspector(effective.ports) };
}

/** Drive a freshly created `page-transition` operation. Pre-marker failures end as `before-start`, while the permit is unspent. */
export async function runCreatedPageTransition(
  crowi: Crowi,
  operation: AuthorizationOperationDocument,
  token: string,
  permit: FreshStartPermit,
  context?: DispatchContext,
): Promise<ResumeOutcome> {
  const prepared = await prepare(crowi, operation, token, context, { kind: 'created', permit });
  if (typeof prepared === 'string') return prepared;
  return execute(prepared);
}

/** The resumer a producer registers for the `page-transition` kind, bound to the ports its evidence inspector resolves finals with. */
export function createPageTransitionResumer(options: { ports?: AuthorizationOperationPorts } = {}): AuthorizationOperationResumer {
  const ports = options.ports ?? createDefaultAuthorizationPorts();
  return {
    inspectDurableIntentEvidence: createPageTransitionEvidenceInspector(ports),
    async resume(crowi, operation, token, context) {
      const prepared = await prepare(crowi, operation, token, context, { kind: 'resume' });
      if (typeof prepared === 'string') return prepared;
      return execute(prepared);
    },
  };
}
