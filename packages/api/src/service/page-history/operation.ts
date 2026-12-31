import { createHash } from 'node:crypto';
import { Types } from 'mongoose';

import Crowi from 'src/crowi';
import type { PageHistoryEventKind, PageHistoryEventSource } from 'src/models/page-history-event';
import type { PageHistoryOperationDocument, PageHistoryOperationResult } from 'src/models/page-history-operation';

import type { PendingHistoryEntry } from 'src/models/page';

import { materializePendingEntry } from './materialize';
import { redactErrorReason } from './repair';
import { type ResumeExpectation, type TransitionPageSnapshot, classifyResume } from './transition';

/**
 * RFC-0021 Phase 2c-2a — the idempotency record behind a path-moving command,
 * and the operator's sweep over the ones that never finished.
 *
 * The record is what makes a retry safe: `{actor, command, idempotencyKey}` is
 * unique, so two deliveries of the same request converge on one row, and the
 * row carries the command's input so a resumed execution never has to re-derive
 * intent from a Page that is by then already mid-move.
 *
 * This module owns the record's lifecycle and nothing else. Deciding how far a
 * transition got is `transition.ts`'s `classifyResume`, shared verbatim so the
 * sweep and the runner cannot drift apart.
 */

const TERMINAL_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_MIN_AGE_MS = 600_000;

/** How the sweep dealt with one unfinished operation. */
export type StrandedTransitionAction = 'resumed' | 'completed' | 'blocked';

export interface StrandedTransitionReport {
  operationId: string;
  pageId: string | null;
  path: string | null;
  action: StrandedTransitionAction;
  /** Why, in the sweep's own closed vocabulary — never a driver message. */
  reason: string;
}

export interface StrandedTransitionScanResult {
  scannedOperations: number;
  reports: StrandedTransitionReport[];
  failed: { operationId: string; reason: string }[];
  lastOperationId: string | null;
}

export type OperationResolution =
  /** No record for this key — the caller may validate and then create one. */
  | { kind: 'miss' }
  /** A record exists and the request matches it; it is still running. */
  | { kind: 'in-flight'; operation: PageHistoryOperationDocument }
  /** A record exists, the request matches it, and it already finished. */
  | { kind: 'settled'; operation: PageHistoryOperationDocument }
  /** A record exists under this key but for a different request. */
  | { kind: 'fingerprint-mismatch'; operation: PageHistoryOperationDocument };

export interface OperationKey {
  actor: Types.ObjectId | null;
  command: string;
  idempotencyKey: string;
}

export function deriveMemberKey(idempotencyKey: string, pageId: Types.ObjectId | string): string {
  return createHash('sha256')
    .update(`${idempotencyKey}\0${String(pageId)}`)
    .digest('base64url');
}

function resolveExisting(operation: PageHistoryOperationDocument, requestFingerprint: string): OperationResolution {
  // The fingerprint is the whole comparison (DC-2): the request body is never
  // re-compared field by field, so a key can never be quietly reused for a
  // different request just because the differing part was not modelled.
  if (operation.requestFingerprint !== requestFingerprint) {
    return { kind: 'fingerprint-mismatch', operation };
  }
  return operation.result == null ? { kind: 'in-flight', operation } : { kind: 'settled', operation };
}

/**
 * Look up the record for this key. Deliberately creates nothing: the caller has
 * request-specific validation to run first, and a record written before that
 * validation would burn the key on a request that was never accepted.
 */
export async function resolvePageHistoryOperation(crowi: Crowi, key: OperationKey, requestFingerprint: string): Promise<OperationResolution> {
  const PageHistoryOperation = crowi.model('PageHistoryOperation');
  const existing = (await PageHistoryOperation.findOne({
    actor: key.actor,
    command: key.command,
    idempotencyKey: key.idempotencyKey,
    // A joint path operation's internal child is never a public owner: its parent answers for it.
    parentAuthorizationOperationId: { $exists: false },
  })
    // Primary: a lagging secondary read of a just-written row would surface as a false miss/mismatch instead of the in-flight record it is.
    .read('primary')
    .exec()) as PageHistoryOperationDocument | null;

  return existing == null ? { kind: 'miss' } : resolveExisting(existing, requestFingerprint);
}

