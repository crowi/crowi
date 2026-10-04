import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { CREATION_MARKER_KIND, type PageAccessTransition } from 'src/models/access-components';
import { guarded, isObjectId, SnapshotIntegrityError } from 'src/models/authorization-model-support';
import {
  type AuthorizationOperationDocument,
  findExpiredPendingOperations,
  readAuthorizationOperationPrimary,
  readPrimaryServerTime,
  scanRecoveryRequiredOperations,
} from 'src/models/authorization-operation';
import { isLowercaseObjectIdHex, objectIdHex } from 'src/models/page-access-canonical';
import { countGrantsForHead, readCurrentPolicyGrants } from 'src/models/page-access-grant';
import { readCurrentPolicy, scanPolicyHeadsForInventory } from 'src/models/page-access-policy';
import { listHeldPageSearchWork } from 'src/models/page-search-work';
import { readPointerOperationGate } from 'src/models/pointer-operation-gate';
import { loadRawPageVersionEvidence, PageEvidenceMalformedError } from 'src/service/page-authorization-evaluator';
import { AUTHORIZATION_OPERATION_KINDS, readOperationProgress } from './authorization-operations';
import { markerFenceMatches, markerOwnedBy, readPageTransitionIntent } from './page-transition';
import { computeActionableManagers } from './policy-bindings';
import { loadStagedCreationSeed } from './revision-staging';

/**
 * The administrators' recovery listing: what is broken or stuck in the authorization state, named by
 * identifiers only, and which leaf owns repairing it. It only reads — it never resumes, reclaims, clears
 * or repairs anything — and it reports every row with `repairAvailable: false`, since no repair command
 * exists yet. Each category keeps its first 200 rows and counts the rest by walking everything in bounded
 * batches; a total is what the walk observed, not a transaction snapshot.
 */

export const RECOVERY_REPAIR_OWNER = 'feature-rbac-phase5-recovery-repair' as const;

const OUTPUT_LIMIT = 200;
const PAGE_BATCH = 200;
const OPERATION_BATCH = 100;
const HEAD_BATCH = 200;

type Responsible = { repairOwner: typeof RECOVERY_REPAIR_OWNER; repairAvailable: false };
const responsible: Responsible = { repairOwner: RECOVERY_REPAIR_OWNER, repairAvailable: false };

export type RecoveryCategory<T> = { items: (T & Responsible)[]; total: number; truncated: boolean };

export type OperationKindLabel = (typeof AUTHORIZATION_OPERATION_KINDS)[number] | 'unknown';

export type RecoveryReport = {
  categories: {
    'dangling-pointer': RecoveryCategory<{ pageId: string; policyId: string }>;
    'head-without-rows': RecoveryCategory<{ policyId: string; anchorPageId: string | null; headRevision: string }>;
    'manager-less': RecoveryCategory<{ policyId: string; anchorPageId: string | null; headRevision: string }>;
    'stale-marker': RecoveryCategory<{ pageId: string; operationId: string; code: string }>;
    'expired-operation': RecoveryCategory<{ operationId: string; kind: OperationKindLabel; code: string }>;
    'marker-value-diverged': RecoveryCategory<{ operationId: string; pageId: string }>;
    'recovery-required-operation': RecoveryCategory<{
      operationId: string;
      kind: OperationKindLabel;
      code: string;
      pageId?: string;
      policyId?: string;
      userId?: string;
      roleId?: string;
    }>;
    /** Accepted creations still at their internal path (C-5): resumed or cancelled by id, never published by the listing. */
    'pending-creation': RecoveryCategory<{ pageId: string; code: string }>;
    /** Search work whose owner reached the driver and could not show the write did not apply (I-3): resolved only in a maintenance stop. */
    'held-search-work': RecoveryCategory<{ pageId: string; ticket: number; code: string }>;
    /** The topology gate's holder, while one holds it (O-5). */
    'pointer-gate': RecoveryCategory<{ operationId: string; code: string }>;
  };
  healthIssues: RecoveryCategory<{ policyId: string; headRevision: string | null; code: string }>;
};

