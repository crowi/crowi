/**
 * The Mongo side of an imported Page's creation: reads every row of one planned creation from the primary and judges
 * each against the plan, and drives the creation through the existing publication seams. The judgement of the rows as
 * a whole, and the order of the writes, belong to `service/import/page-publication.ts`.
 */
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { CREATION_MARKER_KIND, type CreationReceipt, parseCreationReceipt } from 'src/models/access-components';
import { appendAuthorizationAuditEvent, readAuthorizationAuditEventByOperationId } from 'src/models/authorization-audit-event';
import { canonicalJson, SnapshotIntegrityError, sha256Hex } from 'src/models/authorization-model-support';
import {
  type AuthorizationOperationDocument,
  readAuthorizationOperationByIdentity,
  readAuthorizationOperationPrimary,
} from 'src/models/authorization-operation';
import { prepareImportedPageCreation, readRawPageRowForAuthorization } from 'src/models/page';
import {
  type CanonicalPageAccessBinding,
  canonicalizeBindings,
  type LowercaseObjectIdHex,
  objectIdHex,
  principalKeyOf,
} from 'src/models/page-access-canonical';
import { readCurrentPolicyGrants, readSnapshotGrants } from 'src/models/page-access-grant';
import { readCurrentPolicy, readPolicyByScope } from 'src/models/page-access-policy';
import { readSnapshotManifest } from 'src/models/page-access-snapshot-manifest';
import type {
  ImportPageCreationRepository,
  PageCreationEvidence,
  PageCreationHistory,
  PageCreationObservation,
  PageCreationWriteOutcome,
} from 'src/repository/import-page-creation-repository';
import {
  assertImportStepClaim,
  assertWritableImportStep,
  IMPORT_ACTOR_KEY_PREFIX,
  ImportAuthorityError,
  type ImportStepContext,
  type ImportStepInfo,
  importIntentContextOf,
  readImportStepContext,
  SYSTEM_IMPORT_AUDIT_DETAIL,
} from 'src/service/import/authority';
import type { PreparedImportedRevision } from 'src/service/import/body-preparation';
import {
  auditOperationIdOf,
  finalPolicyIdOf,
  type ImportPageExpectedProgress,
  importCreationValuesOf,
  type PlannedPageCreation,
} from 'src/service/import/page-publication';
import type { ImportStepCode } from 'src/service/import/people-roles';
import { IMPORT_POLICY_CREATE_COMMAND } from 'src/service/import/plan-allocation';
import type { SelectedRevisionPlan } from 'src/service/import/plan-types';
import { adminRequestFingerprint, createAdminAuditAppender } from 'src/service/page-access/admin-operations';
import { resolveNearestAnchor } from 'src/service/page-access/anchor-resolver';
import {
  beginAuthorizationOperation,
  completeAuthorizationOperation,
  createDefaultAuthorizationPorts,
  createOperationHandle,
  type DispatchContext,
  type OperationHandle,
  readOperationProgress,
  renewOperation,
  runAuditObligation,
  runInvalidationObligation,
} from 'src/service/page-access/authorization-operations';
import { ensureCreationGenesisPolicy, readCreationGenesisPolicy } from 'src/service/page-access/creation-genesis-policy';
import { bodyDigestOf, creationTargetDigest, finishHierarchyCreation, importCreationFingerprint } from 'src/service/page-access/hierarchy-creation';
import {
  ImportCreationContextError,
  type ImportCreationValues,
  importOwnerOf,
  issueImportCreationContext,
  receiptMatchesImport,
  sameReceiptScope,
} from 'src/service/page-access/import-creation';
import { computeFence } from 'src/service/page-access/page-transition';
import { validatePageAccessBindings } from 'src/service/page-access/policy-bindings';
import { creationStageDigest } from 'src/service/page-access/protected-page-write';
import { publishProtectedRevision } from 'src/service/page-access/revision-staging';
import { coversActiveAccounts, readRequestAuthority, verifyImportedPageAccess } from 'src/service/page-authorization-evaluator';
import { allocateContentSequence, readHistoryTrackingState } from 'src/service/page-history/content-sequence';
import { materializePendingEntry } from 'src/service/page-history/materialize';

/** The values every imported Page starts with: the legacy ACL is inert, the Page's readers are its policy's. */
const INITIAL_GRANT = 1;
const INITIAL_STATUS = 'published' as const;
const PUBLISH_CONTENT_TYPE = 'markdown' as const;
const META_FIELDS = ['toc', 'wikiLinks', 'mentions', 'codeBlockLanguages', 'rawSpaceLinks', 'relativeLinks'] as const;
/** Fields an imported seed never carries a source value in. */
const SEED_UNSET_FIELDS = ['yjsUpdate', 'savedBy', 'contributors', 'message', 'editVia', 'liveWriteBase', 'renderedAst', 'rendererVersion'] as const;

type Row = Record<string, unknown>;
type Seed = PageCreationEvidence['seed'];

export const ok: PageCreationWriteOutcome = { kind: 'ok' };
export const conflict = (code: ImportStepCode): PageCreationWriteOutcome => ({ kind: 'conflict', code });
export const recovery = (code: ImportStepCode): PageCreationWriteOutcome => ({ kind: 'recovery-required', code });
const foreign = (code: ImportStepCode) => ({ kind: 'foreign' as const, code });
const corrupt = (code: ImportStepCode) => ({ kind: 'corrupt' as const, code });
const absent = { kind: 'absent' as const };