interface CreateOperationBase extends OperationKey {
  operationId: string;
  requestFingerprint: string;
}

export interface CreateSinglePageOperationInput extends CreateOperationBase {
  command: 'rename' | 'trash' | 'restore' | 'subtree_rename_member';
  page: Types.ObjectId;
  fromPath: string;
  toPath: string;
  fromStatus: string | null;
  fromStatusPresent: boolean;
  toStatus: string | null;
  createRedirect: boolean;
  source: PageHistoryEventSource;
  memberPageIds?: never;
  groupOperationId?: never;
}

export interface CreateSubtreeRootOperationInput extends CreateOperationBase {
  command: 'subtree_rename';
  memberPageIds: Types.ObjectId[];
  groupOperationId: string;
  page?: never;
  fromPath?: never;
  toPath?: never;
  fromStatus?: never;
  fromStatusPresent?: never;
  toStatus?: never;
  createRedirect?: never;
  source?: never;
}

export type CreateOperationInput = CreateSinglePageOperationInput | CreateSubtreeRootOperationInput;

/** The internal commands of a joint path operation's children. None of them is a public command. */
export const JOINT_CHILD_COMMANDS = [
  'hierarchy_rename',
  'hierarchy_trash',
  'hierarchy_restore',
  'hierarchy_subtree_rename',
  'hierarchy_subtree_rename_member',
  'hierarchy_hard_delete',
  'hierarchy_stub_cleanup',
] as const;
export type JointChildCommand = (typeof JOINT_CHILD_COMMANDS)[number];

/** A child of a joint path operation: identified by its parent, created idempotently with an id derived from the parent. */
export interface CreateJointChildOperationInput {
  actor: Types.ObjectId | null;
  command: JointChildCommand;
  idempotencyKey: string;
  operationId: string;
  requestFingerprint: string;
  parentAuthorizationOperationId: Types.ObjectId;
  parentHistoryOperationId?: Types.ObjectId | null;
  page?: Types.ObjectId;
  fromPath?: string;
  toPath?: string;
  fromStatus?: string | null;
  fromStatusPresent?: boolean;
  toStatus?: string | null;
  createRedirect?: boolean;
  source?: PageHistoryEventSource;
  memberPageIds?: Types.ObjectId[];
  groupOperationId?: string;
  subtreeTargets?: { pageId: Types.ObjectId; fromPath: string; toPath: string }[];
  sealedSource?: unknown;
}

export type CreateOperationResult = { kind: 'created'; operation: PageHistoryOperationDocument } | { kind: 'lost'; resolution: OperationResolution };

/**
 * Claim the key by inserting the record, writing the command's input in full.
 *
 * The unique index is the arbiter, not a preceding read: two concurrent
 * deliveries both insert, one gets `E11000`, and the loser re-reads the winner
 * rather than assuming anything about it. A read-then-insert would leave a
 * window where both believe they are first.
 */
export async function createPageHistoryOperation(crowi: Crowi, input: CreateOperationInput): Promise<CreateOperationResult> {
  const PageHistoryOperation = crowi.model('PageHistoryOperation');
  try {
    const commandFields =
      input.command === 'subtree_rename'
        ? { memberPageIds: input.memberPageIds, groupOperationId: input.groupOperationId }
        : {
            page: input.page,
            fromPath: input.fromPath,
            toPath: input.toPath,
            fromStatus: input.fromStatus,
            fromStatusPresent: input.fromStatusPresent,
            toStatus: input.toStatus,
            createRedirect: input.createRedirect,
            source: input.source,
          };
    const created = (await PageHistoryOperation.create({
      actor: input.actor,
      command: input.command,
      idempotencyKey: input.idempotencyKey,
      operationId: input.operationId,
      requestFingerprint: input.requestFingerprint,
      ...commandFields,
    })) as PageHistoryOperationDocument;
    return { kind: 'created', operation: created };
  } catch (err) {
    if ((err as { code?: number }).code !== 11000) throw err;
    return { kind: 'lost', resolution: await resolvePageHistoryOperation(crowi, input, input.requestFingerprint) };
  }
}