type Collector<T> = { add(item: T): void; done(): RecoveryCategory<T> };
type ItemOf<K extends keyof RecoveryReport['categories']> = Omit<RecoveryReport['categories'][K]['items'][number], keyof Responsible>;
type HealthItem = Omit<RecoveryReport['healthIssues']['items'][number], keyof Responsible>;

function collector<T>(): Collector<T> {
  const items: (T & Responsible)[] = [];
  let total = 0;
  return {
    add(item) {
      total += 1;
      if (items.length < OUTPUT_LIMIT) items.push({ ...item, ...responsible });
    },
    done: () => ({ items, total, truncated: total > items.length }),
  };
}

const CODE = /^[a-z0-9-]{1,64}$/;
const sanitizedCode = (value: unknown): string => (typeof value === 'string' && CODE.test(value) ? value : 'unspecified');

const kindLabel = (kind: unknown): OperationKindLabel =>
  (AUTHORIZATION_OPERATION_KINDS as readonly string[]).includes(String(kind)) ? (kind as OperationKindLabel) : 'unknown';

type PageRow = { _id: Types.ObjectId; effectiveAccessPolicyId?: Types.ObjectId | null };

/**
 * One batch of Pages for the listing, from the primary in `_id` order, with only the fields the listing
 * reads: the real Pages that point at a policy, or the Pages that carry an operation marker.
 */
export async function scanRecoveryPages(
  crowi: Crowi,
  input: { kind: 'pointer' | 'marker'; after: Types.ObjectId | null; limit?: number },
): Promise<{ items: readonly PageRow[]; next: Types.ObjectId | null }> {
  const limit = Math.min(input.limit ?? PAGE_BATCH, PAGE_BATCH);
  const filter: Record<string, unknown> =
    input.kind === 'pointer'
      ? { effectiveAccessPolicyId: { $ne: null }, redirectTo: null }
      : // A creation marker names its creation, which the pending-creation category lists; it is never a stale operation marker.
        { 'accessPolicyTransition.operationId': { $exists: true }, 'accessPolicyTransition.kind': { $ne: CREATION_MARKER_KIND } };
  if (input.after) filter._id = { $gt: input.after };
  const projection = input.kind === 'pointer' ? { _id: 1, effectiveAccessPolicyId: 1 } : { _id: 1 };
  const rows = (await guarded('page', () =>
    crowi
      .model('Page')
      .collection.find(filter, { projection, sort: { _id: 1 }, limit: limit + 1, readPreference: 'primary' })
      .toArray(),
  )) as unknown as PageRow[];
  const items = rows.slice(0, limit);
  return { items, next: rows.length > limit ? items[items.length - 1]._id : null };
}

async function collectPolicies(
  crowi: Crowi,
  report: { headWithoutRows: Collector<ItemOf<'head-without-rows'>>; managerLess: Collector<ItemOf<'manager-less'>>; health: Collector<HealthItem> },
): Promise<void> {
  let after: Types.ObjectId | undefined;
  do {
    const page = await scanPolicyHeadsForInventory(crowi, { after, limit: HEAD_BATCH });
    for (const head of page.items) {
      const policyId = objectIdHex(head._id);
      const anchorPageId = head.anchorPageId ? objectIdHex(head.anchorPageId) : null;
      // Every revision reported for a policy comes from this one captured head.
      if (head.headRevision !== null && (await countGrantsForHead(crowi, head)) === 0) {
        report.headWithoutRows.add({ policyId, anchorPageId, headRevision: head.headRevision });
      }
      let grants: Awaited<ReturnType<typeof readCurrentPolicyGrants>>;
      try {
        grants = await readCurrentPolicyGrants(crowi, head);
      } catch (err) {
        if (!(err instanceof SnapshotIntegrityError) || err.code === 'scope-mismatch') throw err;
        report.health.add({ policyId, headRevision: head.headRevision, code: err.code });
        continue;
      }
      if ((await computeActionableManagers(crowi, grants)).length === 0 && head.headRevision !== null) {
        report.managerLess.add({ policyId, anchorPageId, headRevision: head.headRevision });
      }
    }
    after = page.next ?? undefined;
  } while (after);
}

