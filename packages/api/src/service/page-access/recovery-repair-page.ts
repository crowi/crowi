import { createHash } from 'node:crypto';
import type { RecoveryRepairAccess, RecoveryRepairEvidence, RecoveryRepairTarget } from '@crowi/api-contract';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { CREATION_MARKER_KIND, type PageAccessTransition, type PageTransitionSourceDigestInputs } from 'src/models/access-components';
import {
  AuthorizationModelError,
  AuthorizationModelOperationalError,
  guarded,
  isObjectId,
  isRecord,
  SnapshotIntegrityError,
} from 'src/models/authorization-model-support';
import {
  type AuthorizationOperationDocument,
  isRecoveryMaintenanceCapability,
  type RecoveryMaintenanceCapability,
  readAuthorizationOperationPrimary,
  renewLease,
} from 'src/models/authorization-operation';
import { type CanonicalPageAccessBinding, objectIdHex } from 'src/models/page-access-canonical';
import { findPolicyIdOfPage, type PolicySnapshotHead, readCurrentPolicy } from 'src/models/page-access-policy';
import { STATUS_DELETED } from 'src/models/page-visibility';
import { acquirePageWriteSite, PageWriteBoundaryError } from 'src/models/page-write-site';
import {
  buildRawPageWriteSnapshot,
  PageEvidenceMalformedError,
  type PageVersionEvidence,
  readRequestAuthority,
} from 'src/service/page-authorization-evaluator';
import { captureActiveUsers, captureBoundPrincipals, newCaptureBudget } from './access-change-capture';
import {
  bindingActorOf,
  computeNonAdminExpandsContracts,
  IMPACT_DEADLINE_MS,
  IMPACT_QUERY_MAX_TIME_MS,
  linkShareChange,
  linkShareOf,
} from './access-change-impact';
import {
  isTopPagePath,
  readOwnAnchorPolicy,
  readOwnPagePolicy,
  readVerifiedBindings,
  resolveNearestAnchor,
  segmentBase,
  segmentFilter,
} from './anchor-resolver';
import {
  advanceOperationProgress,
  beginAuthorizationOperation,
  type DispatchContext,
  type OperationHandle,
  type ResumeOutcome,
  readOperationProgress,
  renewOperation,
} from './authorization-operations';
import { evaluateBindingLevel } from './effective-binding-level';
import {
  buildRepairTransitionPredicate,
  classifyMarkedPage,
  computeFence,
  markerFenceMatches,
  markerOwnedBy,
  PAGE_TRANSITION_OVERWRITES,
  type PageTransitionFinal,
  preservedFieldsAtSource,
  readPageTransitionIntent,
  sourceDigestInputsOf,
} from './page-transition';
import { beginPointerOperation, buildRecoveryPointerIntent, readPointerOperationFinal, reconcilePointerOperation } from './pointer-operation';
import { isLegacyPublicGrant, isUsableEveryone } from './policy-bindings';
import { findRevisionOwnerRef } from './revision-reachability';

/**
 * The Page side of the recovery repair (RFC-0026 §9, D-5 / D-6 / D-8): reading a Page's authorization metadata for a
 * repair without loosening any ordinary read, re-pointing one Page whose pointer is broken through the coordinator's
 * `recovery-pointer` variant, writing a diverged Page to its own operation's fixed final, and taking over a marker no
 * known operation can finish. Every write here is a maintenance write: it runs only from the stopped-maintenance CLI,
 * and the two terminal sites it owns are registered as such.
 */

const divergedWriter = acquirePageWriteSite('service/page-access/recovery-repair-page.ts#repairDivergedPageUnderAccessTransition');
const adoptWriter = acquirePageWriteSite('service/page-access/recovery-repair-page.ts#adoptOrphanPageMarker');

async function pageWrite<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof PageWriteBoundaryError || err instanceof AuthorizationModelError) throw err;
    throw new AuthorizationModelOperationalError('page');
  }
}

// ---------------------------------------------------------------------------------------------
// Metadata
// ---------------------------------------------------------------------------------------------

/** The fields a repair reads off a Page row: the authorization inputs, the content pointers and the receipts. Never a body. */
export const RECOVERY_METADATA_PROJECTION = {
  _id: 1,
  path: 1,
  status: 1,
  redirectTo: 1,
  creator: 1,
  grant: 1,
  grantedUsers: 1,
  effectiveAccessPolicyId: 1,
  authorizationPath: 1,
  accessGeneration: 1,
  accessPolicyTransition: 1,
  historyTransition: 1,
  revision: 1,
  currentRevision: 1,
  contentType: 1,
  collabLifecycleVersion: 1,
  'creationReceipt.state': 1,
} as const;