/**
 * Create a joint child, or read the one an earlier attempt created. Its identity is derived from the parent, so two
 * attempts converge on one row; the row a lost insert finds is the child itself, never a public owner.
 */
export async function createJointChildOperation(crowi: Crowi, input: CreateJointChildOperationInput): Promise<PageHistoryOperationDocument> {
  const PageHistoryOperation = crowi.model('PageHistoryOperation');
  const fields = jointChildFields(input);
  try {
    return (await PageHistoryOperation.create(fields)) as PageHistoryOperationDocument;
  } catch (err) {
    if ((err as { code?: number }).code !== 11000) throw err;
  }
  const existing = (await PageHistoryOperation.findOne({ operationId: input.operationId }).read('primary').exec()) as PageHistoryOperationDocument | null;
  if (existing == null || !existing.parentAuthorizationOperationId?.equals(input.parentAuthorizationOperationId)) {
    throw new Error('A joint child identity is held by a record of another operation.');
  }
  return existing;
}

/**
 * {@link createJointChildOperation} for many children with their sources sealed, in one insert that is read back: a child
 * missing afterwards is inserted once more, and an earlier attempt's child that has no seal yet is sealed. `null` when
 * one is still missing.
 */
export async function createSealedJointChildOperations(
  crowi: Crowi,
  inputs: readonly CreateJointChildOperationInput[],
): Promise<Map<string, PageHistoryOperationDocument> | null> {
  const PageHistoryOperation = crowi.model('PageHistoryOperation');
  const found = new Map<string, PageHistoryOperationDocument>();
  const readBack = async (wanted: readonly CreateJointChildOperationInput[]): Promise<void> => {
    const rows = (await PageHistoryOperation.find({ operationId: { $in: wanted.map((input) => input.operationId) } })
      .read('primary')
      .exec()) as PageHistoryOperationDocument[];
    for (const row of rows) {
      const input = wanted.find((candidate) => candidate.operationId === row.operationId) as CreateJointChildOperationInput;
      if (!row.parentAuthorizationOperationId?.equals(input.parentAuthorizationOperationId)) {
        throw new Error('A joint child identity is held by a record of another operation.');
      }
      found.set(row.operationId, row);
    }
  };
  let missing = inputs;
  for (let attempt = 1; attempt <= 2 && missing.length > 0; attempt++) {
    try {
      await PageHistoryOperation.insertMany(missing.map(jointChildFields), { ordered: false });
    } catch {
      // Judged by what the read below finds.
    }
    await readBack(missing);
    missing = missing.filter((input) => !found.has(input.operationId));
  }
  if (missing.length > 0) return null;

  const unsealed = inputs.filter((input) => input.sealedSource !== undefined && found.get(input.operationId)?.sealedSource === undefined);
  if (unsealed.length > 0) {
    await PageHistoryOperation.bulkWrite(
      unsealed.map((input) => ({
        updateOne: {
          filter: { operationId: input.operationId, sealedSource: { $exists: false } },
          update: { $set: { sealedSource: input.sealedSource, updatedAt: new Date() } },
        },
      })),
      { ordered: false },
    );
    await readBack(unsealed);
  }
  return found;
}

/** Record what many joint children have done, in one write. Merged into what is already there. */
export async function recordJointChildProgressMany(
  crowi: Crowi,
  entries: readonly { child: Pick<PageHistoryOperationDocument, '_id'>; patch: Record<string, unknown> }[],
): Promise<void> {
  if (entries.length === 0) return;
  await crowi.model('PageHistoryOperation').bulkWrite(
    entries.map(({ child, patch }) => ({ updateOne: { filter: { _id: child._id }, update: { $set: jointProgressSet(patch) } } })),
    { ordered: false },
  );
}

