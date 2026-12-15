import { createHash } from 'node:crypto';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { CREATION_MARKER_KIND, type PageAccessTransition, type PageTransitionSourceDigestInputs } from 'src/models/access-components';
import { AuthorizationModelError, AuthorizationModelOperationalError, guarded, isObjectId, isRecord } from 'src/models/authorization-model-support';
import {
  type AuthorizationOperationDocument,
  isRecoveryMaintenanceCapability,
  type RecoveryMaintenanceCapability,
  readAuthorizationOperationPrimary,
  renewLease,
} from 'src/models/authorization-operation';
import { objectIdHex } from 'src/models/page-access-canonical';
import { readCurrentPolicy } from 'src/models/page-access-policy';
import { STATUS_DELETED } from 'src/models/page-visibility';
import { acquirePageWriteSite, PageWriteBoundaryError } from 'src/models/page-write-site';
import {
  buildRawPageWriteSnapshot,
  PageEvidenceMalformedError,
  type PageVersionEvidence,
  readRequestAuthority,
} from 'src/service/page-authorization-evaluator';
import { readOwnAnchorPolicy, resolveNearestAnchor } from './anchor-resolver';
import {
  advanceOperationProgress,
  beginAuthorizationOperation,
  type DispatchContext,
  type OperationHandle,
  type ResumeOutcome,
  readOperationProgress,
  renewOperation,
} from './authorization-operations';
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
const METADATA_PROJECTION = {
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
    crowi.model('Page').collection.findOne({ _id: pageId }, { projection: METADATA_PROJECTION, readPreference: 'primary' }),
  )) as Record<string, unknown> | null;
  if (!row) return { kind: 'missing' };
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
  const own = await readOwnAnchorPolicy(crowi, { _id: evidence.pageId, effectiveAccessPolicyId: pointer });
  if (own) return { kind: 'own-anchor' };
  const canonical = await resolveNearestAnchor(crowi, evidence.path, { ignoreAnchorPageIds: [objectIdHex(evidence.pageId)] });
  if (canonical.kind !== 'ok') {
    // The ancestors themselves cannot be judged; whether this pointer names anything is still known.
    return (await readCurrentPolicy(crowi, pointer)) ? { kind: 'unknown' } : { kind: 'broken', reason: 'policy-missing' };
  }
  if (canonical.anchor.policy._id.equals(pointer)) return { kind: 'healthy' };
  return (await readCurrentPolicy(crowi, pointer)) ? { kind: 'broken', reason: 'unreachable' } : { kind: 'broken', reason: 'policy-missing' };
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
    idempotencyKey: `repair:${objectIdHex(repairId)}:repoint`,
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
      return retireAfterRepoint(crowi, input, await afterChildRun(crowi, begun.operation._id, run.outcome));
    }
    case 'replay': {
      const child = await readChild(crowi, input.repair);
      return child ? retireAfterRepoint(crowi, input, { kind: 'terminal', operation: child }) : { kind: 'pending', code: 'resume' };
    }
    case 'busy': {
      if ((await recordChild(input.repair, begun.operationId)) === 'lease-lost') return { kind: 'lease-lost' };
      const claimed = await input.claim(begun.operationId);
      if (claimed.kind === 'terminal') return retireAfterRepoint(crowi, input, { kind: 'terminal', operation: claimed.operation });
      if (claimed.kind !== 'claimed') return { kind: 'pending', code: 'busy' };
      const run = await reconcilePointerOperation(crowi, claimed.operation, claimed.token, input.context);
      return retireAfterRepoint(crowi, input, await afterChildRun(crowi, begun.operationId, run.outcome));
    }
    default:
      return { kind: 'pending', code: 'busy' };
  }
}

/**
 * A Page that now follows another policy loses its link claims. A retirement that could not finish leaves the repair
 * pending, and a resume retires again: the claims never outlive a result that says the Page was repaired.
 */
export async function retireAfterRepoint(
  crowi: Crowi,
  input: { pageId: Types.ObjectId; observedPointer: Types.ObjectId | null; target: { policyId: Types.ObjectId }; actorId: Types.ObjectId },
  outcome: RepointOutcome,
): Promise<RepointOutcome> {
  if (outcome.kind !== 'terminal' || outcome.operation.state !== 'succeeded') return outcome;
  if (input.observedPointer?.equals(input.target.policyId)) return outcome;
  return (await retirePolicyChangedLinkClaims(crowi, input.pageId, input.actorId)) ? outcome : { kind: 'pending', code: 'obligations' };
}

/**
 * Retire the link claims of a Page a repair moved to another policy (only under model authority, where claims grant).
 * `false` when some were left: the caller keeps its repair pending and retires again.
 */
export async function retirePolicyChangedLinkClaims(crowi: Crowi, pageId: Types.ObjectId, actorId: Types.ObjectId): Promise<boolean> {
  if (readRequestAuthority(crowi).mode !== 'model') return true;
  const { retireLinkClaims } = await import('./link-share');
  return (await retireLinkClaims(crowi, { pageIds: [pageId], rule: 'policy-changed', actorId })).kind === 'complete';
}

/** The command every child a repair begins is stored under. */
export const REPAIR_CHILD_COMMAND = 'recovery.repoint-page.child';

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