async function collectDanglingPointers(crowi: Crowi, dangling: Collector<ItemOf<'dangling-pointer'>>): Promise<void> {
  const exists = new Map<string, boolean>();
  let after: Types.ObjectId | null = null;
  do {
    const batch = await scanRecoveryPages(crowi, { kind: 'pointer', after });
    for (const row of batch.items) {
      const pointer = row.effectiveAccessPolicyId;
      if (!pointer) continue;
      const key = objectIdHex(pointer);
      if (!exists.has(key)) exists.set(key, (await readCurrentPolicy(crowi, pointer)) !== null);
      if (!exists.get(key)) dangling.add({ pageId: objectIdHex(row._id), policyId: key });
    }
    after = batch.next;
  } while (after);
}

type OperationCache = Map<string, AuthorizationOperationDocument | null>;

async function operationOf(crowi: Crowi, cache: OperationCache, id: Types.ObjectId): Promise<AuthorizationOperationDocument | null> {
  const key = objectIdHex(id);
  if (!cache.has(key)) cache.set(key, await readAuthorizationOperationPrimary(crowi, id));
  return cache.get(key) ?? null;
}

/** Why a Page's marker is stale, or `null` when a live operation still owns it and nothing is wrong. */
function staleMarkerCode(operation: AuthorizationOperationDocument | null, marker: PageAccessTransition, pageId: Types.ObjectId): string | null {
  if (!operation) return 'operation-missing';
  if (kindLabel(operation.kind) === 'unknown') return 'unknown-kind';
  if (operation.kind !== 'page-transition') return 'kind-mismatch';
  const intent = readPageTransitionIntent(operation);
  if (!intent || !markerFenceMatches(marker, { kind: intent.kind, targetDigest: intent.targetDigest, pageId })) return 'fence-mismatch';
  if (operation.state !== 'pending') return 'terminal-operation';
  if (readOperationProgress(operation).recovery === 'required') return 'recovery-required';
  return null;
}

async function collectStaleMarkers(crowi: Crowi, cache: OperationCache, stale: Collector<ItemOf<'stale-marker'>>): Promise<void> {
  let after: Types.ObjectId | null = null;
  do {
    const batch = await scanRecoveryPages(crowi, { kind: 'marker', after });
    for (const row of batch.items) {
      let marker: PageAccessTransition | null;
      try {
        marker = (await loadRawPageVersionEvidence(crowi, row._id))?.accessPolicyTransition ?? null;
      } catch (err) {
        if (!(err instanceof PageEvidenceMalformedError)) throw err;
        continue;
      }
      if (!marker) continue;
      const code = staleMarkerCode(await operationOf(crowi, cache, marker.operationId), marker, row._id);
      if (code) stale.add({ pageId: objectIdHex(row._id), operationId: objectIdHex(marker.operationId), code });
    }
    after = batch.next;
  } while (after);
}

async function collectExpiredOperations(crowi: Crowi, expired: Collector<ItemOf<'expired-operation'>>): Promise<void> {
  const now = await readPrimaryServerTime(crowi);
  let after: { until: Date; id: Types.ObjectId } | null = null;
  do {
    const page = await findExpiredPendingOperations(crowi, { after, limit: OPERATION_BATCH, now });
    for (const operation of page.items) expired.add({ operationId: objectIdHex(operation._id), kind: kindLabel(operation.kind), code: 'lease-expired' });
    after = page.next;
  } while (after);
}

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