export const isoOf = (value: unknown): string | null => (value instanceof Date && !Number.isNaN(value.getTime()) ? value.toISOString() : null);
export const idOf = (value: unknown): string | null => (value instanceof Types.ObjectId ? objectIdHex(value) : null);
export const nullish = (value: unknown): boolean => value === undefined || value === null;
const emptyValue = (value: unknown): boolean => nullish(value) || (Array.isArray(value) && value.length === 0);
/** A plain JSON copy of the planned metadata fields, so a stored sub-document and a plan value compare alike. */
const metaFieldsOf = (meta: unknown): string =>
  canonicalJson(JSON.parse(JSON.stringify(Object.fromEntries(META_FIELDS.map((field) => [field, (meta as Row | undefined)?.[field] ?? []])))));

export const readRevisionRow = async (crowi: Crowi, revisionId: string): Promise<Row | null> =>
  (await crowi.model('Revision').collection.findOne({ _id: new Types.ObjectId(revisionId) }, { readPreference: 'primary' })) as Row | null;

/**
 * Whether a stored row holds exactly the planned values of one imported version, apart from its stage and history
 * numbering. `parentRevisionId` is what the row must carry: the seed an explicit null, a later version no field.
 */
export function matchesImportedRevision(
  row: Row,
  planned: Readonly<{ revision: SelectedRevisionPlan; path: string; parentRevisionId: null | undefined }>,
  prepared: PreparedImportedRevision | null,
): boolean {
  const { revision, path, parentRevisionId } = planned;
  // An absent or true `dateKnown` is a known date, false an unknown one; anything else cannot be read.
  const dateKnown = row.dateKnown === undefined || row.dateKnown === true ? true : row.dateKnown === false ? false : null;
  return (
    !!prepared &&
    dateKnown !== null &&
    dateKnown === revision.dateKnown &&
    row.path === path &&
    row.body === prepared.body &&
    row.format === 'markdown' &&
    row.contentType === PUBLISH_CONTENT_TYPE &&
    row.type === 'snapshot' &&
    idOf(row.author) === revision.authorId &&
    isoOf(row.createdAt) === revision.createdAt &&
    (parentRevisionId === null ? 'parentRevisionId' in row && row.parentRevisionId === null : !('parentRevisionId' in row)) &&
    metaFieldsOf(row.meta) === metaFieldsOf(prepared.meta) &&
    SEED_UNSET_FIELDS.every((field) => emptyValue(row[field]))
  );
}

function observeSeed(step: PlannedPageCreation, prepared: PreparedImportedRevision | null, row: Row | null): Seed {
  if (!row) return absent;
  const { page, seed } = step;
  if (idOf(row.page) !== page.pageId) return foreign('creation-seed-conflict');
  if (!matchesImportedRevision(row, { revision: seed, path: page.path, parentRevisionId: null }, prepared)) return corrupt('creation-seed-conflict');
  const stage = row.authorizationStage as Row | null | undefined;
  if (!stage) return { kind: 'own', staged: false };
  const pageId = new Types.ObjectId(page.pageId);
  const creationId = new Types.ObjectId(page.creationId);
  if (
    idOf(stage.id) !== seed.stageId ||
    idOf(stage.pageId) !== page.pageId ||
    stage.accessVectorDigest !== creationStageDigest(pageId, creationId) ||
    idOf(stage.importCreationId) !== page.creationId
  ) {
    return foreign('creation-seed-conflict');
  }
  return { kind: 'own', staged: true };
}

const initialFields = (step: PlannedPageCreation) => ({
  grant: INITIAL_GRANT,
  grantedUsers: [],
  status: INITIAL_STATUS,
  creator: new Types.ObjectId(step.page.creatorId),
  contentType: PUBLISH_CONTENT_TYPE,
  format: 'markdown',
});

/** `null` when the receipt is the one the plan's own values prepared. */
function receiptRefusal(
  step: PlannedPageCreation,
  values: ImportCreationValues,
  receipt: CreationReceipt,
  prepared: PreparedImportedRevision | null,
): ImportStepCode | null {
  const pageId = new Types.ObjectId(step.page.pageId);
  if (
    !receiptMatchesImport(values, pageId, receipt) ||
    receipt.initialGrant !== INITIAL_GRANT ||
    receipt.initialGrantedUsers.length !== 0 ||
    receipt.contentType !== PUBLISH_CONTENT_TYPE
  ) {
    return 'receipt-conflict';
  }
  if (prepared) {
    const fingerprint = importCreationFingerprint(values, {
      bodyDigest: bodyDigestOf(prepared.body),
      initial: initialFields(step),
      seed: { metaDigest: sha256Hex(canonicalJson(prepared.meta)), dateKnown: prepared.dateKnown },
    });
    if (receipt.fingerprint !== fingerprint) return 'receipt-conflict';
  }
  if (receipt.lastFencedBy !== null) return 'creation-scope-changed';
  return receipt.state === 'cancelled' ? 'receipt-conflict' : null;
}

