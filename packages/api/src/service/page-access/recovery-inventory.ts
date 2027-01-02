import type { RecoveryRepairCode, RecoveryRepairCommand } from '@crowi/api-contract';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { CREATION_MARKER_KIND, type PageAccessTransition } from 'src/models/access-components';
import { guarded, isObjectId, SnapshotIntegrityError } from 'src/models/authorization-model-support';
import {
  type AuthorizationOperationDocument,
  findExpiredPendingOperations,
  readAuthorizationOperationPrimary,
  readPrimaryServerTime,
  readRepairCorrelation,
  scanRecoveryRequiredOperations,
} from 'src/models/authorization-operation';
import { isLowercaseObjectIdHex, objectIdHex } from 'src/models/page-access-canonical';
import { countGrantsForHead, readCurrentPolicyGrants } from 'src/models/page-access-grant';
import { readCurrentPolicy, scanPolicyHeadsForInventory } from 'src/models/page-access-policy';
import { listHeldPageSearchWork } from 'src/models/page-search-work';
import { STATUS_DELETED } from 'src/models/page-visibility';
import { readPointerOperationGate } from 'src/models/pointer-operation-gate';
import { isImportOperation } from 'src/service/import/authority';
import { loadRawPageVersionEvidence, PageEvidenceMalformedError, readRequestAuthority } from 'src/service/page-authorization-evaluator';
import { SEARCH_WORK_UNFINISHED } from 'src/service/page-search-work';
import { AUTHORIZATION_OPERATION_KINDS, readOperationProgress } from './authorization-operations';
import { registerBatchMoveExtension } from './batch-move-operations';
import { composeStored, followsDefaultOwnerOf, isFollowsDefaultHead } from './default-overlay';
import { readUnpublishedImportPageIds } from './hierarchy-creation';
import { markerFenceMatches, markerOwnedBy, readPageTransitionIntent } from './page-transition';
import { releasesInPlace } from './pointer-operation';
import { computeActionableManagers } from './policy-bindings';
import {
  isCreationMarker,
  isRestrictedPageWithoutPolicy,
  judgeRecoveryPageRow,
  RECOVERY_METADATA_PROJECTION,
  readRecoveryPageMetadata,
} from './recovery-repair-page';
import { loadStagedCreationSeed } from './revision-staging';

/**
 * The administrators' recovery listing: what is broken or stuck in the authorization state, named by
 * identifiers only, which leaf owns repairing it, and what can be done about each row. It only reads — it never
 * resumes, reclaims, clears or repairs anything. An action is a guide, not a permission: every domain repair runs from
 * the stopped-maintenance CLI, which checks everything again on the primary. Each category keeps its first 200 rows
 * and counts the rest by walking everything in bounded batches; a total is what the walk observed, not a transaction
 * snapshot.
 */

export const RECOVERY_REPAIR_OWNER = 'feature-rbac-phase5-recovery-repair' as const;

const OUTPUT_LIMIT = 200;
const PAGE_BATCH = 200;
const OPERATION_BATCH = 100;
const HEAD_BATCH = 200;

export type RecoveryActionKind =
  | RecoveryRepairCommand['kind']
  | 'retry-obligations'
  | 'resume-repair'
  | 'creation-resume'
  | 'creation-cancel'
  | 'search-work-repair';

export type RecoveryAction = {
  kind: RecoveryActionKind;
  mode: 'online' | 'maintenance';
  available: boolean;
  repairOperationId?: string;
  code?: RecoveryRepairCode;
};

type Responsible = { repairOwner: typeof RECOVERY_REPAIR_OWNER; repairAvailable: boolean; repairActions: RecoveryAction[] };

export type RecoveryCategory<T> = { items: (T & Responsible)[]; total: number; truncated: boolean };

export type OperationKindLabel = (typeof AUTHORIZATION_OPERATION_KINDS)[number] | 'unknown';

export type RecoveryReport = {
  categories: {
    /** A pointer that names no policy, or (`policyId` null) a Page that has no pointer under model authority. */
    'dangling-pointer': RecoveryCategory<{ pageId: string; policyId: string | null }>;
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
    /** A marked Page whose stored evidence cannot be read: its id, the marker's operation id when that is readable, and the restore it needs. */
    'malformed-marker-evidence': RecoveryCategory<{ pageId: string; operationId?: string; code: 'RESTORE_METADATA_REQUIRED' }>;
  };
  healthIssues: RecoveryCategory<{ policyId: string; headRevision: string | null; code: string }>;
};

