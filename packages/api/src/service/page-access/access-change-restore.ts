import type { AccessChangeCommand } from '@crowi/api-contract';
import mongoose, { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { AuthorizationReadBudgetExceededError, guarded, isRecord, readBudgetMaxTimeMs, SnapshotIntegrityError } from 'src/models/authorization-model-support';
import { readAuthorizationOperationPrimary } from 'src/models/authorization-operation';
import { FOLLOWS_DEFAULT_KEY, isLowercaseObjectIdHex, type LowercaseObjectIdHex } from 'src/models/page-access-canonical';
import { readVerifiedSnapshotGrants } from 'src/models/page-access-grant';
import { readPolicyByScope } from 'src/models/page-access-policy';
import { readSnapshotManifest } from 'src/models/page-access-snapshot-manifest';
import { type DecisionPageEvidence, normalizeDecisionPageEvidence } from 'src/models/page-read-evidence';
import { STATUS_DELETED } from 'src/models/page-visibility';
import type { AuthorizationPageSnapshot } from '../page-authorization';
import { loadRawPageVersionEvidence, PageEvidenceMalformedError } from '../page-authorization-evaluator';
import { authorizePagesRead } from '../page-authorization-read';
import type { CaptureBudget } from './access-change-capture';
import { type RestoreSourceCheck, registerRestoreSourceCheck } from './access-change-execution';
import { isWithinSegment, readOwnAnchorPolicy, resolveNearestAnchor } from './anchor-resolver';
import { RESTORE_RECEIPT_MAX_PAGES, type RestoreReceipt, readPlanContext } from './authorization-operations';

/**
 * Restoring a page-policy change a plan completed. The only source of truth for what the change re-pointed is the
 * receipt the execution stored with the operation; nothing here rebuilds that set from current pointers or paths, and
 * nothing here scans a region.
 *
 * This module must not import a domain command module, the plans service or the approval service: the check it
 * registers is called from the operation registration, which the approval service reaches.
 */

export interface RestoreSource {
  operationId: string;
  receipt: RestoreReceipt;
}

export type RestoreConflictReason = 'anchor-changed' | 'head-changed' | 'source-changed' | 'pages-repointed' | 'pages-trashed' | 'pages-moved' | 'pages-hidden';
export type RestoreConflictBlocker = { reason: RestoreConflictReason; count?: number };
export type RestoreUnavailableReason = 'receipt-unavailable' | 'receipt-unusable' | 'retained-policy-reused' | 'snapshot-missing';

export type RestoreComparison =
  | { kind: 'ok' }
  | { kind: 'conflict'; blockers: RestoreConflictBlocker[] }
  | { kind: 'incomplete'; limit: 'pages' | 'deadline' | 'unstable' };

export type RestoreDerivation =
  | { kind: 'command'; command: AccessChangeCommand }
  | { kind: 'snapshot-missing' }
  | { kind: 'incomplete'; limit: 'pages' | 'evidenceBytes' | 'deadline' };

const PUT_COMMAND = 'pages.access.policy.put';
const DELETE_COMMAND = 'pages.access.policy.delete';

const isHexOrNull = (value: unknown): value is string | null => value === null || isLowercaseObjectIdHex(value);

function parseReceipt(value: unknown): RestoreReceipt | null {
  if (!isRecord(value) || value.version !== 1) return null;
  if (value.kind !== 'replace' && value.kind !== 'install' && value.kind !== 'inherit') return null;
  if (!isLowercaseObjectIdHex(value.planId) || !isLowercaseObjectIdHex(value.anchorPageId) || !isLowercaseObjectIdHex(value.policyId)) return null;
  if (!isHexOrNull(value.headRevisionBefore) || !isHexOrNull(value.headRevisionAfter)) return null;
  const source = value.inheritedSource;
  let inheritedSource: RestoreReceipt['inheritedSource'] = null;
  if (source !== null) {
    if (!(isRecord(source) && isLowercaseObjectIdHex(source.policyId) && isLowercaseObjectIdHex(source.headRevision))) return null;
    inheritedSource = { policyId: source.policyId, headRevision: source.headRevision };
  }
  if (value.repointedStatus !== 'complete' && value.repointedStatus !== 'unavailable') return null;
  if (value.unavailableReason !== null && value.unavailableReason !== 'bound-exceeded' && value.unavailableReason !== 'repair-completed') return null;
  if (!Array.isArray(value.pages) || value.pages.length > RESTORE_RECEIPT_MAX_PAGES) return null;
  const pages: RestoreReceipt['pages'] = [];
  for (const page of value.pages) {
    if (!isRecord(page) || !isLowercaseObjectIdHex(page.pageId) || !isHexOrNull(page.before)) return null;
    pages.push({ pageId: page.pageId, before: page.before });
  }
  return {
    version: 1,
    kind: value.kind,
    planId: value.planId,
    anchorPageId: value.anchorPageId,
    policyId: value.policyId,
    headRevisionBefore: value.headRevisionBefore,
    headRevisionAfter: value.headRevisionAfter,
    inheritedSource,
    repointedStatus: value.repointedStatus,
    unavailableReason: value.unavailableReason,
    pages,
  };
}

/** The operation as a restore source, or null when it is not one (unknown, raw, unfinished, failed, or without a readable receipt). */
export async function readRestoreSource(crowi: Crowi, operationId: string): Promise<RestoreSource | null> {
  if (!isLowercaseObjectIdHex(operationId)) return null;
  const operation = await readAuthorizationOperationPrimary(crowi, new Types.ObjectId(operationId));
  if (!operation || operation.state !== 'succeeded') return null;
  if (operation.command !== PUT_COMMAND && operation.command !== DELETE_COMMAND) return null;
  if (!readPlanContext(operation.intent)) return null;
  if (!isRecord(operation.result)) return null;
  const receipt = parseReceipt(operation.result.restoreReceipt);
  return receipt ? { operationId, receipt } : null;
}

/** Why the receipt can never be restored, in the order they are reported; null when it can. */
export function restoreUnavailableReason(receipt: RestoreReceipt): Exclude<RestoreUnavailableReason, 'snapshot-missing'> | null {
  if (receipt.repointedStatus === 'unavailable') return 'receipt-unavailable';
  if (receipt.kind === 'install' && receipt.headRevisionBefore !== null) return 'retained-policy-reused';
  if (receipt.kind !== 'install' && receipt.headRevisionBefore === null) return 'receipt-unusable';
  if (receipt.kind !== 'inherit' && receipt.headRevisionAfter === null) return 'receipt-unusable';
  if (receipt.kind !== 'replace') {
    if (receipt.inheritedSource === null) return 'receipt-unusable';
    const expectedBefore = receipt.kind === 'install' ? receipt.inheritedSource.policyId : receipt.policyId;
    if (receipt.pages.some((page) => page.before !== expectedBefore)) return 'receipt-unusable';
  }
  return null;
}

const budgetStop = (budget: CaptureBudget): boolean => budget.signal?.aborted === true || Date.now() >= budget.deadline;

const PAGE_PROJECTION = {
  _id: 1,
  path: 1,
  redirectTo: 1,
  status: 1,
  effectiveAccessPolicyId: 1,
  accessGeneration: 1,
  accessPolicyTransition: 1,
  creator: 1,
  grant: 1,
  grantedUsers: 1,
} as const;

type PageReason = 'pages-trashed' | 'pages-repointed' | 'pages-moved';

const snapshotOf = (evidence: DecisionPageEvidence): AuthorizationPageSnapshot => ({
  _id: evidence.pageId,
  redirectTo: evidence.redirectTo,
  effectiveAccessPolicyId: evidence.effectiveAccessPolicyId,
  accessGeneration: evidence.accessGeneration,
  accessPolicyTransition: evidence.accessPolicyTransition,
  status: evidence.status,
  creator: evidence.creator,
  grant: evidence.grant,
  grantedUsers: evidence.grantedUsers,
});

/** Compare every re-pointed page of the receipt with its current row; counts only what `viewer` may read. */
async function comparePages(
  crowi: Crowi,
  receipt: RestoreReceipt,
  anchorPath: string,
  budget: CaptureBudget,
  viewer?: { actorId: Types.ObjectId },
): Promise<RestoreComparison> {
  const expectedPointer = receipt.kind === 'install' ? receipt.policyId : (receipt.inheritedSource as { policyId: string }).policyId;
  const counts = new Map<PageReason, number>();
  let hidden = false;
  let conflicts = 0;

  for (let start = 0; start < receipt.pages.length; start += budget.batchSize) {
    if (budgetStop(budget)) return { kind: 'incomplete', limit: 'deadline' };
    const ids = receipt.pages.slice(start, start + budget.batchSize).map((page) => new Types.ObjectId(page.pageId));
    let rows: Record<string, unknown>[];
    try {
      rows = (await guarded(
        'page',
        async () => {
          const maxTimeMS = readBudgetMaxTimeMs(budget);
          return crowi
            .model('Page')
            .collection.find({ _id: { $in: ids } }, { projection: PAGE_PROJECTION, readPreference: 'primary', maxTimeMS })
            .toArray();
        },
        budget,
      )) as unknown as Record<string, unknown>[];
    } catch (err) {
      if (err instanceof AuthorizationReadBudgetExceededError) return { kind: 'incomplete', limit: 'deadline' };
      throw err;
    }
    budget.remainingRows -= rows.length;
    if (budget.remainingRows < 0) return { kind: 'incomplete', limit: 'pages' };

    const conflicting: Array<{ reason: PageReason; evidence: DecisionPageEvidence }> = [];
    for (const row of rows) {
      const evidence = normalizeDecisionPageEvidence(row);
      if (!evidence || typeof row.path !== 'string') return { kind: 'incomplete', limit: 'unstable' };
      let reason: PageReason | null = null;
      if (evidence.status === STATUS_DELETED) reason = 'pages-trashed';
      else if (evidence.effectiveAccessPolicyId?.toHexString() !== expectedPointer) reason = 'pages-repointed';
      else if (evidence.redirectTo !== null || !isWithinSegment(row.path, anchorPath)) reason = 'pages-moved';
      if (reason) conflicting.push({ reason, evidence });
    }
    conflicts += conflicting.length;
    if (conflicting.length === 0) continue;
    if (!viewer) {
      for (const { reason } of conflicting) counts.set(reason, (counts.get(reason) ?? 0) + 1);
      continue;
    }
    const decisions = await authorizePagesRead(
      crowi,
      conflicting.map((entry) => snapshotOf(entry.evidence)),
      viewer.actorId,
      'read',
      { lifecycle: 'any' },
    );
    for (const { reason, evidence } of conflicting) {
      if (decisions.get(evidence.pageId.toHexString()) === 'allow') counts.set(reason, (counts.get(reason) ?? 0) + 1);
      else hidden = true;
    }
  }

  if (conflicts === 0) return { kind: 'ok' };
  const blockers: RestoreConflictBlocker[] = [];
  for (const reason of ['pages-repointed', 'pages-trashed', 'pages-moved'] as const) {
    const count = counts.get(reason);
    if (count !== undefined) blockers.push(viewer ? { reason, count } : { reason });
  }
  if (hidden) blockers.push({ reason: 'pages-hidden' });
  return { kind: 'conflict', blockers };
}

/**
 * The state of the anchor now, then (install / inherit) the pages the change re-pointed, against the receipt. The
 * first state mismatch in the order anchor-changed, head-changed, source-changed is the only one reported.
 */
export async function compareRestoreReceipt(
  crowi: Crowi,
  receipt: RestoreReceipt,
  budget: CaptureBudget,
  viewer?: { actorId: Types.ObjectId },
): Promise<RestoreComparison> {
  const conflict = (reason: RestoreConflictReason): RestoreComparison => ({ kind: 'conflict', blockers: [{ reason }] });
  const anchorId = new Types.ObjectId(receipt.anchorPageId);
  let anchor: Awaited<ReturnType<typeof loadRawPageVersionEvidence>>;
  try {
    anchor = await loadRawPageVersionEvidence(crowi, anchorId);
  } catch (err) {
    if (!(err instanceof PageEvidenceMalformedError)) throw err;
    anchor = null;
  }
  if (!anchor || anchor.redirectTo !== null || anchor.status === STATUS_DELETED || !anchor.effectiveAccessPolicyId) return conflict('anchor-changed');

  let sourcePolicyId: string | null = null;
  if (receipt.kind !== 'replace') {
    const resolved = await resolveNearestAnchor(crowi, anchor.path, { ignoreAnchorPageIds: [receipt.anchorPageId] });
    if (resolved.kind !== 'ok') return conflict('anchor-changed');
    sourcePolicyId = resolved.anchor.policy._id.toHexString();
  }

  const own = await readOwnAnchorPolicy(crowi, { _id: anchor.pageId, effectiveAccessPolicyId: anchor.effectiveAccessPolicyId });
  if (receipt.kind === 'inherit') {
    if (own) return conflict('anchor-changed');
    const retained = await readPolicyByScope(crowi, { kind: 'page', anchorPageId: anchorId });
    if (!retained || retained._id.toHexString() !== receipt.policyId || retained.headRevision !== receipt.headRevisionBefore) return conflict('head-changed');
  } else {
    if (!own || own._id.toHexString() !== receipt.policyId) return conflict('anchor-changed');
    if (own.headRevision !== receipt.headRevisionAfter) return conflict('head-changed');
  }
  if (receipt.kind !== 'replace' && sourcePolicyId !== receipt.inheritedSource?.policyId) return conflict('source-changed');

  if (receipt.kind === 'replace') return { kind: 'ok' };
  return comparePages(crowi, receipt, anchor.path, budget, viewer);
}

const sizeOf = (value: unknown): number => mongoose.mongo.BSON.calculateObjectSize({ v: value } as never);

/** The command that undoes the change, from the snapshot the change replaced. */
export async function deriveRestoreCommand(crowi: Crowi, source: RestoreSource, budget: CaptureBudget): Promise<RestoreDerivation> {
  const { receipt } = source;
  if (receipt.kind === 'install') return { kind: 'command', command: { kind: 'page-policy.inherit', pageId: receipt.anchorPageId } };
  if (receipt.headRevisionBefore === null) return { kind: 'snapshot-missing' };
  if (budgetStop(budget)) return { kind: 'incomplete', limit: 'deadline' };
  let grants: Awaited<ReturnType<typeof readVerifiedSnapshotGrants>>;
  try {
    grants = await readVerifiedSnapshotGrants(
      crowi,
      { policyId: new Types.ObjectId(receipt.policyId), policyRevision: receipt.headRevisionBefore as LowercaseObjectIdHex },
      budget,
    );
  } catch (err) {
    if (err instanceof SnapshotIntegrityError) return { kind: 'snapshot-missing' };
    if (err instanceof AuthorizationReadBudgetExceededError) return { kind: 'incomplete', limit: 'deadline' };
    throw err;
  }
  budget.remainingRows -= grants.length;
  if (budget.remainingRows < 0) return { kind: 'incomplete', limit: 'pages' };
  budget.remainingBytes -= sizeOf(grants);
  if (budget.remainingBytes < 0) return { kind: 'incomplete', limit: 'evidenceBytes' };
  const manifest = await readSnapshotManifest(
    crowi,
    { policyId: new Types.ObjectId(receipt.policyId), policyRevision: receipt.headRevisionBefore as LowercaseObjectIdHex },
    budget,
  );
  if (manifest?.principalSummary.includes(FOLLOWS_DEFAULT_KEY)) {
    return { kind: 'command', command: { kind: 'page-policy.inherit', pageId: receipt.anchorPageId } };
  }
  return {
    kind: 'command',
    command: {
      kind: 'page-policy.replace',
      pageId: receipt.anchorPageId,
      bindings: grants.map((grant) => ({ principalType: grant.principalType, principalId: grant.principalId, level: grant.level })),
    },
  };
}

/** The one check review, post-acceptance validation and the pointer gate run for a plan that restores an operation. */
export const restoreSourceCheck: RestoreSourceCheck = async (crowi, restoreOfOperationId, budget) => {
  const source = await readRestoreSource(crowi, restoreOfOperationId);
  if (!source) return { kind: 'conflict' };
  const compared = await compareRestoreReceipt(crowi, source.receipt, budget);
  return { kind: compared.kind };
};

export function registerPolicyRestoreSourceCheck(): void {
  registerRestoreSourceCheck(restoreSourceCheck);
}