/** The fields an unpublished imported Page holds, exactly as the insert wrote them. */
function isPreparedRow(step: PlannedPageCreation, row: Row): boolean {
  const { page, seed } = step;
  const pageId = new Types.ObjectId(page.pageId);
  const creationId = new Types.ObjectId(page.creationId);
  const present = <T>(value: T) => ({ present: true as const, value });
  const fence = computeFence({
    operationId: creationId,
    kind: CREATION_MARKER_KIND,
    targetDigest: creationTargetDigest(creationId, page.path),
    pageId,
    sourceDigestInputs: {
      sourceGeneration: 0,
      effectiveAccessPolicyId: present(null),
      path: page.internalPath,
      status: present(INITIAL_STATUS),
      creator: present(new Types.ObjectId(page.creatorId)),
      grant: present(INITIAL_GRANT),
      grantedUsers: present([]),
    },
  });
  const marker = row.accessPolicyTransition as Row | null | undefined;
  return (
    row.path === page.internalPath &&
    nullish(row.revision) &&
    nullish(row.currentRevision) &&
    nullish(row.effectiveAccessPolicyId) &&
    nullish(row.authorizationPath) &&
    (row.accessGeneration ?? 0) === 0 &&
    (row.commentCount ?? 0) === 0 &&
    (nullish(row.metadata) || Object.keys(row.metadata as object).length === 0) &&
    (row.collabLifecycleVersion ?? 0) === 0 &&
    nullish(row.yjsState) &&
    nullish(row.yjsCheckpointAt) &&
    idOf(row.lastUpdateUser) === seed.authorId &&
    isoOf(row.updatedAt) === seed.createdAt &&
    !!marker &&
    idOf(marker.operationId) === page.creationId &&
    marker.kind === CREATION_MARKER_KIND &&
    marker.fence === fence
  );
}

/** The parts of a published imported Page that no later version may change. */
export function isPublishedFixedRow(step: PlannedPageCreation, row: Row): boolean {
  return (
    row.path === step.page.path &&
    row.authorizationPath === step.page.path &&
    nullish(row.accessPolicyTransition) &&
    row.accessGeneration === 1 &&
    idOf(row.effectiveAccessPolicyId) === finalPolicyIdOf(step) &&
    (nullish(row.contentType) || row.contentType === PUBLISH_CONTENT_TYPE) &&
    (row.commentCount ?? 0) === 0 &&
    (nullish(row.metadata) || Object.keys(row.metadata as object).length === 0) &&
    (row.collabLifecycleVersion ?? 0) === 0 &&
    [row.yjsState, row.yjsCheckpointAt, row.historyTransition, row.currentRevision].every(nullish)
  );
}

export function isCommonRow(step: PlannedPageCreation, row: Row): boolean {
  return (
    idOf(row.creator) === step.page.creatorId &&
    isoOf(row.createdAt) === step.page.createdAt &&
    row.status === INITIAL_STATUS &&
    nullish(row.redirectTo) &&
    row.grant === INITIAL_GRANT &&
    Array.isArray(row.grantedUsers) &&
    row.grantedUsers.length === 0
  );
}

export const pointsAt = (row: Row, revision: SelectedRevisionPlan): boolean =>
  idOf(row.revision) === revision.revisionId && idOf(row.lastUpdateUser) === revision.authorId && isoOf(row.updatedAt) === revision.createdAt;

type PageObservation = PageCreationEvidence['page'];

function observePage(
  step: PlannedPageCreation,
  values: ImportCreationValues,
  prepared: PreparedImportedRevision | null,
  row: Row | null,
  progress: ImportPageExpectedProgress | null,
): PageObservation {
  if (!row) return absent;
  const receipt = parseCreationReceipt(row);
  if (!receipt || receipt === 'malformed') return foreign('receipt-conflict');
  const refusal = receiptRefusal(step, values, receipt, prepared);
  if (refusal) return foreign(refusal);
  if (!isCommonRow(step, row)) return corrupt('target-changed');
  if (receipt.state === 'prepared') return isPreparedRow(step, row) ? { kind: 'own', state: 'prepared' } : corrupt('target-changed');
  if (!isPublishedFixedRow(step, row)) return corrupt('target-changed');
  const expected = progress ? [progress.latestCompleted, ...(progress.nextInFlight ? [progress.nextInFlight] : [])] : [step.seed];
  return expected.some((revision) => pointsAt(row, revision)) ? { kind: 'own', state: 'published' } : corrupt('target-changed');
}

/** Whether the page's later versions, up to what the run has completed, are all there and none is unplanned. */
async function followsProgress(crowi: Crowi, step: PlannedPageCreation, row: Row, progress: ImportPageExpectedProgress): Promise<boolean> {
  const { latestCompleted, nextInFlight } = progress;
  const sequence = row.historySequence;
  const inFlight = nextInFlight !== null && idOf(row.revision) === nextInFlight.revisionId;
  if (sequence !== latestCompleted.sequence && !(inFlight && sequence === nextInFlight.sequence)) return false;
  if (!inFlight && !nullish(row.pendingHistoryEntry)) return false;
  const rows = (await crowi
    .model('Revision')
    .collection.find(
      { page: new Types.ObjectId(step.page.pageId), historySequence: { $gte: 1 } },
      { projection: { historySequence: 1 }, limit: latestCompleted.sequence + 2, readPreference: 'primary' },
    )
    .toArray()) as Row[];
  const sequences = new Set(rows.map((entry) => entry.historySequence));
  for (let ordinal = 1; ordinal <= latestCompleted.sequence; ordinal++) if (!sequences.has(ordinal)) return false;
  return [...sequences].every((value) => typeof value === 'number' && value <= (inFlight ? nextInFlight.sequence : latestCompleted.sequence));
}

