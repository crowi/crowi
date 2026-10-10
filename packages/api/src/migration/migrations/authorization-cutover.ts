import { randomBytes } from 'node:crypto';
import type Crowi from 'src/crowi';
import {
  advanceCutover,
  beginCutoverEvidence,
  CutoverError,
  type CutoverEvidence,
  isBornModelCutover,
  readActivationAndCutover,
  recordCutoverReconciliation,
} from 'src/models/authorization-activation-state';
import { AuthorizationModelError } from 'src/models/authorization-model-support';
import {
  type CutoverReconciliation,
  checkCutoverReadiness,
  inspectCutoverPending,
  isReconciliationClean,
  reconcileLegacyAccess,
  sameObservation,
} from 'src/service/page-access/cutover-reconcile';
import { matchesSearchReceipt, runCutoverSearchBarrier } from 'src/service/page-access/cutover-search';
import { listBackfillConfirmations, runLegacyAccessBackfill } from 'src/service/page-access/legacy-access-backfill';
import { assertModelAuthorityWriteReady } from 'src/service/page-access/model-authority-readiness';

import { type DetectReport, defineMigration, type MigrationContext, type PreflightMigrationDefinition } from '../types';

/**
 * The legacy ACL migration and the authority cutover, as five forward-only migrations an operator applies by id while
 * every API replica and worker is stopped (`explicitOnly`: a bare `migrate apply` and the boot never run them):
 *
 *   authorization-backfill (90) → authorization-compare (91) → [restart, compare] → authorization-freeze (92)
 *   → authorization-prepare-cutover (93) → authorization-enable-model-authority (102, the gate's) → authorization-cutover (103)
 *
 * Each stage checks its own prerequisites against the primary, so applying one out of order refuses before it writes.
 * Probes and reports read only. A failure is a `CutoverError` carrying a closed code, identifiers and counts; any other
 * error is closed into one before the runner records it.
 */

const fromVersion = '2.1';
const toVersion = '2.1';

const opaqueRunId = (): string => randomBytes(16).toString('hex');

/** Close any error a stage meets into the cutover family, so the runner's history never holds a driver message. */
async function closed<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof CutoverError) throw err;
    if (err instanceof AuthorizationModelError) throw new CutoverError('cutover-not-ready', { reason: err.code });
    throw new CutoverError('cutover-not-ready', { reason: 'unexpected-failure' });
  }
}

const countsOf = (result: CutoverReconciliation): Record<string, number> => ({ ...result.counts, orphanSnapshots: result.orphanSnapshots, ...result.retained });

/** Refuse unless `result` found nothing to fix. */
function requireClean(result: CutoverReconciliation, reason: string): void {
  if (!isReconciliationClean(result)) {
    throw new CutoverError('cutover-not-ready', { reason, counts: result.counts, ids: result.samples.map((sample) => `${sample.code}:${sample.id}`) });
  }
}

function reconciliationReport(prefix: string, result: CutoverReconciliation): DetectReport {
  const differences = Object.entries(result.counts)
    .filter(([, count]) => count > 0)
    .map(([kind, count]) => `${kind}=${count}`);
  return {
    summary: `${prefix}; ${differences.length === 0 ? 'no differences' : `differences ${differences.join(', ')}`}; pages=${result.source.pageCount}, orphan snapshots=${result.orphanSnapshots}, dormant principals=${result.retained.dormantPrincipals}, manager-less pages=${result.retained.managerlessPages}`,
    counts: countsOf(result),
  };
}

const define = (input: {
  id: string;
  order: number;
  description: string;
  isPending: (ctx: MigrationContext) => Promise<boolean>;
  detect: (ctx: MigrationContext) => Promise<DetectReport>;
  stage: string;
  run: (crowi: Crowi) => Promise<number>;
}): PreflightMigrationDefinition =>
  defineMigration({
    id: input.id,
    fromVersion,
    toVersion,
    layer: 'preflight',
    severity: 'blocking',
    explicitOnly: true,
    order: input.order,
    description: input.description,
    isPending: input.isPending,
    detect: input.detect,
    stages: [
      {
        name: input.stage,
        fn: async (ctx: MigrationContext) => {
          if (ctx.dryRun) return { name: input.stage, transformed: 0 };
          return { name: input.stage, transformed: await closed(() => input.run(ctx.crowi)) };
        },
      },
    ],
  });

