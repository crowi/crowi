import { createHash } from 'node:crypto';
import type { MoveStrategy, PageAccessFollowCause } from '@crowi/api-contract';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { nullOrValue, type PageAccessTransition, type PageTransitionSourceDigestInputs, type RawFieldEvidence } from 'src/models/access-components';
import { canonicalJson, isRecord, sha256Hex } from 'src/models/authorization-model-support';
import {
  type AuthorizationOperationDocument,
  readAuthorizationOperationByIdentity,
  readAuthorizationOperationPrimary,
} from 'src/models/authorization-operation';
import type { PageDocument } from 'src/models/page';
import { isLowercaseObjectIdHex, type LowercaseObjectIdHex, objectIdHex } from 'src/models/page-access-canonical';
import { readCurrentPolicy, readPolicyByScope } from 'src/models/page-access-policy';
import type { PageHistoryEventSource } from 'src/models/page-history-event';
import type { PageHistoryOperationDocument } from 'src/models/page-history-operation';
import { STATUS_DELETED, STATUS_PUBLISHED } from 'src/models/page-visibility';
import { acquirePageWriteSite } from 'src/models/page-write-site';
import { readPointerOperationGate } from 'src/models/pointer-operation-gate';
import type { UserDocument } from 'src/models/user';
import { indexPageInSearchByIdStrict } from 'src/util/page-search-index';
import { snapshotOfEvidence } from '../page-authorization';
import {
  loadRawPageVersionEvidence,
  loadRawPageVersionEvidenceMany,
  PageEvidenceMalformedError,
  type PageVersionEvidence,
  readRequestAuthority,
} from '../page-authorization-evaluator';
import { authorizePageMutation } from '../page-authorization-write';
import { createJointRedirectStub, promoteUntrackedSource, runJointRenameEffects, syncVacatedRevisionPaths } from '../page-history/commands/rename';
import { runJointRestoreEffects } from '../page-history/commands/restore';
import { jointSubtreeGroupOperationId } from '../page-history/commands/subtree-rename';
import { runJointTrashEffects } from '../page-history/commands/trash';
import { cleanupDeletedPageRelations, deletePageWithMode, ensurePageDeletionRecord, type PageRelationCleanupStep } from '../page-history/deletion';
import { materializePendingPageEvents } from '../page-history/materialize';
import {
  type CreateJointChildOperationInput,
  createJointChildOperation,
  createSealedJointChildOperations,
  recordJointChildProgress,
  recordJointChildProgressMany,
  sealJointChildSource,
} from '../page-history/operation';
import { runMarkerReleaseEventBatch, runPageEventCommand, toPageHistoryEventSource } from '../page-history/page-event-command';
import { enterJointTransition, enterJointTransitionsBatch, exitJointTransition, type JointTransitionFinal, jointExitRelease } from '../page-history/transition';
import { authorizeStructuralPolicy, listPolicyReferences, type RegionMember, type StructuralTarget, scanRegion } from './anchor-resolver';
import type { LeaseRenewer } from './authorization-operation-types';
import {
  type AuthorizationOperationDispatcher,
  beginAuthorizationOperation,
  createDefaultAuthorizationPorts,
  type DispatchContext,
} from './authorization-operations';
import { REDIRECT_STUB_EXTENSION_MODE } from './hierarchy-readiness';
import {
  acquireJointHierarchyContext,
  finishJointChildren,
  JOINT_CHILD_COMMAND_OF,
  type JointChildRole,
  jointChildIdentity,
  listJointChildren,
  markerMatchesSealed,
  progressOf,
  readSealedSource,
  recordReleasedMoves,
  sealSourceOf,
  settleJointChildrenAfterParent,
} from './joint-hierarchy';
import {
  buildMovePlan,
  checkMoveConfirmation,
  digestTargets,
  type HierarchyRefusal,
  isHierarchyBusy,
  isRemainderOf,
  type MoveCommand,
  type MoveExecuteConfirmation,
  type MovePlan,
  type MovePlanPage,
  type MovePlanPageClass,
  type MovePlanRule,
  mapMovedPath,
  readMovePlanRule,
} from './move-preview';
import {
  appliedReleaseExpected,
  clearPageAccessTransition,
  computeFence,
  markerFenceMatches,
  markerOwnedBy,
  type PageTransitionFinal,
  sendPageBatch,
  writePagesUnderAccessTransitionBatch,
  writePageUnderAccessTransition,
} from './page-transition';
import {
  beginPointerOperation,
  type ExtensionMarkedPage,
  type HierarchyOperationExtension,
  isHierarchyExtensionRegistered,
  type MarkerReleaseItem,
  mapHalting,
  type PointerExecution,
  reconcilePointerOperation,
  registerHierarchyOperationExtension,
  releaseMarkerPin,
  releaseMarkerWithHistory,
  resumeExpiredHierarchyHolder,
  retireClaimsBeforeRelease,
  retirePolicyChangedLinkClaims,
  sendMarkerReleases,
  unitsOf,
} from './pointer-operation';
import { accessPolicyChangedEvent, accessPolicyFollowedEvent, type PolicyRevisions, type PolicySideReader, pointerChangeOf } from './policy-history-sides';
import { ensureUserHomeAccessQuietly, userHomeNameOf } from './user-home-access';

/**
 * The path operations under the activation arm (RFC-0026 row 8b): rename, subtree move, trash, restore and hard
 * delete, each one AuthorizationOperation (kind `page-transition`, mode `hierarchy-move`) driven by the topology
 * coordinator, with the page-history records of the move as its children (see `joint-hierarchy.ts`).
 *
 * The parent is made durable first. Under the gate the operation re-checks what it was accepted on, seals each
 * child's source once, marks every Page it moves or re-points, checks the marks against the seal, and writes each
 * fixed final: a moved Page through the joint move (its path, status and pointer with its epoch at base + 1), a
 * re-pointed one through the marker write. A redirect stub it replaces is removed exactly as sealed before the move;
 * the stub it leaves is created through the typed adapter with a fixed id. Every changed Page is reindexed strictly
 * before its marker goes, and each moved Page's history entry lands with the release of its marker. Only the
 * parent's finalizer ends a child.
 */

export const HIERARCHY_MOVE_MODE = REDIRECT_STUB_EXTENSION_MODE;

export type HierarchyCommandName = MoveCommand | 'hard-delete';

export const HIERARCHY_OPERATION_COMMANDS: Readonly<Record<HierarchyCommandName, string>> = Object.freeze({
  rename: 'pages.hierarchy.rename',
  'subtree-rename': 'pages.hierarchy.subtree-rename',
  trash: 'pages.hierarchy.trash',
  restore: 'pages.hierarchy.restore',
  'hard-delete': 'pages.hierarchy.hard-delete',
});

/** Whether a stored operation command is a path operation (rename, move, trash, restore, hard delete). */
export function isHierarchyOperationCommand(command: string): boolean {
  return Object.values(HIERARCHY_OPERATION_COMMANDS).includes(command);
}

const MAX_DELETION_TARGETS = 4096;
const stubWriter = acquirePageWriteSite('service/page-access/hierarchy-operations.ts#markRedirectStub');

// ---------------------------------------------------------------------------------------------
// The stored intent
// ---------------------------------------------------------------------------------------------

interface StoredHierarchy {
  command: HierarchyCommandName;
  authority: 'legacy' | 'model';
  actorId: Types.ObjectId;
  source: PageHistoryEventSource;
  rootPageId: Types.ObjectId | null;
  oldPath: string | null;
  newPath: string | null;
  rootFrom: string;
  rootTo: string;
  fromBase: string;
  toBase: string;
  includeDescendants: boolean;
  createRedirect: boolean;
  strategy: MoveStrategy | null;
  rule: MovePlanRule;
  targetsDigest: string;
  previewToken: string | null;
  /** Hard delete: the root's generation and content revision the request saw; a different base before the first mark is refused. */
  rootBase: { generation: number; revision: string | null } | null;
}

const COMMAND_NAMES: readonly HierarchyCommandName[] = ['rename', 'subtree-rename', 'trash', 'restore', 'hard-delete'];
const idOf = (value: unknown): Types.ObjectId | null => (isLowercaseObjectIdHex(value) ? new Types.ObjectId(value as string) : null);
const strOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const hexOf = (value: unknown): LowercaseObjectIdHex | null => (isLowercaseObjectIdHex(value) ? (value as LowercaseObjectIdHex) : null);

export function readStoredHierarchy(operation: Pick<AuthorizationOperationDocument, 'intent'>): StoredHierarchy | null {
  const intent = operation.intent;
  if (!isRecord(intent) || !isRecord(intent.hierarchy) || !isRecord(intent.pointer)) return null;
  const h = intent.hierarchy;
  const command = h.command as HierarchyCommandName;
  if (!COMMAND_NAMES.includes(command)) return null;
  if (h.authority !== 'legacy' && h.authority !== 'model') return null;
  const actorId = idOf(intent.pointer.actorId);
  const rule = readMovePlanRule(h.rule);
  if (!actorId || !rule) return null;
  if (typeof h.rootFrom !== 'string' || typeof h.rootTo !== 'string' || typeof h.fromBase !== 'string' || typeof h.toBase !== 'string') return null;
  if (typeof h.targetsDigest !== 'string') return null;
  const rootPageId = h.rootPageId === null ? null : idOf(h.rootPageId);
  if (h.rootPageId !== null && !rootPageId) return null;
  let rootBase: StoredHierarchy['rootBase'] = null;
  if (isRecord(h.rootBase) && typeof h.rootBase.generation === 'number') {
    rootBase = { generation: h.rootBase.generation, revision: strOrNull(h.rootBase.revision) };
  }
  return {
    command,
    authority: h.authority,
    actorId,
    source: toPageHistoryEventSource(typeof intent.pointer.source === 'string' ? intent.pointer.source : null),
    rootPageId,
    oldPath: strOrNull(h.oldPath),
    newPath: strOrNull(h.newPath),
    rootFrom: h.rootFrom,
    rootTo: h.rootTo,
    fromBase: h.fromBase,
    toBase: h.toBase,
    includeDescendants: h.includeDescendants === true,
    createRedirect: h.createRedirect === true,
    strategy: h.strategy === 'adopt-destination' || h.strategy === 'keep-original' ? h.strategy : null,
    rule,
    targetsDigest: h.targetsDigest,
    previewToken: strOrNull(h.previewToken),
    rootBase,
  };
}

/** The deterministic rule digest the operation's markers are fenced with: what it is, never the values it writes. */
const hierarchyTargetDigest = (h: Pick<StoredHierarchy, 'command' | 'rootPageId' | 'rootFrom' | 'rootTo' | 'authority'>): string =>
  sha256Hex(JSON.stringify(['hierarchy-move-v1', h.command, h.authority, h.rootPageId ? objectIdHex(h.rootPageId) : null, h.rootFrom, h.rootTo]));

/** The history role of a moved Page's child, by command. */
const moverRole = (h: Pick<StoredHierarchy, 'command'>): JointChildRole | null => {
  switch (h.command) {
    case 'rename':
      return 'rename';
    case 'trash':
      return 'trash';
    case 'restore':
      return 'restore';
    case 'subtree-rename':
      return 'subtree-member';
    default:
      return null;
  }
};

export async function readChild(
  crowi: Crowi,
  parentId: Types.ObjectId,
  role: JointChildRole,
  pageId: Types.ObjectId | null,
): Promise<PageHistoryOperationDocument | null> {
  const { operationId } = jointChildIdentity(parentId, role, pageId);
  return (await crowi.model('PageHistoryOperation').findOne({ operationId }).read('primary').exec()) as PageHistoryOperationDocument | null;
}

async function readEvidence(crowi: Crowi, pageId: Types.ObjectId): Promise<PageVersionEvidence | null | 'malformed'> {
  try {
    return await loadRawPageVersionEvidence(crowi, pageId);
  } catch (err) {
    if (err instanceof PageEvidenceMalformedError) return 'malformed';
    throw err;
  }
}

// ---------------------------------------------------------------------------------------------
// Redirect stub markers (a hard delete hides every stub it will remove before it removes any)
// ---------------------------------------------------------------------------------------------

function stubSource(evidence: PageVersionEvidence): PageTransitionSourceDigestInputs {
  const generation = evidence.raw.accessGeneration;
  return {
    sourceGeneration: generation.present && typeof generation.value === 'number' ? generation.value : 0,
    effectiveAccessPolicyId: evidence.raw.effectiveAccessPolicyId,
    path: evidence.path,
    status: evidence.raw.status as RawFieldEvidence<string | null>,
    creator: evidence.raw.creator,
    grant: evidence.raw.grant as RawFieldEvidence<number | null>,
    grantedUsers: evidence.raw.grantedUsers,
  };
}

const generationClause = (generation: number): Record<string, unknown> =>
  generation === 0 ? { $or: [{ accessGeneration: 0 }, { accessGeneration: { $exists: false } }] } : { accessGeneration: generation };