/** {@link completeJointChildOperation} for many children with the same result. */
export async function completeJointChildOperations(
  crowi: Crowi,
  children: readonly Pick<PageHistoryOperationDocument, '_id'>[],
  result: Omit<PageHistoryOperationResult, 'completedAt'>,
): Promise<void> {
  if (children.length === 0) return;
  const completedAt = new Date();
  await crowi
    .model('PageHistoryOperation')
    .updateMany({ _id: { $in: children.map((child) => child._id) }, result: null }, { $set: { result: { ...result, completedAt }, updatedAt: completedAt } })
    .exec();
}

function jointChildFields(input: CreateJointChildOperationInput): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    actor: input.actor,
    command: input.command,
    idempotencyKey: input.idempotencyKey,
    operationId: input.operationId,
    requestFingerprint: input.requestFingerprint,
    parentAuthorizationOperationId: input.parentAuthorizationOperationId,
  };
  for (const key of [
    'parentHistoryOperationId',
    'page',
    'fromPath',
    'toPath',
    'fromStatus',
    'fromStatusPresent',
    'toStatus',
    'createRedirect',
    'source',
    'memberPageIds',
    'groupOperationId',
    'subtreeTargets',
    'sealedSource',
  ] as const) {
    if (input[key] !== undefined && input[key] !== null) fields[key] = input[key];
  }
  return fields;
}

const jointProgressSet = (patch: Record<string, unknown>): Record<string, unknown> => {
  const set: Record<string, unknown> = { updatedAt: new Date() };
  for (const [key, value] of Object.entries(patch)) set[`jointProgress.${key}`] = value;
  return set;
};

/** Record what a joint child has done so far. Merged into what is already there; nothing is ever taken back. */
export async function recordJointChildProgress(crowi: Crowi, child: Pick<PageHistoryOperationDocument, '_id'>, patch: Record<string, unknown>): Promise<void> {
  await crowi
    .model('PageHistoryOperation')
    .updateOne({ _id: child._id }, { $set: jointProgressSet(patch) })
    .exec();
}

/** Seal a joint child's source once. A child already sealed keeps the source it has. */
export async function sealJointChildSource(
  crowi: Crowi,
  child: Pick<PageHistoryOperationDocument, '_id'>,
  sealedSource: unknown,
): Promise<PageHistoryOperationDocument | null> {
  const PageHistoryOperation = crowi.model('PageHistoryOperation');
  await PageHistoryOperation.updateOne({ _id: child._id, sealedSource: { $exists: false } }, { $set: { sealedSource, updatedAt: new Date() } }).exec();
  return (await PageHistoryOperation.findById(child._id).read('primary').exec()) as PageHistoryOperationDocument | null;
}

/**
 * The parent's finalizer, and only it, terminates a joint child. The retention deadline is set only once the parent
 * itself is terminal: until then a child must stay answerable to its parent's repair.
 */
export async function completeJointChildOperation(
  crowi: Crowi,
  child: Pick<PageHistoryOperationDocument, '_id'>,
  result: Omit<PageHistoryOperationResult, 'completedAt'>,
): Promise<void> {
  const completedAt = new Date();
  await crowi
    .model('PageHistoryOperation')
    .updateOne({ _id: child._id, result: null }, { $set: { result: { ...result, completedAt }, updatedAt: completedAt } })
    .exec();
}

/** Once the parent is terminal: start the 30-day retention of every child that does not have one yet. Repeatable. */
export async function startJointChildRetention(crowi: Crowi, parentId: Types.ObjectId, parentFinishedAt: Date): Promise<number> {
  const result = await crowi
    .model('PageHistoryOperation')
    .updateMany(
      { parentAuthorizationOperationId: parentId, result: { $ne: null }, expiresAt: null },
      { $set: { expiresAt: new Date(parentFinishedAt.getTime() + TERMINAL_RETENTION_MS), updatedAt: new Date() } },
    )
    .exec();
  return result.modifiedCount;
}

/**
 * Write the terminal result and the retention deadline in one update.
 *
 * `expiresAt` is set here rather than at insert time because the TTL measures
 * how long a *finished* operation stays answerable to a replay; an in-flight
 * record must not expire out from under the execution that owns it.
 */