/** The identifiers a recovery-required operation of a known kind names, from its own fixed intent and progress; nothing else of the intent. */
function operationTargets(operation: AuthorizationOperationDocument): { pageId?: string; policyId?: string; userId?: string; roleId?: string } {
  const out: { pageId?: string; policyId?: string; userId?: string; roleId?: string } = {};
  const kind = kindLabel(operation.kind);
  if (kind === 'unknown') return out;
  const progress = readOperationProgress(operation);
  if (isLowercaseObjectIdHex(progress.recoveryPageId)) out.pageId = progress.recoveryPageId;
  const intent = record(operation.intent);
  const policy = record(intent?.policy);
  const membership = record(intent?.membership);
  const roleWrite = record(intent?.roleWrite);
  if (kind === 'policy-edit' && isLowercaseObjectIdHex(policy?.policyId)) out.policyId = policy.policyId;
  if (kind === 'membership-change') {
    if (isLowercaseObjectIdHex(membership?.userId)) out.userId = membership.userId;
    if (isLowercaseObjectIdHex(membership?.roleId)) out.roleId = membership.roleId;
  }
  if (kind === 'role-write' && isLowercaseObjectIdHex(roleWrite?.roleId)) out.roleId = roleWrite.roleId;
  if (kind === 'role-delete' && isLowercaseObjectIdHex(intent?.roleId)) out.roleId = intent.roleId;
  return out;
}

async function collectRecoveryRequired(
  crowi: Crowi,
  required: Collector<ItemOf<'recovery-required-operation'>>,
  diverged: Collector<ItemOf<'marker-value-diverged'>>,
): Promise<void> {
  let after: Types.ObjectId | undefined;
  do {
    const page = await scanRecoveryRequiredOperations(crowi, { after, limit: OPERATION_BATCH });
    for (const operation of page.items) {
      const progress = readOperationProgress(operation);
      const code = sanitizedCode(progress.recoveryCode);
      required.add({ operationId: objectIdHex(operation._id), kind: kindLabel(operation.kind), code, ...operationTargets(operation) });
      if (code === 'marker-value-diverged' && operation.kind === 'page-transition' && isLowercaseObjectIdHex(progress.recoveryPageId)) {
        const pageId = new Types.ObjectId(progress.recoveryPageId);
        const intent = readPageTransitionIntent(operation);
        let marker: PageAccessTransition | null = null;
        try {
          marker = (await loadRawPageVersionEvidence(crowi, pageId))?.accessPolicyTransition ?? null;
        } catch (err) {
          if (!(err instanceof PageEvidenceMalformedError)) throw err;
        }
        // Listed only while the Page still carries exactly this operation's marker: a flag whose Page moved on is not re-reported here.
        if (intent && markerOwnedBy(marker, operation._id) && markerFenceMatches(marker, { kind: intent.kind, targetDigest: intent.targetDigest, pageId })) {
          diverged.add({ operationId: objectIdHex(operation._id), pageId: progress.recoveryPageId });
        }
      }
    }
    after = page.next ?? undefined;
  } while (after);
}

/** A prepared creation whose staged seed is gone can never publish; it is reported apart so the operator cancels it. */
async function pendingCreationCode(
  crowi: Crowi,
  pageId: Types.ObjectId,
  receipt: { lastFencedBy?: unknown; seedRevisionId?: unknown; seedStageId?: unknown },
): Promise<string> {
  if (!isObjectId(receipt.seedRevisionId) || !isObjectId(receipt.seedStageId)) return 'creation-seed-missing';
  const seed = await loadStagedCreationSeed(crowi, { revisionId: receipt.seedRevisionId, pageId, stageId: receipt.seedStageId });
  if (seed.kind === 'missing' || seed.kind === 'other') return 'creation-seed-missing';
  return receipt.lastFencedBy ? 'creation-fenced' : 'creation-prepared';
}