// ---------------------------------------------------------------------------------------------
// authorization-backfill
// ---------------------------------------------------------------------------------------------

export const authorizationBackfill = define({
  id: 'authorization-backfill',
  order: 90,
  description: 'Carry the legacy page ACLs over to the page access policies (maintenance window only, apply by --id)',
  stage: 'backfill',
  // Pending while the migrated state differs from the legacy ACLs or something blocks it, and always while the
  // model-authority arm is on before the cutover (a state the backfill refuses to write in); never once it is model.
  isPending: async (ctx) => {
    const { cutover, arms } = await readActivationAndCutover(ctx.crowi);
    if (cutover.mode === 'model') return false;
    if (arms['model-authority']) return true;
    return !isReconciliationClean(await reconcileLegacyAccess(ctx.crowi));
  },
  detect: async (ctx) => {
    const { cutover, arms } = await readActivationAndCutover(ctx.crowi);
    if (cutover.mode === 'model') return { summary: 'migrated: the cutover is model; nothing to backfill', counts: { migrated: 1 } };
    const result = await reconcileLegacyAccess(ctx.crowi);
    const prefix = arms['model-authority']
      ? 'backfill-arm-enabled: the model-authority arm is on, so the backfill refuses to write'
      : `cutover ${cutover.mode}`;
    return reconciliationReport(prefix, result);
  },
  run: async (crowi) => {
    const { cutover, arms } = await readActivationAndCutover(crowi);
    if (cutover.mode === 'model') return 0;
    if (arms['model-authority']) throw new CutoverError('backfill-arm-enabled');
    const result = await runLegacyAccessBackfill(crowi);
    requireClean(result, 'backfill-incomplete');
    return result.source.pageCount;
  },
});

// ---------------------------------------------------------------------------------------------
// authorization-compare
// ---------------------------------------------------------------------------------------------

export const authorizationCompare = define({
  id: 'authorization-compare',
  order: 91,
  description: 'Start the report-only comparison of the legacy and model authorities (maintenance window only, apply by --id)',
  stage: 'start-compare',
  isPending: async (ctx) => (await readActivationAndCutover(ctx.crowi)).cutover.mode === 'legacy',
  detect: async (ctx) => {
    const { cutover } = await readActivationAndCutover(ctx.crowi);
    if (cutover.mode !== 'legacy') return { summary: `cutover ${cutover.mode}: compare already started`, counts: { started: 1 } };
    return reconciliationReport(
      'cutover legacy: compare would start after a clean reconciliation and a search barrier',
      await reconcileLegacyAccess(ctx.crowi),
    );
  },
  run: async (crowi) => {
    const { cutover } = await readActivationAndCutover(crowi);
    if (cutover.mode !== 'legacy') return 0;
    requireClean(await reconcileLegacyAccess(crowi), 'reconciliation-before-index');
    // The barrier only lets the compare start; it is not evidence for the final cutover.
    await runCutoverSearchBarrier(crowi, opaqueRunId());
    requireClean(await reconcileLegacyAccess(crowi), 'reconciliation-after-index');
    await advanceCutover(crowi, { expectedMode: 'legacy', expectedVersion: cutover.version, to: 'compare' });
    return 1;
  },
});

// ---------------------------------------------------------------------------------------------
// authorization-freeze
// ---------------------------------------------------------------------------------------------

/** Blockers a freeze refuses on: unreadable or oversized ACLs, unresolved work, a non-public `/` and Pages still waiting for a confirmation. */
async function freezeBlockers(crowi: Crowi): Promise<{ counts: Record<string, number>; ids: string[] }> {
  const result = await reconcileLegacyAccess(crowi);
  const counts: Record<string, number> = {
    malformed: result.counts.malformed,
    limit: result.counts.limit,
    pending: result.counts.pending,
    relation: result.counts.relation,
    'top-page-not-public': result.counts['top-page-not-public'],
  };
  const ids = result.samples.filter((sample) => sample.code in counts).map((sample) => `${sample.code}:${sample.id}`);
  let confirmations = 0;
  const simulatedAnchors = new Map<string, string>();
  let cursor: Parameters<typeof listBackfillConfirmations>[1]['cursor'] = null;
  do {
    const page = await listBackfillConfirmations(crowi, { cursor, simulatedAnchors });
    confirmations += page.items.length;
    for (const item of page.items) if (ids.length < 20) ids.push(`confirmation:${item.pageId}`);
    cursor = page.next;
  } while (cursor);
  counts.confirmation = confirmations;
  return { counts, ids };
}