type Collector<T> = { add(item: T, actions: RecoveryAction[]): void; done(): RecoveryCategory<T> };
type ItemOf<K extends keyof RecoveryReport['categories']> = Omit<RecoveryReport['categories'][K]['items'][number], keyof Responsible>;
type HealthItem = Omit<RecoveryReport['healthIssues']['items'][number], keyof Responsible>;

/** Rows a resuming import already verified as its own: not counted, before the display cut. */
export type RecoveryExclusion = (category: 'pending-creation' | 'expired-operation', id: string) => boolean;

function collector<T>(excluded?: (item: T) => boolean): Collector<T> {
  const items: (T & Responsible)[] = [];
  let total = 0;
  return {
    add(item, actions) {
      if (excluded?.(item)) return;
      total += 1;
      if (items.length < OUTPUT_LIMIT)
        items.push({ ...item, repairOwner: RECOVERY_REPAIR_OWNER, repairAvailable: actions.some((action) => action.available), repairActions: actions });
    },
    done: () => ({ items, total, truncated: total > items.length }),
  };
}

const maintenance = (kind: RecoveryActionKind, available = true, code?: RecoveryRepairCode): RecoveryAction => ({
  kind,
  mode: 'maintenance',
  available,
  ...(code ? { code } : {}),
});
const online = (kind: RecoveryActionKind, available = true, extra: Partial<RecoveryAction> = {}): RecoveryAction => ({
  kind,
  mode: 'online',
  available,
  ...extra,
});

const CODE = /^[a-z0-9-]{1,64}$/;
const sanitizedCode = (value: unknown): string => (typeof value === 'string' && CODE.test(value) ? value : 'unspecified');

/** An import's operation says so in its code, which is how the listing shows the import's own instruction. */
const operationCode = (operation: AuthorizationOperationDocument, code: string): string => (isImportOperation(operation) ? `import-${code}` : code);

const kindLabel = (kind: unknown): OperationKindLabel =>
  (AUTHORIZATION_OPERATION_KINDS as readonly string[]).includes(String(kind)) ? (kind as OperationKindLabel) : 'unknown';

/**
 * What a stored recovery repair still allows: its own domain resume in the maintenance run, and — once its outcome is
 * stored — the online obligation retry. A repair is never wrapped by another repair.
 */
function repairOperationActions(repair: AuthorizationOperationDocument): RecoveryAction[] {
  const repairOperationId = objectIdHex(repair._id);
  const settled = isRecordValue(readOperationProgress(repair).repairSettlement);
  return [
    { ...maintenance('resume-repair', repair.state === 'pending'), repairOperationId },
    { ...online('retry-obligations', repair.state === 'pending' && settled), repairOperationId },
  ];
}

const isRecordValue = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The actions of a pending operation of a known kind, an unknown one, or one a repair adopted part of. */
async function operationActions(crowi: Crowi, operation: AuthorizationOperationDocument): Promise<RecoveryAction[]> {
  // An import's operation is resumed by the import's own maintenance procedure, never from this listing.
  if (isImportOperation(operation)) return [];
  if (operation.kind === 'recovery-repair') return repairOperationActions(operation);
  const progress = readOperationProgress(operation);
  const correlation = readRepairCorrelation(operation);
  const holder = correlation ? [{ ...maintenance('resume-repair'), repairOperationId: objectIdHex(correlation.repairOperationId) }] : [];
  registerBatchMoveExtension();
  // A stopped batch is closed with its markers in place: the close releases them itself.
  const markersLeft = !releasesInPlace(operation) && (await hasMarkersOf(crowi, operation._id));
  const close = maintenance('close-unproven-operation', !markersLeft, markersLeft ? 'REPAIR_CHILD_PENDING' : undefined);
  if (progress.repairRegionAdoptedAway === true) return [...holder, close];
  if (kindLabel(operation.kind) === 'unknown') return [close];
  return [...holder, maintenance('resume-operation'), close];
}