export type RecoveryPageMetadata =
  | { kind: 'missing' }
  | {
      kind: 'readable';
      evidence: PageVersionEvidence;
      /** The marker as stored, when it is a well-formed marker; null when there is none or it cannot be read as one. */
      marker: PageAccessTransition | null;
      /** The marker's raw operation id, read on its own: present even when the rest of the marker is unreadable. */
      markerOperationId: Types.ObjectId | null;
      /** A marker is stored but is not a well-formed marker (its kind, fence or sealed source is broken). */
      markerMalformed: boolean;
      creationReceiptState: string | null;
    }
  /** A field other than the marker cannot be read: the Page needs its metadata restored before any repair. */
  | { kind: 'malformed'; markerOperationId: Types.ObjectId | null };

const isWellFormedMarker = (raw: unknown): raw is PageAccessTransition => {
  if (!isRecord(raw) || !isObjectId(raw.operationId) || typeof raw.kind !== 'string' || typeof raw.fence !== 'string') return false;
  const source = raw.sourceDigestInputs;
  return isRecord(source) && typeof source.sourceGeneration === 'number' && Number.isSafeInteger(source.sourceGeneration) && typeof source.path === 'string';
};

/**
 * One Page's authorization metadata for a repair, from one native primary read. The marker's operation id is read on
 * its own, so a marker whose other fields are broken still names its owner; a row whose non-marker fields cannot be
 * read is reported as malformed (to be restored from a backup), never repaired around.
 */
export async function readRecoveryPageMetadata(crowi: Crowi, pageId: Types.ObjectId): Promise<RecoveryPageMetadata> {
  const row = (await guarded('page', () =>
    crowi.model('Page').collection.findOne({ _id: pageId }, { projection: RECOVERY_METADATA_PROJECTION, readPreference: 'primary' }),
  )) as Record<string, unknown> | null;
  return row ? judgeRecoveryPageRow(row) : { kind: 'missing' };
}

/** {@link readRecoveryPageMetadata} for a row already read with {@link RECOVERY_METADATA_PROJECTION}. */
export function judgeRecoveryPageRow(row: Record<string, unknown>): Exclude<RecoveryPageMetadata, { kind: 'missing' }> {
  const rawMarker = row.accessPolicyTransition;
  const markerOperationId = isRecord(rawMarker) && isObjectId(rawMarker.operationId) ? (rawMarker.operationId as Types.ObjectId) : null;
  const hasMarker = rawMarker !== undefined && rawMarker !== null;
  const markerMalformed = hasMarker && !isWellFormedMarker(rawMarker);
  const creationReceipt = isRecord(row.creationReceipt) ? row.creationReceipt : null;
  const creationReceiptState = typeof creationReceipt?.state === 'string' ? creationReceipt.state : null;
  let evidence: PageVersionEvidence;
  try {
    // A broken marker alone is read as no marker, so the rest of the row is judged on its own.
    evidence = buildRawPageWriteSnapshot(markerMalformed ? { ...row, accessPolicyTransition: null } : row).evidence;
  } catch (err) {
    if (err instanceof PageEvidenceMalformedError) return { kind: 'malformed', markerOperationId };
    throw err;
  }
  return {
    kind: 'readable',
    evidence,
    marker: hasMarker && !markerMalformed ? (rawMarker as PageAccessTransition) : null,
    markerOperationId,
    markerMalformed,
    creationReceiptState,
  };
}

/** Whether a Page is a live real Page: not a redirect stub, not in the trash. */
export const isLiveRealPage = (evidence: PageVersionEvidence): boolean => evidence.redirectTo === null && evidence.status !== STATUS_DELETED;

/**
 * Whether the Page's content pointers are its own: each existing pointer names a Revision of this Page (or a legacy
 * Revision with no Page at all). A missing or foreign Revision means the content metadata must be restored before
 * any repair; a Page with no content pointer is a valid revision-less Page.
 */