export async function completeOperation(
  crowi: Crowi,
  operationId: string,
  result: Omit<PageHistoryOperationResult, 'completedAt'> & { completedAt?: Date },
): Promise<PageHistoryOperationDocument> {
  const PageHistoryOperation = crowi.model('PageHistoryOperation');
  const completedAt = result.completedAt ?? new Date();
  const settled = (await PageHistoryOperation.findOneAndUpdate(
    // A joint child is terminated by its parent's finalizer alone (`completeJointChildOperation`).
    { operationId, result: null, parentAuthorizationOperationId: { $exists: false } },
    {
      $set: {
        result: { ...result, completedAt },
        expiresAt: new Date(completedAt.getTime() + TERMINAL_RETENTION_MS),
        updatedAt: completedAt,
      },
    },
    { returnDocument: 'after' },
  ).exec()) as PageHistoryOperationDocument | null;
  if (settled != null) return settled;

  const winner = (await PageHistoryOperation.findOne({ operationId }).exec()) as PageHistoryOperationDocument | null;
  if (winner == null) throw new Error(`Page history operation ${operationId} disappeared before it could be settled.`);
  return winner;
}

const expectationOf = (operation: PageHistoryOperationDocument): ResumeExpectation => ({
  operationId: operation.operationId,
  fromPath: operation.fromPath ?? '',
  toPath: operation.toPath ?? '',
  fromStatus: operation.fromStatus ?? null,
  fromStatusPresent: operation.fromStatusPresent === true,
  toStatus: operation.toStatus ?? null,
});

type CompletionEvidencePageSnapshot = TransitionPageSnapshot & {
  historyTracking?: { state?: 'untracked' | 'migrating' | 'ready' | null } | null;
  pendingHistoryEntry?: PendingHistoryEntry | null;
};

export const eventKindForCommand = (command: string): PageHistoryEventKind | null => {
  switch (command) {
    case 'rename':
    case 'subtree_rename_member':
    case 'hierarchy_rename':
    case 'hierarchy_subtree_rename_member':
      return 'page_renamed';
    case 'trash':
    case 'hierarchy_trash':
      return 'page_trashed';
    case 'restore':
    case 'hierarchy_restore':
      return 'page_restored';
    default:
      return null;
  }
};

async function subtreeGroupOperationId(crowi: Crowi, operation: PageHistoryOperationDocument): Promise<string | null> {
  if (operation.page == null) return null;
  if (operation.command === 'hierarchy_subtree_rename_member') {
    // A joint member's event is filed under its history root's fixed group id, found through the root it names.
    if (operation.parentHistoryOperationId == null) return null;
    const root = (await crowi
      .model('PageHistoryOperation')
      .findById(operation.parentHistoryOperationId)
      .read('primary')
      .exec()) as PageHistoryOperationDocument | null;
    return root?.parentAuthorizationOperationId?.equals(operation.parentAuthorizationOperationId as Types.ObjectId) ? (root.groupOperationId ?? null) : null;
  }
  // Primary: this id gates the whole evidence check, so a lagging secondary
  // that has not seen the root record yet would return null here and make a
  // committed member look unproven.
  const roots = (await crowi
    .model('PageHistoryOperation')
    .find({ actor: operation.actor, command: 'subtree_rename', memberPageIds: operation.page })
    .read('primary')
    .exec()) as PageHistoryOperationDocument[];
  const root = roots.find((candidate) => deriveMemberKey(candidate.idempotencyKey, operation.page as Types.ObjectId) === operation.idempotencyKey);
  return root?.groupOperationId ?? null;
}

/**
 * The single durable definition of whether a path-moving operation completed.
 *
 * A move commits in three writes, not two. The exit CAS is the commit point:
 * it moves `path`, releases `historyTransition`, and stages the event in the
 * Page's outbox (`pendingHistoryEntry`) in one update. `materializePendingEntry`
 * turns that staged entry into a `PageHistoryEvent` row several round-trips
 * later, and `completeOperation` caches the verdict in `result` later still.
 * Reading only the row therefore misses a move that has already landed, and a
 * concurrent delivery observing that gap used to report a spurious member
 * failure for a subtree move that fully succeeded.
 *
 * Hence the read order below: the Page snapshot first, then the staged entry,
 * then the row. Snapshot-before-row matters. `materializePendingEntry` drains
 * the outbox only after upserting the row, so a snapshot showing an empty
 * outbox proves any upsert that was going to happen already has — which is
 * what makes the subsequent row read conclusive rather than merely early.
 */