export const authorizationFreeze = define({
  id: 'authorization-freeze',
  order: 92,
  description: 'Freeze legacy ACL changes ahead of the authority cutover (maintenance window only, apply by --id)',
  stage: 'freeze',
  isPending: async (ctx) => {
    const { mode } = (await readActivationAndCutover(ctx.crowi)).cutover;
    return mode === 'legacy' || mode === 'compare';
  },
  detect: async (ctx) => {
    const { cutover } = await readActivationAndCutover(ctx.crowi);
    if (cutover.mode !== 'legacy' && cutover.mode !== 'compare') return { summary: `cutover ${cutover.mode}: already frozen`, counts: { frozen: 1 } };
    const blockers = await freezeBlockers(ctx.crowi);
    const listed = Object.entries(blockers.counts).filter(([, n]) => n > 0);
    return {
      summary: `cutover ${cutover.mode}${cutover.mode === 'legacy' ? ' (authorization-compare must run first)' : ''}; ${listed.length === 0 ? 'no freeze blockers' : `freeze blockers ${listed.map(([k, n]) => `${k}=${n}`).join(', ')}`}`,
      counts: blockers.counts,
    };
  },
  run: async (crowi) => {
    const { cutover } = await readActivationAndCutover(crowi);
    if (cutover.mode === 'frozen' || cutover.mode === 'model') return 0;
    if (cutover.mode === 'legacy') throw new CutoverError('cutover-order-invalid', { reason: 'compare-required' });
    const blockers = await freezeBlockers(crowi);
    if (Object.values(blockers.counts).some((count) => count > 0))
      throw new CutoverError('cutover-not-ready', { reason: 'freeze-blocked', counts: blockers.counts, ids: blockers.ids });
    await advanceCutover(crowi, { expectedMode: 'compare', expectedVersion: cutover.version, to: 'frozen' });
    return 1;
  },
});

// ---------------------------------------------------------------------------------------------
// authorization-prepare-cutover
// ---------------------------------------------------------------------------------------------

const hasValidEvidence = (cutover: { mode: string; version: number; evidence: CutoverEvidence | null }): boolean =>
  cutover.mode === 'frozen' &&
  cutover.evidence !== null &&
  cutover.evidence.complete &&
  cutover.evidence.afterIndexZero &&
  cutover.evidence.frozenVersion === cutover.version;

/**
 * R-3: one evidence run. With the arm off the backfill converges first; with it on (a resumed final maintenance) the
 * backfill is never called and the first reconciliation must already be clean. Then the search barrier, then a final
 * reconciliation that must be clean and must have read the same source and target as the first. Only then is the run
 * recorded complete.
 */
async function prepareEvidence(crowi: Crowi): Promise<number> {
  const { cutover, arms } = await readActivationAndCutover(crowi);
  if (cutover.mode !== 'frozen') throw new CutoverError('cutover-order-invalid', { reason: 'frozen-required' });
  const pending = await inspectCutoverPending(crowi);
  if (pending.total > 0) throw new CutoverError('cutover-maintenance-required', { reason: 'pending-work', counts: pending.counts });

  const runId = opaqueRunId();
  await beginCutoverEvidence(crowi, { expectedVersion: cutover.version, runId, startedAt: new Date() });
  const before = arms['model-authority'] ? await reconcileLegacyAccess(crowi) : await runLegacyAccessBackfill(crowi);
  requireClean(before, 'reconciliation-before-index');
  const index = await runCutoverSearchBarrier(crowi, runId);
  const after = await reconcileLegacyAccess(crowi);
  requireClean(after, 'reconciliation-after-index');
  if (!sameObservation(before, after)) throw new CutoverError('cutover-not-ready', { reason: 'source-or-target-changed' });

  await recordCutoverReconciliation(crowi, {
    expectedVersion: cutover.version,
    runId,
    evidence: {
      runId,
      complete: true,
      frozenVersion: cutover.version,
      source: {
        startedAt: before.source.startedAt,
        maxUpdatedAt: after.source.maxUpdatedAt,
        pageCount: after.source.pageCount,
        aclDigest: after.source.aclDigest,
      },
      target: { policyDigest: after.target.policyDigest, claimDigest: after.target.claimDigest },
      index,
      afterIndexZero: true,
    },
  });
  return after.source.pageCount;
}