export async function contentPointersAreOwn(crowi: Crowi, evidence: PageVersionEvidence): Promise<boolean> {
  for (const pointer of [evidence.revision, evidence.currentRevision]) {
    if (!pointer) continue;
    const owner = await findRevisionOwnerRef(crowi, pointer);
    if (owner.kind !== 'ok') return false;
    if (owner.ref.page !== null && !owner.ref.page.equals(evidence.pageId)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------------------------
// D-6: what a broken pointer is, and where it belongs
// ---------------------------------------------------------------------------------------------

export type PointerHealth =
  | { kind: 'healthy' }
  /** The Page is its own anchor: its pointer is not repaired by re-pointing it. */
  | { kind: 'own-anchor' }
  | { kind: 'broken'; reason: 'pointer-missing' | 'policy-missing' | 'unreachable' }
  | { kind: 'unknown' };

/**
 * Whether a live real Page's pointer is broken, by the same metadata the recovery listing reads: no pointer under
 * model authority, a pointer naming no policy, or a pointer naming a policy that is neither the Page's own anchor nor
 * the canonical anchor above it. Under legacy authority a missing pointer is the legacy state, never broken.
 */
export async function readPointerHealth(crowi: Crowi, evidence: PageVersionEvidence): Promise<PointerHealth> {
  const pointer = evidence.effectiveAccessPolicyId;
  if (!pointer) return readRequestAuthority(crowi).mode === 'model' ? { kind: 'broken', reason: 'pointer-missing' } : { kind: 'healthy' };
  try {
    if (await readOwnAnchorPolicy(crowi, { _id: evidence.pageId, effectiveAccessPolicyId: pointer })) return { kind: 'own-anchor' };
  } catch (err) {
    // The pointer names a row whose stored scope is broken: broken like one that names no policy.
    if (err instanceof SnapshotIntegrityError) return { kind: 'broken', reason: 'policy-missing' };
    throw err;
  }
  const canonical = await resolveNearestAnchor(crowi, evidence.path, { ignoreAnchorPageIds: [objectIdHex(evidence.pageId)] });
  if (canonical.kind !== 'ok') {
    // The ancestors themselves cannot be judged; whether this pointer names anything is still known.
    return (await readCurrentPolicy(crowi, pointer)) ? { kind: 'unknown' } : { kind: 'broken', reason: 'policy-missing' };
  }
  if (canonical.anchor.policy._id.equals(pointer)) return { kind: 'healthy' };
  return (await readCurrentPolicy(crowi, pointer)) ? { kind: 'broken', reason: 'unreachable' } : { kind: 'broken', reason: 'policy-missing' };
}

/**
 * Whether a Page has nothing that says what it followed and its legacy grant restricts it: no pointer and no policy of
 * its own. Re-pointing it could publish what was private, so it is restored from a backup instead.
 */
export async function isRestrictedPageWithoutPolicy(
  crowi: Crowi,
  page: { pageId: Types.ObjectId; effectiveAccessPolicyId: Types.ObjectId | null; grant: unknown },
): Promise<boolean> {
  return !page.effectiveAccessPolicyId && !isLegacyPublicGrant(page.grant) && !(await findPolicyIdOfPage(crowi, page.pageId));
}

export type CanonicalTarget = { kind: 'ok'; policyId: Types.ObjectId; headRevision: string; epoch: number } | { kind: 'unavailable' };

/**
 * The policy a Page belongs under now: the nearest anchor above it, its own (broken) pointer ignored. A broken
 * ancestor makes the answer unavailable; it never falls back to the root.
 */
export async function readCanonicalTarget(crowi: Crowi, evidence: PageVersionEvidence): Promise<CanonicalTarget> {
  const resolved = await resolveNearestAnchor(crowi, evidence.path, { ignoreAnchorPageIds: [objectIdHex(evidence.pageId)] });
  if (resolved.kind !== 'ok' || resolved.anchor.policy.headRevision === null) return { kind: 'unavailable' };
  return {
    kind: 'ok',
    policyId: resolved.anchor.policy._id,
    headRevision: resolved.anchor.policy.headRevision,
    epoch: resolved.anchor.policy.authorizationEpoch,
  };
}

// ---------------------------------------------------------------------------------------------
// Which policies a repair may point a Page at, and whether each may let more people read it
// ---------------------------------------------------------------------------------------------

export type RepairTarget = Readonly<{
  policyId: Types.ObjectId;
  headRevision: string;
  epoch: number;
  source: 'own' | 'inherited';
  access: RecoveryRepairAccess;
  /** The bindings compared; null when they cannot be verified. */
  bindings: readonly CanonicalPageAccessBinding[] | null;
}>;

export type RepairJudgement = {
  targets: readonly RepairTarget[];
  /** The Page's own page-scope policy row, whether or not it can be chosen. */
  ownPolicyId: Types.ObjectId | null;
  /** That row when it cannot be offered as the `own` target, which tells it from a Page with no policy of its own. */
  unusableOwnPolicyId: Types.ObjectId | null;
  /** Set when no target can be offered at all. */
  refused?: 'REPAIR_EVIDENCE_UNPROVEN' | 'REPAIR_RESOLVER_UNAVAILABLE';
};

/** The bindings that decide under a head, or null when the head or its snapshot cannot be verified. */
async function verifiableBindings(crowi: Crowi, head: PolicySnapshotHead): Promise<readonly CanonicalPageAccessBinding[] | null> {
  if (head.headRevision === null || !Number.isInteger(head.authorizationEpoch) || head.authorizationEpoch < 1) return null;
  return readVerifiedBindings(crowi, head);
}

async function bindingsOfPolicy(crowi: Crowi, policyId: Types.ObjectId): Promise<readonly CanonicalPageAccessBinding[] | null> {
  let head: PolicySnapshotHead | null;
  try {
    head = await readCurrentPolicy(crowi, policyId);
  } catch (err) {
    if (err instanceof SnapshotIntegrityError) return null;
    throw err;
  }
  return head ? verifiableBindings(crowi, head) : null;
}

const mayExpand = (before: readonly CanonicalPageAccessBinding[], after: readonly CanonicalPageAccessBinding[]): boolean =>
  computeNonAdminExpandsContracts({ before, after, linkShare: linkShareChange(linkShareOf(before), linkShareOf(after)), retainedReuse: false }).expands;

/** The pointer a marker sealed before its operation, or `unreadable` when it is neither a pointer nor the lack of one. */
function sealedPointerOf(marker: PageAccessTransition): Types.ObjectId | null | 'unreadable' {
  const raw: unknown = marker.sourceDigestInputs.effectiveAccessPolicyId;
  if (!isRecord(raw)) return 'unreadable';
  if (raw.present === false || (raw.present === true && raw.value === null)) return null;
  return raw.present === true && isObjectId(raw.value) ? (raw.value as Types.ObjectId) : 'unreadable';
}

async function canonicalTargetOf(crowi: Crowi, evidence: PageVersionEvidence): Promise<CanonicalTarget> {
  try {
    return await readCanonicalTarget(crowi, evidence);
  } catch (err) {
    if (err instanceof SnapshotIntegrityError) return { kind: 'unavailable' };
    throw err;
  }
}

/**
 * The targets a `repoint-page` / `adopt-marker` repair of one Page can choose, each judged against the policy the Page
 * followed. Nothing is guessed: a marker's operation may have written the pointer part way, so under a marker the
 * pointer it sealed is the one followed, and where that cannot be told every policy the Page may have followed has to
 * be no narrower than a target for it to be applied without an acknowledgement.
 */
export async function judgeRepairTargets(crowi: Crowi, meta: Extract<RecoveryPageMetadata, { kind: 'readable' }>): Promise<RepairJudgement> {
  const evidence = meta.evidence;
  const pointer = evidence.effectiveAccessPolicyId;
  const own = await readOwnPagePolicy(crowi, evidence.pageId);
  // A row too broken to be chosen still has Pages following it.
  const ownPolicyId = own.kind === 'ok' ? own.head._id : own.kind === 'unreadable' ? await findPolicyIdOfPage(crowi, evidence.pageId) : null;

  const sealed = meta.markerMalformed ? 'unreadable' : meta.marker ? sealedPointerOf(meta.marker) : pointer;
  const seen = sealed === 'unreadable' ? pointer : sealed;
  const followed = sealed === 'unreadable' ? null : sealed;
  if (!seen && own.kind === 'none' && !isLegacyPublicGrant(evidence.grant))
    return { targets: [], ownPolicyId, unusableOwnPolicyId: null, refused: 'REPAIR_EVIDENCE_UNPROVEN' };

  const ownBindings = own.kind === 'ok' && !isTopPagePath(evidence.path) ? await verifiableBindings(crowi, own.head) : null;
  const ownHead = own.kind === 'ok' && ownBindings ? own.head : null;
  // The top Page takes no policy of its own, so a row anchored there is not one to mend.
  const unusableOwnPolicyId = ownHead || isTopPagePath(evidence.path) ? null : ownPolicyId;
  const canonical = await canonicalTargetOf(crowi, evidence);
  // Every candidate the Page may have followed; null stands for one that cannot be read.
  const candidates: (readonly CanonicalPageAccessBinding[] | null)[] = [];
  if (followed) candidates.push(await bindingsOfPolicy(crowi, followed));
  else {
    if (sealed === 'unreadable' && pointer) candidates.push(await bindingsOfPolicy(crowi, pointer));
    if (own.kind === 'unreadable') candidates.push(null);
    else if (own.kind === 'ok') candidates.push(await verifiableBindings(crowi, own.head));
    if (canonical.kind === 'ok') candidates.push(await bindingsOfPolicy(crowi, canonical.policyId));
  }
  const judge = (
    policyId: Types.ObjectId,
    headRevision: string,
    epoch: number,
    source: RepairTarget['source'],
    bindings: RepairTarget['bindings'],
  ): RepairTarget => {
    let access: RecoveryRepairAccess = 'may-widen';
    if (followed?.equals(policyId)) access = 'kept';
    else if (bindings && candidates.every((before) => before !== null && !mayExpand(before, bindings))) access = 'not-wider';
    return { policyId, headRevision, epoch, source, access, bindings };
  };

  const ownTarget = ownHead ? judge(ownHead._id, ownHead.headRevision as string, ownHead.authorizationEpoch, 'own', ownBindings) : null;
  // The marker alone is wrong on a Page that follows its own policy both now and before: taking it off is the repair.
  if (ownTarget && pointer?.equals(ownTarget.policyId) && followed?.equals(ownTarget.policyId))
    return { targets: [ownTarget], ownPolicyId, unusableOwnPolicyId };
  if (canonical.kind !== 'ok') {
    return ownTarget && followed
      ? { targets: [ownTarget], ownPolicyId, unusableOwnPolicyId }
      : { targets: [], ownPolicyId, unusableOwnPolicyId, refused: 'REPAIR_RESOLVER_UNAVAILABLE' };
  }
  const inherited = judge(canonical.policyId, canonical.headRevision, canonical.epoch, 'inherited', await bindingsOfPolicy(crowi, canonical.policyId));
  return { targets: ownTarget ? [ownTarget, inherited] : [inherited], ownPolicyId, unusableOwnPolicyId };
}

/** What a preview shows about who can read the Page under one target; null when that could not be counted. */
export type RepairReaders = NonNullable<RecoveryRepairTarget['readers']> | null;

// One below the batch size, so that a capture call reads its users and the row telling whether more follow in one query.
const READER_PAGE = 99;

/**
 * The active users who can read under each target's bindings, without any link claim, and how many of them the other
 * target shuts out. Every active user is read, a batch at a time, and only the counts are kept. The counts are shown
 * and nothing more, so whatever keeps them from being complete yields null instead of failing the preview.
 */
export async function countRepairReaders(crowi: Crowi, targets: readonly (readonly CanonicalPageAccessBinding[] | null)[]): Promise<RepairReaders[]> {
  const uncounted = targets.map(() => null);
  if (targets.every((bindings) => bindings === null)) return uncounted;
  // Only counts are held, so the evidence is bounded by time alone.
  const budget = newCaptureBudget({
    deadline: Date.now() + IMPACT_DEADLINE_MS,
    maxTimeMS: IMPACT_QUERY_MAX_TIME_MS,
    remainingBytes: Number.POSITIVE_INFINITY,
  });
  try {
    const activeRoleIds = new Set<string>();
    let everyoneId: string | null = null;
    for (const bindings of targets) {
      if (!bindings) continue;
      const roleIds = bindings.filter((b) => b.principalType === 'role').map((b) => new Types.ObjectId(b.principalId));
      const captured = await captureBoundPrincipals(crowi, { userIds: [], roleIds, budget });
      if ('incomplete' in captured) return uncounted;
      const { activeRoles, everyone } = captured.principals;
      if (!everyone || !isUsableEveryone(everyone)) return uncounted;
      everyoneId = objectIdHex(everyone._id);
      for (const role of activeRoles) activeRoleIds.add(objectIdHex(role._id));
    }

    const total = targets.map(() => 0);
    const onlyHere = targets.map(() => 0);
    let after: Types.ObjectId | null = null;
    do {
      const page = await captureActiveUsers(crowi, { after, limit: READER_PAGE, budget });
      if (page.incomplete) return uncounted;
      for (const user of page.items) {
        const actor = bindingActorOf({ ...user, userId: objectIdHex(user.userId) }, activeRoleIds, everyoneId);
        const reads = targets.map((bindings) => bindings !== null && evaluateBindingLevel(actor, bindings, null) !== 'none');
        reads.forEach((read, index) => {
          if (!read) return;
          total[index] += 1;
          if (reads.every((other, at) => at === index || !other)) onlyHere[index] += 1;
        });
      }
      after = page.next;
    } while (after);

    const comparable = targets.length > 1 && targets.every((bindings) => bindings !== null);
    return targets.map((bindings, index) =>
      bindings ? { total: total[index], onlyHere: comparable ? onlyHere[index] : null, byLink: linkShareOf(bindings) !== null } : null,
    );
  } catch {
    return uncounted;
  }
}

const HISTORY_ACTIONS = ['install', 'replace', 'remove', 'follow'] as const;

/** What the operator reads to choose a target: the Page's last policy change and how many Pages follow its own policy. */
export async function readRepairEvidence(
  crowi: Crowi,
  input: { pageId: Types.ObjectId; path: string; ownPolicyId: Types.ObjectId | null },
): Promise<Omit<RecoveryRepairEvidence, 'unusableOwnPolicyId'>> {
  const Page = crowi.model('Page');
  const row = (await guarded('page', () =>
    Page.collection.findOne({ _id: input.pageId }, { projection: { pendingHistoryEntry: 1 }, readPreference: 'primary' }),
  )) as { pendingHistoryEntry?: { event?: { kind?: unknown; payload?: { action?: unknown } } } | null } | null;
  const pending = row?.pendingHistoryEntry?.event;
  let action: unknown = pending?.kind === 'access_policy_changed' ? pending.payload?.action : undefined;
  if (action === undefined) {
    const stored = (await guarded('page', () =>
      crowi
        .model('PageHistoryEvent')
        .findOne({ page: input.pageId, kind: 'access_policy_changed' })
        .sort({ sequence: -1 })
        .select({ 'payload.action': 1 })
        .read('primary')
        .lean()
        .exec(),
    )) as { payload?: { action?: unknown } } | null;
    action = stored?.payload?.action;
  }
  const lastChange = HISTORY_ACTIONS.find((candidate) => candidate === action) ?? null;
  const base = segmentBase(input.path);
  const pagesFollowingOwn = input.ownPolicyId
    ? await guarded('page', () =>
        Page.collection.countDocuments(
          {
            // The Page itself and its portal twin are not below it.
            $and: [segmentFilter('path', base || '/'), { path: { $nin: [base, `${base}/`] } }],
            _id: { $ne: input.pageId },
            effectiveAccessPolicyId: input.ownPolicyId,
            redirectTo: null,
            status: { $ne: STATUS_DELETED },
          },
          { readPreference: 'primary' },
        ),
      )
    : 0;
  return { lastChange, pagesFollowingOwn };
}

// ---------------------------------------------------------------------------------------------
// D-6: re-pointing one Page through the coordinator
// ---------------------------------------------------------------------------------------------

export type RepointOutcome =
  /** The child operation finished: re-pointed, or refused before its marker. */
  | { kind: 'terminal'; operation: AuthorizationOperationDocument }
  | { kind: 'pending'; code: 'busy' | 'resolver-unavailable' | 'obligations' | 'resume' }
  | { kind: 'lease-lost' };

/**
 * Re-point one live real Page whose pointer is broken, as a `repoint-one` under the coordinator authorized by the
 * `recovery-pointer` variant. The child operation is begun under an identity derived from the repair, with the
 * repair's correlation stored in the same insert, so a crash anywhere finds the same child isolated from every
 * ordinary resume path. Only the maintenance context (the capability and the repair it names) drives it.
 */
export async function repointSinglePage(
  crowi: Crowi,
  input: {
    repair: OperationHandle;
    pageId: Types.ObjectId;
    path: string;
    observedPointer: Types.ObjectId | null;
    expectedGeneration: number;
    target: { policyId: Types.ObjectId; headRevision: string };
    actorId: Types.ObjectId;
    capability: RecoveryMaintenanceCapability;
    context: DispatchContext;
    claim: (
      operationId: Types.ObjectId,
    ) => Promise<
      | { kind: 'claimed'; operation: AuthorizationOperationDocument; token: string }
      | { kind: 'busy' }
      | { kind: 'terminal'; operation: AuthorizationOperationDocument }
      | { kind: 'missing' }
    >;
  },
): Promise<RepointOutcome> {
  if (!isRecoveryMaintenanceCapability(input.capability) || !input.context.repair) return { kind: 'pending', code: 'busy' };
  const repairId = input.repair.id;
  const intent = buildRecoveryPointerIntent({
    pageId: input.pageId,
    path: input.path,
    observedPointer: input.observedPointer,
    expectedGeneration: input.expectedGeneration,
    target: input.target,
    actorId: input.actorId,
    repairOperationId: repairId,
  });
  if ((await renewOperation(input.repair)) === 'lease-lost') return { kind: 'lease-lost' };
  const begun = await beginAuthorizationOperation(crowi, {
    kind: 'page-transition',
    actorKey: objectIdHex(input.actorId),
    command: REPAIR_CHILD_COMMAND,
    idempotencyKey: repointChildKey(repairId),
    requestFingerprint: childFingerprint(repairId, intent),
    intent,
    owner: `repair:${objectIdHex(repairId)}`,
    repairCorrelation: { repairOperationId: repairId, repairMode: 'maintenance' },
  });
  switch (begun.kind) {
    case 'created':
    case 'resume': {
      const progress = await recordChild(input.repair, begun.operation._id);
      if (progress === 'lease-lost') return { kind: 'lease-lost' };
      const run =
        begun.kind === 'created'
          ? await beginPointerOperation(crowi, begun.operation, begun.token, begun.freshStartPermit, input.context)
          : await reconcilePointerOperation(crowi, begun.operation, begun.token, input.context);
      return afterChildRun(crowi, begun.operation._id, run.outcome);
    }
    case 'replay': {
      const child = await readChild(crowi, input.repair);
      return child ? { kind: 'terminal', operation: child } : { kind: 'pending', code: 'resume' };
    }
    case 'busy': {
      if ((await recordChild(input.repair, begun.operationId)) === 'lease-lost') return { kind: 'lease-lost' };
      const claimed = await input.claim(begun.operationId);
      if (claimed.kind === 'terminal') return { kind: 'terminal', operation: claimed.operation };
      if (claimed.kind !== 'claimed') return { kind: 'pending', code: 'busy' };
      const run = await reconcilePointerOperation(crowi, claimed.operation, claimed.token, input.context);
      return afterChildRun(crowi, begun.operationId, run.outcome);
    }
    default:
      return { kind: 'pending', code: 'busy' };
  }
}

/** The command every child a repair begins is stored under. */
export const REPAIR_CHILD_COMMAND = 'recovery.repoint-page.child';
/** The key the child of one repair is stored under, so a repair finds the child it began. */
export const repointChildKey = (repairId: Types.ObjectId): string => `repair:${objectIdHex(repairId)}:repoint`;

const childFingerprint = (repairId: Types.ObjectId, intent: Record<string, unknown>): string =>
  createHash('sha256')
    .update(JSON.stringify({ command: REPAIR_CHILD_COMMAND, repairOperationId: objectIdHex(repairId), repairMode: 'maintenance', intent }))
    .digest('hex');

async function recordChild(repair: OperationHandle, childId: Types.ObjectId): Promise<'recorded' | 'lease-lost'> {
  if (repair.progress.targetOperationId === objectIdHex(childId)) return 'recorded';
  return advanceOperationProgress(repair, { targetOperationId: objectIdHex(childId) });
}

async function readChild(crowi: Crowi, repair: OperationHandle): Promise<AuthorizationOperationDocument | null> {
  const id = repair.progress.targetOperationId;
  if (typeof id !== 'string' || !Types.ObjectId.isValid(id)) return null;
  return readAuthorizationOperationPrimary(crowi, new Types.ObjectId(id));
}

async function afterChildRun(crowi: Crowi, childId: Types.ObjectId, outcome: ResumeOutcome): Promise<RepointOutcome> {
  if (outcome === 'lease-lost') return { kind: 'lease-lost' };
  const child = await readAuthorizationOperationPrimary(crowi, childId);
  if (!child) return { kind: 'pending', code: 'resume' };
  if (child.state !== 'pending') return { kind: 'terminal', operation: child };
  const progress = readOperationProgress(child);
  if (isRecord(progress.repairObligationCandidate)) return { kind: 'pending', code: 'obligations' };
  if (progress.recovery === 'required') return { kind: 'pending', code: 'resolver-unavailable' };
  return { kind: 'pending', code: 'resume' };
}

// ---------------------------------------------------------------------------------------------
// D-5: a diverged Page written to its operation's fixed final
// ---------------------------------------------------------------------------------------------

export type DivergedRepairResult = 'written' | 'zero-match' | 'lease-lost' | 'marker-conflict' | 'resolver-unavailable' | 'not-repairable';

/**
 * Write one diverged Page of a pending pointer or hierarchy operation to the final its coordinator fixed, under that
 * operation's own marker. The fixed intent, the marker's identity, fence and N + 1, a real Page and every preserved
 * field at its sealed source are checked first; the final comes from the operation's own rule (never from the Page's
 * current path). The write sets only the kind's overwritten fields that the final names, pinned to the raw presence
 * and value of each as observed; a Page that moved since matches nothing and is read once more to say which.
 */
export async function repairDivergedPageUnderAccessTransition(
  crowi: Crowi,
  input: { operationId: Types.ObjectId; token: string; pageId: Types.ObjectId; observed: PageVersionEvidence; capability: RecoveryMaintenanceCapability },
): Promise<DivergedRepairResult> {
  if (!isRecoveryMaintenanceCapability(input.capability)) return 'not-repairable';
  const operation = await readAuthorizationOperationPrimary(crowi, input.operationId);
  if (!operation || operation.state !== 'pending' || operation.lease?.token !== input.token) return 'lease-lost';
  const intent = readPageTransitionIntent(operation);
  if (!intent || (intent.kind !== 'pointer' && intent.kind !== 'hierarchy')) return 'not-repairable';
  const marker = input.observed.accessPolicyTransition;
  if (!markerOwnedBy(marker, input.operationId)) return 'marker-conflict';
  if (!markerFenceMatches(marker, { kind: intent.kind, targetDigest: intent.targetDigest, pageId: input.pageId })) return 'marker-conflict';
  if (input.observed.accessGeneration !== marker.sourceDigestInputs.sourceGeneration + 1 || input.observed.redirectTo !== null) return 'marker-conflict';
  if (!preservedFieldsAtSource(input.observed, marker, intent.kind)) return 'not-repairable';
  const final = await readPointerOperationFinal(crowi, operation, { pageId: input.pageId, evidence: input.observed, marker });
  if (!final) return 'resolver-unavailable';
  if (classifyMarkedPage(input.observed, marker, intent.kind, final) === 'final') return 'written';

  const set: Record<string, unknown> = {};
  for (const field of PAGE_TRANSITION_OVERWRITES[intent.kind]) {
    if (field in final) set[field] = final[field as keyof PageTransitionFinal] ?? null;
  }
  if (Object.keys(set).length === 0) return 'not-repairable';
  if ((await renewLease(crowi, { id: input.operationId, token: input.token })) === 'lease-lost') return 'lease-lost';
  const filter = buildRepairTransitionPredicate({ pageId: input.pageId, marker, kind: intent.kind, observed: input.observed });
  const write = await pageWrite(() => divergedWriter.updateOne(crowi, filter, { $set: set }));
  if (write.matchedCount === 1) return 'written';
  // Read once more: a write whose answer was lost shows the final; anything else is reported, never retried here.
  const after = await readRecoveryPageMetadata(crowi, input.pageId);
  if (after.kind === 'readable' && after.marker && markerOwnedBy(after.marker, input.operationId)) {
    if (classifyMarkedPage(after.evidence, after.marker, intent.kind, final) === 'final') return 'written';
  }
  return 'zero-match';
}

// ---------------------------------------------------------------------------------------------
// D-8: taking over a marker no known operation can finish
// ---------------------------------------------------------------------------------------------

/** The rule digest of an adopting repair: what it adopts and where it re-points to, never a value read off the Page later. */
export const adoptTargetDigest = (input: {
  pageId: Types.ObjectId;
  oldOperationId: Types.ObjectId;
  targetPolicyId: Types.ObjectId;
  expectedRevision: string;
  expectedEpoch: number;
  expectedGeneration: number;
}): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        'recovery-adopt-v1',
        'adopt-marker',
        objectIdHex(input.pageId),
        objectIdHex(input.oldOperationId),
        objectIdHex(input.targetPolicyId),
        input.expectedRevision,
        input.expectedEpoch,
        input.expectedGeneration,
      ]),
    )
    .digest('hex');