export async function hasOperationCompletionEvidence(
  crowi: Crowi,
  operation: PageHistoryOperationDocument,
  options: { eventOperationId?: string; page?: CompletionEvidencePageSnapshot | null } = {},
): Promise<boolean> {
  if (operation.page == null) return false;
  const kind = eventKindForCommand(operation.command);
  if (kind == null) return false;
  const eventOperationId =
    options.eventOperationId ??
    (operation.command === 'subtree_rename_member' || operation.command === 'hierarchy_subtree_rename_member'
      ? await subtreeGroupOperationId(crowi, operation)
      : operation.operationId);
  if (eventOperationId == null) return false;

  const page =
    options.page === undefined
      ? ((await crowi
          .model('Page')
          .findById(operation.page)
          .select('path status historyTransition historyTracking pendingHistoryEntry')
          .read('primary')
          .lean()
          .exec()) as CompletionEvidencePageSnapshot | null)
      : options.page;

  const staged = page?.pendingHistoryEntry;
  if (
    staged?.type === 'page_event' &&
    // A slot can hold a `page_event` entry with no event body (a repair
    // fixture, or data an earlier bug left half-written). It names no move,
    // so it is not evidence — and dereferencing it would throw.
    staged.event != null &&
    String(staged.event.page) === String(operation.page) &&
    staged.event.operationId === eventOperationId &&
    staged.event.kind === kind
  ) {
    // The entry is the commit itself, so it settles the operation on its own.
    // Materialising on the winner's behalf is what lets later readers see the
    // row; it is idempotent (`_id` upsert, `entryId`-matched drain), and a
    // failure here does not un-commit the move that the entry already proves.
    try {
      await materializePendingEntry(crowi, operation.page);
    } catch {
      // Swallowed on purpose: the staged entry is already the proof, so a
      // failed assist changes the answer for nobody. The repair sweep and the
      // next reader both retry the materialize from the same entry.
    }
    return true;
  }

  const evidence = await crowi.model('PageHistoryEvent').exists({ page: operation.page, operationId: eventOperationId, kind }).read('primary');
  if (evidence != null) return true;

  // A member record with fromPath === toPath never named a move (subtree
  // rename writes one when the page could not be carried — see
  // `commands/subtree-rename.ts`'s `moveAllowed`), so the page's position can
  // never prove it: sitting at that one path is indistinguishable from never
  // having been touched. Every other member is provable the same way a
  // single-page rename already is below: an untracked page has no event to
  // lose the distinction of, so its position with the transition released is
  // the only evidence that can exist.
  if (operation.command === 'subtree_rename_member' && operation.fromPath === operation.toPath) return false;
  if (page == null || page.historyTracking?.state === 'ready' || page.historyTracking?.state === 'migrating') return false;
  return classifyResume(page, expectationOf(operation)).decision === 'already-settled';
}

async function correctStaleFailedOperation(crowi: Crowi, operationId: string): Promise<void> {
  const completedAt = new Date();
  await crowi
    .model('PageHistoryOperation')
    .updateOne(
      { operationId, 'result.status': 'failed' },
      {
        $set: {
          result: { status: 'succeeded', completedAt },
          expiresAt: new Date(completedAt.getTime() + TERMINAL_RETENTION_MS),
          updatedAt: completedAt,
        },
      },
    )
    .exec();
}

/**
 * Finishes an operation whose transition is still held by it.
 *
 * Injected rather than imported: only the command knows its own step 2 and the
 * payload of the event step 3 appends, and the command modules already import
 * this one — reaching back the other way would be a cycle. Same shape as the
 * collab save flow's injected draft publisher.
 */