export const authorizationPrepareCutover = define({
  id: 'authorization-prepare-cutover',
  order: 93,
  description: 'Reconcile, rebuild the search index and record the cutover evidence (maintenance window only, apply by --id)',
  stage: 'prepare-cutover',
  // Also pending when the search backend is no longer the one the evidence's barrier ran against (I-3): a backend,
  // alias or setting changed in another CLI run means starting again from a fresh run.
  isPending: async (ctx) => {
    const { cutover } = await readActivationAndCutover(ctx.crowi);
    if (cutover.mode === 'model') return false;
    if (!hasValidEvidence(cutover) || !cutover.evidence?.index) return true;
    return !(await matchesSearchReceipt(ctx.crowi, cutover.evidence.index));
  },
  detect: async (ctx): Promise<DetectReport> => {
    const { cutover, arms } = await readActivationAndCutover(ctx.crowi);
    if (cutover.mode === 'model') return { summary: 'migrated: the cutover is model', counts: { migrated: 1 } };
    const evidence = cutover.evidence;
    return {
      summary: `cutover ${cutover.mode}, model-authority arm ${arms['model-authority'] ? 'on' : 'off'}; evidence ${evidence ? `run ${evidence.runId} ${evidence.complete ? 'complete' : 'incomplete'}${evidence.index ? `, index ${evidence.index.kind} ${evidence.index.generation}` : ''}` : 'none'}`,
      counts: { evidenceComplete: hasValidEvidence(cutover) ? 1 : 0 },
    };
  },
  run: prepareEvidence,
});

// ---------------------------------------------------------------------------------------------
// authorization-cutover
// ---------------------------------------------------------------------------------------------

export const authorizationCutover = define({
  id: 'authorization-cutover',
  order: 103,
  description: 'Switch the authority to the page access policies (maintenance window only, apply by --id, after the model-authority arm)',
  stage: 'cutover',
  isPending: async (ctx) => (await readActivationAndCutover(ctx.crowi)).cutover.mode !== 'model',
  detect: async (ctx): Promise<DetectReport> => {
    const { cutover, arms } = await readActivationAndCutover(ctx.crowi);
    if (isBornModelCutover(cutover)) return { summary: 'cutover model since installation: nothing to migrate', counts: { model: 1 } };
    if (cutover.mode === 'model') return { summary: `cutover model at version ${cutover.version}`, counts: { model: 1 } };
    return {
      summary: `cutover ${cutover.mode} at version ${cutover.version}; model-authority arm ${arms['model-authority'] ? 'on' : 'off'}; evidence ${hasValidEvidence(cutover) ? 'complete' : 'missing'}`,
      counts: { model: 0, armEnabled: arms['model-authority'] ? 1 : 0, evidenceComplete: hasValidEvidence(cutover) ? 1 : 0 },
    };
  },
  run: async (crowi) => {
    const { cutover, arms } = await readActivationAndCutover(crowi);
    if (cutover.mode === 'model') return 0;
    if (cutover.mode !== 'frozen' || !arms['model-authority']) throw new CutoverError('cutover-order-invalid', { reason: 'frozen-with-arm-required' });
    if (!hasValidEvidence(cutover) || !cutover.evidence) throw new CutoverError('cutover-not-ready', { reason: 'evidence-missing' });
    if (!(await checkCutoverReadiness(crowi))) throw new CutoverError('cutover-not-ready', { reason: 'readiness' });
    const write = assertModelAuthorityWriteReady(crowi);
    if (!write.ok) throw new CutoverError('cutover-not-ready', { reason: write.reason });
    await advanceCutover(crowi, { expectedMode: 'frozen', expectedVersion: cutover.version, to: 'model', evidenceRunId: cutover.evidence.runId });
    return 1;
  },
});