async function hasMarkersOf(crowi: Crowi, operationId: Types.ObjectId): Promise<boolean> {
  const row = await guarded('page', () =>
    crowi.model('Page').collection.findOne({ 'accessPolicyTransition.operationId': operationId }, { projection: { _id: 1 }, readPreference: 'primary' }),
  );
  return row !== null;
}

type PageRow = Record<string, unknown> & { _id: Types.ObjectId; effectiveAccessPolicyId?: Types.ObjectId | null };

/**
 * One batch of Pages for the listing, from the primary in `_id` order, with only the fields the listing
 * reads: the real Pages (under legacy authority, those that point at a policy; a missing pointer is the legacy state),
 * or the Pages that carry an operation marker.
 */
export async function scanRecoveryPages(
  crowi: Crowi,
  input: { kind: 'pointer' | 'marker'; after: Types.ObjectId | null; limit?: number },
): Promise<{ items: readonly PageRow[]; next: Types.ObjectId | null }> {
  const limit = Math.min(input.limit ?? PAGE_BATCH, PAGE_BATCH);
  const pointerFilter = readRequestAuthority(crowi).mode === 'model' ? { redirectTo: null } : { effectiveAccessPolicyId: { $ne: null }, redirectTo: null };
  const filter: Record<string, unknown> =
    input.kind === 'pointer'
      ? pointerFilter
      : // Any stored marker, readable or not. A creation marker names its creation, which the pending-creation category lists.
        { accessPolicyTransition: { $ne: null }, 'accessPolicyTransition.kind': { $ne: CREATION_MARKER_KIND } };
  if (input.after) filter._id = { $gt: input.after };
  const projection = input.kind === 'pointer' ? RECOVERY_METADATA_PROJECTION : { _id: 1 };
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
    // The own policy of a Page an import has not published is listed with that Page, as a pending creation.
    const hidden = await readUnpublishedImportPageIds(
      crowi,
      page.items.flatMap((head) => (head.anchorPageId ? [head.anchorPageId] : [])),
    );
    for (const head of page.items) {
      if (head.anchorPageId && hidden.has(objectIdHex(head.anchorPageId))) continue;
      const policyId = objectIdHex(head._id);
      const anchorPageId = head.anchorPageId ? objectIdHex(head.anchorPageId) : null;
      // Every revision reported for a policy comes from this one captured head.
      const zeroRows = head.headRevision !== null && (await countGrantsForHead(crowi, head)) === 0;
      // A "follows the default" head that does not name one owner cannot be rebuilt, with or without rows.
      const ownerless = isFollowsDefaultHead(head) && followsDefaultOwnerOf(head) === null;
      if (zeroRows && head.headRevision !== null) {
        report.headWithoutRows.add({ policyId, anchorPageId, headRevision: head.headRevision }, [
          maintenance('add-manager', !ownerless, ownerless ? 'SNAPSHOT_REPAIR_REQUIRED' : undefined),
        ]);
      }
      let grants: Awaited<ReturnType<typeof readCurrentPolicyGrants>>;
      try {
        grants = await readCurrentPolicyGrants(crowi, head);
      } catch (err) {
        if (!(err instanceof SnapshotIntegrityError) || err.code === 'scope-mismatch') throw err;
        // A head without a revision, or a revision without rows, is rebuilt by adding a manager, and so is a "follows the
        // default" head that names its owner, which needs nothing from its snapshot. Another broken snapshot is not.
        const rebuildable = !ownerless && (head.headRevision === null || zeroRows || followsDefaultOwnerOf(head) !== null);
        report.health.add({ policyId, headRevision: head.headRevision, code: err.code }, [
          maintenance('add-manager', rebuildable, rebuildable ? undefined : 'SNAPSHOT_REPAIR_REQUIRED'),
        ]);
        continue;
      }
      let deciding: typeof grants;
      try {
        deciding = await composeStored(crowi, head, grants);
      } catch (err) {
        if (!(err instanceof SnapshotIntegrityError) || err.code === 'scope-mismatch') throw err;
        // A marked head without one owner is its own problem. A broken default is the root's: it is listed on the root's
        // row, not once per user page.
        if (ownerless) {
          report.health.add({ policyId, headRevision: head.headRevision, code: err.code }, [maintenance('add-manager', false, 'SNAPSHOT_REPAIR_REQUIRED')]);
        }
        continue;
      }
      if ((await computeActionableManagers(crowi, deciding)).length === 0 && head.headRevision !== null) {
        report.managerLess.add({ policyId, anchorPageId, headRevision: head.headRevision }, [maintenance('add-manager')]);
      }
    }
    after = page.next ?? undefined;
  } while (after);
}