export type StrandedTransitionResumer = (operation: PageHistoryOperationDocument) => Promise<StrandedTransitionAction>;

export type StrandedTransitionTerminalHook = (operation: PageHistoryOperationDocument) => Promise<void>;

export type StrandedTransitionInspection = Pick<StrandedTransitionReport, 'action' | 'reason'>;

export type StrandedTransitionInspector = (operation: PageHistoryOperationDocument) => Promise<StrandedTransitionInspection | null>;

export interface StrandedTransitionScanOptions {
  batchSize?: number;
  /** Resume a previous sweep — only operations with `_id > resumeAfterOperationId` are visited. */
  resumeAfterOperationId?: string;
  /** Without one, an operation still holding its transition is reported rather than finished — the sweep will not pretend to have landed it. */
  resumeCommand?: StrandedTransitionResumer;
  inspectOperation?: StrandedTransitionInspector;
  onTerminalResult?: StrandedTransitionTerminalHook;
  /**
   * The child of a joint path operation is handed to its parent before anything else is looked at — its Page, its
   * event and its own result decide nothing on their own. Without a delegate it is reported, never finished here.
   */
  resumeJointChild?: StrandedTransitionInspector;
  /** A live request gets this long to finish before repair may record terminal failure. */
  minAgeMs?: number;
}

/**
 * Walk the operations that never reached a terminal result and settle what can
 * be settled.
 *
 * This is not required to be total. An operation whose Page is in a state the
 * table does not recognise is reported with its identifiers and left exactly as
 * found — an operator can then look at it, which is the actual requirement.
 * Guessing would be worse than reporting: the states it cannot classify are
 * precisely the ones where a wrong guess rewrites a Page nobody asked it to.
 */
