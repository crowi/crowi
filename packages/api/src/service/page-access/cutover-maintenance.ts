import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { CutoverError, readCutoverState, rollbackCutover } from 'src/models/authorization-activation-state';
import { type PageHistoryRepairSummary, runPageHistoryRepair } from 'src/util/page-history-repair';
import { createAdminAuthorizationDispatcher } from './admin-operations';
import { type AuthorizationSweepWireReport, runAdminAuthorizationSweep, type SweepBatchWireCursor } from './admin-sweep';
import { type CutoverPendingReport, type CutoverReconciliation, inspectCutoverPending, type MigrationCursor, reconcileLegacyAccess } from './cutover-reconcile';
import { cancelHierarchyCreation } from './hierarchy-creation';
import { type BackfillConfirmation, listBackfillConfirmations, runLegacyAccessBackfill } from './legacy-access-backfill';
import { createAuthorizationInvalidationRuntime } from './realtime-invalidation';

/**
 * P: the stopped-maintenance entries of the cutover that the admin CLI runs, one per invocation, while every API
 * replica and worker is stopped. The sweep and the creation cancel finish existing work through the owners that started
 * it — their audit and invalidation obligations included — so they need the invalidation runtime this module opens; the
 * backfill and the rollback write no operation and do not.
 */

const SWEEP_BATCH = 100;

/**
 * Open the invalidation runtime a CLI process does not get from its boot: Redis is connected first when one is
 * configured (subscribing and publishing must then be acknowledged), and without one invalidations are only queued
 * locally. A runtime that does not become ready fails the command; nothing is treated as delivered.
 */
export async function openCutoverMaintenanceRuntime(crowi: Crowi): Promise<{ close(): Promise<void> }> {
  await crowi.setupRedisClient();
  const runtime = createAuthorizationInvalidationRuntime(crowi);
  runtime.register({ collab: null, presence: null });
  try {
    await runtime.start();
  } catch {
    await runtime.shutdown().catch(() => undefined);
    throw new CutoverError('cutover-maintenance-required', { reason: 'invalidation-unavailable' });
  }
  if (!runtime.ready) {
    await runtime.shutdown().catch(() => undefined);
    throw new CutoverError('cutover-maintenance-required', { reason: 'invalidation-unavailable' });
  }
  crowi.authorizationInvalidation = runtime;
  return {
    close: async () => {
      crowi.authorizationInvalidation = null;
      await runtime.shutdown();
    },
  };
}

export type CutoverSweepCursor = {
  operations: unknown;
  creations: SweepBatchWireCursor;
  searchWork: SweepBatchWireCursor;
};

export type CutoverSweepReport = {
  /** Nothing is left: every cursor is done and nothing is pending. */
  complete: boolean;
  history: { outboxRepaired: number; outboxFailed: number; transitionsBlocked: number; transitionsFailed: number };
  sweep: AuthorizationSweepWireReport;
  pending: CutoverPendingReport;
  /** Where the next run continues, or null when the walk finished. */
  next: CutoverSweepCursor | null;
  /** Fixed codes of what is left, for the operator. */
  codes: string[];
};

const historyCounts = (summary: PageHistoryRepairSummary): CutoverSweepReport['history'] => ({
  outboxRepaired: summary.outbox?.repairedPageIds.length ?? 0,
  outboxFailed: summary.outbox?.failed.length ?? 0,
  transitionsBlocked: summary.transitions?.reports.filter((report) => report.action === 'blocked').length ?? 0,
  transitionsFailed: summary.transitions?.failed.length ?? 0,
});

/**
 * One pass of the existing repairs: the page-history outbox and stranded path moves, then the authorization sweep
 * (operations, markers, Revisions, the gate holder, creations and held search work), each in 100-row batches from the
 * given cursor. It never takes over a live lease; what it cannot finish now is reported with the cursor to run again
 * from. The pending inventory is counted over the whole database afterwards.
 */