/** The marker an adopting repair places: its own operation id, the pointer kind, the fence of its rule over the sealed source. */
export function buildAdoptionMarker(input: {
  repairOperationId: Types.ObjectId;
  pageId: Types.ObjectId;
  targetDigest: string;
  source: PageTransitionSourceDigestInputs;
}): PageAccessTransition {
  return {
    operationId: input.repairOperationId,
    kind: 'pointer',
    fence: computeFence({
      operationId: input.repairOperationId,
      kind: 'pointer',
      targetDigest: input.targetDigest,
      pageId: input.pageId,
      sourceDigestInputs: input.source,
    }),
    sourceDigestInputs: input.source,
  } as PageAccessTransition;
}

/** The sealed source an adopting repair seals: the Page's own state now, at the observed generation G. */
// Accepted limit: the pointer sealed here may be half-written, and a second adoption would trust it if this repair stopped before its pointer write and lost its row too (two lost operation rows).
export const adoptionSourceOf = (evidence: PageVersionEvidence, generation: number): PageTransitionSourceDigestInputs => ({
  ...sourceDigestInputsOf(evidence),
  sourceGeneration: generation,
});

export type AdoptResult = 'adopted' | 'already-adopted' | 'zero-match';

/**
 * One compare-and-set from the old marker to the repair's own: pinned to the Page, the observed generation G and the
 * old marker's opaque operation id (never to the rest of the old marker, which may be unreadable), it writes the
 * repair's pointer marker and G + 1. A lost answer is told apart by reading back the repair's own marker at G + 1.
 */