export async function resumeStrandedTransitions(crowi: Crowi, options: StrandedTransitionScanOptions = {}): Promise<StrandedTransitionScanResult> {
  const PageHistoryOperation = crowi.model('PageHistoryOperation');
  const Page = crowi.model('Page');
  const batchSize = options.batchSize && options.batchSize > 0 ? options.batchSize : 100;
  const minAgeMs = options.minAgeMs ?? DEFAULT_MIN_AGE_MS;

  const result: StrandedTransitionScanResult = { scannedOperations: 0, reports: [], failed: [], lastOperationId: null };

  let cursor: Types.ObjectId | null = null;
  if (options.resumeAfterOperationId != null) {
    const anchor = (await PageHistoryOperation.findOne({ operationId: options.resumeAfterOperationId }).select('_id').lean().exec()) as {
      _id: Types.ObjectId;
    } | null;
    // An unknown cursor means the caller's bookkeeping and the collection
    // disagree; starting over is safe (every step below is idempotent) and is
    // preferable to silently skipping the whole collection.
    cursor = anchor?._id ?? null;
  }

  for (;;) {
    // A joint child whose parent finished but whose retention has not started yet is still owed work.
    const match: Record<string, unknown> = {
      $or: [{ result: null }, { 'result.status': 'failed' }, { parentAuthorizationOperationId: { $exists: true }, expiresAt: null }],
    };
    if (cursor != null) match._id = { $gt: cursor };

    const batch = (await PageHistoryOperation.find(match).sort({ _id: 1 }).limit(batchSize).exec()) as PageHistoryOperationDocument[];
    if (batch.length === 0) break;

    for (const operation of batch) {
      cursor = operation._id;
      result.scannedOperations += 1;
      result.lastOperationId = operation.operationId;

      try {
        if (operation.parentAuthorizationOperationId != null) {
          const delegated = (await options.resumeJointChild?.(operation)) ?? { action: 'blocked' as const, reason: 'joint-parent-delegation-unavailable' };
          result.reports.push({
            operationId: operation.operationId,
            pageId: operation.page == null ? null : String(operation.page),
            path: operation.toPath ?? null,
            ...delegated,
          });
          continue;
        }
        const inspection = await options.inspectOperation?.(operation);
        if (inspection != null) {
          result.reports.push({
            operationId: operation.operationId,
            pageId: operation.page == null ? null : String(operation.page),
            path: operation.toPath ?? null,
            ...inspection,
          });
          continue;
        }
        if (operation.page == null) {
          result.reports.push({
            operationId: operation.operationId,
            pageId: null,
            path: operation.toPath ?? null,
            action: 'blocked',
            reason: 'no-resumer-registered',
          });
          continue;
        }
        if (await hasOperationCompletionEvidence(crowi, operation)) {
          if (operation.result?.status === 'failed') {
            await correctStaleFailedOperation(crowi, operation.operationId);
            result.reports.push({
              operationId: operation.operationId,
              pageId: operation.page == null ? null : String(operation.page),
              path: operation.toPath ?? null,
              action: 'completed',
              reason: 'stale-failure-corrected',
            });
          } else {
            await completeOperation(crowi, operation.operationId, { status: 'succeeded' });
            result.reports.push({
              operationId: operation.operationId,
              pageId: operation.page == null ? null : String(operation.page),
              path: operation.toPath ?? null,
              action: 'completed',
              reason: 'completion-evidence-found',
            });
          }
          await options.onTerminalResult?.(operation);
          continue;
        }
        if (operation.result?.status === 'failed') continue;

        const page =
          operation.page == null
            ? null
            : ((await Page.findById(operation.page).select('path status historyTransition').lean().exec()) as TransitionPageSnapshot | null);

        const decision = classifyResume(page, expectationOf(operation));
        const pageId = operation.page == null ? null : String(operation.page);
        const path = page?.path ?? null;

        switch (decision.decision) {
          case 'resume-own': {
            // The move is still ours to finish, but only the command knows its
            // own step 2 and event payload. With no resumer wired in, say so
            // instead of reporting a landing that never happened.
            if (options.resumeCommand == null) {
              result.reports.push({ operationId: operation.operationId, pageId, path, action: 'blocked', reason: 'no-resumer-registered' });
              break;
            }
            const action = await options.resumeCommand(operation);
            if (action === 'resumed' && (await hasOperationCompletionEvidence(crowi, operation))) {
              await completeOperation(crowi, operation.operationId, { status: 'succeeded' });
              await options.onTerminalResult?.(operation);
            }
            result.reports.push({ operationId: operation.operationId, pageId, path, action, reason: 'transition-held-by-operation' });
            break;
          }
          case 'already-settled':
            result.reports.push({ operationId: operation.operationId, pageId, path, action: 'blocked', reason: 'completion-evidence-missing' });
            break;
          case 'not-entered':
            if (operation.createdAt.getTime() > Date.now() - minAgeMs) {
              result.reports.push({ operationId: operation.operationId, pageId, path, action: 'blocked', reason: 'grace-window-active' });
              break;
            }
            await completeOperation(crowi, operation.operationId, {
              status: 'failed',
              code: 'PAGE_TRANSITION_INCOMPLETE',
              message: 'The operation never entered its transition.',
            });
            await options.onTerminalResult?.(operation);
            result.reports.push({ operationId: operation.operationId, pageId, path, action: 'completed', reason: 'abandoned-before-entry' });
            break;
          case 'page-missing':
            await completeOperation(crowi, operation.operationId, { status: 'moot' });
            await options.onTerminalResult?.(operation);
            result.reports.push({ operationId: operation.operationId, pageId, path: null, action: 'completed', reason: 'page-deleted' });
            break;
          case 'owned-elsewhere':
            result.reports.push({ operationId: operation.operationId, pageId, path, action: 'blocked', reason: 'transition-owned-by-another-operation' });
            break;
          case 'indeterminate':
            result.reports.push({ operationId: operation.operationId, pageId, path, action: 'blocked', reason: 'unrecognised-page-state' });
            break;
        }
      } catch (err) {
        // One unreadable record must not end the sweep — the operator wants the
        // rest of the report. The reason is redacted the same way the outbox
        // repair redacts its own, so a driver message never reaches an operator
        // channel.
        result.failed.push({ operationId: operation.operationId, reason: redactErrorReason(err) });
      }
    }

    if (batch.length < batchSize) break;
  }

  return result;
}