function historyOf(step: PlannedPageCreation, executionAt: string, page: Row, seed: Row): PageCreationHistory {
  const { seed: planned } = step;
  const tracking = page.historyTracking as { state?: 'untracked' | 'migrating' | 'ready'; trackingStartedAt?: Date } | null | undefined;
  const entry = page.pendingHistoryEntry as Row | null | undefined;
  const unassigned = nullish(seed.historySequence) && nullish(seed.historyOperationId);
  if (readHistoryTrackingState({ historyTracking: tracking }) === 'untracked' && (page.historySequence ?? 0) === 0 && !entry && unassigned) {
    return nullish(page.revision) ? 'untracked' : 'Q-1';
  }
  if (tracking?.state !== 'ready' || page.historySequence !== 1 || isoOf(tracking.trackingStartedAt) !== executionAt) return 'other';
  const assigned = seed.historySequence === 1 && seed.historyOperationId === planned.historyOperationId;
  if (!entry) return assigned ? 'Q-3' : 'other';
  const own =
    entry.type === 'content_revision' &&
    idOf(entry.entryId) === planned.historyEntryId &&
    entry.operationId === planned.historyOperationId &&
    idOf(entry.revisionId) === planned.revisionId &&
    entry.sequence === 1 &&
    isoOf(entry.occurredAt) === executionAt;
  return own && (unassigned || assigned) ? 'Q-2' : 'other';
}

/** The own policy operation the plan reserved: what begin sends and what every read compares with. */
function importPolicyOperation(step: PlannedPageCreation, info: ImportStepInfo) {
  if (step.policy.kind !== 'own') throw new ImportAuthorityError();
  const { allocation, digest } = step.policy;
  const request = {
    importContext: importIntentContextOf({ ...info, step }),
    pageId: step.page.pageId,
    creationId: step.page.creationId,
    policyId: allocation.policyId,
    headRevision: allocation.headRevision,
    manifestId: allocation.manifestId,
    digest,
  };
  return {
    actorKey: `${IMPORT_ACTOR_KEY_PREFIX}${info.session.runId}`,
    command: IMPORT_POLICY_CREATE_COMMAND,
    idempotencyKey: allocation.idempotencyKey,
    requestFingerprint: adminRequestFingerprint(IMPORT_POLICY_CREATE_COMMAND, request),
    intent: {
      ...request,
      audit: {
        at: info.session.executionAt,
        actorId: null,
        kind: 'page.import' as const,
        target: { pageId: step.page.pageId, policyId: allocation.policyId },
        outcome: 'succeeded' as const,
        detail: SYSTEM_IMPORT_AUDIT_DETAIL,
      },
      invalidation: { kind: 'policy' as const, policyId: allocation.policyId },
    },
  };
}

async function observeOperation(crowi: Crowi, step: PlannedPageCreation, info: ImportStepInfo): Promise<PageCreationEvidence['operation']> {
  // An inherited Page has no operation; its audit is filed under the creation id, which must stay free.
  if (step.policy.kind !== 'own') {
    return (await readAuthorizationOperationPrimary(crowi, new Types.ObjectId(step.page.creationId))) ? foreign('operation-conflict') : absent;
  }
  const expected = importPolicyOperation(step, info);
  const operationId = new Types.ObjectId(step.policy.allocation.operationId);
  const stored: AuthorizationOperationDocument | null = await readAuthorizationOperationByIdentity(crowi, expected);
  if (!stored) return (await readAuthorizationOperationPrimary(crowi, operationId)) ? foreign('operation-conflict') : absent;
  if (
    !stored._id.equals(operationId) ||
    stored.kind !== 'policy-edit' ||
    stored.requestFingerprint !== expected.requestFingerprint ||
    canonicalJson(stored.intent) !== canonicalJson(expected.intent)
  ) {
    return foreign('operation-conflict');
  }
  if (stored.state !== 'pending' && stored.state !== 'succeeded') return corrupt('operation-failed');
  return { kind: 'own', state: stored.state, invalidationAccepted: readOperationProgress(stored).invalidation?.accepted === true };
}

const grantKey = (binding: CanonicalPageAccessBinding): string => `${binding.principalType}:${binding.principalId}:${binding.level}`;

async function observeSnapshot(crowi: Crowi, step: PlannedPageCreation): Promise<Pick<PageCreationEvidence, 'manifest' | 'grants' | 'policy'>> {
  const pageId = new Types.ObjectId(step.page.pageId);
  const byScope = await readPolicyByScope(crowi, { kind: 'page', anchorPageId: pageId });
  if (step.policy.kind !== 'own') {
    return { manifest: absent, grants: absent, policy: byScope ? foreign('policy-snapshot-conflict') : absent };
  }
  const { allocation, bindings, digest } = step.policy;
  const policyId = new Types.ObjectId(allocation.policyId);
  const policyRevision = allocation.headRevision as LowercaseObjectIdHex;
  const [byId, view, rows] = await Promise.all([
    readCurrentPolicy(crowi, policyId),
    readSnapshotManifest(crowi, { policyId, policyRevision }),
    readSnapshotGrants(crowi, { policyId, policyRevision }),
  ]);
  const planned = canonicalizeBindings(bindings);
  const principals = [...new Set(planned.sorted.map(principalKeyOf))].sort();

  let manifest: PageCreationEvidence['manifest'] = absent;
  if (view) {
    const matches =
      objectIdHex(view.manifestId) === allocation.manifestId &&
      idOf(view.ownerOperationId) === allocation.operationId &&
      view.expectedPredecessorRevision === null &&
      view.bindingDigest === digest &&
      view.bindingCount === planned.sorted.length &&
      isDeepStrictEqual([...view.principalSummary].sort(), principals);
    manifest = matches ? { kind: 'own', state: view.state } : foreign('policy-snapshot-conflict');
  }

  const expectedKeys = new Set(planned.sorted.map(grantKey));
  const storedKeys = rows.map(grantKey);
  let grants: PageCreationEvidence['grants'] = absent;
  if (rows.length > 0) {
    const subset = new Set(storedKeys).size === storedKeys.length && storedKeys.every((key) => expectedKeys.has(key));
    grants = subset ? { kind: 'own', complete: storedKeys.length === expectedKeys.size } : foreign('policy-snapshot-conflict');
  } else if (view?.state === 'complete' && expectedKeys.size === 0) {
    grants = { kind: 'own', complete: true };
  }

  let policy: PageCreationEvidence['policy'] = absent;
  if (byScope || byId) {
    const matches =
      !!byScope &&
      !!byId &&
      byScope._id.equals(policyId) &&
      byId.anchorPageId?.equals(pageId) === true &&
      byScope.headRevision === allocation.headRevision &&
      byScope.authorizationEpoch === 1 &&
      isDeepStrictEqual([...byScope.headPrincipals].sort(), principals);
    policy = matches ? { kind: 'own' } : foreign('policy-snapshot-conflict');
  }
  return { manifest, grants, policy };
}