async function collectDanglingPointers(
  crowi: Crowi,
  dangling: Collector<ItemOf<'dangling-pointer'>>,
  malformed: Collector<ItemOf<'malformed-marker-evidence'>>,
  listedMalformed: Set<string>,
): Promise<void> {
  const exists = new Map<string, boolean>();
  const model = readRequestAuthority(crowi).mode === 'model';
  const listMalformed = (pageId: string, operationId: Types.ObjectId | null) => {
    if (!listedMalformed.has(pageId))
      malformed.add({ pageId, ...(operationId ? { operationId: objectIdHex(operationId) } : {}), code: 'RESTORE_METADATA_REQUIRED' }, []);
    listedMalformed.add(pageId);
  };
  const repointAction = async (pageId: Types.ObjectId, effectiveAccessPolicyId: Types.ObjectId | null, grant: unknown) => {
    const refused = await isRestrictedPageWithoutPolicy(crowi, { pageId, effectiveAccessPolicyId, grant });
    return maintenance('repoint-page', !refused, refused ? 'REPAIR_EVIDENCE_UNPROVEN' : undefined);
  };
  let after: Types.ObjectId | null = null;
  do {
    const batch = await scanRecoveryPages(crowi, { kind: 'pointer', after });
    for (const row of batch.items) {
      const pageHex = objectIdHex(row._id);
      const meta = judgeRecoveryPageRow(row);
      const pointer = row.effectiveAccessPolicyId;
      // A row that cannot be read, or a pointer that is not an id (never cast or looked up), needs its metadata restored.
      // The row's shape is judged under model authority only: legacy rows the cutover still migrates do not all pass it,
      // and listing one here would hold the cutover back.
      if ((model && meta.kind === 'malformed') || (pointer && !isObjectId(pointer))) {
        listMalformed(pageHex, meta.markerOperationId);
        continue;
      }
      if (!pointer) {
        if (!model || meta.kind === 'malformed') continue;
        const { status } = meta.evidence;
        if (status === STATUS_DELETED || meta.creationReceiptState === 'prepared' || meta.creationReceiptState === 'cancelled') continue;
        dangling.add({ pageId: pageHex, policyId: null }, [await repointAction(row._id, null, meta.evidence.grant)]);
        continue;
      }
      const key = objectIdHex(pointer);
      if (!exists.has(key)) exists.set(key, (await readCurrentPolicy(crowi, pointer)) !== null);
      if (!exists.get(key)) dangling.add({ pageId: pageHex, policyId: key }, [await repointAction(row._id, pointer, null)]);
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
  if (operation.kind !== 'page-transition' && operation.kind !== 'recovery-repair') return 'kind-mismatch';
  // A recovery repair's own marker carries the transition its intent fixed (D-8): checked exactly like a Page transition's.
  const intent = readPageTransitionIntent(operation);
  if (!intent || !markerFenceMatches(marker, { kind: intent.kind, targetDigest: intent.targetDigest, pageId })) return 'fence-mismatch';
  if (operation.kind === 'recovery-repair') return 'repair-owned';
  if (operation.state !== 'pending') return 'terminal-operation';
  if (readOperationProgress(operation).recovery === 'required') return 'recovery-required';
  if (readOperationProgress(operation).repairRegionAdoptedAway === true) return 'region-adopted-away';
  return null;
}

/** What a stale marker allows: the adoption, the release of a finished owner's marker, the owner's own resume, or the repair that holds it. */
async function staleMarkerActions(crowi: Crowi, code: string, operation: AuthorizationOperationDocument | null): Promise<RecoveryAction[]> {
  switch (code) {
    case 'repair-owned':
      return operation ? repairOperationActions(operation) : [];
    case 'terminal-operation':
      return [maintenance('repair-marker'), maintenance('adopt-marker')];
    case 'recovery-required':
      return operation ? [...(await operationActions(crowi, operation)).filter((a) => a.kind !== 'close-unproven-operation'), maintenance('adopt-marker')] : [];
    case 'region-adopted-away':
      return [maintenance('adopt-marker')];
    default:
      return [maintenance('adopt-marker')];
  }
}

async function collectStaleMarkers(
  crowi: Crowi,
  cache: OperationCache,
  stale: Collector<ItemOf<'stale-marker'>>,
  malformed: Collector<ItemOf<'malformed-marker-evidence'>>,
  listedMalformed: Set<string>,
): Promise<void> {
  let after: Types.ObjectId | null = null;
  do {
    const batch = await scanRecoveryPages(crowi, { kind: 'marker', after });
    for (const row of batch.items) {
      const pageHex = objectIdHex(row._id);
      const meta = await readRecoveryPageMetadata(crowi, row._id);
      if (meta.kind === 'missing') continue;
      const operationHex = meta.markerOperationId ? objectIdHex(meta.markerOperationId) : undefined;
      if (meta.kind === 'malformed' || !meta.markerOperationId) {
        // Fields other than the marker (or the marker's own operation id) cannot be read: restore, never adopt.
        if (!listedMalformed.has(pageHex))
          malformed.add({ pageId: pageHex, ...(operationHex ? { operationId: operationHex } : {}), code: 'RESTORE_METADATA_REQUIRED' }, []);
        listedMalformed.add(pageHex);
        continue;
      }
      if (meta.markerMalformed || !meta.marker) {
        stale.add({ pageId: pageHex, operationId: operationHex as string, code: 'marker-malformed' }, [maintenance('adopt-marker')]);
        continue;
      }
      if (isCreationMarker(meta.marker)) continue;
      const operation = await operationOf(crowi, cache, meta.markerOperationId);
      const code = staleMarkerCode(operation, meta.marker, row._id);
      if (code) stale.add({ pageId: pageHex, operationId: operationHex as string, code }, await staleMarkerActions(crowi, code, operation));
    }
    after = batch.next;
  } while (after);
}

async function collectExpiredOperations(crowi: Crowi, expired: Collector<ItemOf<'expired-operation'>>): Promise<void> {
  const now = await readPrimaryServerTime(crowi);
  let after: { until: Date; id: Types.ObjectId } | null = null;
  do {
    const page = await findExpiredPendingOperations(crowi, { after, limit: OPERATION_BATCH, now });
    for (const operation of page.items)
      expired.add(
        { operationId: objectIdHex(operation._id), kind: kindLabel(operation.kind), code: operationCode(operation, 'lease-expired') },
        await operationActions(crowi, operation),
      );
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
      required.add(
        { operationId: objectIdHex(operation._id), kind: kindLabel(operation.kind), code: operationCode(operation, code), ...operationTargets(operation) },
        await operationActions(crowi, operation),
      );
      if (
        code === 'marker-value-diverged' &&
        !isImportOperation(operation) &&
        operation.kind === 'page-transition' &&
        isLowercaseObjectIdHex(progress.recoveryPageId)
      ) {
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
          diverged.add({ operationId: objectIdHex(operation._id), pageId: progress.recoveryPageId }, [
            maintenance('resume-operation', progress.repairRegionAdoptedAway !== true),
            maintenance('adopt-marker'),
          ]);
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
          projection: {
            _id: 1,
            'creationReceipt.command': 1,
            'creationReceipt.lastFencedBy': 1,
            'creationReceipt.seedRevisionId': 1,
            'creationReceipt.seedStageId': 1,
          },
          sort: { 'creationReceipt.state': 1, _id: 1 },
          limit: PAGE_BATCH + 1,
          readPreference: 'primary',
        })
        .toArray(),
    )) as unknown as {
      _id: Types.ObjectId;
      creationReceipt?: { command?: unknown; lastFencedBy?: unknown; seedRevisionId?: unknown; seedStageId?: unknown };
    }[];
    const items = rows.slice(0, PAGE_BATCH);
    // A creation is its own owner's to publish or cancel (the admin creation routes): never a generic repair.
    for (const row of items) {
      if (row.creationReceipt?.command === 'import.page.create') {
        pending.add({ pageId: objectIdHex(row._id), code: 'creation-import-unpublished' }, []);
        continue;
      }
      pending.add({ pageId: objectIdHex(row._id), code: await pendingCreationCode(crowi, row._id, row.creationReceipt ?? {}) }, [
        online('creation-resume'),
        online('creation-cancel'),
      ]);
    }
    after = rows.length > PAGE_BATCH ? items[items.length - 1]._id : null;
  } while (after);
}