/** Place this operation's marker on one redirect stub exactly as sealed. A replay that already placed it is a success. */
export async function markRedirectStub(
  crowi: Crowi,
  operationId: Types.ObjectId,
  targetDigest: string,
  evidence: PageVersionEvidence,
): Promise<'set' | 'busy' | 'moved'> {
  const held = evidence.accessPolicyTransition;
  if (held) return markerOwnedBy(held, operationId) ? 'set' : 'busy';
  if (evidence.historyTransition != null || evidence.redirectTo === null) return 'busy';
  const source = stubSource(evidence);
  const fence = computeFence({ operationId, kind: 'hierarchy', targetDigest, pageId: evidence.pageId, sourceDigestInputs: source });
  const write = await stubWriter.updateOne(
    crowi,
    {
      _id: evidence.pageId,
      path: evidence.path,
      redirectTo: evidence.redirectTo,
      accessPolicyTransition: null,
      historyTransition: null,
      ...generationClause(source.sourceGeneration),
    },
    {
      $set: {
        accessPolicyTransition: { operationId, kind: 'hierarchy', fence, sourceDigestInputs: source },
        accessGeneration: source.sourceGeneration + 1,
      },
    },
  );
  return write.matchedCount === 1 ? 'set' : 'moved';
}

/**
 * Give back this operation's marker on one redirect stub that was never removed. `heldAt` is the generation the stub
 * reads at now; by default the one the marker left it at.
 */
export async function unmarkRedirectStub(
  crowi: Crowi,
  page: ExtensionMarkedPage,
  heldAt: number = page.marker.sourceDigestInputs.sourceGeneration + 1,
): Promise<'cleared' | 'mismatch'> {
  const write = await stubWriter.updateOne(
    crowi,
    {
      _id: page.pageId,
      redirectTo: page.evidence.redirectTo,
      'accessPolicyTransition.operationId': page.marker.operationId,
      'accessPolicyTransition.fence': page.marker.fence,
      accessGeneration: heldAt,
    },
    { $set: { accessPolicyTransition: null, accessGeneration: heldAt + 1 } },
  );
  return write.matchedCount === 1 ? 'cleared' : 'mismatch';
}

// ---------------------------------------------------------------------------------------------
// The plan under the gate
// ---------------------------------------------------------------------------------------------

export async function loadActor(crowi: Crowi, actorId: Types.ObjectId): Promise<UserDocument | null> {
  return (await crowi.model('User').findById(actorId).exec()) as UserDocument | null;
}

/** Rebuild the plan from the stored request, as the request built it. */
async function rebuildPlan(crowi: Crowi, h: StoredHierarchy): Promise<{ ok: true; plan: MovePlan } | { ok: false; code: string }> {
  if (h.command === 'hard-delete') return { ok: false, code: 'page-transition-in-progress' };
  const actor = await loadActor(crowi, h.actorId);
  if (!actor) return { ok: false, code: 'page-hidden' };
  const built = await buildMovePlan(crowi, {
    command: h.command,
    actor,
    pageId: h.rootPageId,
    oldPath: h.oldPath,
    newPath: h.newPath,
    includeDescendants: h.includeDescendants,
    createRedirect: h.createRedirect,
    strategy: h.strategy,
  });
  if (!built.ok) return { ok: false, code: refusalCode(built.refusal) };
  return { ok: true, plan: built.plan };
}

/** The stored failure code a refusal under the gate ends the operation with. */
function refusalCode(refusal: HierarchyRefusal): string {
  switch (refusal.status) {
    case 404:
      return 'page-hidden';
    case 403:
      return 'structural-forbidden';
    case 400:
      return 'page-transition-in-progress';
    case 409:
      switch (refusal.code) {
        case 'POLICY_UNUSABLE':
          return 'policy-unusable';
        case 'AUTHORIZATION_OPERATION_IN_PROGRESS':
          return 'busy';
        case 'ROOT_PAGE_FOLLOWS_DEFAULT':
          return 'root-page-follows-default';
        case 'PAGE_TRANSITION_IN_PROGRESS':
          return 'page-transition-in-progress';
      }
  }
}

/**
 * The members of a plan as the operation seals them: moved Pages with a child each, the rest marked with their marker as
 * their seal. A unit of children is inserted with its sources already sealed; one that cannot be written waits.
 */