async function observeAudit(crowi: Crowi, step: PlannedPageCreation, executionAt: string): Promise<PageCreationObservation> {
  const row = await readAuthorizationAuditEventByOperationId(crowi, auditOperationIdOf(step));
  if (!row) return absent;
  const target = Object.fromEntries(Object.entries(row.target).map(([key, value]) => [key, typeof value === 'string' ? value : objectIdHex(value)]));
  const matches =
    row.at.toISOString() === executionAt &&
    row.actorId === null &&
    row.kind === 'page.import' &&
    row.outcome === 'succeeded' &&
    row.detail === SYSTEM_IMPORT_AUDIT_DETAIL &&
    row.proposal === null &&
    isDeepStrictEqual(target, { pageId: step.page.pageId, policyId: finalPolicyIdOf(step) });
  return matches ? { kind: 'own' } : foreign('audit-conflict');
}

/** Whether another row holds, or is still being created at, the path, internal path or creation id this Page reserved. */
async function regionOccupied(crowi: Crowi, step: PlannedPageCreation): Promise<boolean> {
  const row = await crowi.model('Page').collection.findOne(
    {
      _id: { $ne: new Types.ObjectId(step.page.pageId) },
      $or: [
        { path: step.page.path },
        { path: step.page.internalPath },
        // Published rows are the plan's whole-collection check to judge; this narrowing keeps the lookup off them.
        { 'creationReceipt.state': 'prepared', 'creationReceipt.creationId': new Types.ObjectId(step.page.creationId) },
        // Unpublished rows only: a published Page that was renamed away keeps the path it was requested under.
        { 'creationReceipt.state': 'prepared', 'creationReceipt.requestedPath': step.page.path },
      ],
    },
    { projection: { _id: 1 }, readPreference: 'primary' },
  );
  return row !== null;
}

/** How the parent scope stands now against what the plan fixed, ignoring the Page itself, with verified grants. */
export async function judgeScope(crowi: Crowi, step: PlannedPageCreation): Promise<PageCreationEvidence['scope']> {
  const { mode } = readRequestAuthority(crowi);
  if (mode !== 'model') return 'model-required';
  const resolved = await resolveNearestAnchor(crowi, step.page.path, { ignoreAnchorPageIds: [step.page.pageId] });
  if (resolved.kind !== 'ok') return 'unreadable';
  const { anchorPageId, policy, manifestDigest } = resolved.anchor;
  const scope = {
    authority: mode,
    anchorPageId,
    policyId: policy._id,
    headRevision: policy.headRevision,
    authorizationEpoch: policy.authorizationEpoch,
    manifestDigest,
  };
  if (!sameReceiptScope(scope, step.parentScope)) return 'changed';
  // The digest covers what the snapshot stores, which under a user page is not what decides.
  try {
    return canonicalizeBindings(await readCurrentPolicyGrants(crowi, policy)).digest === manifestDigest ? 'match' : 'changed';
  } catch (err) {
    if (err instanceof SnapshotIntegrityError) return 'unreadable';
    throw err;
  }
}

export async function readPageCreationEvidence(
  crowi: Crowi,
  info: ImportStepInfo,
  step: PlannedPageCreation,
  prepared: PreparedImportedRevision | null,
): Promise<PageCreationEvidence> {
  const { session, completedSteps } = info;
  const values = importCreationValuesOf(step, session.planDigest);
  const completed = step.index < completedSteps;
  const progress = completed ? await session.readPageExpectedProgress(step.page.pageId, completedSteps) : null;
  const advanced = progress !== null && (progress.latestCompleted.revisionId !== step.seed.revisionId || progress.nextInFlight !== null);

  const pageRow = (await readRawPageRowForAuthorization(crowi, new Types.ObjectId(step.page.pageId), { collabState: true })) as Row | null;
  const seedRow = await readRevisionRow(crowi, step.seed.revisionId);
  const page = observePage(step, values, prepared, pageRow, advanced ? progress : null);
  const seed = observeSeed(step, prepared, seedRow);
  const [operation, snapshot, audit, occupied] = await Promise.all([
    observeOperation(crowi, step, info),
    observeSnapshot(crowi, step),
    observeAudit(crowi, step, session.executionAt),
    regionOccupied(crowi, step),
  ]);

  let history: PageCreationHistory = 'untracked';
  if (pageRow && seedRow) {
    if (advanced && page.kind === 'own' && page.state === 'published') {
      // Later versions moved the pointer: the seed keeps its own place, and the rest is the next versions' to judge.
      const intact = seedRow.historySequence === 1 && seedRow.historyOperationId === step.seed.historyOperationId;
      history = intact && (await followsProgress(crowi, step, pageRow, progress)) ? 'Q-3' : 'other';
    } else {
      history = historyOf(step, session.executionAt, pageRow, seedRow);
    }
  }

  // A future step's ancestors need not exist yet; a finished own Page is judged by its own pointer.
  const published = page.kind === 'own' && page.state === 'published';
  const checkScope = step.index <= completedSteps && (!published || (step.policy.kind === 'inherit' && !completed));
  const scope = checkScope ? await judgeScope(crowi, step) : 'match';

  return Object.freeze({ region: occupied ? 'occupied' : 'clear', scope, seed, page, history, operation, ...snapshot, audit });
}