export async function adoptOrphanPageMarker(
  crowi: Crowi,
  input: {
    pageId: Types.ObjectId;
    oldOperationId: Types.ObjectId;
    observedGeneration: number;
    marker: PageAccessTransition;
    capability: RecoveryMaintenanceCapability;
    renew: () => Promise<'ok' | 'lease-lost'>;
  },
): Promise<AdoptResult | 'lease-lost'> {
  if (!isRecoveryMaintenanceCapability(input.capability)) return 'zero-match';
  if (!Number.isSafeInteger(input.observedGeneration + 2)) return 'zero-match';
  if ((await input.renew()) === 'lease-lost') return 'lease-lost';
  const filter: Record<string, unknown> = {
    _id: input.pageId,
    accessGeneration: input.observedGeneration,
    'accessPolicyTransition.operationId': input.oldOperationId,
  };
  const write = await pageWrite(() =>
    adoptWriter.updateOne(crowi, filter, { $set: { accessPolicyTransition: input.marker, accessGeneration: input.observedGeneration + 1 } }),
  );
  if (write.matchedCount === 1) return 'adopted';
  const after = await readRecoveryPageMetadata(crowi, input.pageId);
  if (
    after.kind === 'readable' &&
    after.marker &&
    markerOwnedBy(after.marker, input.marker.operationId) &&
    after.marker.fence === input.marker.fence &&
    after.evidence.accessGeneration === input.observedGeneration + 1
  )
    return 'already-adopted';
  return 'zero-match';
}

/** Whether a marker is a creation's: a creation is always its own owner's to publish or cancel. */
export const isCreationMarker = (marker: { kind?: unknown } | null | undefined): boolean => marker?.kind === CREATION_MARKER_KIND;
