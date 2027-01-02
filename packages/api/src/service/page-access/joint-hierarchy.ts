import { createHash } from 'node:crypto';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { PageAccessTransition, RawFieldEvidence } from 'src/models/access-components';
import { isRecord } from 'src/models/authorization-model-support';
import { type AuthorizationOperationDocument, readAuthorizationOperationPrimary, readPrimaryServerTime } from 'src/models/authorization-operation';
import { isLowercaseObjectIdHex, objectIdHex } from 'src/models/page-access-canonical';
import type { PageHistoryOperationDocument } from 'src/models/page-history-operation';
import { type JointPageWriteContext, mintJointPageWriteContext } from 'src/models/page-write-site';
import type { PageVersionEvidence } from 'src/service/page-authorization-evaluator';
import { materializePendingPageEvents } from 'src/service/page-history/materialize';
import {
  completeJointChildOperations,
  eventKindForCommand,
  hasOperationCompletionEvidence,
  type JointChildCommand,
  recordJointChildProgressMany,
  type StrandedTransitionInspection,
  startJointChildRetention,
} from 'src/service/page-history/operation';
import { type AuthorizationOperationDispatcher, reclaimAuthorizationOperation } from './authorization-operations';
import { markerOwnedBy } from './page-transition';

/**
 * The joint protocol of a path operation (RFC-0026 J): one AuthorizationOperation is the parent, and the page-history
 * records of the move are its children. The parent is made durable first; each child's identity is derived from the
 * parent, so creating it again finds the same row; a child's source is sealed once, before any domain write; and only
 * the parent's finalizer ends a child. This module owns the parts both sides need: the child identity, the sealed
 * source, the opaque write context a joint writer requires, the evidence that says a child's work landed, and the
 * hand-over of a stranded child to its parent.
 */

export type JointChildRole = 'rename' | 'trash' | 'restore' | 'subtree-root' | 'subtree-member' | 'hard-delete' | 'stub-cleanup';

export const JOINT_CHILD_COMMAND_OF: Readonly<Record<JointChildRole, JointChildCommand>> = Object.freeze({
  rename: 'hierarchy_rename',
  trash: 'hierarchy_trash',
  restore: 'hierarchy_restore',
  'subtree-root': 'hierarchy_subtree_rename',
  'subtree-member': 'hierarchy_subtree_rename_member',
  'hard-delete': 'hierarchy_hard_delete',
  'stub-cleanup': 'hierarchy_stub_cleanup',
});

/**
 * The identity of one child: the operation id is the first 128 bits of the SHA-256 of the correlation input written as
 * a UUID, and the idempotency key is the whole digest in hex. The input names the parent, the child's role and the
 * Page (none for a subtree root), so nothing a client sends can choose or collide with it.
 */
