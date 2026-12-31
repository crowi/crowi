import { type BatchMoveEntry, type BatchMoveResult, type BatchMoveStatus } from '@crowi/api-contract';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { nullOrValue, type PageAccessTransition } from 'src/models/access-components';
import { canonicalJson, isRecord, sha256Hex } from 'src/models/authorization-model-support';
import {
  type AuthorizationOperationDocument,
  readAuthorizationOperationByIdentity,
  readAuthorizationOperationPrimary,
  readPrimaryServerTime,
  readRepairCorrelation,
} from 'src/models/authorization-operation';
import {
  type BatchMovePageDocument,
  createBatchMoveRows,
  findBatchMoveMoverFrom,
  type NewBatchMoveEntry,
  type NewBatchMovePage,
  readBatchMoveEntries,
  readBatchMovePage,
  readBatchMovePages,
  updateBatchMovePage,
} from 'src/models/batch-move';
import type { PageDocument } from 'src/models/page';
import { isLowercaseObjectIdHex, objectIdHex } from 'src/models/page-access-canonical';
import { SnapshotIntegrityError } from 'src/models/page-access-grant';
import { type PolicySnapshotHead, readCurrentPolicy } from 'src/models/page-access-policy';
import type { PageHistoryEventSource } from 'src/models/page-history-event';
import type { PageHistoryOperationDocument } from 'src/models/page-history-operation';
import { STATUS_DELETED } from 'src/models/page-visibility';
import { readPointerOperationGate } from 'src/models/pointer-operation-gate';
import type { UserDocument } from 'src/models/user';
import type { PageVersionEvidence } from 'src/service/page-authorization-evaluator';
import { runJointRenameEffects } from 'src/service/page-history/commands/rename';
import { jointSubtreeGroupOperationId } from 'src/service/page-history/commands/subtree-rename';
import {
  completeJointChildOperation,
  createJointChildOperation,
  hasOperationCompletionEvidence,
  recordJointChildProgress,
  sealJointChildSource,
} from 'src/service/page-history/operation';
import { enterJointTransition, exitJointTransition, type JointTransitionFinal } from 'src/service/page-history/transition';
import { createLogger } from 'src/util/logger';
import { indexPageInSearchByIdStrict } from 'src/util/page-search-index';
import { authorizeStructuralPolicy, isWithinSegment, type RegionMember, type StructuralTarget, scanRegion, segmentBase, segmentRegex } from './anchor-resolver';
import {
  type AuthorizationOperationDispatcher,
  beginAuthorizationOperation,
  createDefaultAuthorizationPorts,
  type DispatchContext,
  readOperationProgress,
} from './authorization-operations';
import {
  assertBatchMoveNotBusy,
  type BatchMovePlan,
  type BatchPlanRefusal,
  batchPrefixesOf,
  planBatchMove,
  verifyBatchPreviewToken,
} from './batch-move-planner';
import { readEffectiveBindings } from './default-overlay';
import {
  createVacatedStub,
  failureCodeOf,
  finishDeletedPage,
  finishDeletedPages,
  hierarchyRequestFingerprint,
  loadActor,
  markRedirectStub,
  readChild,
  removeSealedStub,
  unmarkRedirectStub,
} from './hierarchy-operations';
import {
  acquireJointHierarchyContext,
  JOINT_CHILD_COMMAND_OF,
  jointChildIdentity,
  jointHierarchyPredicate,
  listJointChildren,
  markerMatchesSealed,
  progressOf,
  readSealedSource,
  sealedSourceMatches,
  sealSourceOf,
  settleJointChildrenAfterParent,
} from './joint-hierarchy';
import { readEvidence, resolveScope } from './move-preview';
import { classifyMarkedPage, clearPageAccessTransition, markerOwnedBy, type PageTransitionFinal } from './page-transition';
import {
  beginPointerOperation,
  type ExtensionMarkedPage,
  type HierarchyOperationExtension,
  isHierarchyExtensionRegistered,
  type PointerExecution,
  reconcilePointerOperation,
  registerHierarchyOperationExtension,
  resumeExpiredHierarchyHolder,
} from './pointer-operation';

/**
 * A batch move as one extension of the pointer operation coordinator: the plan's Pages are sealed together, moved in
 * dependency order, and released with their history. Nothing here writes a permission field, so however a batch ends,
 * every Page is read by the same people as before. Per-Page state lives in `batch_move_pages`, never in the operation.
 */

export const BATCH_MOVE_COMMAND = 'pages.hierarchy.batch-move';
export const BATCH_MOVE_MODE = 'batch-move';
export const BATCH_MOVE_REQUEST_BUDGET_MS = 25_000;

/** How many policies one MANAGE decision covers between two lease renewals. */
const STRUCTURAL_CHECK_BATCH = 20;

const logger = createLogger('crowi:service:page-access:batch-move');

interface StoredBatch {
  actorId: Types.ObjectId;
  source: PageHistoryEventSource;
  previewToken: string;
  targetDigest: string;
  entryCount: number;
  pageCount: number;
}

function readStoredBatch(operation: Pick<AuthorizationOperationDocument, 'intent'>): StoredBatch | null {
  const intent = operation.intent;
  if (!isRecord(intent) || !isRecord(intent.batch) || !isRecord(intent.pointer)) return null;
  const { previewToken, targetDigest, entryCount, pageCount } = intent.batch;
  const actorId = isLowercaseObjectIdHex(intent.pointer.actorId) ? new Types.ObjectId(intent.pointer.actorId as string) : null;
  if (!actorId || typeof previewToken !== 'string' || typeof targetDigest !== 'string') return null;
  if (typeof entryCount !== 'number' || typeof pageCount !== 'number') return null;
  const source = typeof intent.pointer.source === 'string' ? (intent.pointer.source as PageHistoryEventSource) : 'system';
  return { actorId, source, previewToken, targetDigest, entryCount, pageCount };
}

const transitionDigestOf = (operation: AuthorizationOperationDocument): string =>
  isRecord(operation.intent) && isRecord(operation.intent.transition) && typeof operation.intent.transition.targetDigest === 'string'
    ? operation.intent.transition.targetDigest
    : '';

/** What the rows must say: a batch whose rows are short or differ from what was accepted is never run. */
function rowsDigest(entries: readonly NewBatchMoveEntry[], pages: readonly Pick<NewBatchMovePage, 'pageId' | 'role' | 'fromPath' | 'toPath'>[]): string {
  const entryRows = [...entries]
    .sort((a, b) => a.index - b.index)
    .map((entry) => [entry.index, entry.fromPath, entry.toPath, entry.includeDescendants, entry.createRedirect, entry.pageCount]);
  const pageRows = pages
    .map((page) => [objectIdHex(page.pageId), page.role, page.fromPath, page.toPath])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return sha256Hex(canonicalJson(['batch-move-v1', entryRows, pageRows]));
}