/**
 * The first publication's fixed parts of an imported Page, its receipt and its policy, for the later versions of the
 * same Page to start from. Read-only; the plan's digest is the one the receipt recorded.
 */
export async function readPublishedImportPageEvidence(
  crowi: Crowi,
  declaration: PlannedPageCreation,
): Promise<Pick<PageCreationEvidence, 'page' | 'manifest' | 'grants' | 'policy'>> {
  // `collabState`: the fixed fields include the editor's state, which the ordinary read leaves on the server.
  const row = (await readRawPageRowForAuthorization(crowi, new Types.ObjectId(declaration.page.pageId), { collabState: true })) as Row | null;
  const snapshot = await observeSnapshot(crowi, declaration);
  if (!row) return { page: absent, ...snapshot };
  const receipt = parseCreationReceipt(row);
  if (!receipt || receipt === 'malformed' || !receipt.importOwner || receipt.state !== 'published') {
    return { page: foreign('receipt-conflict'), ...snapshot };
  }
  const values = importCreationValuesOf(declaration, receipt.importOwner.planDigest);
  const refusal = receiptRefusal(declaration, values, receipt, null);
  if (refusal) return { page: foreign(refusal), ...snapshot };
  const page: PageObservation =
    isCommonRow(declaration, row) && isPublishedFixedRow(declaration, row) ? { kind: 'own', state: 'published' } : corrupt('target-changed');
  return { page, ...snapshot };
}

export async function settleImportedSeed(
  crowi: Crowi,
  context: ImportStepContext,
  step: PlannedPageCreation,
  prepared: PreparedImportedRevision,
): Promise<PageCreationWriteOutcome> {
  const info = await assertWritableImportStep(context);
  const { session } = info;
  const pageId = new Types.ObjectId(step.page.pageId);
  const revisionId = new Types.ObjectId(step.seed.revisionId);
  const read = () => readPageCreationEvidence(crowi, info, step, prepared);

  // The release needs the writable step, this run's published receipt, the planned seed still on the Page and
  // staged under its own creation, and a sequence that is where the plan left it.
  const before = await read();
  if (before.page.kind !== 'own' || before.page.state !== 'published' || before.seed.kind !== 'own') return conflict('page-history-incomplete');
  if (before.history !== 'Q-1' && before.history !== 'Q-2' && before.history !== 'Q-3') return conflict('page-history-incomplete');
  if (before.seed.staged) {
    await publishProtectedRevision(crowi, { revisionId, pageId, stageId: new Types.ObjectId(step.seed.stageId) });
    const released = await read();
    if (released.seed.kind !== 'own' || released.seed.staged) return recovery('page-history-incomplete');
  }

  const { history } = await read();
  if (history === 'Q-1') {
    await assertWritableImportStep(context);
    await allocateContentSequence(crowi, pageId, revisionId, {
      importReservation: {
        entryId: new Types.ObjectId(step.seed.historyEntryId),
        operationId: step.seed.historyOperationId,
        occurredAt: new Date(session.executionAt),
      },
    });
  } else if (history === 'Q-2') {
    await assertWritableImportStep(context);
    // The entry in the outbox is this seed's own; a failure leaves it there for the next run.
    await materializePendingEntry(crowi, pageId).catch(() => undefined);
  }
  const settled = (await read()).history;
  if (settled === 'Q-3') return ok;
  return settled === 'other' ? conflict('page-history-incomplete') : recovery('page-history-incomplete');
}

export async function settleImportedPageAudit(
  crowi: Crowi,
  context: ImportStepContext,
  step: PlannedPageCreation,
  hold: () => Promise<HeldOperation>,
): Promise<PageCreationWriteOutcome> {
  const info = await assertWritableImportStep(context);
  const { executionAt } = info.session;
  // An append can land and lose only its answer: the row, read back from the primary, decides.
  const landed = async (): Promise<boolean> => {
    try {
      return (await observeAudit(crowi, step, executionAt)).kind === 'own';
    } catch {
      return false;
    }
  };
  if (step.policy.kind !== 'own') {
    try {
      await appendAuthorizationAuditEvent(
        crowi,
        {
          operationId: step.page.creationId,
          at: new Date(executionAt),
          actorId: null,
          kind: 'page.import',
          target: { pageId: new Types.ObjectId(step.page.pageId), policyId: new Types.ObjectId(step.parentScope.policyId) },
          outcome: 'succeeded',
          detail: SYSTEM_IMPORT_AUDIT_DETAIL,
        },
        context,
      );
    } catch {
      if (!(await landed())) return recovery('storage-error');
    }
    return ok;
  }
  const held = await hold();
  if (held.kind === 'done') return ok;
  if (held.kind === 'stopped') return held.outcome;
  const { policyId, headRevision } = step.policy.allocation;
  const dispatch: DispatchContext = {
    ports: {
      ...createDefaultAuthorizationPorts(),
      auditAppender: createAdminAuditAppender(context),
      // A maintenance stop has no replica to deliver to; only the new policy's own invalidation is accepted.
      invalidationPublisher: async (_crowi, target) => {
        const named = target as { kind?: unknown; policyId?: unknown };
        if (named.kind !== 'policy' || named.policyId !== policyId) throw new ImportAuthorityError();
      },
    },
    portNotRegistered: () => undefined,
    importStep: context,
  };
  let audited = await runAuditObligation(held.handle, dispatch);
  // The second run finds the row and only records it on the operation.
  if (audited === 'pending' && (await landed())) audited = await runAuditObligation(held.handle, dispatch);
  if (audited !== 'done') return recovery('storage-error');
  if ((await runInvalidationObligation(held.handle, dispatch)) !== 'done') return recovery('storage-error');
  const result = { kind: 'applied', pageId: step.page.pageId, policyId, headRevision };
  const completed = await completeAuthorizationOperation(crowi, held.handle.id, held.handle.token, result);
  return completed === 'succeeded' ? ok : recovery('operation-busy');
}