export function jointChildIdentity(
  parentId: Types.ObjectId,
  role: JointChildRole,
  pageId: Types.ObjectId | null,
): { operationId: string; idempotencyKey: string } {
  const digest = createHash('sha256')
    .update(['crowi-hierarchy-child-v1', objectIdHex(parentId), role, pageId ? objectIdHex(pageId) : ''].join('\0'))
    .digest('hex');
  const operationId = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`;
  return { operationId, idempotencyKey: digest };
}

// ---------------------------------------------------------------------------------------------
// The sealed source
// ---------------------------------------------------------------------------------------------

type StoredRaw = { present: false } | { present: true; value: unknown };

/** One Page as its child sealed it: identity, generation, the pinned authorization fields and the content base, with raw presence. */
export interface JointSealedSource {
  pageId: string;
  path: string;
  redirectTo: string | null;
  generation: number;
  status: StoredRaw;
  effectiveAccessPolicyId: StoredRaw;
  creator: StoredRaw;
  grant: StoredRaw;
  grantedUsers: StoredRaw;
  revision: StoredRaw;
  currentRevision: StoredRaw;
  collabLifecycleVersion: StoredRaw;
  /** The authorization path the Page had: a stub left at the vacated path starts from it under model authority. */
  authorizationPath: StoredRaw;
}

const storeRaw = <T>(evidence: RawFieldEvidence<T>): StoredRaw => {
  if (!evidence.present) return { present: false };
  const value = evidence.value as unknown;
  if (value instanceof Types.ObjectId) return { present: true, value: objectIdHex(value) };
  if (Array.isArray(value)) return { present: true, value: value.map((item) => (item instanceof Types.ObjectId ? objectIdHex(item) : item)) };
  return { present: true, value };
};

/** The sealed form of a Page read from the primary. */
export function sealSourceOf(evidence: PageVersionEvidence): JointSealedSource {
  const generation = evidence.raw.accessGeneration;
  return {
    pageId: objectIdHex(evidence.pageId),
    path: evidence.path,
    redirectTo: evidence.redirectTo,
    generation: generation.present && typeof generation.value === 'number' ? generation.value : 0,
    status: storeRaw(evidence.raw.status),
    effectiveAccessPolicyId: storeRaw(evidence.raw.effectiveAccessPolicyId),
    creator: storeRaw(evidence.raw.creator),
    grant: storeRaw(evidence.raw.grant),
    grantedUsers: storeRaw(evidence.raw.grantedUsers),
    revision: storeRaw(evidence.raw.revision),
    currentRevision: storeRaw(evidence.raw.currentRevision),
    collabLifecycleVersion: storeRaw(evidence.raw.collabLifecycleVersion),
    authorizationPath: storeRaw(evidence.raw.authorizationPath),
  };
}

const isStoredRaw = (value: unknown): value is StoredRaw => isRecord(value) && (value.present === false || (value.present === true && 'value' in value));

/** Read a child's sealed source back; null when it is missing or malformed. */
export function readSealedSource(raw: unknown): JointSealedSource | null {
  if (!isRecord(raw)) return null;
  if (!isLowercaseObjectIdHex(raw.pageId) || typeof raw.path !== 'string' || typeof raw.generation !== 'number') return null;
  if (raw.redirectTo !== null && typeof raw.redirectTo !== 'string') return null;
  for (const key of [
    'status',
    'effectiveAccessPolicyId',
    'creator',
    'grant',
    'grantedUsers',
    'revision',
    'currentRevision',
    'collabLifecycleVersion',
    'authorizationPath',
  ]) {
    if (!isStoredRaw(raw[key])) return null;
  }
  return raw as unknown as JointSealedSource;
}

const idRaw = (stored: StoredRaw): RawFieldEvidence<Types.ObjectId | null> =>
  !stored.present
    ? { present: false }
    : { present: true, value: typeof stored.value === 'string' && isLowercaseObjectIdHex(stored.value) ? new Types.ObjectId(stored.value) : null };

const valueRaw = <T>(stored: StoredRaw): RawFieldEvidence<T> => (stored.present ? { present: true, value: stored.value as T } : { present: false });

/** Whether the Page as read now still is what the child sealed: the same generation, path and authorization fields. */
export function sealedSourceMatches(sealed: JointSealedSource, evidence: PageVersionEvidence): boolean {
  return JSON.stringify(sealSourceOf(evidence)) === JSON.stringify(sealed);
}

/** Whether a marker was placed on exactly the sealed source: same generation, path, status and pointer. */
export function markerMatchesSealed(marker: PageAccessTransition, sealed: JointSealedSource): boolean {
  const source = marker.sourceDigestInputs;
  const pointer = source.effectiveAccessPolicyId;
  const sealedPointer = sealed.effectiveAccessPolicyId;
  const samePointer =
    pointer.present === sealedPointer.present &&
    (!pointer.present ||
      (pointer.value === null
        ? sealedPointer.present && sealedPointer.value === null
        : sealedPointer.present && sealedPointer.value === objectIdHex(pointer.value)));
  const status = source.status;
  const sealedStatus = sealed.status;
  const sameStatus = status.present === sealedStatus.present && (!status.present || (sealedStatus.present && sealedStatus.value === status.value));
  return source.sourceGeneration === sealed.generation && source.path === sealed.path && samePointer && sameStatus;
}

// ---------------------------------------------------------------------------------------------
// The opaque write context
// ---------------------------------------------------------------------------------------------

declare const jointContextBrand: unique symbol;

/** What a joint writer requires: a context only `acquireJointHierarchyContext` issues, after checking the parent, the child's seal and the marker. */
export type JointHierarchyContext = JointPageWriteContext & {
  readonly [jointContextBrand]: true;
  readonly parentId: Types.ObjectId;
  readonly childOperationId: string;
};

/**
 * Issue the context of one Page's joint write. The parent must be pending and own the marker at the generation the
 * child sealed (N + 1 over the sealed N), and the child must belong to that parent and have sealed exactly this Page.
 * Anything else answers null and nothing is written.
 */
export function acquireJointHierarchyContext(input: {
  parent: Pick<AuthorizationOperationDocument, '_id' | 'state'>;
  child: Pick<PageHistoryOperationDocument, 'operationId' | 'parentAuthorizationOperationId' | 'sealedSource' | 'page'>;
  page: { pageId: Types.ObjectId; marker: PageAccessTransition; evidence: PageVersionEvidence };
}): JointHierarchyContext | null {
  const { parent, child, page } = input;
  if (parent.state !== 'pending') return null;
  if (!child.parentAuthorizationOperationId?.equals(parent._id)) return null;
  if (!child.page?.equals(page.pageId)) return null;
  const sealed = readSealedSource(child.sealedSource);
  if (!sealed || sealed.pageId !== objectIdHex(page.pageId)) return null;
  if (!markerOwnedBy(page.marker, parent._id) || !markerMatchesSealed(page.marker, sealed)) return null;
  if (page.evidence.accessGeneration !== sealed.generation + 1) return null;
  return mintJointPageWriteContext({
    pageId: page.pageId,
    marker: { operationId: parent._id, fence: page.marker.fence, kind: page.marker.kind, generation: sealed.generation + 1 },
    source: {
      path: sealed.path,
      redirectTo: sealed.redirectTo,
      status: valueRaw<string | null>(sealed.status),
      effectiveAccessPolicyId: idRaw(sealed.effectiveAccessPolicyId),
      creator: idRaw(sealed.creator),
      grant: valueRaw<number | null>(sealed.grant),
      grantedUsers: sealed.grantedUsers.present
        ? {
            present: true,
            value: Array.isArray(sealed.grantedUsers.value)
              ? (sealed.grantedUsers.value as string[]).filter(isLowercaseObjectIdHex).map((hex) => new Types.ObjectId(hex))
              : [],
          }
        : { present: false },
      revision: idRaw(sealed.revision),
      currentRevision: idRaw(sealed.currentRevision),
      collabLifecycleVersion: valueRaw<number | null>(sealed.collabLifecycleVersion),
    },
    parentId: parent._id,
    childOperationId: child.operationId,
  } as JointHierarchyContext);
}

// ---------------------------------------------------------------------------------------------
// Evidence
// ---------------------------------------------------------------------------------------------

export const progressOf = (child: Pick<PageHistoryOperationDocument, 'jointProgress'>): Record<string, unknown> =>
  isRecord(child.jointProgress) ? child.jointProgress : {};

/** Every child of one parent, in `_id` order. */
export async function listJointChildren(crowi: Crowi, parentId: Types.ObjectId): Promise<PageHistoryOperationDocument[]> {
  return (await crowi
    .model('PageHistoryOperation')
    .find({ parentAuthorizationOperationId: parentId })
    .sort({ _id: 1 })
    .read('primary')
    .exec()) as PageHistoryOperationDocument[];
}

// ---------------------------------------------------------------------------------------------
// The finalizer
// ---------------------------------------------------------------------------------------------

/** The commands of a moved Page's child. Only their release can be judged from the marker being gone. */
const MOVED_PAGE_COMMANDS: ReadonlySet<string> = new Set(['hierarchy_rename', 'hierarchy_trash', 'hierarchy_restore', 'hierarchy_subtree_rename_member']);

/** The id a moved Page's history entry is filed under: its subtree root's group id, or the child's own operation id. */
function eventIdOf(child: PageHistoryOperationDocument, roots: ReadonlyMap<string, PageHistoryOperationDocument>): string | null {
  if (child.command !== 'hierarchy_subtree_rename_member') return child.operationId;
  return child.parentHistoryOperationId ? (roots.get(objectIdHex(child.parentHistoryOperationId))?.groupOperationId ?? null) : null;
}

/**
 * The children whose move entry is on record, in the Page's outbox or as a row. The outbox is read first: it is drained
 * only after its row is written, so an outbox read empty proves that any row on its way is already there.
 */
async function recordedMoves(
  crowi: Crowi,
  children: readonly PageHistoryOperationDocument[],
  roots: ReadonlyMap<string, PageHistoryOperationDocument>,
): Promise<Set<string>> {
  const found = new Set<string>();
  if (children.length === 0) return found;
  const pageIds = children.map((child) => child.page as Types.ObjectId);
  const eventIds = children.map((child) => eventIdOf(child, roots)).filter((id): id is string => id !== null);
  const staged = (await crowi
    .model('Page')
    .find({ _id: { $in: pageIds }, 'pendingHistoryEntry.type': 'page_event' })
    .select('pendingHistoryEntry')
    .read('primary')
    .lean()
    .exec()) as unknown as { _id: Types.ObjectId; pendingHistoryEntry?: { event?: { operationId?: string; kind?: string; page?: unknown } } }[];
  const rows = (await crowi
    .model('PageHistoryEvent')
    .find({ page: { $in: pageIds }, operationId: { $in: eventIds } }, { page: 1, operationId: 1, kind: 1 })
    .read('primary')
    .lean()
    .exec()) as unknown as { page: unknown; operationId: string; kind: string }[];
  const keys = new Set(rows.map((row) => `${String(row.page)}:${row.operationId}:${row.kind}`));
  for (const { _id, pendingHistoryEntry } of staged) {
    const event = pendingHistoryEntry?.event;
    if (event && String(event.page) === String(_id)) keys.add(`${String(_id)}:${event.operationId}:${event.kind}`);
  }
  // A release that stopped before draining its entry: drained here, as the single release does before it answers.
  await materializePendingPageEvents(
    crowi,
    staged.map((page) => page._id),
  );
  for (const child of children) {
    const eventId = eventIdOf(child, roots);
    if (eventId !== null && keys.has(`${String(child.page)}:${eventId}:${eventKindForCommand(child.command)}`)) found.add(child.operationId);
  }
  return found;
}

/**
 * Record `released` for moved Pages whose release just landed, so a server without the marker-based finalizer can
 * still end the move. `root` is the subtree root their entries are filed under.
 */
export async function recordReleasedMoves(crowi: Crowi, children: readonly PageHistoryOperationDocument[], root: PageHistoryOperationDocument): Promise<void> {
  const recorded = await recordedMoves(crowi, children, new Map([[objectIdHex(root._id), root]]));
  await recordJointChildProgressMany(
    crowi,
    children.map((child) => ({ child, patch: { released: true, eventless: !recorded.has(child.operationId) } })),
  );
}

/**
 * Whether the release of moved Pages whose child records none landed: the operation latched every final, and none of
 * the Pages still carries its marker. After that latch only this operation's own release takes its marker off, and a
 * release of a tracked Page lands together with its move entry. Read from the raw rows, so an unreadable Page counts.
 */
async function releaseLanded(crowi: Crowi, parentId: Types.ObjectId, children: readonly PageHistoryOperationDocument[]): Promise<boolean> {
  if (children.length === 0) return true;
  const operation = await readAuthorizationOperationPrimary(crowi, parentId);
  if (!operation || !isRecord(operation.progress) || operation.progress.domainApplied !== true) return false;
  const marked = await crowi
    .model('Page')
    .collection.findOne(
      { _id: { $in: children.map((child) => child.page as Types.ObjectId) }, 'accessPolicyTransition.operationId': parentId },
      { projection: { _id: 1 }, readPreference: 'primary' },
    );
  return marked === null;
}

/**
 * The parent's finalizer: every child's own evidence must hold before any of them ends, and only this ends them. A move
 * is done once its release is on record — recorded here when the release landed and left none — with its entry, or
 * without one for a Page that tracks no history; a hard delete and a stub cleanup by the adopted delete, every
 * collection cleaned and the strict removal acknowledged; a subtree root when every member it names is done.
 */
export async function finishJointChildren(crowi: Crowi, parentId: Types.ObjectId): Promise<'done' | 'pending'> {
  const children = await listJointChildren(crowi, parentId);
  const open = children.filter((child) => child.result == null);
  if (open.length === 0) return 'done';
  const roots = new Map(children.filter((child) => child.command === 'hierarchy_subtree_rename').map((child) => [objectIdHex(child._id), child]));
  const moves = open.filter((child) => MOVED_PAGE_COMMANDS.has(child.command));
  const unreleased = moves.filter((child) => progressOf(child).released !== true);
  if (!(await releaseLanded(crowi, parentId, unreleased))) return 'pending';
  const unproven = moves.filter((child) => progressOf(child).released !== true || progressOf(child).eventless !== true);
  // A member whose root record is gone has no id its entry could be found under: never judged to have none.
  if (unproven.some((child) => eventIdOf(child, roots) === null)) return 'pending';
  const recorded = await recordedMoves(crowi, unproven, roots);
  await recordJointChildProgressMany(
    crowi,
    unreleased.map((child) => ({ child, patch: { released: true, eventless: !recorded.has(child.operationId) } })),
  );
  for (const child of unproven) {
    if (progressOf(child).released !== true || recorded.has(child.operationId)) continue;
    if (!(await hasOperationCompletionEvidence(crowi, child))) return 'pending';
  }
  for (const child of open) {
    const progress = progressOf(child);
    if (MOVED_PAGE_COMMANDS.has(child.command)) continue;
    if (child.command === 'hierarchy_hard_delete' || child.command === 'hierarchy_stub_cleanup') {
      if (progress.deleted !== true || progress.cleanupDone !== true || progress.strictDone !== true) return 'pending';
    } else if (child.command === 'hierarchy_subtree_rename') {
      const members = children.filter((member) => member.command === 'hierarchy_subtree_rename_member' && member.parentHistoryOperationId?.equals(child._id));
      // The members themselves are judged above.
      if (members.length !== (child.memberPageIds?.length ?? members.length)) return 'pending';
    } else {
      return 'pending';
    }
  }
  await completeJointChildOperations(crowi, open, { status: 'succeeded' });
  return 'done';
}

/**
 * The residue after a parent became terminal: every child still without a result gets the parent's outcome (a
 * succeeded parent proved each child's evidence before it ended), and every child starts its retention from the
 * parent's end. Repeatable, so a stop between the parent's end and the children's retention is finished later.
 */
export async function settleJointChildrenAfterParent(crowi: Crowi, parent: AuthorizationOperationDocument): Promise<void> {
  if (parent.state === 'pending') return;
  const failure =
    isRecord(parent.result) && isRecord(parent.result.failure) && typeof parent.result.failure.code === 'string' ? parent.result.failure.code : null;
  await completeJointChildOperations(
    crowi,
    (await listJointChildren(crowi, parent._id)).filter((child) => child.result == null),
    parent.state === 'succeeded' ? { status: 'succeeded' } : { status: 'failed', detail: failure ?? 'parent-failed', code: 'PAGE_TRANSITION_INCOMPLETE' },
  );
  await startJointChildRetention(crowi, parent._id, parent.finishedAt ?? parent.updatedAt ?? new Date());
}

/**
 * J-3: a stranded child is never finished on its own. Its parent decides: a missing or foreign parent leaves it
 * blocked; a parent still running with a live lease is left to its holder; an expired one is reclaimed and driven once
 * through the shared dispatcher; a terminal parent settles the children's residue.
 */
export async function resumeJointHierarchyChild(
  crowi: Crowi,
  child: PageHistoryOperationDocument,
  dispatcher: AuthorizationOperationDispatcher,
): Promise<StrandedTransitionInspection> {
  const parentId = child.parentAuthorizationOperationId;
  if (!parentId) return { action: 'blocked', reason: 'joint-parent-missing' };
  let parent = await readAuthorizationOperationPrimary(crowi, parentId);
  if (!parent) return { action: 'blocked', reason: 'joint-parent-missing' };
  if (parent.kind !== 'page-transition' || !parent.command.startsWith('pages.hierarchy.')) return { action: 'blocked', reason: 'joint-parent-corrupt' };
  if (parent.state === 'pending') {
    const now = await readPrimaryServerTime(crowi);
    if (parent.lease && parent.lease.until.getTime() > now.getTime()) return { action: 'blocked', reason: 'joint-parent-running' };
    const reclaimed = await reclaimAuthorizationOperation(crowi, parent._id, `joint-repair:${objectIdHex(new Types.ObjectId())}`);
    if (reclaimed.kind !== 'ok') return { action: 'blocked', reason: 'joint-parent-running' };
    await dispatcher.dispatch(reclaimed.operation, reclaimed.token);
    parent = await readAuthorizationOperationPrimary(crowi, parentId);
    if (!parent || parent.state === 'pending') return { action: 'blocked', reason: 'joint-parent-pending' };
  }
  await settleJointChildrenAfterParent(crowi, parent);
  return { action: 'completed', reason: parent.state === 'succeeded' ? 'joint-parent-succeeded' : 'joint-parent-failed' };
}