async function collectHeldSearchWork(crowi: Crowi, held: Collector<ItemOf<'held-search-work'>>): Promise<void> {
  let after: Types.ObjectId | null = null;
  for (;;) {
    const rows = await listHeldPageSearchWork(crowi, { after, limit: OPERATION_BATCH });
    for (const row of rows)
      held.add(
        {
          pageId: objectIdHex(row.pageId),
          ticket: row.ownerTicket ?? row.requested,
          code: row.blockedCode === null ? SEARCH_WORK_UNFINISHED : sanitizedCode(row.blockedCode),
        },
        [maintenance('search-work-repair')],
      );
    if (rows.length < OPERATION_BATCH) return;
    after = rows[rows.length - 1]._id;
  }
}

async function collectGateHolder(crowi: Crowi, gate: Collector<ItemOf<'pointer-gate'>>): Promise<void> {
  const state = await readPointerOperationGate(crowi);
  if (!state.operationId) return;
  const holder = await readAuthorizationOperationPrimary(crowi, state.operationId);
  const code = !holder ? 'gate-holder-missing' : holder.state !== 'pending' ? 'gate-holder-terminal' : 'gate-held';
  // Resuming a finished repair gives the gate back once none of its markers is left.
  const stranded = holder?.kind === 'recovery-repair' && holder.state !== 'pending' && !(await hasMarkersOf(crowi, holder._id));
  const actions: RecoveryAction[] = !holder
    ? [maintenance('adopt-marker', false, 'REPAIR_EVIDENCE_UNPROVEN')]
    : stranded
      ? [{ ...maintenance('resume-repair'), repairOperationId: objectIdHex(holder._id) }]
      : holder.kind === 'recovery-repair'
        ? repairOperationActions(holder)
        : holder.state !== 'pending'
          ? [maintenance('repair-marker')]
          : await operationActions(crowi, holder);
  gate.add({ operationId: objectIdHex(state.operationId), code }, actions);
}