export async function runCutoverMaintenanceSweep(crowi: Crowi, input: { cursor?: CutoverSweepCursor | null } = {}): Promise<CutoverSweepReport> {
  if (!crowi.authorizationInvalidation?.ready) throw new CutoverError('cutover-maintenance-required', { reason: 'invalidation-unavailable' });
  const history = historyCounts(await runPageHistoryRepair(crowi, { outbox: true, transitions: true, batchSize: SWEEP_BATCH }));
  const sweep = await runAdminAuthorizationSweep(crowi, createAdminAuthorizationDispatcher(crowi), {
    cursor: input.cursor?.operations,
    batchSize: SWEEP_BATCH,
    creationCursor: input.cursor?.creations,
    searchWorkCursor: input.cursor?.searchWork,
  });
  const pending = await inspectCutoverPending(crowi);

  const walking = sweep.nextCursor !== null || !sweep.creations.nextCursor.done || !sweep.searchWork.nextCursor.done;
  const codes: string[] = [];
  if (walking) codes.push('sweep-cursor-remaining');
  if (sweep.issues.length > 0 || sweep.creations.issues.length > 0) codes.push('sweep-issues');
  if (sweep.searchWork.failures.length > 0) codes.push('search-work-failed');
  if (history.outboxFailed > 0 || history.transitionsBlocked > 0 || history.transitionsFailed > 0) codes.push('history-repair-incomplete');
  for (const [category, count] of Object.entries(pending.counts)) if (count > 0) codes.push(`pending:${category}`);
  return {
    complete: codes.length === 0,
    history,
    sweep,
    pending,
    next: walking ? { operations: sweep.nextCursor, creations: sweep.creations.nextCursor, searchWork: sweep.searchWork.nextCursor } : null,
    codes,
  };
}

/**
 * The administrator's explicit cancel of one prepared creation, by Page id only. Uses the hierarchy owner's own cancel,
 * which refuses a creation that already published or whose state it cannot tell, and leaves the cancelled receipt as a
 * tombstone. Nothing here resumes a creation for its author.
 */
export async function cancelCutoverCreation(
  crowi: Crowi,
  pageId: string,
): Promise<{ outcome: 'cancelled' | 'published' | 'indeterminate' | 'not-found'; pageId: string; replay?: boolean }> {
  if (!/^[0-9a-f]{24}$/.test(pageId)) throw new CutoverError('cutover-order-invalid', { reason: 'page-id' });
  if (!crowi.authorizationInvalidation?.ready) throw new CutoverError('cutover-maintenance-required', { reason: 'invalidation-unavailable' });
  const result = await cancelHierarchyCreation(crowi, { pageId: new Types.ObjectId(pageId), requester: { kind: 'admin' } });
  if (result.kind === 'cancelled') return { outcome: 'cancelled', pageId, replay: result.replay };
  return { outcome: result.kind, pageId };
}

/**
 * The backfill dry run, one cursor batch at a time: every covered Page that needs an operator's confirmation, with the
 * digest the confirmation must name. Read-only; the caller streams the batches out.
 */
export async function* iterateBackfillConfirmations(crowi: Crowi): AsyncGenerator<BackfillConfirmation[]> {
  const simulatedAnchors = new Map<string, string>();
  let cursor: MigrationCursor | null = null;
  do {
    const page = await listBackfillConfirmations(crowi, { cursor, simulatedAnchors });
    if (page.items.length > 0) yield page.items;
    cursor = page.next;
  } while (cursor);
}

/** The backfill with the operator's confirmations, or its read-only reconciliation for a dry run. */
export async function runCutoverBackfill(
  crowi: Crowi,
  input: { dryRun: boolean; confirmations: readonly BackfillConfirmation[] },
): Promise<CutoverReconciliation> {
  if (input.dryRun) return reconcileLegacyAccess(crowi);
  return runLegacyAccessBackfill(crowi, input.confirmations);
}

/**
 * S-2's one way back, from compare or frozen to legacy while the model-authority arm is off, at the version the
 * operator read. Refuses an enabled arm, the model mode and a version that moved before anything is written.
 */
export async function runCutoverRollback(crowi: Crowi, input: { expectedVersion: number }): Promise<{ mode: string; version: number }> {
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0)
    throw new CutoverError('cutover-order-invalid', { reason: 'expected-version' });
  const current = await readCutoverState(crowi);
  if (current.mode !== 'compare' && current.mode !== 'frozen') {
    if (current.mode === 'legacy' && current.version === input.expectedVersion + 1) return { mode: current.mode, version: current.version };
    throw new CutoverError('cutover-order-invalid', { reason: `rollback-from-${current.mode}` });
  }
  const after = await rollbackCutover(crowi, { expectedMode: current.mode, expectedVersion: input.expectedVersion });
  return { mode: after.mode, version: after.version };
}