/** A backlink index keyed by path only follows a move when the Page is announced; a stub left behind stands in for it. */
async function announceMoved(crowi: Crowi, page: PageDocument, actorId: Types.ObjectId): Promise<void> {
  const Page = crowi.model('Page');
  const populated = await Page.populatePageData(page, null);
  crowi.event('Page').emit('update', populated, await loadActor(crowi, actorId));
}

/** What a Page sealed here ends at when it has not moved: its own values, and whatever path it has now. */
const inPlaceFinal = (marker: PageAccessTransition, path: string): PageTransitionFinal => ({
  path,
  status: nullOrValue(marker.sourceDigestInputs.status),
  effectiveAccessPolicyId: nullOrValue(marker.sourceDigestInputs.effectiveAccessPolicyId),
});

const moverFinal = (marker: PageAccessTransition, toPath: string): PageTransitionFinal => ({
  ...inPlaceFinal(marker, toPath),
  authorizationPath: toPath,
});

async function finalOfPage(crowi: Crowi, operation: AuthorizationOperationDocument, page: ExtensionMarkedPage): Promise<PageTransitionFinal | null> {
  if (page.evidence.redirectTo !== null) return inPlaceFinal(page.marker, page.marker.sourceDigestInputs.path);
  const child = await readChild(crowi, operation._id, 'subtree-member', page.pageId);
  return child?.toPath ? moverFinal(page.marker, child.toPath) : null;
}

// ---------------------------------------------------------------------------------------------
// The re-check under the gate
// ---------------------------------------------------------------------------------------------

type Renew = () => Promise<'ok' | 'lease-lost'>;
type Recheck = Awaited<ReturnType<HierarchyOperationExtension['recheck']>>;

/** `before-mark`: the rows are complete, the plan is still the accepted one, and every child is sealed on it. */
async function sealBatch(crowi: Crowi, operation: AuthorizationOperationDocument, batch: StoredBatch, renew: Renew): Promise<Recheck> {
  const stale = { ok: false as const, code: 'preview-stale' };
  const entries = await readBatchMoveEntries(crowi, operation._id);
  const rows = await readBatchMovePages(crowi, operation._id);
  const movers = rows.filter((row) => row.role === 'mover');
  if (entries.length !== batch.entryCount || movers.length !== batch.pageCount || rowsDigest(entries, rows) !== batch.targetDigest) return stale;
  const actor = await loadActor(crowi, batch.actorId);
  if (!actor) return { ok: false, code: 'page-hidden' };
  const planned = await planBatchMove(crowi, {
    actor,
    moves: entries.map((entry) => entry.request as BatchMoveEntry),
    onEntry: async () => (await renew()) !== 'lease-lost',
  });
  if (!planned.ok) {
    if (planned.refusal.status === 'stopped') return { ok: 'wait' };
    return planned.refusal.status === 409 && planned.refusal.code === 'PAGE_TRANSITION_IN_PROGRESS'
      ? { ok: false, code: 'page-transition-in-progress' }
      : stale;
  }
  if (planned.plan.conflicts.length > 0 || !verifyBatchPreviewToken(planned.plan, batch.previewToken)) return stale;

  const fingerprint = operation.requestFingerprint;
  const historyRoot = await createJointChildOperation(crowi, {
    actor: batch.actorId,
    command: JOINT_CHILD_COMMAND_OF['subtree-root'],
    ...jointChildIdentity(operation._id, 'subtree-root', null),
    requestFingerprint: fingerprint,
    parentAuthorizationOperationId: operation._id,
    memberPageIds: movers.map((row) => row.pageId),
    subtreeTargets: movers.map((row) => ({ pageId: row.pageId, fromPath: row.fromPath, toPath: row.toPath })),
    groupOperationId: jointSubtreeGroupOperationId(operation._id),
    source: batch.source,
  });

  const moverChildren = new Map<string, Types.ObjectId>();
  const seal = async (row: BatchMovePageDocument, child: PageHistoryOperationDocument, evidence: PageVersionEvidence): Promise<boolean> => {
    const sealed = readSealedSource((await sealJointChildSource(crowi, child, sealSourceOf(evidence)))?.sealedSource);
    if (!sealed) return false;
    const raw = (stored: { present: boolean; value?: unknown }) => (stored.present ? (stored.value ?? null) : null);
    const hex = (id: Types.ObjectId | null) => (id ? objectIdHex(id) : null);
    return (
      sealed.generation === row.expected.generation &&
      sealed.path === row.expected.path &&
      raw(sealed.revision) === hex(row.expected.revision) &&
      raw(sealed.currentRevision) === hex(row.expected.currentRevision) &&
      (raw(sealed.collabLifecycleVersion) ?? 0) === row.expected.collabLifecycleVersion
    );
  };

  for (const row of movers) {
    if ((await renew()) === 'lease-lost') return { ok: 'wait' };
    const evidence = await readEvidence(crowi, row.pageId);
    if (!evidence || evidence === 'malformed') return stale;
    const status = nullOrValue(evidence.raw.status);
    const child = await createJointChildOperation(crowi, {
      actor: batch.actorId,
      command: JOINT_CHILD_COMMAND_OF['subtree-member'],
      ...jointChildIdentity(operation._id, 'subtree-member', row.pageId),
      requestFingerprint: fingerprint,
      parentAuthorizationOperationId: operation._id,
      parentHistoryOperationId: historyRoot._id,
      page: row.pageId,
      fromPath: row.fromPath,
      toPath: row.toPath,
      fromStatus: status,
      fromStatusPresent: evidence.raw.status.present,
      toStatus: status,
      createRedirect: entries[row.entryIndex].createRedirect && !row.toPath.endsWith('/'),
      source: batch.source,
    });
    moverChildren.set(row.toPath, child._id);
    if (!(await seal(row, child, evidence))) return stale;
  }

  for (const row of rows.filter((candidate) => candidate.role === 'stub')) {
    if ((await renew()) === 'lease-lost') return { ok: 'wait' };
    const evidence = await readEvidence(crowi, row.pageId);
    const moverChildId = moverChildren.get(row.fromPath);
    if (!evidence || evidence === 'malformed' || evidence.redirectTo === null || !moverChildId) return stale;
    const child = await createJointChildOperation(crowi, {
      actor: batch.actorId,
      command: JOINT_CHILD_COMMAND_OF['stub-cleanup'],
      ...jointChildIdentity(operation._id, 'stub-cleanup', row.pageId),
      requestFingerprint: fingerprint,
      parentAuthorizationOperationId: operation._id,
      parentHistoryOperationId: moverChildId,
      page: row.pageId,
      fromPath: row.fromPath,
      source: batch.source,
    });
    if (!(await seal(row, child, evidence))) return stale;
  }
  return { ok: true };
}