/**
 * Build the whole listing. A policy whose scope pair is not canonical cannot be captured and fails the
 * listing as a whole: no partial categories and no totals are returned for a walk that could not finish.
 */
export async function buildRecoveryReport(crowi: Crowi, options: { exclude?: RecoveryExclusion } = {}): Promise<RecoveryReport> {
  const dangling = collector<ItemOf<'dangling-pointer'>>();
  const headWithoutRows = collector<ItemOf<'head-without-rows'>>();
  const managerLess = collector<ItemOf<'manager-less'>>();
  const stale = collector<ItemOf<'stale-marker'>>();
  const { exclude } = options;
  const expired = collector<ItemOf<'expired-operation'>>(exclude && ((item) => exclude('expired-operation', item.operationId)));
  const diverged = collector<ItemOf<'marker-value-diverged'>>();
  const required = collector<ItemOf<'recovery-required-operation'>>();
  const health = collector<HealthItem>();
  const pendingCreations = collector<ItemOf<'pending-creation'>>(exclude && ((item) => exclude('pending-creation', item.pageId)));
  const heldSearchWork = collector<ItemOf<'held-search-work'>>();
  const gate = collector<ItemOf<'pointer-gate'>>();
  const malformed = collector<ItemOf<'malformed-marker-evidence'>>();
  const listedMalformed = new Set<string>();
  const cache: OperationCache = new Map();

  await collectPolicies(crowi, { headWithoutRows, managerLess, health });
  await collectDanglingPointers(crowi, dangling, malformed, listedMalformed);
  await collectStaleMarkers(crowi, cache, stale, malformed, listedMalformed);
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
      'malformed-marker-evidence': malformed.done(),
    },
    healthIssues: health.done(),
  };
}