async function sealMovePlan(
  crowi: Crowi,
  operation: AuthorizationOperationDocument,
  h: StoredHierarchy,
  plan: MovePlan,
): Promise<{ ok: true } | { ok: false; code: string } | { ok: 'wait' }> {
  const parentId = operation._id;
  const role = moverRole(h) as JointChildRole;
  const fingerprint = operation.requestFingerprint;
  let historyRoot: PageHistoryOperationDocument | null = null;
  const movers = plan.pages.filter((page) => page.class === 'mover');
  if (h.command === 'subtree-rename') {
    const identity = jointChildIdentity(parentId, 'subtree-root', null);
    historyRoot = await createJointChildOperation(crowi, {
      actor: h.actorId,
      command: JOINT_CHILD_COMMAND_OF['subtree-root'],
      ...identity,
      requestFingerprint: fingerprint,
      parentAuthorizationOperationId: parentId,
      memberPageIds: movers.map((page) => page.pageId),
      subtreeTargets: movers.map((page) => ({ pageId: page.pageId, fromPath: page.path, toPath: page.toPath })),
      groupOperationId: jointSubtreeGroupOperationId(parentId),
      source: h.source,
    });
  }
  const moverChildOf = new Map<string, PageHistoryOperationDocument>();
  for (const unit of unitsOf(movers)) {
    const entries = await loadRawPageVersionEvidenceMany(
      crowi,
      unit.map((page) => page.pageId),
    );
    const inputs: CreateJointChildOperationInput[] = [];
    for (const page of unit) {
      const entry = entries.get(String(page.pageId));
      if (entry?.kind !== 'evidence') return { ok: false, code: 'page-transition-in-progress' };
      const { evidence } = entry;
      const status = nullOrValue(evidence.raw.status);
      const toStatus = h.command === 'trash' ? STATUS_DELETED : h.command === 'restore' ? STATUS_PUBLISHED : status;
      const createRedirect =
        h.command === 'trash'
          ? true
          : h.command === 'restore'
            ? false
            : h.command === 'subtree-rename'
              ? !page.toPath.endsWith('/') && h.createRedirect
              : h.createRedirect;
      inputs.push({
        actor: h.actorId,
        command: JOINT_CHILD_COMMAND_OF[role],
        ...jointChildIdentity(parentId, role, page.pageId),
        requestFingerprint: fingerprint,
        parentAuthorizationOperationId: parentId,
        parentHistoryOperationId: historyRoot?._id ?? null,
        page: page.pageId,
        fromPath: page.path,
        toPath: page.toPath,
        fromStatus: status,
        fromStatusPresent: evidence.raw.status.present,
        toStatus,
        createRedirect,
        source: h.source,
        sealedSource: sealSourceOf(evidence),
      });
    }
    const children = await createSealedJointChildOperations(crowi, inputs);
    if (!children) return { ok: 'wait' };
    for (const [index, page] of unit.entries()) {
      const child = children.get(inputs[index].operationId) as PageHistoryOperationDocument;
      const stored = readSealedSource(child.sealedSource);
      if (!stored || stored.generation !== page.generation || stored.path !== page.path)
        return { ok: false, code: h.authority === 'model' ? 'preview-stale' : 'page-transition-in-progress' };
      moverChildOf.set(objectIdHex(page.pageId), child);
    }
  }
  // The redirect stub a move replaces: its identity sealed before the move removes it, and nothing else at that path.
  const occupants: { pageId: Types.ObjectId; mover: Types.ObjectId }[] = [];
  if (plan.occupant && plan.rootPageId) occupants.push({ pageId: plan.occupant.pageId, mover: plan.rootPageId });
  if (h.command === 'subtree-rename') {
    const seen = new Set(occupants.map((occupant) => objectIdHex(occupant.pageId)));
    for (const unit of unitsOf(movers)) {
      const found = (await crowi
        .model('Page')
        .find({ path: { $in: unit.map((page) => page.toPath) } })
        .read('primary')
        .exec()) as PageDocument[];
      const byPath = new Map(found.map((page) => [page.path, page]));
      for (const page of unit) {
        const occupant = byPath.get(page.toPath);
        if (!occupant || occupant._id.equals(page.pageId)) continue;
        if (occupant.redirectTo == null) return { ok: false, code: 'page-transition-in-progress' };
        if (seen.has(objectIdHex(occupant._id))) continue;
        seen.add(objectIdHex(occupant._id));
        occupants.push({ pageId: occupant._id, mover: page.pageId });
      }
    }
  }
  for (const unit of unitsOf(occupants)) {
    const entries = await loadRawPageVersionEvidenceMany(
      crowi,
      unit.map((occupant) => occupant.pageId),
    );
    const inputs: CreateJointChildOperationInput[] = [];
    for (const occupant of unit) {
      const entry = entries.get(String(occupant.pageId));
      if (entry?.kind !== 'evidence' || entry.evidence.redirectTo === null) return { ok: false, code: 'page-transition-in-progress' };
      inputs.push({
        actor: h.actorId,
        command: JOINT_CHILD_COMMAND_OF['stub-cleanup'],
        ...jointChildIdentity(parentId, 'stub-cleanup', occupant.pageId),
        requestFingerprint: fingerprint,
        parentAuthorizationOperationId: parentId,
        parentHistoryOperationId: moverChildOf.get(objectIdHex(occupant.mover))?._id ?? null,
        page: occupant.pageId,
        fromPath: entry.evidence.path,
        source: h.source,
        sealedSource: sealSourceOf(entry.evidence),
      });
    }
    if (!(await createSealedJointChildOperations(crowi, inputs))) return { ok: 'wait' };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------
// The deletion set (D-2 / D-3)
// ---------------------------------------------------------------------------------------------

type DeletionSet = { stubs: PageVersionEvidence[] } | { refusal: string };

/**
 * The redirect stubs a hard delete removes. Legacy: the existing reverse chain from the root's path, one predecessor
 * per step. Model: every stub that names the root's own page policy, and the closure of every stub that redirects to
 * any path in the set, found from the primary until nothing new appears; each one's own policy must give MANAGE.
 */
async function computeDeletionSet(crowi: Crowi, h: StoredHierarchy, root: PageVersionEvidence): Promise<DeletionSet> {
  const Page = crowi.model('Page');
  const stubs: PageVersionEvidence[] = [];
  const seen = new Set<string>([objectIdHex(root.pageId)]);
  const add = async (id: Types.ObjectId, read?: Awaited<ReturnType<typeof readEvidence>>): Promise<boolean> => {
    const hex = objectIdHex(id);
    if (seen.has(hex)) return true;
    seen.add(hex);
    const evidence = read === undefined ? await readEvidence(crowi, id) : read;
    if (!evidence || evidence === 'malformed' || evidence.redirectTo === null) return true;
    stubs.push(evidence);
    return stubs.length <= MAX_DELETION_TARGETS;
  };

  if (h.authority === 'legacy') {
    let path = root.path;
    for (;;) {
      const next = (await Page.findOne({ redirectTo: path, _id: { $nin: [...seen].map((hex) => new Types.ObjectId(hex)) } })
        .read('primary')
        .exec()) as PageDocument | null;
      if (!next) break;
      if (!(await add(next._id))) return { refusal: 'too-many' };
      path = next.path;
    }
    return { stubs };
  }

  const owned = await readPolicyByScope(crowi, { kind: 'page', anchorPageId: root.pageId });
  if (owned) {
    // D-2: every Page that names the root's own policy, other than the root, by pointer alone.
    const references = await listPolicyReferences(crowi, { policyId: owned._id, excludePageId: root.pageId, limit: MAX_DELETION_TARGETS + 1 });
    for (const id of references.pageIds) {
      const evidence = await readEvidence(crowi, id);
      // A referencing row that cannot be verified as a stub is never deleted past: its policy may still govern it.
      if (evidence === 'malformed') return { refusal: 'policy-unusable' };
      if (evidence && evidence.redirectTo === null) return { refusal: 'policy-in-use' };
      if (!(await add(id, evidence))) return { refusal: 'too-many' };
    }
    if (references.count > references.pageIds.length) return { refusal: 'too-many' };
  }
  // D-3: the closure of every stub that redirects into the set.
  let frontier = [root.path, ...stubs.map((stub) => stub.path)];
  while (frontier.length > 0) {
    const rows = (await Page.collection
      .find({ redirectTo: { $in: frontier } }, { projection: { _id: 1 }, readPreference: 'primary' })
      .toArray()) as unknown as { _id: Types.ObjectId }[];
    const before = stubs.length;
    for (const row of rows) {
      if (!(await add(row._id))) return { refusal: 'too-many' };
    }
    frontier = stubs.slice(before).map((stub) => stub.path);
  }
  // Every stub's own verified policy must give the actor MANAGE; the root's MANAGE is never a stand-in for it.
  const targets: StructuralTarget[] = [];
  const heads = new Set<string>();
  for (const stub of stubs) {
    if (!stub.effectiveAccessPolicyId) return { refusal: 'policy-unusable' };
    const hex = objectIdHex(stub.effectiveAccessPolicyId);
    if (heads.has(hex)) continue;
    heads.add(hex);
    const head = await readCurrentPolicy(crowi, stub.effectiveAccessPolicyId);
    if (!head) return { refusal: 'policy-unusable' };
    targets.push({ policy: head });
  }
  if (targets.length > 0) {
    const decided = await authorizeStructuralPolicy(crowi, { actorId: h.actorId, targets });
    if (decided.kind === 'unavailable') return { refusal: 'policy-unusable' };
    if (decided.kind === 'deny') return { refusal: 'structural-forbidden' };
  }
  return { stubs };
}

async function sealDeletion(crowi: Crowi, operation: AuthorizationOperationDocument, h: StoredHierarchy): Promise<{ ok: true } | { ok: false; code: string }> {
  if (!h.rootPageId) return { ok: false, code: 'page-hidden' };
  const root = await readEvidence(crowi, h.rootPageId);
  if (!root || root === 'malformed' || root.redirectTo !== null) return { ok: false, code: 'page-hidden' };
  // D-4a: a root whose base moved since the request is refused before anything is marked.
  const generation = root.raw.accessGeneration;
  const rootGeneration = generation.present && typeof generation.value === 'number' ? generation.value : 0;
  const rootRevision = root.revision ? objectIdHex(root.revision) : null;
  if (
    !h.rootBase ||
    h.rootBase.generation !== rootGeneration ||
    h.rootBase.revision !== rootRevision ||
    root.accessPolicyTransition ||
    root.historyTransition
  ) {
    return { ok: false, code: 'page-transition-in-progress' };
  }
  const read = await authorizePageMutation(crowi, snapshotOfEvidence(root), h.actorId, 'read', { lifecycle: 'any' });
  if (read !== 'allow') return { ok: false, code: 'page-hidden' };
  const manage = await authorizePageMutation(crowi, snapshotOfEvidence(root), h.actorId, 'manage', { lifecycle: 'any' });
  if (manage !== 'allow') return { ok: false, code: h.authority === 'model' && manage === 'deny-forbidden' ? 'structural-forbidden' : 'page-hidden' };
  const set = await computeDeletionSet(crowi, h, root);
  if ('refusal' in set) return { ok: false, code: set.refusal };

  const parentId = operation._id;
  const fingerprint = operation.requestFingerprint;
  const rootIdentity = jointChildIdentity(parentId, 'hard-delete', root.pageId);
  const rootChild = await createJointChildOperation(crowi, {
    actor: h.actorId,
    command: JOINT_CHILD_COMMAND_OF['hard-delete'],
    ...rootIdentity,
    requestFingerprint: fingerprint,
    parentAuthorizationOperationId: parentId,
    page: root.pageId,
    fromPath: root.path,
    source: h.source,
  });
  await sealJointChildSource(crowi, rootChild, sealSourceOf(root));
  for (const stub of set.stubs) {
    const identity = jointChildIdentity(parentId, 'stub-cleanup', stub.pageId);
    const child = await createJointChildOperation(crowi, {
      actor: h.actorId,
      command: JOINT_CHILD_COMMAND_OF['stub-cleanup'],
      ...identity,
      requestFingerprint: fingerprint,
      parentAuthorizationOperationId: parentId,
      parentHistoryOperationId: rootChild._id,
      page: stub.pageId,
      fromPath: stub.path,
      source: h.source,
    });
    await sealJointChildSource(crowi, child, sealSourceOf(stub));
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------------------------
// Which marked Page is which
// ---------------------------------------------------------------------------------------------

async function isMover(crowi: Crowi, operation: AuthorizationOperationDocument, h: StoredHierarchy, pageId: Types.ObjectId): Promise<boolean> {
  if (h.command === 'hard-delete') return false;
  if (h.command !== 'subtree-rename') return h.rootPageId?.equals(pageId) === true;
  return (await readChild(crowi, operation._id, 'subtree-member', pageId)) !== null;
}

/** The children of the moved Pages among `pageIds`, by hex Page id, in one read. */
async function moverChildrenOf(
  crowi: Crowi,
  operation: AuthorizationOperationDocument,
  h: StoredHierarchy,
  pageIds: readonly Types.ObjectId[],
): Promise<Map<string, PageHistoryOperationDocument>> {
  const role = moverRole(h);
  const candidates = h.command === 'subtree-rename' ? pageIds : pageIds.filter((id) => h.rootPageId?.equals(id));
  if (!role || candidates.length === 0) return new Map();
  const children = (await crowi
    .model('PageHistoryOperation')
    .find({ operationId: { $in: candidates.map((id) => jointChildIdentity(operation._id, role, id).operationId) } })
    .read('primary')
    .exec()) as PageHistoryOperationDocument[];
  return new Map(children.map((child) => [objectIdHex(child.page as Types.ObjectId), child]));
}

/** Whether a Page moves, from the children of its unit: a move of one Page names it, a subtree move by its child. */
const isMoverIn = (h: StoredHierarchy, children: ReadonlyMap<string, unknown>, pageId: Types.ObjectId): boolean =>
  h.command === 'subtree-rename' ? children.has(objectIdHex(pageId)) : h.command !== 'hard-delete' && h.rootPageId?.equals(pageId) === true;

/** The final of one marked Page from the rule and its own sealed source; null when the rule does not reach it. */
function finalOfMarked(h: StoredHierarchy, marker: PageAccessTransition, mover: boolean): PageTransitionFinal | null {
  const source = marker.sourceDigestInputs;
  const status = nullOrValue(source.status);
  const pointer = nullOrValue(source.effectiveAccessPolicyId);
  const pointerHex = pointer ? objectIdHex(pointer) : null;
  if (h.command === 'hard-delete') return { path: source.path, status };
  if (mover) {
    const path = mapMovedPath(source.path, h);
    const finalStatus = h.command === 'trash' ? STATUS_DELETED : h.command === 'restore' ? STATUS_PUBLISHED : status;
    if (h.authority === 'legacy') {
      return { path, status: finalStatus, effectiveAccessPolicyId: null, authorizationPath: h.command === 'trash' ? source.path : path };
    }
    const final: PageTransitionFinal = {
      path,
      status: finalStatus,
      effectiveAccessPolicyId: h.rule.movedTarget ? new Types.ObjectId(h.rule.movedTarget) : pointer,
    };
    // A trashed Page keeps the authorization path it had (L-1); a live one is governed by where it now is.
    if (h.command !== 'trash') final.authorizationPath = path;
    return final;
  }
  if (h.authority === 'model') {
    if (isRemainderOf(source.path, pointerHex, h) && h.rule.remainderTo) {
      return { path: source.path, status, effectiveAccessPolicyId: new Types.ObjectId(h.rule.remainderTo), authorizationPath: source.path };
    }
    if (h.rule.absorptionFrom && pointerHex === h.rule.absorptionFrom && h.rule.absorptionTo) {
      return { path: source.path, status, effectiveAccessPolicyId: new Types.ObjectId(h.rule.absorptionTo), authorizationPath: source.path };
    }
  }
  return null;
}

async function finalOfPage(crowi: Crowi, operation: AuthorizationOperationDocument, page: ExtensionMarkedPage): Promise<PageTransitionFinal | null> {
  const h = readStoredHierarchy(operation);
  if (!h) return null;
  return finalOfMarked(h, page.marker, await isMover(crowi, operation, h, page.pageId));
}

/** The class a marked Page had in the plan, read back from its marker, for the digest of what was marked. */
function classOf(h: StoredHierarchy, marker: PageAccessTransition, mover: boolean): MovePlanPageClass {
  if (mover) return 'mover';
  const pointer = nullOrValue(marker.sourceDigestInputs.effectiveAccessPolicyId);
  return isRemainderOf(marker.sourceDigestInputs.path, pointer ? objectIdHex(pointer) : null, h) ? 'remainder' : 'absorption';
}

// ---------------------------------------------------------------------------------------------
// Writes of one moved Page
// ---------------------------------------------------------------------------------------------

/** Remove a sealed redirect stub exactly, record it on its child and clean its rows. Idempotent. */
export async function removeSealedStub(
  crowi: Crowi,
  parent: AuthorizationOperationDocument,
  child: PageHistoryOperationDocument,
): Promise<'done' | 'conflict'> {
  if (progressOf(child).deleted === true) return 'done';
  const sealed = readSealedSource(child.sealedSource);
  if (!sealed || !child.page) return 'conflict';
  const evidence = await readEvidence(crowi, child.page);
  if (evidence === 'malformed') return 'conflict';
  if (evidence === null) {
    await recordJointChildProgress(crowi, child, { deleted: true });
    return 'done';
  }
  const marker = evidence.accessPolicyTransition;
  let context = marker ? acquireJointHierarchyContext({ parent, child, page: { pageId: child.page, marker, evidence } }) : null;
  if (!context) {
    // A replaced occupant is not part of the region the coordinator marks: mark it here, exactly as sealed, first.
    const digest = readTransitionDigest(parent);
    if (!digest || !evidence.redirectTo) return 'conflict';
    if (!sealedSourceStillMatches(sealed, evidence)) return 'conflict';
    const placed = await markRedirectStub(crowi, parent._id, digest, evidence);
    if (placed !== 'set') return 'conflict';
    const marked = await readEvidence(crowi, child.page);
    if (!marked || marked === 'malformed' || !marked.accessPolicyTransition) return 'conflict';
    context = acquireJointHierarchyContext({ parent, child, page: { pageId: child.page, marker: marked.accessPolicyTransition, evidence: marked } });
    if (!context) return 'conflict';
  }
  const outcome = await deletePageWithMode(crowi, { pageId: child.page, path: sealed.path, actor: child.actor, mode: 'redirect_stub_cleanup', exact: context });
  if (outcome === 'mismatch') return 'conflict';
  await recordJointChildProgress(crowi, child, { deleted: true });
  return 'done';
}

const sealedSourceStillMatches = (sealed: ReturnType<typeof readSealedSource>, evidence: PageVersionEvidence): boolean =>
  !!sealed && JSON.stringify(sealSourceOf(evidence)) === JSON.stringify(sealed);

const readTransitionDigest = (operation: AuthorizationOperationDocument): string | null =>
  isRecord(operation.intent) && isRecord(operation.intent.transition) && typeof operation.intent.transition.targetDigest === 'string'
    ? operation.intent.transition.targetDigest
    : null;

/** The authorization path the moved Page had when its child sealed it. */
const sealedAuthorizationPath = (child: Pick<PageHistoryOperationDocument, 'sealedSource'>): string | null => {
  const raw = readSealedSource(child.sealedSource)?.authorizationPath;
  return raw?.present && typeof raw.value === 'string' ? raw.value : null;
};

/** The fixed id of the stub a move leaves at the path it vacated. */
const stubIdOf = (child: Pick<PageHistoryOperationDocument, 'operationId'>): Types.ObjectId =>
  new Types.ObjectId(createHash('sha256').update(`crowi-hierarchy-stub-v1\0${child.operationId}`).digest('hex').slice(0, 24));

/** L-3: the stub a move leaves, once; what was done is recorded on the moved Page's child before anything relies on it. */
export async function createVacatedStub(
  crowi: Crowi,
  input: {
    h: Pick<StoredHierarchy, 'actorId' | 'authority'>;
    child: PageHistoryOperationDocument;
    sourcePointer: Types.ObjectId | null;
    sourceAuthorizationPath: string | null;
    /** The acting user, when the caller read it for a unit. */
    user?: UserDocument | null;
  },
): Promise<boolean> {
  const progress = progressOf(input.child);
  if (typeof progress.stubCreated === 'boolean') return progress.stubCreated;
  const { h, child } = input;
  const stubId = stubIdOf(child);
  const created =
    child.createRedirect === true
      ? await createJointRedirectStub(crowi, {
          stubId,
          fromPath: child.fromPath as string,
          toPath: child.toPath as string,
          user: input.user ?? (await loadActor(crowi, h.actorId)),
          authority: h.authority,
          sourcePointer: input.sourcePointer,
          sourceAuthorizationPath: input.sourceAuthorizationPath,
        })
      : false;
  await recordJointChildProgress(crowi, child, { stubCreated: created, stubId: objectIdHex(stubId) });
  return created;
}

/** J-5: a rename keeps its untracked promotion before the seal; one that has not finished keeps the operation waiting. */
async function promoteBeforeSeal(crowi: Crowi, h: StoredHierarchy): Promise<'ok' | 'wait'> {
  if (h.command !== 'rename' || !h.rootPageId) return 'ok';
  const promoted = await promoteUntrackedSource(crowi, { pageId: h.rootPageId, fromPath: h.rootFrom });
  return promoted === 'contended' ? 'wait' : 'ok';
}

async function applyMover(
  crowi: Crowi,
  operation: AuthorizationOperationDocument,
  h: StoredHierarchy,
  member: { pageId: Types.ObjectId; marker: PageAccessTransition; final: PageTransitionFinal; evidence: PageVersionEvidence },
): Promise<'written' | 'already' | 'conflict' | 'pending'> {
  const role = moverRole(h) as JointChildRole;
  const child = await readChild(crowi, operation._id, role, member.pageId);
  if (!child) return 'conflict';
  const context = acquireJointHierarchyContext({ parent: operation, child, page: member });
  if (!context) return 'conflict';
  const final = member.final as JointTransitionFinal;
  const fromPath = child.fromPath as string;
  const toPath = child.toPath as string;

  // The occupant this move replaces goes first, exactly as sealed: never anything else at that path, never what redirects to it.
  const occupants = (await crowi
    .model('PageHistoryOperation')
    .find({ parentAuthorizationOperationId: operation._id, parentHistoryOperationId: child._id, command: 'hierarchy_stub_cleanup' })
    .read('primary')
    .exec()) as PageHistoryOperationDocument[];
  for (const occupant of occupants) {
    if ((await removeSealedStub(crowi, operation, occupant)) === 'conflict') return 'conflict';
  }

  const atFinal = member.evidence.path === final.path;
  if (!atFinal) {
    const written = await enterJointTransition(crowi, context, { final, advanceEpoch: h.command === 'rename' || h.command === 'subtree-rename' });
    if (written !== 'written') {
      const reread = await readEvidence(crowi, member.pageId);
      if (!reread || reread === 'malformed' || reread.path !== final.path) return 'conflict';
    }
  }
  if (h.command === 'trash' || h.command === 'restore') {
    const effects = h.command === 'trash' ? runJointTrashEffects : runJointRestoreEffects;
    const done = await effects(crowi, { context, fromPath, toPath, lineageAlreadyReset: progressOf(child).lineageReset === true });
    if (done !== 'done') return 'conflict';
    await recordJointChildProgress(crowi, child, { lineageReset: true });
  } else {
    await runJointRenameEffects(crowi, { pageId: member.pageId, fromPath, toPath });
  }
  if (h.command !== 'restore') {
    await createVacatedStub(crowi, {
      h,
      child,
      sourcePointer: nullOrValue(member.marker.sourceDigestInputs.effectiveAccessPolicyId),
      sourceAuthorizationPath: sealedAuthorizationPath(child),
    });
  }
  return atFinal ? 'already' : 'written';
}

// ---------------------------------------------------------------------------------------------
// Writes of one unit
// ---------------------------------------------------------------------------------------------

type MarkedMember = ExtensionMarkedPage & { final: PageTransitionFinal };
type UnitOutcome = 'written' | 'pending' | 'lease-lost' | { conflict: Types.ObjectId };

/** One moved Page of a subtree unit with what its write needs. */
interface SubtreeMover {
  member: MarkedMember;
  child: PageHistoryOperationDocument;
  context: NonNullable<ReturnType<typeof acquireJointHierarchyContext>>;
}

/** Write the paths of a unit's moved Pages together; a send that failed is judged Page by Page from the primary. */
async function writeMoverPaths(crowi: Crowi, operationId: Types.ObjectId, movers: readonly SubtreeMover[], renew: LeaseRenewer): Promise<UnitOutcome> {
  let pending = movers;
  let failures = 0;
  while (pending.length > 0) {
    if ((await renew()) === 'lease-lost') return 'lease-lost';
    const outcome = await sendPageBatch(pending.length, () =>
      enterJointTransitionsBatch(
        crowi,
        pending.map(({ context, member }) => ({ context, final: member.final as JointTransitionFinal })),
        { advanceEpoch: true },
      ),
    );
    if (outcome === 'all') break;
    if (outcome === 'threw' && ++failures > 1) return 'pending';
    const entries = await loadRawPageVersionEvidenceMany(
      crowi,
      pending.map(({ member }) => member.pageId),
    );
    const unwritten: SubtreeMover[] = [];
    for (const mover of pending) {
      const { member, context } = mover;
      const entry = entries.get(String(member.pageId));
      if (entry?.kind !== 'evidence') return { conflict: member.pageId };
      if (entry.evidence.path === member.final.path) continue;
      // Only after a send that threw is a Page still at its sealed source worth sending again.
      const untouched = entry.evidence.path === context.source.path && markerOwnedBy(entry.evidence.accessPolicyTransition, operationId);
      if (outcome !== 'threw' || !untouched) return { conflict: member.pageId };
      unwritten.push(mover);
    }
    pending = unwritten;
  }
  return 'written';
}

/**
 * The moved Pages of one subtree unit, in the order one Page takes: every context first (a unit with one that cannot be
 * had writes nothing), the replaced stubs, the paths, the display paths of their revisions, then the stubs left behind.
 */
async function applySubtreeMovers(
  crowi: Crowi,
  operation: AuthorizationOperationDocument,
  h: StoredHierarchy,
  members: readonly MarkedMember[],
  children: ReadonlyMap<string, PageHistoryOperationDocument>,
  renew: LeaseRenewer,
): Promise<UnitOutcome> {
  if (members.length === 0) return 'written';
  const movers: SubtreeMover[] = [];
  for (const member of members) {
    const child = children.get(objectIdHex(member.pageId)) as PageHistoryOperationDocument;
    const context = acquireJointHierarchyContext({ parent: operation, child, page: member });
    if (!context) return { conflict: member.pageId };
    movers.push({ member, child, context });
  }

  const occupants = (await crowi
    .model('PageHistoryOperation')
    .find({
      parentAuthorizationOperationId: operation._id,
      command: 'hierarchy_stub_cleanup',
      parentHistoryOperationId: { $in: movers.map(({ child }) => child._id) },
    })
    .read('primary')
    .exec()) as PageHistoryOperationDocument[];
  const removed = await mapHalting(occupants, renew, async (occupant) =>
    (await removeSealedStub(crowi, operation, occupant)) === 'conflict' ? occupant : null,
  );
  if (removed.leaseLost) return 'lease-lost';
  const failed = removed.failure;
  if (failed) {
    // Named as the move's own Page, which the stub is replaced for.
    const owner = movers.find(({ child }) => failed.parentHistoryOperationId?.equals(child._id));
    return { conflict: owner?.member.pageId ?? (failed.page as Types.ObjectId) };
  }

  const written = await writeMoverPaths(
    crowi,
    operation._id,
    movers.filter(({ member }) => member.evidence.path !== member.final.path),
    renew,
  );
  if (written !== 'written') return written;

  if ((await renew()) === 'lease-lost') return 'lease-lost';
  for (const { member } of movers) crowi.model('Page').invalidateLiveCollabDoc(member.pageId, 'page-renamed');
  await syncVacatedRevisionPaths(
    crowi,
    movers.map(({ member, child }) => ({ pageId: member.pageId, fromPath: child.fromPath as string, toPath: child.toPath as string })),
  );

  const owed = movers.filter(({ child }) => typeof progressOf(child).stubCreated !== 'boolean');
  const redirecting = owed.filter(({ child }) => child.createRedirect === true);
  if (redirecting.length > 0) {
    const user = await loadActor(crowi, h.actorId);
    const created = await mapHalting(redirecting, renew, async ({ member, child }) => {
      await createVacatedStub(crowi, {
        h,
        child,
        sourcePointer: nullOrValue(member.marker.sourceDigestInputs.effectiveAccessPolicyId),
        sourceAuthorizationPath: sealedAuthorizationPath(child),
        user,
      });
      return null;
    });
    if (created.leaseLost) return 'lease-lost';
  }
  const without = owed.filter(({ child }) => child.createRedirect !== true);
  if (without.length > 0) {
    if ((await renew()) === 'lease-lost') return 'lease-lost';
    await recordJointChildProgressMany(
      crowi,
      without.map(({ child }) => ({ child, patch: { stubCreated: false, stubId: objectIdHex(stubIdOf(child)) } })),
    );
  }
  return 'written';
}

async function applyHierarchyUnit(
  crowi: Crowi,
  operation: AuthorizationOperationDocument,
  members: readonly MarkedMember[],
  renew: LeaseRenewer,
): Promise<UnitOutcome> {
  const h = readStoredHierarchy(operation);
  if (!h) return { conflict: members[0].pageId };
  const children = await moverChildrenOf(
    crowi,
    operation,
    h,
    members.map((member) => member.pageId),
  );
  const movers = members.filter((member) => isMoverIn(h, children, member.pageId));
  const others = members.filter((member) => !isMoverIn(h, children, member.pageId));
  if (h.command === 'subtree-rename') {
    const moved = await applySubtreeMovers(crowi, operation, h, movers, children, renew);
    if (moved !== 'written') return moved;
  } else {
    for (const member of movers) {
      if ((await renew()) === 'lease-lost') return 'lease-lost';
      const applied = await applyMover(crowi, operation, h, member);
      if (applied === 'conflict') return { conflict: member.pageId };
      if (applied === 'pending') return 'pending';
    }
  }
  const repointed = await writePagesUnderAccessTransitionBatch(crowi, {
    kind: 'hierarchy',
    targetDigest: readTransitionDigest(operation) ?? '',
    pages: others,
    renew,
  });
  if (repointed.kind === 'mismatch') return { conflict: repointed.pageId };
  return repointed.kind;
}

// ---------------------------------------------------------------------------------------------
// The hard delete (D-4 / D-4a)
// ---------------------------------------------------------------------------------------------

/** The fixed id of a hard delete's deletion record. */
const deletionRecordIdOf = (parentId: Types.ObjectId): Types.ObjectId =>
  new Types.ObjectId(
    createHash('sha256')
      .update(`crowi-hierarchy-deletion-record-v1\0${objectIdHex(parentId)}`)
      .digest('hex')
      .slice(0, 24),
  );

async function deleteOneSealed(
  crowi: Crowi,
  parent: AuthorizationOperationDocument,
  child: PageHistoryOperationDocument,
  mode: 'user_hard_delete' | 'redirect_stub_cleanup',
): Promise<'done' | 'conflict'> {
  if (progressOf(child).deleted === true) return 'done';
  if (!child.page) return 'conflict';
  const evidence = await readEvidence(crowi, child.page);
  if (evidence === 'malformed') return 'conflict';
  if (evidence === null) {
    await recordJointChildProgress(crowi, child, { deleted: true });
    return 'done';
  }
  const marker = evidence.accessPolicyTransition;
  if (!marker) return 'conflict';
  const context = acquireJointHierarchyContext({ parent, child, page: { pageId: child.page, marker, evidence } });
  if (!context) return 'conflict';
  const outcome = await deletePageWithMode(crowi, { pageId: child.page, path: evidence.path, actor: child.actor, mode, exact: context });
  if (outcome === 'mismatch') return 'conflict';
  await recordJointChildProgress(crowi, child, { deleted: true });
  return 'done';
}

/** Whether any Page other than those already gone still points at the root's own policy or redirects into the deleted paths. */
async function deletionResidue(crowi: Crowi, rootPageId: Types.ObjectId, paths: readonly string[], ignore: readonly Types.ObjectId[]): Promise<boolean> {
  const Page = crowi.model('Page');
  const owned = await readPolicyByScope(crowi, { kind: 'page', anchorPageId: rootPageId });
  if (owned) {
    const referencing = await Page.collection.countDocuments(
      { effectiveAccessPolicyId: owned._id, _id: { $nin: [rootPageId, ...ignore] } },
      { readPreference: 'primary' },
    );
    if (referencing > 0) return true;
  }
  const inbound = await Page.collection.countDocuments(
    { redirectTo: { $in: [...paths] }, _id: { $nin: [rootPageId, ...ignore] } },
    { readPreference: 'primary' },
  );
  return inbound > 0;
}

async function runDeletion(crowi: Crowi, operation: AuthorizationOperationDocument, h: StoredHierarchy): Promise<'written' | 'conflict' | 'pending'> {
  if (!h.rootPageId) return 'conflict';
  const rootChild = await readChild(crowi, operation._id, 'hard-delete', h.rootPageId);
  if (!rootChild) return 'conflict';
  const stubChildren = (await listJointChildren(crowi, operation._id)).filter((child) => child.command === 'hierarchy_stub_cleanup');
  const rootSealed = readSealedSource(rootChild.sealedSource);
  if (!rootSealed) return 'conflict';
  const paths = [rootSealed.path, ...stubChildren.map((child) => child.fromPath as string)];
  const pageEvent = crowi.event('Page');

  const deleteRoot = async (): Promise<'done' | 'conflict' | 'pending'> => {
    if (progressOf(rootChild).deleted === true) return 'done';
    if (progressOf(rootChild).recordCreated !== true) {
      await ensurePageDeletionRecord(crowi, {
        recordId: deletionRecordIdOf(operation._id),
        pageId: h.rootPageId as Types.ObjectId,
        path: rootSealed.path,
        actor: h.actorId,
      });
      await recordJointChildProgress(crowi, rootChild, { recordCreated: true });
    }
    const snapshot = (await crowi.model('Page').findById(h.rootPageId).exec()) as PageDocument | null;
    const deleted = await deleteOneSealed(crowi, operation, rootChild, 'user_hard_delete');
    if (deleted !== 'done') return deleted;
    // Local reload prompt immediately after the delete was adopted; remote replicas learn it from the invalidation.
    crowi.model('Page').invalidateLiveCollabDoc(h.rootPageId as Types.ObjectId, 'page-deleted');
    if (snapshot) pageEvent.emit('delete', snapshot, await loadActor(crowi, h.actorId));
    return 'done';
  };

  if (h.authority === 'legacy') {
    const root = await deleteRoot();
    if (root !== 'done') return root;
    for (const child of stubChildren) {
      if ((await deleteOneSealed(crowi, operation, child, 'redirect_stub_cleanup')) !== 'done') return 'conflict';
    }
    return 'written';
  }

  // Model: every stub first, each adopted before the next; then nothing may still point at the policy or into the
  // deleted paths; only then the root.
  for (const child of stubChildren) {
    if ((await deleteOneSealed(crowi, operation, child, 'redirect_stub_cleanup')) !== 'done') return 'conflict';
  }
  if (progressOf(rootChild).deleted !== true && (await deletionResidue(crowi, h.rootPageId, paths, []))) return 'pending';
  const root = await deleteRoot();
  if (root !== 'done') return root;
  if (await deletionResidue(crowi, h.rootPageId, paths, [])) return 'pending';
  return 'written';
}

/** D-5 then the strict removal of one deleted Page, with its own progress. `pending` while it is not deleted yet. */
export async function finishDeletedPage(crowi: Crowi, child: PageHistoryOperationDocument): Promise<'ok' | 'pending'> {
  const progress = progressOf(child);
  if (progress.deleted !== true || !child.page) return 'pending';
  if (progress.cleanupDone !== true) {
    const done = Array.isArray(progress.cleanupSteps) ? (progress.cleanupSteps as string[]) : [];
    const steps = [...done];
    const cleaned = await cleanupDeletedPageRelations(crowi, {
      pageId: child.page,
      done,
      record: async (step: PageRelationCleanupStep) => {
        steps.push(step);
        await recordJointChildProgress(crowi, child, { cleanupSteps: steps });
      },
    });
    if (!cleaned.complete) return 'pending';
    await recordJointChildProgress(crowi, child, { cleanupDone: true });
  }
  if (progress.strictDone !== true) {
    const result = await indexPageInSearchByIdStrict(crowi, objectIdHex(child.page));
    if (!result.ok) return 'pending';
    await recordJointChildProgress(crowi, child, { strictDone: true });
  }
  return 'ok';
}

/** {@link finishDeletedPage} for every Page a hard delete or a move removed: a move's replaced stubs together. */
export async function finishDeletedPages(crowi: Crowi, operation: AuthorizationOperationDocument, renew?: LeaseRenewer): Promise<'ok' | 'pending'> {
  const children = (await listJointChildren(crowi, operation._id)).filter(
    (child) => child.command === 'hierarchy_hard_delete' || child.command === 'hierarchy_stub_cleanup',
  );
  if (readStoredHierarchy(operation)?.command === 'hard-delete') {
    for (const child of children) if ((await finishDeletedPage(crowi, child)) === 'pending') return 'pending';
    return 'ok';
  }
  const finished = await mapHalting(children, renew ?? (async () => 'ok' as const), async (child) =>
    (await finishDeletedPage(crowi, child)) === 'pending' ? child : null,
  );
  return finished.leaseLost || finished.failure ? 'pending' : 'ok';
}

// ---------------------------------------------------------------------------------------------
// The extension
// ---------------------------------------------------------------------------------------------

/** Whether every marked Page is the one its child sealed (or, for a re-pointed Page, still at its own marker's source). */
async function checkMarks(crowi: Crowi, operation: AuthorizationOperationDocument, h: StoredHierarchy): Promise<{ ok: true } | { ok: false; code: string }> {
  const stale = { ok: false as const, code: h.authority === 'model' ? 'preview-stale' : 'page-transition-in-progress' };
  const Page = crowi.model('Page');
  const rows = (await Page.collection
    .find({ 'accessPolicyTransition.operationId': operation._id }, { projection: { _id: 1 }, readPreference: 'primary' })
    .toArray()) as unknown as { _id: Types.ObjectId }[];
  const marked = new Map<string, ExtensionMarkedPage>();
  for (const unit of unitsOf(rows)) {
    const entries = await loadRawPageVersionEvidenceMany(
      crowi,
      unit.map((row) => row._id),
    );
    for (const row of unit) {
      const entry = entries.get(String(row._id));
      if (entry?.kind !== 'evidence' || !markerOwnedBy(entry.evidence.accessPolicyTransition, operation._id)) return stale;
      marked.set(objectIdHex(row._id), { pageId: row._id, evidence: entry.evidence, marker: entry.evidence.accessPolicyTransition });
    }
  }
  const subtreeMovers = new Map<string, PageHistoryOperationDocument>();
  for (const child of await listJointChildren(crowi, operation._id)) {
    if (!child.page || child.command === 'hierarchy_subtree_rename') continue;
    // An occupant stub is marked by its own removal, not by the region.
    if (child.command === 'hierarchy_stub_cleanup' && h.command !== 'hard-delete') continue;
    const sealed = readSealedSource(child.sealedSource);
    if (!sealed) return stale;
    const page = marked.get(objectIdHex(child.page));
    if (!page || !markerMatchesSealed(page.marker, sealed)) return stale;
    if (child.command === 'hierarchy_subtree_rename_member') subtreeMovers.set(objectIdHex(child.page), child);
  }
  if (h.command === 'hard-delete') return { ok: true };
  // M-6: the marked set read back from each marker's own source (N, not N + 1) is the set the plan was built from.
  const rebuilt: Pick<MovePlanPage, 'pageId' | 'path' | 'status' | 'revision' | 'generation' | 'pointer' | 'class'>[] = [];
  const movers = new Set<string>();
  for (const page of marked.values()) {
    const source = page.marker.sourceDigestInputs;
    const pointer = nullOrValue(source.effectiveAccessPolicyId);
    const pageClass = classOf(h, page.marker, isMoverIn(h, subtreeMovers, page.pageId));
    if (pageClass === 'mover') movers.add(objectIdHex(page.pageId));
    rebuilt.push({
      pageId: page.pageId,
      path: source.path,
      status: nullOrValue(source.status),
      revision: page.evidence.revision ? objectIdHex(page.evidence.revision) : null,
      generation: source.sourceGeneration,
      pointer: pointer ? objectIdHex(pointer) : null,
      class: pageClass,
    });
  }
  if (digestTargets(rebuilt) !== h.targetsDigest) return stale;
  if (h.authority === 'model') {
    // R-3 under the gate, on what was marked: MANAGE over every moved Page's policy and every policy a changed pointer leaves.
    const targets: StructuralTarget[] = [];
    const seen = new Set<string>();
    for (const page of marked.values()) {
      const pointer = nullOrValue(page.marker.sourceDigestInputs.effectiveAccessPolicyId);
      if (!pointer) continue;
      let changes = movers.has(objectIdHex(page.pageId));
      if (!changes) {
        const final = finalOfMarked(h, page.marker, false);
        if (!final) continue;
        changes = !(final.effectiveAccessPolicyId ?? null)?.equals(pointer);
      }
      const hex = objectIdHex(pointer);
      if (!changes || seen.has(hex)) continue;
      seen.add(hex);
      const head = await readCurrentPolicy(crowi, pointer);
      if (!head) return { ok: false, code: 'policy-unusable' };
      targets.push({ policy: head });
    }
    const decided = await authorizeStructuralPolicy(crowi, { actorId: h.actorId, targets });
    if (decided.kind === 'unavailable') return { ok: false, code: 'policy-unusable' };
    if (decided.kind === 'deny') return { ok: false, code: 'structural-forbidden' };
  }
  return { ok: true };
}

async function scanMembers(crowi: Crowi, operation: AuthorizationOperationDocument, h: StoredHierarchy): Promise<RegionMember[]> {
  const members: RegionMember[] = [];
  const seen = new Set<string>();
  const push = (member: RegionMember) => {
    const hex = objectIdHex(member._id);
    if (seen.has(hex)) return;
    seen.add(hex);
    members.push(member);
  };
  const children = await listJointChildren(crowi, operation._id);
  if (h.command === 'hard-delete') {
    const digest = readTransitionDigest(operation);
    for (const child of children) {
      if (!child.page) continue;
      if (child.command === 'hierarchy_stub_cleanup') {
        // A stub carries no region marker of its own kind: this operation places its marker exactly as sealed.
        const evidence = await readEvidence(crowi, child.page);
        if (evidence && evidence !== 'malformed' && digest && sealedSourceStillMatches(readSealedSource(child.sealedSource), evidence)) {
          await markRedirectStub(crowi, operation._id, digest, evidence);
        }
        continue;
      }
      push({ _id: child.page, kind: 'page', path: child.fromPath ?? '', governingPath: child.fromPath ?? '', effectiveAccessPolicyId: null });
    }
    return members;
  }
  for (const child of children) {
    if (!child.page || child.command === 'hierarchy_subtree_rename' || child.command === 'hierarchy_stub_cleanup') continue;
    push({ _id: child.page, kind: 'page', path: child.fromPath ?? '', governingPath: child.fromPath ?? '', effectiveAccessPolicyId: null });
  }
  // Prepared creations in either region are fenced; a model move also marks what its pointer change reaches.
  const regions = h.command === 'trash' ? [h.rootFrom] : [h.rootFrom, h.rootTo];
  for (const region of regions) {
    let after: Types.ObjectId | null = null;
    for (;;) {
      // The source region is scanned as the root's own region, so a root that is an anchor is not left out as nested.
      const batch = await scanRegion(crowi, { rootPath: region, rootPageId: region === h.rootFrom ? h.rootPageId : null, excludeNestedAnchors: true, after });
      for (const member of batch.members) {
        if (member.kind === 'creation') {
          push(member);
          continue;
        }
        if (h.authority !== 'model' || !member.effectiveAccessPolicyId) continue;
        const pointer = objectIdHex(member.effectiveAccessPolicyId);
        if (region === h.rootFrom && isRemainderOf(member.path, pointer, h) && !(h.rootPageId && member._id.equals(h.rootPageId))) push(member);
        else if (region === h.rootTo && pointer === h.rule.absorptionFrom) push(member);
      }
      if (!batch.next) break;
      after = batch.next;
    }
  }
  return members;
}

/**
 * Whether a Page that follows another policy once released has no link claims left. The stored authority decides, as
 * for every other judgement of the operation: claims grant only under the model.
 */
async function linkClaimsRetired(
  crowi: Crowi,
  h: StoredHierarchy,
  page: Pick<Parameters<HierarchyOperationExtension['release']>[2], 'pageId' | 'marker' | 'final'>,
): Promise<boolean> {
  if (h.authority !== 'model' || !pointerChangeOf(page.marker, page.final)) return true;
  return retirePolicyChangedLinkClaims(crowi, { pageId: page.pageId, actorId: h.actorId });
}

/** The history entry of a moved Page: what the command did to it. */
function moveEventOf(h: StoredHierarchy, child: PageHistoryOperationDocument) {
  const fromPath = child.fromPath as string;
  const toPath = child.toPath as string;
  if (h.command === 'trash') return { kind: 'page_trashed' as const, payload: { fromPath, toPath } };
  if (h.command === 'restore') return { kind: 'page_restored' as const, payload: { fromPath, toPath } };
  return {
    kind: 'page_renamed' as const,
    payload: { fromPath, toPath, redirectCreated: progressOf(child).stubCreated === true, subtree: h.command === 'subtree-rename' },
  };
}

/**
 * The permission entry a moved Page owes before its move entry, or null. A move that kept the root's own grants installed
 * them on the root, one that replaced a moved anchor's pointer removed its own policy, and one that changed which anchor
 * governs any other moved Page made it follow another policy.
 */
async function moverPolicyEventOf(
  crowi: Crowi,
  operation: AuthorizationOperationDocument,
  h: StoredHierarchy,
  page: Pick<ExtensionMarkedPage, 'pageId' | 'marker'> & { final: PageTransitionFinal },
  sides: PolicySideReader,
): Promise<Awaited<ReturnType<typeof accessPolicyChangedEvent>> | Awaited<ReturnType<typeof accessPolicyFollowedEvent>> | null> {
  const intent = operation.intent as Record<string, unknown>;
  const flattened = readFlattenedAnchor(intent, page.pageId);
  if (isRecord(intent.policy) && h.rootPageId?.equals(page.pageId)) {
    const policy = intent.policy;
    // An intent accepted before the source was recorded has no `before`: its entry says only what happened.
    const replaces = policy.replacesOwn === true;
    return accessPolicyChangedEvent(crowi, {
      action: replaces ? 'replace' : 'install',
      operationId: objectIdHex(operation._id),
      before: { policyId: idOf(policy.sourcePolicyId), policyRevision: hexOf(policy.sourceHeadRevision), own: replaces },
      after: { policyId: idOf(policy.policyId), policyRevision: hexOf(policy.policyRevision), own: true },
    });
  }
  if (flattened) {
    return accessPolicyChangedEvent(crowi, {
      action: 'remove',
      operationId: objectIdHex(operation._id),
      before: { ...flattened.own, own: true },
      after: { ...flattened.target, own: false },
    });
  }
  return followEventOf(operation, h, page, sides);
}

/**
 * One Page's release: the link claims it loses, the history entries it still owes and the write that removes its
 * marker. A move of one Page and a repair drive it; a unit of a subtree move goes through {@link releaseHierarchyUnit}.
 */
async function releaseHierarchyPage(
  crowi: Crowi,
  operation: AuthorizationOperationDocument,
  page: Parameters<HierarchyOperationExtension['release']>[2],
): ReturnType<HierarchyOperationExtension['release']> {
  const h = readStoredHierarchy(operation);
  if (!h) return 'conflict';
  const digest = readTransitionDigest(operation) ?? '';
  if (!(await isMover(crowi, operation, h, page.pageId))) {
    if (page.evidence.redirectTo !== null) return 'conflict';
    if (!(await linkClaimsRetired(crowi, h, page))) return 'pending';
    // A Page the move re-points without moving it (a remainder, an absorbed destination Page) records that it now
    // follows another policy, in the same write that releases it.
    const released = await releaseMarkerWithHistory(crowi, {
      pageId: page.pageId,
      marker: page.marker,
      kind: 'hierarchy',
      targetDigest: digest,
      final: page.final,
      renew: page.renew,
      actor: h.actorId,
      source: h.source,
      operationId: operation._id,
      event: await followEventOf(operation, h, page, page.sides),
    });
    if (released === 'lease-lost') return 'lease-lost';
    if (released === 'contended') return 'pending';
    return released === 'released' ? 'released' : 'conflict';
  }
  const role = moverRole(h) as JointChildRole;
  const child = await readChild(crowi, operation._id, role, page.pageId);
  if (!child) return 'conflict';
  const context = acquireJointHierarchyContext({ parent: operation, child, page });
  if (!context) return 'conflict';
  // The permission entry drains first, under the marker, once per child.
  let policyEvent = progressOf(child).policyEventDone === true ? null : await moverPolicyEventOf(crowi, operation, h, page, page.sides);
  if (policyEvent && (await hasAccessPolicyEntry(crowi, page.pageId, operation._id))) {
    // Written by an attempt that stopped before its latch: the entry is the durable evidence, so it is not written again.
    await recordJointChildProgress(crowi, child, { policyEventDone: true });
    policyEvent = null;
  }
  if (policyEvent) {
    const event = policyEvent;
    const operationHex = objectIdHex(operation._id);
    const recorded = await runPageEventCommand(crowi, {
      pageId: page.pageId,
      actor: h.actorId,
      source: h.source,
      operationId: operationHex,
      marker: releaseMarkerPin(operation._id, page.marker, 'hierarchy'),
      plan: (snapshot) =>
        isOwnPendingAccessEntry(snapshot.pendingHistoryEntry, operationHex)
          ? { decision: 'noop', reason: 'already-staged' }
          : { decision: 'write', expected: { redirectTo: null }, set: {}, event },
    });
    if (recorded.status === 'contended') return 'pending';
    if (recorded.status !== 'committed' && recorded.status !== 'noop') return 'conflict';
    await recordJointChildProgress(crowi, child, { policyEventDone: true });
  }
  let groupOperationId: string | null = null;
  if (h.command === 'subtree-rename') {
    const root = await readChild(crowi, operation._id, 'subtree-root', null);
    groupOperationId = root?.groupOperationId ?? null;
    if (!groupOperationId) return 'conflict';
  }
  const redirectCreated = progressOf(child).stubCreated === true;
  if (!(await linkClaimsRetired(crowi, h, page))) return 'pending';
  const released = await exitJointTransition(crowi, context, {
    actor: h.actorId,
    source: h.source,
    eventOperationId: groupOperationId ?? child.operationId,
    final: page.final as JointTransitionFinal,
    event: moveEventOf(h, child),
  });
  if (released.status === 'contended') return 'pending';
  if (released.status !== 'committed') return 'conflict';
  await recordJointChildProgress(crowi, child, { released: true, eventless: released.eventId === null });
  if (h.command !== 'trash' && !redirectCreated) crowi.event('Page').emit('update', released.page, await loadActor(crowi, h.actorId));
  return 'released';
}

/**
 * The permission entries a unit of moved Pages owes, written under their markers before the move entries. A Page whose
 * outbox stays busy, or whose entry does not land, is answered as blocked and keeps its marker.
 */
async function recordMoverPolicyEntries(
  crowi: Crowi,
  operation: AuthorizationOperationDocument,
  h: StoredHierarchy,
  pages: readonly MarkedMember[],
  children: ReadonlyMap<string, PageHistoryOperationDocument>,
  context: { renew: LeaseRenewer; sides: PolicySideReader },
): Promise<Set<string> | 'lease-lost'> {
  const operationHex = objectIdHex(operation._id);
  const childOf = (page: MarkedMember) => children.get(objectIdHex(page.pageId)) as PageHistoryOperationDocument;
  const owed: { page: MarkedMember; event: NonNullable<Awaited<ReturnType<typeof moverPolicyEventOf>>> }[] = [];
  for (const page of pages) {
    if (progressOf(childOf(page)).policyEventDone === true) continue;
    const event = await moverPolicyEventOf(crowi, operation, h, page, context.sides);
    if (event) owed.push({ page, event });
  }
  const blocked = new Set<string>();
  if (owed.length === 0) return blocked;
  const ids = owed.map(({ page }) => page.pageId);
  const entered = async () =>
    new Set(
      (
        (await crowi
          .model('PageHistoryEvent')
          .find({ page: { $in: ids }, operationId: operationHex, kind: 'access_policy_changed' }, { page: 1 })
          .read('primary')
          .lean()
          .exec()) as unknown as { page: Types.ObjectId }[]
      ).map((row) => objectIdHex(row.page)),
    );
  await materializePendingPageEvents(crowi, ids);
  const existing = await entered();
  const missing = owed.filter(({ page }) => !existing.has(objectIdHex(page.pageId)));
  if (missing.length > 0) {
    const rows = (await crowi
      .model('Page')
      .find({ _id: { $in: missing.map(({ page }) => page.pageId) } })
      .select('historyTracking pendingHistoryEntry')
      .read('primary')
      .lean()
      .exec()) as unknown as { _id: Types.ObjectId; historyTracking?: { state?: string | null } | null; pendingHistoryEntry?: unknown }[];
    const stateOf = new Map(rows.map((row) => [objectIdHex(row._id), row]));
    const writable = missing.filter(({ page }) => {
      const state = stateOf.get(objectIdHex(page.pageId));
      // A Page that tracks no history records nothing.
      if (state?.historyTracking?.state !== 'ready') return false;
      if (state.pendingHistoryEntry != null) blocked.add(objectIdHex(page.pageId));
      return state.pendingHistoryEntry == null;
    });
    if (writable.length > 0) {
      const recorded = await runMarkerReleaseEventBatch(crowi, {
        actor: h.actorId,
        source: h.source,
        operationId: operationHex,
        items: writable.map(({ page, event }) => ({
          pageId: page.pageId,
          marker: releaseMarkerPin(operation._id, page.marker, 'hierarchy'),
          expected: { redirectTo: null },
          event,
        })),
        renew: context.renew,
        keepMarker: true,
      });
      if (recorded.kind === 'lease-lost') return 'lease-lost';
      await materializePendingPageEvents(crowi, ids);
      const landed = await entered();
      for (const { page } of writable) if (!landed.has(objectIdHex(page.pageId))) blocked.add(objectIdHex(page.pageId));
    }
  }
  await recordJointChildProgressMany(
    crowi,
    owed.filter(({ page }) => !blocked.has(objectIdHex(page.pageId))).map(({ page }) => ({ child: childOf(page), patch: { policyEventDone: true } })),
  );
  return blocked;
}

/**
 * The moved Pages of a subtree unit: each move entry lands with the release of its marker, in one write per Page sent
 * together.
 */
async function releaseSubtreeMovers(
  crowi: Crowi,
  operation: AuthorizationOperationDocument,
  h: StoredHierarchy,
  pages: readonly MarkedMember[],
  children: ReadonlyMap<string, PageHistoryOperationDocument>,
  renew: LeaseRenewer,
): Promise<{ deferred: boolean } | 'lease-lost' | { conflict: Types.ObjectId }> {
  if (pages.length === 0) return { deferred: false };
  const root = await readChild(crowi, operation._id, 'subtree-root', null);
  if (!root?.groupOperationId) return { conflict: pages[0].pageId };
  const releases: (MarkerReleaseItem & { child: PageHistoryOperationDocument })[] = [];
  for (const page of pages) {
    const child = children.get(objectIdHex(page.pageId)) as PageHistoryOperationDocument;
    const context = acquireJointHierarchyContext({ parent: operation, child, page });
    if (!context) return { conflict: page.pageId };
    const { marker, expected } = jointExitRelease(context, page.final as JointTransitionFinal);
    releases.push({
      pageId: page.pageId,
      marker: page.marker,
      final: page.final,
      child,
      history: { pageId: page.pageId, marker, expected, event: moveEventOf(h, child) },
    });
  }
  const sent = await sendMarkerReleases(crowi, {
    operationId: operation._id,
    kind: 'hierarchy',
    targetDigest: readTransitionDigest(operation) ?? '',
    actorId: h.actorId,
    source: h.source,
    eventOperationId: root.groupOperationId,
    releases,
    renew,
  });
  if (sent.kind === 'lease-lost') return 'lease-lost';
  // A Page that did not match waits for a resume; unlike a re-pointed one it is never handed to recovery.
  const held = new Set(
    (
      (await crowi
        .model('Page')
        .collection.find(
          { _id: { $in: pages.map((page) => page.pageId) }, 'accessPolicyTransition.operationId': operation._id },
          { projection: { _id: 1 }, readPreference: 'primary' },
        )
        .toArray()) as unknown as { _id: Types.ObjectId }[]
    ).map((row) => objectIdHex(row._id)),
  );
  const released = releases.filter((release) => !held.has(objectIdHex(release.pageId)));
  await materializePendingPageEvents(
    crowi,
    released.map((release) => release.pageId),
  );
  await recordReleasedMoves(
    crowi,
    released.map((release) => release.child),
    root,
  );
  const unredirected = released.filter(({ child }) => progressOf(child).stubCreated !== true).map((release) => release.pageId);
  if (unredirected.length > 0) {
    const docs = (await crowi
      .model('Page')
      .find({ _id: { $in: unredirected } })
      .read('primary')
      .exec()) as PageDocument[];
    const user = await loadActor(crowi, h.actorId);
    for (const doc of docs) crowi.event('Page').emit('update', doc, user);
  }
  return { deferred: held.size > 0 };
}

/** The re-pointed Pages of a unit, released as a permission change releases them, each with its `follow` entry. */
async function releaseRepointed(
  crowi: Crowi,
  operation: AuthorizationOperationDocument,
  h: StoredHierarchy,
  pages: readonly MarkedMember[],
  context: { renew: LeaseRenewer; sides: PolicySideReader },
): Promise<{ deferred: boolean } | 'lease-lost' | { conflict: Types.ObjectId }> {
  if (pages.length === 0) return { deferred: false };
  const digest = readTransitionDigest(operation) ?? '';
  const releases: MarkerReleaseItem[] = [];
  for (const page of pages) {
    const event = await followEventOf(operation, h, page, context.sides);
    let history: MarkerReleaseItem['history'] = null;
    if (event) {
      if (!markerFenceMatches(page.marker, { kind: 'hierarchy', targetDigest: digest, pageId: page.pageId })) return { conflict: page.pageId };
      history = {
        pageId: page.pageId,
        marker: releaseMarkerPin(operation._id, page.marker, 'hierarchy'),
        expected: appliedReleaseExpected(page.pageId, page.marker, 'hierarchy', page.final),
        event,
      };
    }
    releases.push({ pageId: page.pageId, marker: page.marker, final: page.final, history });
  }
  const sent = await sendMarkerReleases(crowi, {
    operationId: operation._id,
    kind: 'hierarchy',
    targetDigest: digest,
    actorId: h.actorId,
    source: h.source,
    eventOperationId: objectIdHex(operation._id),
    releases,
    renew: context.renew,
  });
  if (sent.kind === 'lease-lost') return 'lease-lost';
  await materializePendingPageEvents(
    crowi,
    releases.filter((release) => release.history).map((release) => release.pageId),
  );
  if (sent.mismatched) return { conflict: sent.mismatched };
  return { deferred: sent.abandoned || sent.pending.length > 0 };
}

async function releaseHierarchyUnit(
  crowi: Crowi,
  operation: AuthorizationOperationDocument,
  pages: readonly MarkedMember[],
  context: { renew: LeaseRenewer; sides: PolicySideReader },
): Promise<{ kind: 'done'; deferred: boolean } | 'lease-lost' | { conflict: Types.ObjectId }> {
  const h = readStoredHierarchy(operation);
  if (!h) return { conflict: pages[0].pageId };
  const children = await moverChildrenOf(
    crowi,
    operation,
    h,
    pages.map((page) => page.pageId),
  );
  let deferred = false;
  const movers = pages.filter((page) => isMoverIn(h, children, page.pageId));
  const others = pages.filter((page) => !isMoverIn(h, children, page.pageId));
  const together = h.command === 'subtree-rename';
  if (!together) {
    for (const page of movers) {
      if ((await context.renew()) === 'lease-lost') return 'lease-lost';
      const released = await releaseHierarchyPage(crowi, operation, { ...page, ...context });
      if (released === 'lease-lost') return 'lease-lost';
      if (released === 'conflict') return { conflict: page.pageId };
      deferred ||= released === 'pending';
    }
  }
  const redirect = others.find((page) => page.evidence.redirectTo !== null);
  if (redirect) return { conflict: redirect.pageId };
  const moving = together ? movers : [];
  const retiring = h.authority === 'model' ? [...moving, ...others].filter((page) => pointerChangeOf(page.marker, page.final)) : [];
  const claimed =
    retiring.length > 0
      ? await retireClaimsBeforeRelease(crowi, { pageIds: retiring.map((page) => page.pageId), actorId: h.actorId, renew: context.renew })
      : new Set<string>();
  const unclaimed = (page: MarkedMember) => !claimed.has(objectIdHex(page.pageId));
  const unblocked = moving.filter(unclaimed);
  const unrecorded = await recordMoverPolicyEntries(crowi, operation, h, unblocked, children, context);
  if (unrecorded === 'lease-lost') return 'lease-lost';
  deferred ||= claimed.size > 0 || unrecorded.size > 0;

  const moved = await releaseSubtreeMovers(
    crowi,
    operation,
    h,
    unblocked.filter((page) => !unrecorded.has(objectIdHex(page.pageId))),
    children,
    context.renew,
  );
  if (moved === 'lease-lost' || 'conflict' in moved) return moved;
  const repointed = await releaseRepointed(crowi, operation, h, others.filter(unclaimed), context);
  if (repointed === 'lease-lost' || 'conflict' in repointed) return repointed;
  return { kind: 'done', deferred: deferred || moved.deferred || repointed.deferred };
}

export const hierarchyMoveExtension: HierarchyOperationExtension = {
  mode: HIERARCHY_MOVE_MODE,
  markerKind: 'hierarchy',

  async validate(_crowi, operation) {
    return readStoredHierarchy(operation) ? { ok: true } : { ok: false, code: 'hierarchy-intent-invalid' };
  },

  async recheck(crowi, operation, phase) {
    const h = readStoredHierarchy(operation);
    if (!h) return { ok: false, code: 'hierarchy-intent-invalid' };
    if (phase === 'after-mark') return checkMarks(crowi, operation, h);
    if (h.command === 'hard-delete') {
      const sealed = await sealDeletion(crowi, operation, h);
      if (!sealed.ok) return { ok: false, code: sealed.code };
    } else {
      if ((await promoteBeforeSeal(crowi, h)) === 'wait') return { ok: 'wait' };
      const rebuilt = await rebuildPlan(crowi, h);
      if (!rebuilt.ok) return { ok: false, code: rebuilt.code };
      const plan = rebuilt.plan;
      if (h.authority === 'model' ? plan.previewToken !== h.previewToken : plan.targetsDigest !== h.targetsDigest) {
        return { ok: false, code: h.authority === 'model' ? 'preview-stale' : 'page-transition-in-progress' };
      }
      const sealed = await sealMovePlan(crowi, operation, h, plan);
      if (sealed.ok === 'wait') return sealed;
      if (!sealed.ok) return { ok: false, code: sealed.code };
    }
    return { ok: true };
  },

  async scan(crowi, operation, after) {
    const h = readStoredHierarchy(operation);
    if (!h || after) return { members: [], next: null };
    return { members: await scanMembers(crowi, operation, h), next: null };
  },

  async prepare() {
    return null;
  },

  finalOf(crowi, operation, page) {
    return finalOfPage(crowi, operation, page);
  },

  async apply(crowi, operation, member) {
    const h = readStoredHierarchy(operation);
    if (!h) return 'conflict';
    if ((await member.renew()) === 'lease-lost') return 'lease-lost';
    if (h.command === 'hard-delete') return runDeletion(crowi, operation, h);
    if (await isMover(crowi, operation, h, member.pageId)) return applyMover(crowi, operation, h, member);
    const written = await writePageUnderAccessTransition(crowi, {
      pageId: member.pageId,
      marker: member.marker,
      targetDigest: readTransitionDigest(operation) ?? '',
      kind: 'hierarchy',
      final: member.final,
      renew: member.renew,
    });
    if (written.kind === 'lease-lost') return 'lease-lost';
    if (written.kind === 'written') return 'written';
    return 'conflict';
  },

  async settled(crowi, operation) {
    const h = readStoredHierarchy(operation);
    if (!h) return false;
    for (const child of await listJointChildren(crowi, operation._id)) {
      const progress = progressOf(child);
      if (child.command === 'hierarchy_hard_delete' || child.command === 'hierarchy_stub_cleanup') {
        if (progress.deleted !== true) return false;
      } else if (child.command !== 'hierarchy_subtree_rename' && child.command !== 'hierarchy_restore' && typeof progress.stubCreated !== 'boolean') {
        return false;
      }
    }
    return true;
  },

  async beforeClear(crowi, operation, renew) {
    return finishDeletedPages(crowi, operation, renew);
  },

  release(crowi, operation, page) {
    return releaseHierarchyPage(crowi, operation, page);
  },

  async abandon(crowi, operation, page, renew) {
    if (page.evidence.redirectTo !== null) return unmarkRedirectStub(crowi, page);
    const cleared = await clearPageAccessTransition(crowi, {
      pageId: page.pageId,
      marker: page.marker,
      targetDigest: readTransitionDigest(operation) ?? '',
      kind: 'hierarchy',
      mode: 'never-applied',
      renew,
    });
    if (cleared.kind === 'lease-lost') return 'lease-lost';
    return cleared.kind === 'cleared' ? 'cleared' : 'mismatch';
  },

  async cleanup(crowi, operation) {
    return finishJointChildren(crowi, operation._id);
  },

  result(operation) {
    const h = readStoredHierarchy(operation);
    return {
      kind: 'applied',
      operationId: objectIdHex(operation._id),
      command: h?.command ?? null,
      rootPageId: h?.rootPageId ? objectIdHex(h.rootPageId) : null,
    };
  },

  batch: {
    handles(operation) {
      const h = readStoredHierarchy(operation);
      return h !== null && h.command !== 'hard-delete';
    },

    async finalsOf(crowi, operation, pages) {
      const finals = new Map<string, PageTransitionFinal>();
      const h = readStoredHierarchy(operation);
      if (!h) return finals;
      const children = await moverChildrenOf(
        crowi,
        operation,
        h,
        pages.map((page) => page.pageId),
      );
      for (const page of pages) {
        const final = finalOfMarked(h, page.marker, isMoverIn(h, children, page.pageId));
        if (final) finals.set(objectIdHex(page.pageId), final);
      }
      return finals;
    },

    apply(crowi, operation, members, renew) {
      return applyHierarchyUnit(crowi, operation, members, renew);
    },

    release(crowi, operation, pages, context) {
      return releaseHierarchyUnit(crowi, operation, pages, context);
    },
  },
};

/** Connect the path-move extension to the coordinator. Idempotent: a second call does nothing. */
export function registerHierarchyMoveExtension(): void {
  if (isHierarchyExtensionRegistered(HIERARCHY_MOVE_MODE)) return;
  registerHierarchyOperationExtension(hierarchyMoveExtension);
}

// ---------------------------------------------------------------------------------------------
// The command entrance
// ---------------------------------------------------------------------------------------------

export interface HierarchyCommandRequest extends MoveExecuteConfirmation {
  command: HierarchyCommandName;
  actor: UserDocument;
  idempotencyKey: string;
  /** The canonical fingerprint of the request as sent, including every added field's value or absence. */
  fingerprint: string;
  source: PageHistoryEventSource;
  pageId: Types.ObjectId | null;
  oldPath: string | null;
  newPath: string | null;
  includeDescendants: boolean;
  createRedirect: boolean;
  dispatcher: AuthorizationOperationDispatcher;
  /** Called once this request has taken the operation on, just before it runs it; never for a refusal or a replay. */
  onAccepted?: (operationId: string) => void;
}

export type HierarchyCommandOutcome =
  /** The operation finished (now or before). The caller answers with the current Page, read again. */
  | { kind: 'completed'; operationId: string; replay: boolean }
  /** Accepted and not finished: 202. */
  | { kind: 'pending'; operationId: string }
  /** Refused before any operation existed. */
  | { kind: 'refused'; refusal: HierarchyRefusal }
  /** A model execute's confirmation is missing or stale; nothing was created. */
  | {
      kind: 'confirmation';
      code: 'POLICY_CHOICE_REQUIRED' | 'PREVIEW_STALE' | 'HIERARCHY_CONFIRMATION_REQUIRED' | 'DESTRUCTIVE_CONFIRMATION_REQUIRED';
      digest?: string;
      reason?: string;
    }
  /** The operation ended unapplied under the gate (first answer or a replay). */
  | { kind: 'failed'; code: string; replay: boolean; details: { digest?: string; reason?: string } | null }
  | { kind: 'idempotency-conflict' };

function buildIntent(
  request: HierarchyCommandRequest,
  h: Omit<StoredHierarchy, 'actorId' | 'source'>,
  plan: MovePlan | null,
  policyRevisions: Record<string, string>,
): Record<string, unknown> {
  const prefix = h.rootFrom;
  const intent: Record<string, unknown> = {
    version: 1,
    mode: HIERARCHY_MOVE_MODE,
    transition: { kind: 'hierarchy', targetDigest: hierarchyTargetDigest(h), region: { kind: 'path-prefix', prefix } },
    pointer: {
      anchorPageId: h.rootPageId ? objectIdHex(h.rootPageId) : null,
      actorId: objectIdHex(request.actor._id),
      source: request.source,
      newPolicy: plan?.publish ? plan.publish.retainedPolicyId === null : false,
    },
    hierarchy: {
      command: h.command,
      authority: h.authority,
      rootPageId: h.rootPageId ? objectIdHex(h.rootPageId) : null,
      oldPath: h.oldPath,
      newPath: h.newPath,
      rootFrom: h.rootFrom,
      rootTo: h.rootTo,
      fromBase: h.fromBase,
      toBase: h.toBase,
      includeDescendants: h.includeDescendants,
      createRedirect: h.createRedirect,
      strategy: h.strategy,
      rule: { ...h.rule },
      targetsDigest: h.targetsDigest,
      previewToken: h.previewToken,
      rootBase: h.rootBase,
      seed: objectIdHex(new Types.ObjectId()),
    },
    confirmation:
      request.confirmDestructive === true && typeof request.confirmationDigest === 'string' && request.confirmationReason
        ? { destructive: true, digest: request.confirmationDigest, reason: request.confirmationReason }
        : { destructive: false },
    audit: null,
  };
  if (Object.keys(policyRevisions).length > 0) intent.policyRevisions = policyRevisions;
  const seed = (intent.hierarchy as Record<string, unknown>).seed as string;
  // Leaf 9 maps this target to every live session; the id names the operation's correlation seed, fixed at accept.
  intent.invalidation = { kind: 'page-transition-operation', operationId: seed };
  if (plan?.publish && h.rootPageId) {
    const policyId = plan.publish.retainedPolicyId ?? new Types.ObjectId();
    intent.policy = {
      policyId: objectIdHex(policyId),
      policyRevision: objectIdHex(new Types.ObjectId()),
      expectedHeadRevision: plan.publish.expectedHeadRevision,
      sourcePolicyId: objectIdHex(plan.publish.source.policyId),
      sourceHeadRevision: plan.publish.source.headRevision,
      ...(plan.publish.replacesOwn ? { replacesOwn: true } : {}),
    };
    intent.bindings = plan.publish.bindings;
    if (!plan.rule.movedTarget && !plan.publish.rewritesOwn) {
      // A new policy row: its id is fixed here and is every moved Page's target.
      const rule = (intent.hierarchy as Record<string, unknown>).rule as Record<string, unknown>;
      rule.movedTarget = objectIdHex(policyId);
      rule.absorptionTo = rule.absorptionFrom ? objectIdHex(policyId) : null;
    }
  }
  // Every moved anchor whose pointer the rule replaces loses its own policy: its history entry is fixed here, at accept,
  // so a resume writes the same one.
  const movedTarget = ((intent.hierarchy as Record<string, unknown>).rule as MovePlanRule).movedTarget;
  if (plan?.mode === 'model' && movedTarget) {
    const anchors = plan.pages
      .filter((page) => page.class === 'mover' && page.anchor && page.pointer !== null && page.pointer !== movedTarget)
      .map((page) => ({ pageId: objectIdHex(page.pageId), policyId: page.pointer, policyRevision: page.anchorRevision }));
    if (anchors.length > 0) {
      const policy = intent.policy as { policyId: string; policyRevision: string } | undefined;
      intent.flattened = {
        target: policy
          ? { policyId: policy.policyId, policyRevision: policy.policyRevision }
          : { policyId: movedTarget, policyRevision: plan.movedTargetRevision },
        anchors,
      };
    }
  }
  return intent;
}

/** Why a move re-points a Page: the command, named as the history reads it. */
const followCauseOf = (h: Pick<StoredHierarchy, 'command'>): PageAccessFollowCause | null => {
  switch (h.command) {
    case 'rename':
    case 'subtree-rename':
      return 'move';
    case 'trash':
      return 'trash';
    case 'restore':
      return 'restore';
    default:
      return null;
  }
};

/**
 * The policy revisions a move fixed when it was accepted, by policy id: the head of every policy its plan named, the
 * root's source and the head it publishes, and each flattened anchor's own head and the head it lands under.
 */
function readIntentPolicyRevisions(intent: Record<string, unknown>): PolicyRevisions {
  const revisions = new Map<string, LowercaseObjectIdHex>();
  const fix = (policyId: unknown, revision: unknown) => {
    if (isLowercaseObjectIdHex(policyId) && isLowercaseObjectIdHex(revision)) revisions.set(policyId, revision as LowercaseObjectIdHex);
  };
  if (isRecord(intent.policyRevisions)) for (const [policyId, revision] of Object.entries(intent.policyRevisions)) fix(policyId, revision);
  const flattened = intent.flattened;
  if (isRecord(flattened)) {
    if (Array.isArray(flattened.anchors)) for (const anchor of flattened.anchors) if (isRecord(anchor)) fix(anchor.policyId, anchor.policyRevision);
    if (isRecord(flattened.target)) fix(flattened.target.policyId, flattened.target.policyRevision);
  }
  if (isRecord(intent.policy)) {
    fix(intent.policy.sourcePolicyId, intent.policy.sourceHeadRevision);
    // The head the move publishes, not the retained policy's earlier one: that is what the moved Pages land under.
    fix(intent.policy.policyId, intent.policy.policyRevision);
  }
  return revisions;
}

/** The `follow` entry of one Page this move re-points, or null when its pointer stays (or the move is not a model move). */
async function followEventOf(
  operation: AuthorizationOperationDocument,
  h: StoredHierarchy,
  page: Pick<ExtensionMarkedPage, 'marker'> & { final: PageTransitionFinal },
  sides: PolicySideReader,
): Promise<Awaited<ReturnType<typeof accessPolicyFollowedEvent>> | null> {
  const cause = followCauseOf(h);
  const change = pointerChangeOf(page.marker, page.final);
  if (h.authority !== 'model' || !cause || !change) return null;
  const intent = operation.intent as Record<string, unknown>;
  const revisions = new Map(readIntentPolicyRevisions(intent));
  // A move that rewrote the root's own policy row: what a Page left behind followed before is the earlier head.
  const policy = intent.policy;
  if (isRecord(policy) && policy.sourcePolicyId === policy.policyId && change.before && objectIdHex(change.before) === policy.policyId) {
    revisions.set(policy.policyId as string, hexOf(policy.sourceHeadRevision) as LowercaseObjectIdHex);
  }
  return accessPolicyFollowedEvent(sides, {
    operationId: objectIdHex(operation._id),
    cause,
    causePageId: h.rootPageId,
    revisions,
    change,
  });
}

/** Whether this operation's policy entry for the Page is already durable. */
async function hasAccessPolicyEntry(crowi: Crowi, pageId: Types.ObjectId, operationId: Types.ObjectId): Promise<boolean> {
  const found = await crowi
    .model('PageHistoryEvent')
    .exists({ page: pageId, operationId: objectIdHex(operationId), kind: 'access_policy_changed' })
    .read('primary')
    .exec();
  return found !== null;
}

/** Whether the Page's outbox already holds this operation's policy entry, not yet drained. */
const isOwnPendingAccessEntry = (pending: unknown, operationHex: string): boolean =>
  isRecord(pending) && isRecord(pending.event) && pending.event.kind === 'access_policy_changed' && pending.event.operationId === operationHex;

/**
 * The head revision of every policy a model move's plan names, read once at accept: each Page's pointer and every
 * policy the rule re-points from or to. The history entries the move writes read their bindings at these revisions.
 */
async function readPlanPolicyRevisions(crowi: Crowi, plan: MovePlan): Promise<Record<string, string>> {
  if (plan.mode !== 'model') return {};
  const { rule } = plan;
  const ids = new Set<string>();
  for (const page of plan.pages) if (page.pointer) ids.add(page.pointer);
  for (const id of [rule.movedTarget, rule.remainderFrom, rule.remainderTo, rule.absorptionFrom, rule.absorptionTo]) if (id) ids.add(id);
  if (plan.publish) ids.add(objectIdHex(plan.publish.source.policyId));
  const heads = await Promise.all([...ids].map((id) => readCurrentPolicy(crowi, new Types.ObjectId(id))));
  const revisions: Record<string, string> = {};
  for (const head of heads) if (head?.headRevision) revisions[objectIdHex(head._id)] = head.headRevision;
  return revisions;
}

/** The own policy a moved anchor loses and the policy it lands under, as accepted; null when the move flattens nothing there. */
function readFlattenedAnchor(
  intent: Record<string, unknown>,
  pageId: Types.ObjectId,
): {
  own: { policyId: Types.ObjectId | null; policyRevision: LowercaseObjectIdHex | null };
  target: { policyId: Types.ObjectId | null; policyRevision: LowercaseObjectIdHex | null };
} | null {
  const flattened = intent.flattened;
  if (!isRecord(flattened) || !isRecord(flattened.target) || !Array.isArray(flattened.anchors)) return null;
  const hex = objectIdHex(pageId);
  const entry = flattened.anchors.find((anchor): anchor is Record<string, unknown> => isRecord(anchor) && anchor.pageId === hex);
  if (!entry) return null;
  return {
    own: { policyId: idOf(entry.policyId), policyRevision: hexOf(entry.policyRevision) },
    target: { policyId: idOf(flattened.target.policyId), policyRevision: hexOf(flattened.target.policyRevision) },
  };
}

export const failureCodeOf = (result: unknown): string | null =>
  isRecord(result) && isRecord(result.failure) && typeof result.failure.code === 'string' ? result.failure.code : null;

/** A move or restore that landed in a user page's range gives its owner access to what it brought; the move stands either way. */
async function finishUserPageAccess(crowi: Crowi, operation: AuthorizationOperationDocument): Promise<void> {
  const h = readStoredHierarchy(operation);
  if (!h || h.authority !== 'model' || (h.command !== 'rename' && h.command !== 'subtree-rename' && h.command !== 'restore')) return;
  const name = userHomeNameOf(h.rootTo);
  if (name) await ensureUserHomeAccessQuietly(crowi, name);
}

/**
 * What follows the end of a path operation, run by the request that drove it, a resend and the resume timer alike:
 * the children end as their parent did and, after a success, a move into a user page's range gives its owner access.
 * Nothing for an operation that has not ended; running it again changes nothing.
 */
export async function finishHierarchyOperation(crowi: Crowi, operation: AuthorizationOperationDocument): Promise<void> {
  if (operation.state === 'pending') return;
  await settleJointChildrenAfterParent(crowi, operation);
  if (operation.state === 'succeeded') await finishUserPageAccess(crowi, operation);
}

async function drive(
  crowi: Crowi,
  request: HierarchyCommandRequest,
  begun: Awaited<ReturnType<typeof beginAuthorizationOperation>>,
): Promise<HierarchyCommandOutcome> {
  switch (begun.kind) {
    case 'invalid-envelope':
      return { kind: 'refused', refusal: { status: 400, body: { error: { code: 'VALIDATION_ERROR', message: 'The request is too large to accept.' } } } };
    case 'idempotency-conflict':
      return { kind: 'idempotency-conflict' };
    case 'busy':
      return { kind: 'pending', operationId: objectIdHex(begun.operationId) };
    case 'replay': {
      if (begun.state === 'failed') return { kind: 'failed', code: failureCodeOf(begun.result) ?? 'page-transition-in-progress', replay: true, details: null };
      const operationId = isRecord(begun.result) && typeof begun.result.operationId === 'string' ? begun.result.operationId : '';
      return { kind: 'completed', operationId, replay: true };
    }
    case 'created':
    case 'resume': {
      request.onAccepted?.(objectIdHex(begun.operation._id));
      const context: DispatchContext = { ports: request.dispatcher.ports ?? createDefaultAuthorizationPorts(), portNotRegistered: () => undefined };
      let executed: PointerExecution;
      if (begun.kind === 'created') executed = await beginPointerOperation(crowi, begun.operation, begun.token, begun.freshStartPermit, context);
      else executed = await reconcilePointerOperation(crowi, begun.operation, begun.token, context);
      const operationId = objectIdHex(begun.operation._id);
      const stored = await readAuthorizationOperationPrimary(crowi, begun.operation._id);
      if (stored) await finishHierarchyOperation(crowi, stored);
      if (executed.outcome === 'completed') {
        return { kind: 'completed', operationId, replay: begun.kind === 'resume' };
      }
      if (executed.outcome === 'failed') {
        return { kind: 'failed', code: failureCodeOf(stored?.result) ?? 'page-transition-in-progress', replay: false, details: executed.details };
      }
      return { kind: 'pending', operationId };
    }
  }
}

/**
 * The one entrance the page routes call under the activation arm. A request whose key already names an operation is
 * answered by it (resumed, or replayed) whatever the state reads now. A new request is planned, authorized and — under
 * model authority — checked against its preview and confirmations in the order of E-7, all before anything is
 * written; then it is accepted and driven as far as it goes in this request.
 */
export async function executeHierarchyCommand(crowi: Crowi, request: HierarchyCommandRequest): Promise<HierarchyCommandOutcome> {
  registerHierarchyMoveExtension();
  const command = HIERARCHY_OPERATION_COMMANDS[request.command];
  const owner = `hierarchy:${objectIdHex(new Types.ObjectId())}`;
  const actorKey = objectIdHex(request.actor._id);
  const existing = await readAuthorizationOperationByIdentity(crowi, { actorKey, command, idempotencyKey: request.idempotencyKey });
  if (existing) {
    if (existing.requestFingerprint !== request.fingerprint) return { kind: 'idempotency-conflict' };
    // A process can stop between the recorded result and what follows it, and this resend is then what finishes it.
    await finishHierarchyOperation(crowi, existing);
    const begun = await beginAuthorizationOperation(crowi, {
      kind: 'page-transition',
      actorKey,
      command,
      idempotencyKey: request.idempotencyKey,
      requestFingerprint: request.fingerprint,
      intent: isRecord(existing.intent) ? existing.intent : {},
      owner,
    });
    return drive(crowi, request, begun);
  }

  const mode = readRequestAuthority(crowi).mode;
  let plan: MovePlan | null = null;
  let stored: Omit<StoredHierarchy, 'actorId' | 'source'>;
  if (request.command === 'hard-delete') {
    if (!request.pageId) return { kind: 'refused', refusal: { status: 404 } };
    const root = await readEvidence(crowi, request.pageId);
    if (!root || root === 'malformed' || root.redirectTo !== null || root.accessPolicyTransition) return { kind: 'refused', refusal: { status: 404 } };
    const read = await authorizePageMutation(crowi, snapshotOfEvidence(root), request.actor._id, 'read', { lifecycle: 'any' });
    if (read !== 'allow') return { kind: 'refused', refusal: { status: 404 } };
    const manage = await authorizePageMutation(crowi, snapshotOfEvidence(root), request.actor._id, 'manage', { lifecycle: 'any' });
    if (manage !== 'allow') return { kind: 'refused', refusal: mode === 'model' && manage === 'deny-forbidden' ? { status: 403 } : { status: 404 } };
    if (root.historyTransition) return { kind: 'refused', refusal: { status: 409, code: 'PAGE_TRANSITION_IN_PROGRESS' } };
    const generation = root.raw.accessGeneration;
    // D-2/D-3 before anything durable: a policy still in use, a stub the actor may not manage, or too many targets.
    const draft = {
      command: 'hard-delete' as const,
      authority: mode,
      actorId: request.actor._id,
      source: request.source,
      rootPageId: root.pageId,
      oldPath: null,
      newPath: null,
      rootFrom: root.path,
      rootTo: root.path,
      fromBase: root.path,
      toBase: root.path,
      includeDescendants: false,
      createRedirect: false,
      strategy: null,
      rule: { movedTarget: null, remainderFrom: null, remainderTo: null, remainderKeptWithin: null, absorptionFrom: null, absorptionTo: null },
      targetsDigest: '',
      previewToken: null,
      rootBase: {
        generation: generation.present && typeof generation.value === 'number' ? generation.value : 0,
        revision: root.revision ? objectIdHex(root.revision) : null,
      },
    };
    const set = await computeDeletionSet(crowi, draft, root);
    if ('refusal' in set) {
      if (set.refusal === 'policy-in-use') return { kind: 'failed', code: 'policy-in-use', replay: false, details: null };
      if (set.refusal === 'structural-forbidden') return { kind: 'refused', refusal: { status: 403 } };
      if (set.refusal === 'policy-unusable') return { kind: 'refused', refusal: { status: 409, code: 'POLICY_UNUSABLE' } };
      return {
        kind: 'refused',
        refusal: { status: 400, body: { error: { code: 'PAGE_DELETE_FAILED', message: 'Too many redirect pages to remove at once.' } } },
      };
    }
    stored = draft;
  } else {
    const built = await buildMovePlan(crowi, {
      command: request.command,
      actor: request.actor,
      pageId: request.pageId,
      oldPath: request.oldPath,
      newPath: request.newPath,
      includeDescendants: request.includeDescendants,
      createRedirect: request.createRedirect,
      strategy: request.strategy,
    });
    if (!built.ok) return { kind: 'refused', refusal: built.refusal };
    plan = built.plan;
    const confirmation = checkMoveConfirmation(plan, request);
    if (confirmation) return { kind: 'confirmation', ...confirmation };
    stored = {
      command: request.command,
      authority: plan.mode,
      rootPageId: plan.rootPageId,
      oldPath: request.oldPath,
      newPath: request.newPath,
      rootFrom: plan.rootFrom,
      rootTo: plan.rootTo,
      fromBase: plan.fromBase,
      toBase: plan.toBase,
      includeDescendants: plan.includeDescendants,
      createRedirect: plan.createRedirect,
      strategy: plan.strategy,
      rule: plan.rule,
      targetsDigest: plan.targetsDigest,
      previewToken: plan.previewToken,
      rootBase: null,
    };
  }

  // The gate: a holder whose lease expired gets one bounded chance to move on; a live one, or a pending operation over
  // an overlapping region, answers busy before anything is created.
  if ((await readPointerOperationGate(crowi)).operationId) await resumeExpiredHierarchyHolder(crowi, request.dispatcher);
  const regionPaths = request.command === 'trash' || request.command === 'hard-delete' ? [stored.rootFrom] : [stored.rootFrom, stored.rootTo];
  if (await isHierarchyBusy(crowi, regionPaths)) return { kind: 'refused', refusal: { status: 409, code: 'AUTHORIZATION_OPERATION_IN_PROGRESS' } };

  const intent = buildIntent(request, stored, plan, plan ? await readPlanPolicyRevisions(crowi, plan) : {});
  const begun = await beginAuthorizationOperation(crowi, {
    kind: 'page-transition',
    actorKey,
    command,
    idempotencyKey: request.idempotencyKey,
    requestFingerprint: request.fingerprint,
    intent,
    owner,
  });
  return drive(crowi, request, begun);
}

/** The canonical fingerprint of a path-operation request: the request as sent, every added field's value or absence. */
export function hierarchyRequestFingerprint(input: Record<string, unknown>): string {
  const normalized: Record<string, unknown> = {};
  for (const key of Object.keys(input).sort()) normalized[key] = input[key] === undefined ? null : input[key];
  return sha256Hex(canonicalJson(normalized));
}