/** `after-mark`: every member is sealed exactly as recorded, nothing else is at a destination, and MANAGE still holds. */
async function checkSealed(crowi: Crowi, operation: AuthorizationOperationDocument, batch: StoredBatch, renew: Renew): Promise<Recheck> {
  const stale = { ok: false as const, code: 'preview-stale' };
  const sealedIds: Types.ObjectId[] = [];
  const finalPaths: string[] = [];
  const pointers = new Map<string, Types.ObjectId>();
  const moving: { pageId: Types.ObjectId; fromPath: string; toPath: string; pointer: Types.ObjectId }[] = [];
  for (const child of await listJointChildren(crowi, operation._id)) {
    if (!child.page || child.command === 'hierarchy_subtree_rename') continue;
    if ((await renew()) === 'lease-lost') return { ok: 'wait' };
    const stub = child.command === 'hierarchy_stub_cleanup';
    const sealed = readSealedSource(child.sealedSource);
    const evidence = await readEvidence(crowi, child.page);
    if (!sealed || !evidence || evidence === 'malformed') return stale;
    const marker = evidence.accessPolicyTransition;
    if (stub && marker && !markerOwnedBy(marker, operation._id)) return { ok: 'wait' };
    if (!marker || !markerOwnedBy(marker, operation._id) || !markerMatchesSealed(marker, sealed)) return stale;
    if (!sealedSourceMatches({ ...sealed, generation: sealed.generation + 1 }, evidence)) return stale;
    sealedIds.push(child.page);
    if (!stub && child.toPath) finalPaths.push(child.toPath);
    const pointer = nullOrValue(marker.sourceDigestInputs.effectiveAccessPolicyId);
    if (pointer) pointers.set(objectIdHex(pointer), pointer);
    if (pointer && !stub && child.fromPath && child.toPath) moving.push({ pageId: child.page, fromPath: child.fromPath, toPath: child.toPath, pointer });
  }
  const Page = crowi.model('Page');
  const outsider = await Page.collection.findOne(
    { path: { $in: finalPaths }, _id: { $nin: sealedIds } },
    { projection: { _id: 1 }, readPreference: 'primary' },
  );
  if (outsider) return stale;
  const twins = finalPaths.filter((path) => segmentBase(path) !== '').map((path) => (path.endsWith('/') ? path.slice(0, -1) : `${path}/`));
  const twin = await Page.collection.findOne(
    { path: { $in: twins }, redirectTo: null, _id: { $nin: sealedIds } },
    { projection: { _id: 1 }, readPreference: 'primary' },
  );
  if (twin) return stale;

  // Every policy read follows a renewal: there may be as many policies as Pages, and a re-check that outlives its
  // lease would start over, and fail the same way, on every resume.
  const heads = new Map<string, PolicySnapshotHead>();
  for (const [hex, pointer] of pointers) {
    if ((await renew()) === 'lease-lost') return { ok: 'wait' };
    const head = await readCurrentPolicy(crowi, pointer);
    if (!head) return { ok: false, code: 'policy-unusable' };
    heads.set(hex, head);
  }
  // Which Page a policy is anchored to never changes; its bindings do, and are read last.
  const anchors = moving.filter((page) => heads.get(objectIdHex(page.pointer))?.anchorPageId?.equals(page.pageId));

  // The destination a Page lands in may have stopped being the actor's to move into since the re-plan.
  const entries = await readBatchMoveEntries(crowi, operation._id);
  for (const entry of entries) {
    if ((await renew()) === 'lease-lost') return { ok: 'wait' };
    const scope = await resolveScope(crowi, entry.toPath, batch.actorId, sealedIds);
    if (!scope.ok) return { ok: false, code: 'policy-unusable' };
    if (scope.read !== 'allow') return { ok: false, code: 'page-hidden' };
    if (scope.edit !== 'allow') return { ok: false, code: 'structural-forbidden' };
  }
  const arrived = await pagesArrivedSinceThePlan(crowi, entries, anchors, sealedIds, renew);
  if (arrived === 'lease-lost') return { ok: 'wait' };
  if (arrived) return stale;

  const targets: StructuralTarget[] = [];
  for (const pointer of pointers.values()) {
    if ((await renew()) === 'lease-lost') return { ok: 'wait' };
    const head = await readCurrentPolicy(crowi, pointer);
    if (!head) return { ok: false, code: 'policy-unusable' };
    if ((await renew()) === 'lease-lost') return { ok: 'wait' };
    try {
      targets.push({ policy: head, bindings: await readEffectiveBindings(crowi, head) });
    } catch (err) {
      if (err instanceof SnapshotIntegrityError) return { ok: false, code: 'policy-unusable' };
      throw err;
    }
  }
  let decided: Awaited<ReturnType<typeof authorizeStructuralPolicy>> = { kind: 'allow' };
  for (let i = 0; i < targets.length && decided.kind === 'allow'; i += STRUCTURAL_CHECK_BATCH) {
    if ((await renew()) === 'lease-lost') return { ok: 'wait' };
    decided = await authorizeStructuralPolicy(crowi, { actorId: batch.actorId, targets: targets.slice(i, i + STRUCTURAL_CHECK_BATCH) });
  }
  if (decided.kind === 'unavailable') return { ok: false, code: 'policy-unusable' };
  if (decided.kind === 'deny') return { ok: false, code: decided.decision === 'deny-forbidden' ? 'structural-forbidden' : 'page-hidden' };
  return { ok: true };
}

/**
 * Whether a Page the plan does not move was published where it changes what the plan was accepted on: inside a folder
 * that moves whole, or in the region of an anchor that moves, where it is now or where it lands.
 */