type HeldOperation = { kind: 'held'; handle: OperationHandle } | { kind: 'done' } | { kind: 'stopped'; outcome: PageCreationWriteOutcome };

export function createImportPageCreationRepository(crowi: Crowi, storeIdentity: object): ImportPageCreationRepository {
  /** The operation lease a step context holds, so one run renews it before each of its writes. */
  const handles = new WeakMap<ImportStepContext, OperationHandle>();

  const acceptedStep = (info: ImportStepInfo, step: PlannedPageCreation): void => {
    if (info.session.storeIdentity !== storeIdentity || info.step.kind !== 'page.create' || canonicalJson(info.step) !== canonicalJson(step)) {
      throw new ImportAuthorityError();
    }
  };
  const readable = async (context: ImportStepContext, step: PlannedPageCreation): Promise<ImportStepInfo> => {
    const info = await assertImportStepClaim(context);
    acceptedStep(info, step);
    return info;
  };
  const writable = async (context: ImportStepContext, step: PlannedPageCreation): Promise<ImportStepInfo> => {
    const info = await assertWritableImportStep(context);
    acceptedStep(info, step);
    return info;
  };
  const preparedOf = (info: ImportStepInfo, step: PlannedPageCreation) => info.session.readPreparedRevision(step.seed.ref);

  const holdOperation = async (context: ImportStepContext, step: PlannedPageCreation, info: ImportStepInfo): Promise<HeldOperation> => {
    const stopped = (outcome: PageCreationWriteOutcome): HeldOperation => ({ kind: 'stopped', outcome });
    const existing = handles.get(context);
    if (existing) {
      if ((await renewOperation(existing)) === 'ok') return { kind: 'held', handle: existing };
      handles.delete(context);
      return stopped(recovery('operation-busy'));
    }
    if (step.policy.kind !== 'own') throw new ImportAuthorityError();
    const operation = importPolicyOperation(step, info);
    const begun = await beginAuthorizationOperation(crowi, {
      kind: 'policy-edit',
      ...operation,
      owner: `import:${randomBytes(8).toString('hex')}`,
      importStep: { context, operationId: new Types.ObjectId(step.policy.allocation.operationId), createdAt: new Date(info.session.executionAt) },
    });
    switch (begun.kind) {
      case 'created':
      case 'resume': {
        const handle = createOperationHandle(crowi, begun.operation, begun.token);
        handles.set(context, handle);
        return { kind: 'held', handle };
      }
      case 'replay':
        return begun.state === 'succeeded' ? { kind: 'done' } : stopped(conflict('operation-failed'));
      case 'busy':
        return stopped(recovery('operation-busy'));
      default:
        return stopped(conflict('operation-conflict'));
    }
  };

  /** The creation context of this step, issued from the accepted step and nothing a row says. */
  const issue = (context: ImportStepContext, step: PlannedPageCreation, info: ImportStepInfo, confirmPublication: () => Promise<boolean>) => {
    const values = importCreationValuesOf(step, info.session.planDigest);
    return {
      values,
      importContext: issueImportCreationContext(crowi, {
        values,
        assertLive: async () => {
          await assertWritableImportStep(context);
        },
        confirmPublication,
      }),
    };
  };

  /** A refusal of the creation seams: a receipt of another owner is a conflict of its own, the rest is the input's. */
  const contextRefusal = async (step: PlannedPageCreation, values: ImportCreationValues): Promise<PageCreationWriteOutcome> => {
    const row = (await readRawPageRowForAuthorization(crowi, new Types.ObjectId(step.page.pageId))) as Row | null;
    const receipt = row ? parseCreationReceipt(row) : null;
    const otherOwner = receipt !== null && receipt !== 'malformed' && !isDeepStrictEqual(receipt.importOwner, importOwnerOf(values));
    return conflict(otherOwner ? 'receipt-conflict' : 'plan-value-invalid');
  };

  const verify = async (context: ImportStepContext, step: PlannedPageCreation, phase: 'before-publication' | 'published') => {
    const info = await readable(context, step);
    return verifyImportedPageAccess(crowi, context, await info.session.readPageAccessCoverage(step.page.pageId), phase);
  };

  return Object.freeze({
    storeIdentity,

    async readEvidence(context, step) {
      const info = await readable(context, step);
      return readPageCreationEvidence(crowi, info, step, await preparedOf(info, step));
    },

    async prepare(context, step, prepared) {
      const info = await writable(context, step);
      if (!crowi.model('Page').isCreatableName(step.page.path)) return conflict('plan-value-invalid');
      // An account the projection leaves out is refused here, before the first row, not only at publication.
      if (!(await coversActiveAccounts(crowi, await info.session.readPageAccessCoverage(step.page.pageId)))) return conflict('page-access-mismatch');
      const { values, importContext } = issue(context, step, info, async () => false);
      try {
        const result = await prepareImportedPageCreation(crowi, importContext, prepared);
        if (result.kind === 'denied') return conflict('creation-scope-changed');
        return result.kind === 'stage-failed' ? recovery('creation-seed-conflict') : ok;
      } catch (err) {
        if (err instanceof ImportCreationContextError) return contextRefusal(step, values);
        // Another row holds the reserved id or identity: the next read judges which.
        if ((err as { code?: string }).code === 'page-write-conflict') return ok;
        throw err;
      }
    },

    async ensureOwnPolicy(context, step) {
      const info = await writable(context, step);
      if (step.policy.kind !== 'own') throw new ImportAuthorityError();
      const { allocation, bindings, digest, managerlessConfirmed } = step.policy;
      const held = await holdOperation(context, step, info);
      if (held.kind !== 'held') return held.kind === 'done' ? ok : held.outcome;
      const pageId = new Types.ObjectId(step.page.pageId);
      const validated = await validatePageAccessBindings(crowi, bindings, { scope: { kind: 'page', anchorPageId: pageId } });
      if (validated.kind !== 'ok') return conflict('target-changed');
      const canonical = canonicalizeBindings(validated.bindings);
      if (canonical.digest !== digest) return conflict('target-changed');

      const { values, importContext } = issue(context, step, info, async () => false);
      try {
        const result = await ensureCreationGenesisPolicy(
          crowi,
          { kind: 'import', command: 'import.page.create', importContext },
          {
            pageId,
            policyId: new Types.ObjectId(allocation.policyId),
            headRevision: allocation.headRevision as LowercaseObjectIdHex,
            ownerOperationId: new Types.ObjectId(allocation.operationId),
            manifestId: new Types.ObjectId(allocation.manifestId),
            bindings: validated.bindings,
            publisher: 'system',
            confirmation: managerlessConfirmed ? { destructive: true, digest: canonical.digest, reason: 'no-actionable-manager' } : { destructive: false },
          },
        );
        if (result.kind === 'ready') return ok;
        if (result.kind === 'destructive-confirmation-required') return conflict('plan-value-invalid');
        return result.kind === 'missing' ? recovery('policy-snapshot-conflict') : conflict('policy-snapshot-conflict');
      } catch (err) {
        if (err instanceof ImportCreationContextError) return contextRefusal(step, values);
        if (err instanceof SnapshotIntegrityError) return conflict('policy-snapshot-conflict');
        throw err;
      }
    },

    async publish(context, step) {
      const info = await writable(context, step);
      if (step.policy.kind === 'own') {
        const held = await holdOperation(context, step, info);
        if (held.kind !== 'held') return held.kind === 'done' ? conflict('operation-conflict') : held.outcome;
      }
      let mismatch = false;
      const { values, importContext } = issue(context, step, info, async () => {
        await assertWritableImportStep(context);
        const access = await verify(context, step, 'before-publication');
        if (access.kind === 'unavailable') throw new Error('import access unavailable');
        mismatch = access.kind === 'mismatch';
        return !mismatch;
      });
      let result: Awaited<ReturnType<typeof finishHierarchyCreation>>;
      try {
        result = await finishHierarchyCreation(crowi, { pageId: new Types.ObjectId(step.page.pageId), requester: { kind: 'import', importContext } });
      } catch (err) {
        if (err instanceof ImportCreationContextError) return contextRefusal(step, values);
        throw err;
      }
      switch (result.kind) {
        case 'published':
        case 'created':
          return ok;
        case 'scope-changed':
          return conflict('creation-scope-changed');
        case 'path-conflict':
          return conflict('page-path-conflict');
        case 'cancelled':
        case 'not-found':
          return conflict('receipt-conflict');
        case 'denied':
          return conflict(mismatch ? 'page-access-mismatch' : 'receipt-conflict');
        case 'pending': {
          if (result.code === 'gate-busy' || result.code === 'contended') return recovery('operation-busy');
          if (result.code === 'seed-missing') return recovery('creation-seed-conflict');
          if (result.code === 'malformed') return recovery('receipt-conflict');
          if (step.policy.kind === 'own') {
            const { policyId, headRevision } = step.policy.allocation;
            const genesis = await readCreationGenesisPolicy(crowi, new Types.ObjectId(step.page.pageId), {
              policyId: new Types.ObjectId(policyId),
              headRevision,
              digest: step.policy.digest,
            });
            if (genesis.kind === 'mismatch') return conflict('policy-snapshot-conflict');
          }
          return recovery('storage-error');
        }
      }
    },

    async settleSeed(context, step) {
      const info = await writable(context, step);
      const prepared = await preparedOf(info, step);
      return prepared ? settleImportedSeed(crowi, context, step, prepared) : conflict('plan-value-invalid');
    },

    verifyAccess: verify,

    async settleAudit(context, step) {
      const info = await writable(context, step);
      return settleImportedPageAudit(crowi, context, step, () => holdOperation(context, step, info));
    },
  } satisfies ImportPageCreationRepository);
}