async function collectPendingCreations(crowi: Crowi, pending: Collector<ItemOf<'pending-creation'>>): Promise<void> {
  let after: Types.ObjectId | null = null;
  do {
    const filter: Record<string, unknown> = { 'creationReceipt.state': 'prepared' };
    if (after) filter._id = { $gt: after };
    const rows = (await guarded('page', () =>
      crowi
        .model('Page')
        .collection.find(filter, {
          projection: { _id: 1, 'creationReceipt.lastFencedBy': 1, 'creationReceipt.seedRevisionId': 1, 'creationReceipt.seedStageId': 1 },
          sort: { 'creationReceipt.state': 1, _id: 1 },
          limit: PAGE_BATCH + 1,
          readPreference: 'primary',
        })
        .toArray(),
    )) as unknown as { _id: Types.ObjectId; creationReceipt?: { lastFencedBy?: unknown; seedRevisionId?: unknown; seedStageId?: unknown } }[];
    const items = rows.slice(0, PAGE_BATCH);
    for (const row of items) pending.add({ pageId: objectIdHex(row._id), code: await pendingCreationCode(crowi, row._id, row.creationReceipt ?? {}) });
    after = rows.length > PAGE_BATCH ? items[items.length - 1]._id : null;
  } while (after);
}

async function collectHeldSearchWork(crowi: Crowi, held: Collector<ItemOf<'held-search-work'>>): Promise<void> {
  let after: Types.ObjectId | null = null;
  for (;;) {
    const rows = await listHeldPageSearchWork(crowi, { after, limit: OPERATION_BATCH });
    for (const row of rows) held.add({ pageId: objectIdHex(row.pageId), ticket: row.ownerTicket ?? row.requested, code: sanitizedCode(row.blockedCode) });
    if (rows.length < OPERATION_BATCH) return;
    after = rows[rows.length - 1]._id;
  }
}

async function collectGateHolder(crowi: Crowi, gate: Collector<ItemOf<'pointer-gate'>>): Promise<void> {
  const state = await readPointerOperationGate(crowi);
  if (!state.operationId) return;
  const holder = await readAuthorizationOperationPrimary(crowi, state.operationId);
  const code = !holder ? 'gate-holder-missing' : holder.state !== 'pending' ? 'gate-holder-terminal' : 'gate-held';
  gate.add({ operationId: objectIdHex(state.operationId), code });
}

/**
 * Build the whole listing. A policy whose scope pair is not canonical cannot be captured and fails the
 * listing as a whole: no partial categories and no totals are returned for a walk that could not finish.
 */
export async function buildRecoveryReport(crowi: Crowi): Promise<RecoveryReport> {
  const dangling = collector<ItemOf<'dangling-pointer'>>();
  const headWithoutRows = collector<ItemOf<'head-without-rows'>>();
  const managerLess = collector<ItemOf<'manager-less'>>();
  const stale = collector<ItemOf<'stale-marker'>>();
  const expired = collector<ItemOf<'expired-operation'>>();
  const diverged = collector<ItemOf<'marker-value-diverged'>>();
  const required = collector<ItemOf<'recovery-required-operation'>>();
  const health = collector<HealthItem>();
  const pendingCreations = collector<ItemOf<'pending-creation'>>();
  const heldSearchWork = collector<ItemOf<'held-search-work'>>();
  const gate = collector<ItemOf<'pointer-gate'>>();
  const cache: OperationCache = new Map();

  await collectPolicies(crowi, { headWithoutRows, managerLess, health });
  await collectDanglingPointers(crowi, dangling);
  await collectStaleMarkers(crowi, cache, stale);
  await collectExpiredOperations(crowi, expired);
  await collectRecoveryRequired(crowi, required, diverged);
  await collectPendingCreations(crowi, pendingCreations);
  await collectHeldSearchWork(crowi, heldSearchWork);
  await collectGateHolder(crowi, gate);

  return {
    categories: {
      'dangling-pointer': dangling.done(),
      'head-without-rows': headWithoutRows.done(),
      'manager-less': managerLess.done(),
      'stale-marker': stale.done(),
      'expired-operation': expired.done(),
      'marker-value-diverged': diverged.done(),
      'recovery-required-operation': required.done(),
      'pending-creation': pendingCreations.done(),
      'held-search-work': heldSearchWork.done(),
      'pointer-gate': gate.done(),
    },
    healthIssues: health.done(),
  };
}