async function pagesArrivedSinceThePlan(
  crowi: Crowi,
  entries: readonly NewBatchMoveEntry[],
  anchors: readonly { pageId: Types.ObjectId; fromPath: string; toPath: string; pointer: Types.ObjectId }[],
  sealedIds: readonly Types.ObjectId[],
  renew: Renew,
): Promise<boolean | 'lease-lost'> {
  const moving = new Set(sealedIds.map(objectIdHex));
  for (const entry of entries) {
    if (!entry.includeDescendants) continue;
    if ((await renew()) === 'lease-lost') return 'lease-lost';
    const left = await crowi
      .model('Page')
      .collection.findOne(
        { path: { $regex: segmentRegex(entry.fromPath) }, redirectTo: null, status: { $ne: STATUS_DELETED }, _id: { $nin: [...sealedIds] } },
        { projection: { _id: 1 }, readPreference: 'primary' },
      );
    if (left) return true;
  }
  for (const anchor of anchors) {
    for (const rootPath of [anchor.fromPath, anchor.toPath]) {
      let after: Types.ObjectId | null = null;
      for (;;) {
        if ((await renew()) === 'lease-lost') return 'lease-lost';
        const region = await scanRegion(crowi, { rootPath, rootPageId: anchor.pageId, excludeNestedAnchors: true, after });
        // A Page that stays is as it was only if the anchor governs it afterwards exactly when it already follows it.
        const changed = region.members.some(
          (member) =>
            member.kind === 'page' &&
            !moving.has(objectIdHex(member._id)) &&
            isWithinSegment(member.path, anchor.toPath) !== !!member.effectiveAccessPolicyId?.equals(anchor.pointer),
        );
        if (changed) return true;
        if (!region.next) break;
        after = region.next;
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// Moving one Page
// ---------------------------------------------------------------------------------------------

/** Move one Page whose path is free: the stubs in its way, the path, the effects, the redirect, then its row. */
async function moveRow(crowi: Crowi, operation: AuthorizationOperationDocument, batch: StoredBatch, row: BatchMovePageDocument): Promise<'done' | 'conflict'> {
  const child = await readChild(crowi, operation._id, 'subtree-member', row.pageId);
  const evidence = await readEvidence(crowi, row.pageId);
  if (!child || !evidence || evidence === 'malformed') return 'conflict';
  const marker = evidence.accessPolicyTransition;
  if (!marker || !markerOwnedBy(marker, operation._id)) return 'conflict';
  const context = acquireJointHierarchyContext({ parent: operation, child, page: { pageId: row.pageId, marker, evidence } });
  if (!context) return 'conflict';
  const final = moverFinal(marker, child.toPath as string) as JointTransitionFinal;

  const stubs = (await crowi
    .model('PageHistoryOperation')
    .find({ parentAuthorizationOperationId: operation._id, parentHistoryOperationId: child._id, command: 'hierarchy_stub_cleanup' })
    .read('primary')
    .exec()) as PageHistoryOperationDocument[];
  for (const stub of stubs) {
    if ((await removeSealedStub(crowi, operation, stub)) === 'conflict') return 'conflict';
    await updateBatchMovePage(crowi, { batchId: operation._id, pageId: stub.page as Types.ObjectId, role: 'stub', status: 'deleted' });
  }

  if (evidence.path !== final.path) {
    const written = await enterJointTransition(crowi, context, { final, advanceEpoch: true });
    if (written !== 'written') {
      const reread = await readEvidence(crowi, row.pageId);
      if (!reread || reread === 'malformed' || reread.path !== final.path) return 'conflict';
    }
  }

  const fromPath = child.fromPath as string;
  if (typeof progressOf(child).stubCreated !== 'boolean') {
    await runJointRenameEffects(crowi, { pageId: row.pageId, fromPath, toPath: final.path });
    const sealedPath = readSealedSource(child.sealedSource)?.authorizationPath;
    await createVacatedStub(crowi, {
      h: { actorId: batch.actorId, authority: 'model' },
      child,
      sourcePointer: nullOrValue(marker.sourceDigestInputs.effectiveAccessPolicyId),
      sourceAuthorizationPath: sealedPath?.present && typeof sealedPath.value === 'string' ? sealedPath.value : null,
    });
  }
  const recorded = progressOf((await readChild(crowi, operation._id, 'subtree-member', row.pageId)) ?? child);
  const created = recorded.stubCreated === true;
  await updateBatchMovePage(crowi, {
    batchId: operation._id,
    pageId: row.pageId,
    role: 'mover',
    status: 'moved',
    post: {
      path: final.path,
      generation: row.expected.generation + 1,
      revision: evidence.revision,
      pointer: nullOrValue(marker.sourceDigestInputs.effectiveAccessPolicyId),
      status: final.status,
    },
    redirectStubId: created && isLowercaseObjectIdHex(recorded.stubId) ? new Types.ObjectId(recorded.stubId as string) : null,
    redirectPath: created ? fromPath : null,
  });
  return 'done';
}

/** Move a Page after every Page that still occupies its destination, one explicit stack, each renewing the lease. */
async function moveWithDependencies(
  crowi: Crowi,
  operation: AuthorizationOperationDocument,
  batch: StoredBatch,
  first: BatchMovePageDocument,
  member: { renew: Renew; expired(): boolean },
): Promise<'written' | 'conflict' | 'pending' | 'lease-lost'> {
  const stack = [first];
  while (stack.length > 0) {
    const top = stack[stack.length - 1];
    const dependency = await findBatchMoveMoverFrom(crowi, operation._id, top.toPath);
    if (dependency && !dependency.pageId.equals(top.pageId) && dependency.status === 'planned') {
      if (stack.some((row) => row.pageId.equals(dependency.pageId))) return 'conflict';
      stack.push(dependency);
      continue;
    }
    if ((await member.renew()) === 'lease-lost') return 'lease-lost';
    if (member.expired()) return 'pending';
    if ((await moveRow(crowi, operation, batch, top)) === 'conflict') return 'conflict';
    stack.pop();
  }
  return 'written';
}

// ---------------------------------------------------------------------------------------------
// Release
// ---------------------------------------------------------------------------------------------

/** One moved Page's release: its `page_renamed` entry and its marker in one write. */
async function releaseMover(
  crowi: Crowi,
  operation: AuthorizationOperationDocument,
  batch: StoredBatch,
  page: ExtensionMarkedPage & { final: PageTransitionFinal },
): Promise<'released' | 'pending' | 'conflict'> {
  if (page.evidence.redirectTo !== null) return 'conflict';
  const row = await readBatchMovePage(crowi, operation._id, page.pageId);
  const child = await readChild(crowi, operation._id, 'subtree-member', page.pageId);
  const root = await readChild(crowi, operation._id, 'subtree-root', null);
  if (!row || !child || !root?.groupOperationId) return 'conflict';
  const context = acquireJointHierarchyContext({ parent: operation, child, page });
  if (!context) return 'conflict';

  // A Page without history gets no event, so what proves its release is recorded before the marker goes.
  const tracked = (await crowi.model('Page').findById(page.pageId).select('historyTracking').read('primary').lean().exec()) as {
    historyTracking?: { state?: string | null } | null;
  } | null;
  const untracked = tracked?.historyTracking?.state !== 'ready';
  if (untracked) await recordJointChildProgress(crowi, child, { releaseUntracked: true });

  const redirectCreated = progressOf(child).stubCreated === true;
  const fromPath = child.fromPath as string;
  const toPath = child.toPath as string;
  const released = await exitJointTransition(crowi, context, {
    actor: batch.actorId,
    source: batch.source,
    eventOperationId: root.groupOperationId,
    final: page.final as JointTransitionFinal,
    event: { kind: 'page_renamed', payload: { fromPath, toPath, redirectCreated, subtree: row.subtree } },
  });
  if (released.status === 'contended') return 'pending';
  if (released.status !== 'committed') return 'conflict';
  await recordJointChildProgress(crowi, child, { released: true, eventless: untracked || released.eventId === null });
  // Announced while the row still says `moved`: a stop in between is announced again by the cleanup.
  if (!redirectCreated) await announceMoved(crowi, released.page, batch.actorId);
  await updateBatchMovePage(crowi, {
    batchId: operation._id,
    pageId: page.pageId,
    role: 'mover',
    status: 'released',
    post: {
      path: toPath,
      generation: row.expected.generation + 2,
      revision: page.evidence.revision,
      pointer: nullOrValue(page.marker.sourceDigestInputs.effectiveAccessPolicyId),
      status: page.final.status ?? null,
    },
  });
  return 'released';
}

/**
 * The rows a release left behind (the marker went, the records did not). `releaseUntracked` is read before the
 * evidence: the evidence of a Page without history is its position, which stops proving anything once it is saved.
 */
async function reconcileReleasedRows(crowi: Crowi, operation: AuthorizationOperationDocument, batch: StoredBatch): Promise<'done' | 'pending'> {
  let outcome: 'done' | 'pending' = 'done';
  const moved = (await readBatchMovePages(crowi, operation._id)).filter((row) => row.role === 'mover' && row.status === 'moved');
  for (const row of moved) {
    const evidence = await readEvidence(crowi, row.pageId);
    const child = await readChild(crowi, operation._id, 'subtree-member', row.pageId);
    if (evidence === 'malformed' || !child || (evidence && markerOwnedBy(evidence.accessPolicyTransition, operation._id))) {
      outcome = 'pending';
      continue;
    }
    const progress = progressOf(child);
    let eventless: boolean;
    if (progress.released === true) eventless = progress.eventless === true;
    else if (progress.releaseUntracked === true) eventless = true;
    else if (await hasOperationCompletionEvidence(crowi, child)) eventless = false;
    else {
      outcome = 'pending';
      continue;
    }
    await recordJointChildProgress(crowi, child, { released: true, eventless });
    if (progress.stubCreated !== true) {
      const page = (await crowi.model('Page').findById(row.pageId).read('primary').exec()) as PageDocument | null;
      if (page) await announceMoved(crowi, page, batch.actorId);
    }
    await updateBatchMovePage(crowi, {
      batchId: operation._id,
      pageId: row.pageId,
      role: 'mover',
      status: 'released',
      post: {
        path: row.toPath,
        generation: row.expected.generation + 2,
        // What the move carried, not what a save since the release has left.
        revision: row.post ? row.post.revision : row.expected.revision,
        pointer: row.expected.pointer,
        status: row.expected.status,
      },
    });
  }
  return outcome;
}

// ---------------------------------------------------------------------------------------------
// Closing a stopped batch where its Pages are
// ---------------------------------------------------------------------------------------------

/**
 * Give a stub back only as it was sealed: one rewritten from outside stays hidden. Its generation alone may have moved
 * on, since it has no content and nothing else about who reads it changed.
 */
async function unmarkSealedStub(crowi: Crowi, operation: AuthorizationOperationDocument, page: ExtensionMarkedPage): Promise<'cleared' | 'mismatch'> {
  const child = await readChild(crowi, operation._id, 'stub-cleanup', page.pageId);
  const sealed = child ? readSealedSource(child.sealedSource) : null;
  const generation = sealSourceOf(page.evidence).generation;
  if (!sealed || !sealedSourceMatches({ ...sealed, generation }, page.evidence)) return 'mismatch';
  return unmarkRedirectStub(crowi, page, generation);
}

async function releaseInPlace(crowi: Crowi, operation: AuthorizationOperationDocument, renew: Renew): Promise<'done' | 'left' | 'pending' | 'lease-lost'> {
  const batch = readStoredBatch(operation);
  if (!batch) return 'pending';
  const digest = transitionDigestOf(operation);
  const Page = crowi.model('Page');
  const marked = (await Page.collection
    .find({ 'accessPolicyTransition.operationId': operation._id }, { projection: { _id: 1 }, sort: { _id: 1 }, readPreference: 'primary' })
    .toArray()) as unknown as { _id: Types.ObjectId }[];
  let left = 0;

  for (const { _id } of marked) {
    if ((await renew()) === 'lease-lost') return 'lease-lost';
    const evidence = await readEvidence(crowi, _id);
    if (!evidence || evidence === 'malformed') {
      left++;
      continue;
    }
    const marker = evidence.accessPolicyTransition;
    if (!marker || !markerOwnedBy(marker, operation._id)) continue;
    const page: ExtensionMarkedPage = { pageId: _id, evidence, marker };
    if (evidence.redirectTo !== null) {
      if ((await unmarkSealedStub(crowi, operation, page)) !== 'cleared') left++;
      continue;
    }
    // Judged without the authorization path: a moved Page carries its new one and an unmoved Page its old one.
    const here = inPlaceFinal(marker, evidence.path);
    if (classifyMarkedPage(evidence, marker, 'hierarchy', here) !== 'final') {
      left++;
      continue;
    }
    const row = await readBatchMovePage(crowi, operation._id, _id);
    if (row && evidence.path === row.toPath) {
      if (row.status === 'planned' && (await moveRow(crowi, operation, batch, row)) === 'conflict') {
        left++;
        continue;
      }
      if (!(await indexPageInSearchByIdStrict(crowi, objectIdHex(_id))).ok) return 'pending';
      const current = await readEvidence(crowi, _id);
      const currentMarker = current && current !== 'malformed' ? current.accessPolicyTransition : null;
      if (!current || current === 'malformed' || !currentMarker) {
        left++;
        continue;
      }
      const released = await releaseMover(crowi, operation, batch, {
        pageId: _id,
        evidence: current,
        marker: currentMarker,
        final: moverFinal(currentMarker, row.toPath),
      });
      if (released === 'pending') return 'pending';
      if (released === 'conflict') left++;
      continue;
    }
    if (!(await indexPageInSearchByIdStrict(crowi, objectIdHex(_id))).ok) return 'pending';
    const cleared = await clearPageAccessTransition(crowi, {
      pageId: _id,
      marker,
      targetDigest: digest,
      kind: 'hierarchy',
      mode: 'applied',
      final: here,
      renew,
    });
    if (cleared.kind === 'lease-lost') return 'lease-lost';
    if (cleared.kind !== 'cleared') left++;
  }

  await reconcileReleasedRows(crowi, operation, batch);
  for (const child of await listJointChildren(crowi, operation._id)) {
    if (child.command !== 'hierarchy_stub_cleanup' || !child.page) continue;
    if ((await renew()) === 'lease-lost') return 'lease-lost';
    let removed = child;
    if (progressOf(child).deleted !== true) {
      // A stop between the physical removal and its record: the absent Page is the proof.
      if ((await readEvidence(crowi, child.page)) !== null) continue;
      await recordJointChildProgress(crowi, child, { deleted: true });
      removed = (await readChild(crowi, operation._id, 'stub-cleanup', child.page)) ?? child;
    }
    await updateBatchMovePage(crowi, { batchId: operation._id, pageId: child.page, role: 'stub', status: 'deleted' });
    if ((await finishDeletedPage(crowi, removed)) === 'pending') return 'pending';
  }
  return left === 0 ? 'done' : 'left';
}

// ---------------------------------------------------------------------------------------------
// The extension
// ---------------------------------------------------------------------------------------------

export const batchMoveExtension: HierarchyOperationExtension = {
  mode: BATCH_MOVE_MODE,
  markerKind: 'hierarchy',

  async validate(_crowi, operation) {
    return readStoredBatch(operation) ? { ok: true } : { ok: false, code: 'batch-intent-invalid' };
  },

  async recheck(crowi, operation, phase, control) {
    const batch = readStoredBatch(operation);
    if (!batch) return { ok: false, code: 'batch-intent-invalid' };
    return phase === 'before-mark' ? sealBatch(crowi, operation, batch, control.renew) : checkSealed(crowi, operation, batch, control.renew);
  },

  async scan(crowi, operation, after, control) {
    if (after) return { members: [], next: null };
    const digest = transitionDigestOf(operation);
    const children = await listJointChildren(crowi, operation._id);
    for (const child of children) {
      if (child.command !== 'hierarchy_stub_cleanup' || !child.page || progressOf(child).deleted === true) continue;
      if ((await control.renew()) === 'lease-lost') return 'lease-lost';
      if (control.expired()) return 'pending';
      const evidence = await readEvidence(crowi, child.page);
      if (!evidence || evidence === 'malformed' || evidence.accessPolicyTransition) continue;
      const sealed = readSealedSource(child.sealedSource);
      if (sealed && sealedSourceMatches(sealed, evidence)) await markRedirectStub(crowi, operation._id, digest, evidence);
    }

    const members: RegionMember[] = [];
    const rows = await readBatchMovePages(crowi, operation._id);
    if ((await control.renew()) === 'lease-lost') return 'lease-lost';
    for (const row of rows) {
      if (row.role !== 'mover') continue;
      if (control.expired()) return 'pending';
      members.push({
        _id: row.pageId,
        kind: 'page',
        path: row.fromPath,
        governingPath: row.fromPath,
        effectiveAccessPolicyId: row.expected.pointer,
      });
    }

    // Prepared creations anywhere the batch reaches re-check their scope and vacancy when they publish.
    const prefixes = (operation.intent as { transition: { region: { prefixes: string[] } } }).transition.region.prefixes;
    const seen = new Set<string>();
    for (const prefix of prefixes) {
      let cursor: Types.ObjectId | null = null;
      for (;;) {
        if ((await control.renew()) === 'lease-lost') return 'lease-lost';
        if (control.expired()) return 'pending';
        const batch = await scanRegion(crowi, { rootPath: prefix, after: cursor });
        for (const member of batch.members) {
          if (member.kind !== 'creation' || seen.has(objectIdHex(member._id))) continue;
          seen.add(objectIdHex(member._id));
          members.push(member);
        }
        if (!batch.next) break;
        cursor = batch.next;
      }
    }
    return { members, next: null };
  },

  async prepare() {
    return null;
  },

  finalOf(crowi, operation, page) {
    return finalOfPage(crowi, operation, page);
  },

  async apply(crowi, operation, member) {
    const batch = readStoredBatch(operation);
    if (!batch) return 'conflict';
    // A stub is removed only by the Page moving onto its path.
    if (member.evidence.redirectTo !== null) return 'already';
    const row = await readBatchMovePage(crowi, operation._id, member.pageId);
    if (!row || row.role !== 'mover') return 'conflict';
    if (row.status !== 'planned') return 'already';
    return moveWithDependencies(crowi, operation, batch, row, member);
  },

  async settled(crowi, operation) {
    const rows = await readBatchMovePages(crowi, operation._id);
    if (rows.some((row) => row.role === 'mover' && row.status === 'planned')) return false;
    for (const child of await listJointChildren(crowi, operation._id)) {
      if (child.command === 'hierarchy_stub_cleanup' && progressOf(child).deleted !== true) return false;
    }
    return true;
  },

  beforeClear(crowi, operation) {
    return finishDeletedPages(crowi, operation);
  },

  async release(crowi, operation, page) {
    const batch = readStoredBatch(operation);
    return batch ? releaseMover(crowi, operation, batch, page) : 'conflict';
  },

  async abandon(crowi, operation, page, renew) {
    if (page.evidence.redirectTo !== null) return (await renew?.()) === 'lease-lost' ? 'lease-lost' : unmarkSealedStub(crowi, operation, page);
    const cleared = await clearPageAccessTransition(crowi, {
      pageId: page.pageId,
      marker: page.marker,
      targetDigest: transitionDigestOf(operation),
      kind: 'hierarchy',
      mode: 'never-applied',
      renew,
    });
    if (cleared.kind === 'lease-lost') return 'lease-lost';
    return cleared.kind === 'cleared' ? 'cleared' : 'mismatch';
  },

  async cleanup(crowi, operation) {
    const batch = readStoredBatch(operation);
    if (!batch || (await reconcileReleasedRows(crowi, operation, batch)) === 'pending') return 'pending';
    const children = await listJointChildren(crowi, operation._id);
    for (const child of children) {
      if (child.result == null && !(await jointHierarchyPredicate(crowi, child))) return 'pending';
    }
    for (const child of children) {
      if (child.result == null) await completeJointChildOperation(crowi, child, { status: 'succeeded' });
    }
    return 'done';
  },

  result(operation) {
    const batch = readStoredBatch(operation);
    return {
      kind: 'applied',
      operationId: objectIdHex(operation._id),
      command: 'batch-move',
      entryCount: batch?.entryCount ?? 0,
      pageCount: batch?.pageCount ?? 0,
    };
  },

  releaseInPlace,
};

/** Connect the batch move to the coordinator. Idempotent: a second call does nothing. */
export function registerBatchMoveExtension(): void {
  if (isHierarchyExtensionRegistered(BATCH_MOVE_MODE)) return;
  registerHierarchyOperationExtension(batchMoveExtension);
}

// ---------------------------------------------------------------------------------------------
// The request entrance
// ---------------------------------------------------------------------------------------------

export interface BatchMoveCommandRequest {
  actor: UserDocument;
  moves: readonly BatchMoveEntry[];
  previewToken: string;
  idempotencyKey: string;
  source: PageHistoryEventSource;
  dispatcher: AuthorizationOperationDispatcher;
}

export type BatchMoveRefusal =
  | BatchPlanRefusal
  | { status: 403 | 404 }
  | { status: 409; code: 'POLICY_UNUSABLE' | 'PREVIEW_STALE' | 'AUTHORIZATION_OPERATION_IN_PROGRESS' };

export type BatchMoveCommandOutcome =
  | { kind: 'completed'; operationId: string }
  | { kind: 'pending'; operationId: string; retryAt: Date | null }
  | { kind: 'refused'; refusal: BatchMoveRefusal }
  | { kind: 'failed'; code: string; details: { digest?: string; reason?: string } | null }
  | { kind: 'invalid-envelope' }
  | { kind: 'idempotency-conflict' };

/** The refusal of an execute whose re-plan has conflicts: the first one decides, and none is listed. */
function refusalOfConflicts(plan: BatchMovePlan): BatchMoveRefusal {
  switch (plan.conflicts[0]?.code) {
    case 'BATCH_MOVE_PAGE_NOT_FOUND':
      return { status: 404 };
    case 'BATCH_MOVE_NOT_PERMITTED':
      return { status: 403 };
    case 'BATCH_MOVE_POLICY_UNUSABLE':
      return { status: 409, code: 'POLICY_UNUSABLE' };
    default:
      return { status: 409, code: 'PREVIEW_STALE' };
  }
}

/** The earliest time a resend can move a pending operation on: its own lease, or that of the operation holding the gate. */
async function retryAtOf(crowi: Crowi, operation: AuthorizationOperationDocument): Promise<Date | null> {
  const gate = await readPointerOperationGate(crowi);
  const holder = gate.operationId && !gate.operationId.equals(operation._id) ? await readAuthorizationOperationPrimary(crowi, gate.operationId) : null;
  const now = await readPrimaryServerTime(crowi);
  const later = [operation.lease?.until, holder?.state === 'pending' ? holder.lease?.until : undefined].filter(
    (until): until is Date => !!until && until.getTime() > now.getTime(),
  );
  return later.length > 0 ? new Date(Math.max(...later.map((until) => until.getTime()))) : null;
}

function contextOf(request: BatchMoveCommandRequest, deadline: number): DispatchContext {
  return { ports: request.dispatcher.ports ?? createDefaultAuthorizationPorts(), portNotRegistered: () => undefined, deadline };
}

async function drive(
  crowi: Crowi,
  request: BatchMoveCommandRequest,
  begun: Awaited<ReturnType<typeof beginAuthorizationOperation>>,
  deadline: number,
  rows: { entries: NewBatchMoveEntry[]; pages: NewBatchMovePage[] } | null,
): Promise<BatchMoveCommandOutcome> {
  switch (begun.kind) {
    case 'invalid-envelope':
      return { kind: 'invalid-envelope' };
    case 'idempotency-conflict':
      return { kind: 'idempotency-conflict' };
    case 'busy': {
      const now = await readPrimaryServerTime(crowi);
      return { kind: 'pending', operationId: objectIdHex(begun.operationId), retryAt: begun.retryAt.getTime() > now.getTime() ? begun.retryAt : null };
    }
    case 'replay': {
      if (begun.state === 'failed') return { kind: 'failed', code: failureCodeOf(begun.result) ?? 'page-transition-in-progress', details: null };
      const operationId = isRecord(begun.result) && typeof begun.result.operationId === 'string' ? begun.result.operationId : '';
      return { kind: 'completed', operationId };
    }
    case 'created':
    case 'resume': {
      let executed: PointerExecution;
      const context = contextOf(request, deadline);
      if (begun.kind === 'created') {
        if (rows) await createBatchMoveRows(crowi, { batchId: begun.operation._id, ...rows });
        executed = await beginPointerOperation(crowi, begun.operation, begun.token, begun.freshStartPermit, context);
      } else {
        executed = await reconcilePointerOperation(crowi, begun.operation, begun.token, context);
      }
      const operationId = objectIdHex(begun.operation._id);
      const stored = await readAuthorizationOperationPrimary(crowi, begun.operation._id);
      if (stored && stored.state !== 'pending') await settleJointChildrenAfterParent(crowi, stored);
      if (executed.outcome === 'completed') return { kind: 'completed', operationId };
      if (executed.outcome === 'failed') {
        return { kind: 'failed', code: failureCodeOf(stored?.result) ?? 'page-transition-in-progress', details: executed.details };
      }
      return { kind: 'pending', operationId, retryAt: stored ? await retryAtOf(crowi, stored) : null };
    }
  }
}

/** The rows one accepted plan records. */
function rowsOf(plan: BatchMovePlan, moves: readonly BatchMoveEntry[]): { entries: NewBatchMoveEntry[]; pages: NewBatchMovePage[] } {
  const entries: NewBatchMoveEntry[] = plan.entries.map((entry) => ({
    index: entry.index,
    sourcePageId: entry.sourcePageId,
    fromPath: entry.fromPath as string,
    toPath: entry.toPath,
    includeDescendants: entry.includeDescendants,
    createRedirect: entry.createRedirect,
    pageCount: entry.visiblePageCount,
    request: moves[entry.index],
  }));
  const pages: NewBatchMovePage[] = [
    ...plan.movers.map((mover) => ({
      pageId: mover.pageId,
      entryIndex: mover.entryIndex,
      role: 'mover' as const,
      subtree: mover.subtree,
      fromPath: mover.fromPath,
      toPath: mover.toPath,
      expected: mover.expected,
      visible: mover.visible,
    })),
    ...plan.stubs.map((stub) => ({
      pageId: stub.pageId,
      entryIndex: stub.entryIndex,
      role: 'stub' as const,
      subtree: false,
      fromPath: stub.path,
      toPath: stub.path,
      expected: stub.expected,
      visible: false,
    })),
  ];
  return { entries, pages };
}

/**
 * The one entrance of an execute. A request whose key already names an operation is answered by it without planning
 * again. A new one is re-planned and refused unless it is what the preview showed, before anything is written.
 */
export async function executeBatchMoveCommand(crowi: Crowi, request: BatchMoveCommandRequest): Promise<BatchMoveCommandOutcome> {
  registerBatchMoveExtension();
  const deadline = Date.now() + BATCH_MOVE_REQUEST_BUDGET_MS;
  const actorKey = objectIdHex(request.actor._id);
  const fingerprint = hierarchyRequestFingerprint({ command: BATCH_MOVE_COMMAND, moves: request.moves, previewToken: request.previewToken });
  const owner = `batch-move:${objectIdHex(new Types.ObjectId())}`;
  const identity = {
    kind: 'page-transition' as const,
    actorKey,
    command: BATCH_MOVE_COMMAND,
    idempotencyKey: request.idempotencyKey,
    requestFingerprint: fingerprint,
    owner,
  };

  /** The answer of the operation this key already names, or null when there is none. */
  const answerByExisting = async (): Promise<BatchMoveCommandOutcome | null> => {
    const existing = await readAuthorizationOperationByIdentity(crowi, {
      actorKey,
      command: BATCH_MOVE_COMMAND,
      idempotencyKey: request.idempotencyKey,
    });
    if (!existing) return null;
    if (existing.requestFingerprint !== fingerprint) return { kind: 'idempotency-conflict' };
    if (existing.state !== 'pending') await settleJointChildrenAfterParent(crowi, existing);
    const begun = await beginAuthorizationOperation(crowi, { ...identity, intent: isRecord(existing.intent) ? existing.intent : {} });
    return drive(crowi, request, begun, deadline, null);
  };
  const answered = await answerByExisting();
  if (answered) return answered;
  // A concurrent request with this key may have been accepted since that lookup, and its own seals are then what
  // this plan stumbles on.
  const refused = async (refusal: BatchMoveRefusal): Promise<BatchMoveCommandOutcome> => (await answerByExisting()) ?? { kind: 'refused', refusal };

  const planned = await planBatchMove(crowi, { actor: request.actor, moves: request.moves });
  if (!planned.ok) return refused(planned.refusal);
  const { plan } = planned;
  if (plan.conflicts.length > 0) return refused(refusalOfConflicts(plan));
  if (!verifyBatchPreviewToken(plan, request.previewToken)) return refused({ status: 409, code: 'PREVIEW_STALE' });

  if ((await readPointerOperationGate(crowi)).operationId) await resumeExpiredHierarchyHolder(crowi, request.dispatcher, { deadline });
  if (await assertBatchMoveNotBusy(crowi, plan)) return refused({ status: 409, code: 'AUTHORIZATION_OPERATION_IN_PROGRESS' });

  const rows = rowsOf(plan, request.moves);
  const prefixes = batchPrefixesOf(plan.entries);
  const targetDigest = rowsDigest(rows.entries, rows.pages);
  const seed = objectIdHex(new Types.ObjectId());
  const intent = {
    version: 1,
    mode: BATCH_MOVE_MODE,
    transition: { kind: 'hierarchy', targetDigest, region: { kind: 'path-prefix', prefix: prefixes[0], prefixes } },
    pointer: { anchorPageId: null, actorId: actorKey, source: request.source, newPolicy: false },
    batch: { previewToken: request.previewToken, targetDigest, entryCount: rows.entries.length, pageCount: plan.movers.length },
    confirmation: { destructive: false },
    audit: null,
    invalidation: { kind: 'page-transition-operation', operationId: seed },
  };
  logger.info(`batch move accepted: ${rows.entries.length} entries, ${plan.movers.length} pages`);
  const begun = await beginAuthorizationOperation(crowi, { ...identity, intent });
  return drive(crowi, request, begun, deadline, rows);
}

// ---------------------------------------------------------------------------------------------
// Reading a batch back
// ---------------------------------------------------------------------------------------------

const visibleMovers = (rows: readonly BatchMovePageDocument[]) => rows.filter((row) => row.role === 'mover' && row.visible !== false);

/** The answer of a finished batch, from its rows. Pages the caller could not read are neither counted nor named. */
export async function readBatchMoveResult(crowi: Crowi, operationId: Types.ObjectId): Promise<BatchMoveResult> {
  const entries = await readBatchMoveEntries(crowi, operationId);
  const movers = visibleMovers(await readBatchMovePages(crowi, operationId));
  return {
    outcome: 'succeeded',
    operationId: objectIdHex(operationId),
    accessChange: 'none',
    counts: {
      entries: entries.length,
      pages: movers.length,
      moved: movers.filter((row) => row.status !== 'planned').length,
      redirects: movers.filter((row) => row.redirectStubId !== null).length,
    },
    entries: entries.map((entry) => {
      const own = movers.filter((row) => row.entryIndex === entry.index);
      return {
        index: entry.index,
        fromPath: entry.fromPath,
        toPath: entry.toPath,
        pageCount: own.length,
        redirectPaths: own.flatMap((row) => (row.redirectPath ? [row.redirectPath] : [])).sort(),
      };
    }),
  };
}

/** Where the caller's own batch stands; null when no batch of this id is theirs. */
export async function readBatchMoveStatus(crowi: Crowi, operationId: string, actorId: Types.ObjectId): Promise<BatchMoveStatus | null> {
  if (!isLowercaseObjectIdHex(operationId)) return null;
  const operation = await readAuthorizationOperationPrimary(crowi, new Types.ObjectId(operationId));
  if (!operation || operation.kind !== 'page-transition' || operation.command !== BATCH_MOVE_COMMAND || operation.actorKey !== objectIdHex(actorId))
    return null;
  const batch = readStoredBatch(operation);
  if (!batch) return null;
  const movers = visibleMovers(await readBatchMovePages(crowi, operation._id));
  const released = movers.filter((row) => row.status === 'released').length;
  const sealed = await crowi
    .model('Page')
    .collection.countDocuments(
      { _id: { $in: movers.map((row) => row.pageId) }, 'accessPolicyTransition.operationId': operation._id },
      { readPreference: 'primary' },
    );
  const progress = readOperationProgress(operation);
  const pending = operation.state === 'pending';
  return {
    operationId,
    state: operation.state as BatchMoveStatus['state'],
    counts: {
      entries: batch.entryCount,
      pages: movers.length,
      sealed,
      moved: movers.filter((row) => row.status !== 'planned').length,
      released,
      redirects: movers.filter((row) => row.redirectStubId !== null).length,
    },
    blocked: pending ? { code: progress.recoveryCode ?? 'busy' } : null,
    resumable: pending && progress.recovery !== 'required' && readRepairCorrelation(operation) === null,
    undoable: !pending && released > 0,
  };
}
