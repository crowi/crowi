import type {
  CollabCheckpointAttempt,
  CollabCheckpointBegin,
  CollabCheckpointCommit,
  CollabCommitOutcome,
  CollabCommittedSnapshot,
  CollabJournalAppend,
  CollabJournalRow,
  CollabPageSnapshot,
  CollabPersistencePort,
  CollabPrepareResult,
  CollabSaveAttempt,
  CollabSaveBegin,
  CollabSaveSnapshot,
  PreparedCollabRevision,
} from '@crowi/collab';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { RawFieldEvidence } from 'src/models/access-components';
import { guarded, isObjectId, sameIdOrValue } from 'src/models/authorization-model-support';
import type { PageDocument } from 'src/models/page';
import { readRawPageRowForAuthorization } from 'src/models/page';
import { acquirePageWriteSite } from 'src/models/page-write-site';
import type { RevisionDocument } from 'src/models/revision';
import type { UserDocument } from 'src/models/user';
import { readPointedBodyKind } from './body-kind';
import { getActivationSnapshot } from 'src/service/page-access/activation-snapshot';
import {
  beginMaintenancePageWrite,
  beginProtectedPageWrite,
  getProtectedPageWriteBaseEvidence,
  getProtectedPageWritePendingHistoryEntry,
  type ProtectedWriteBaseEvidence,
  revalidateMaintenancePageWrite,
  revalidateProtectedPageWrite,
  revisionStageDigest,
} from 'src/service/page-access/protected-page-write';
import { requireRevisionReaderSnapshot, revisionReachabilityClause, revisionStageOf } from 'src/service/page-access/revision-reachability';
import {
  classifyPageCasReadback,
  publishProtectedBaseRevisions,
  publishProtectedRevision,
  stageProtectedRevision,
} from 'src/service/page-access/revision-staging';
import type { AccessVector } from 'src/service/page-authorization';
import { buildRawPageWriteSnapshot, PageEvidenceMalformedError, type PageVersionEvidence } from 'src/service/page-authorization-evaluator';
import type { CommittedContentPointerWrite } from 'src/service/page-authorization-write';
import { assertOutboxAllowsContentSave } from 'src/service/page-history/pending-entry-shape';

/**
 * The persistence port of the collab engine: the only way `@crowi/collab` reads or writes Pages, Revisions and the
 * Yjs journal. Collab keeps the Yjs load / fold / render orchestration; this adapter owns every read of the primary,
 * the two sanctioned Page writes (the checkpoint and the pointer) and the Revision staging around the pointer.
 *
 * Every DTO is a detached copy. Every handle (a Page snapshot, a checkpoint or save attempt, a prepared candidate, a
 * committed snapshot) is an empty frozen object whose state lives in this adapter's own WeakMaps: a handle of another
 * adapter, another Page or another attempt is refused.
 *
 *  - The checkpoint is a maintenance write: pinned to a maintenance base (path, both pointers, epoch, the Page-local
 *    authorization fields, null-or-absent transitions and redirect, not deleted, not an artifact) and to the exact
 *    stored checkpoint bytes and time it merged — absent, null and a value each distinct. It writes exactly
 *    `[yjsState, yjsCheckpointAt]` and never creates a content pointer, so it stages nothing.
 *  - The pointer is a protected user write: a fresh EDIT decision at begin, the same base and vector re-checked right
 *    before the compare-and-set, which writes exactly `[revision, currentRevision, contentType, lastUpdateUser,
 *    updatedAt]` and never the epoch. Under the `revision-staging` arm the base revisions are published, the candidate
 *    is staged, and the accepted candidate is published; every boundary that lost its acknowledgement is judged from
 *    the primary. A pointer write is allowed only after its own save's checkpoint was accepted.
 */

// ---------------------------------------------------------------------------------------------
// The two sanctioned Page writes
// ---------------------------------------------------------------------------------------------

const checkpointWriter = acquirePageWriteSite('collab/persistence.ts#commitCollabCheckpoint');
const pointerWriter = acquirePageWriteSite('collab/persistence.ts#commitCollabPointer');

export type CollabCheckpointSet = Readonly<{ yjsState: Buffer; yjsCheckpointAt: Date }>;
export type CollabPointerSet = Readonly<{
  revision: Types.ObjectId;
  currentRevision: Types.ObjectId;
  contentType: 'markdown';
  lastUpdateUser: Types.ObjectId;
  updatedAt: Date;
}>;

/** The checkpoint compare-and-set: exactly the two Yjs fields. */
export async function commitCollabCheckpoint(crowi: Crowi, filter: Record<string, unknown>, set: CollabCheckpointSet): Promise<{ matchedCount: number }> {
  const result = await checkpointWriter.updateOne(crowi, filter, { $set: { yjsState: set.yjsState, yjsCheckpointAt: set.yjsCheckpointAt } });
  return { matchedCount: result.matchedCount };
}

/** The pointer compare-and-set: both pointers, the kind hint and the timestamps, never the epoch. */
export async function commitCollabPointer(crowi: Crowi, filter: Record<string, unknown>, set: CollabPointerSet): Promise<{ matchedCount: number }> {
  const result = await pointerWriter.updateOne(crowi, filter, {
    $set: {
      revision: set.revision,
      currentRevision: set.currentRevision,
      contentType: set.contentType,
      lastUpdateUser: set.lastUpdateUser,
      updatedAt: set.updatedAt,
    },
  });
  return { matchedCount: result.matchedCount };
}

// ---------------------------------------------------------------------------------------------
// Private state
// ---------------------------------------------------------------------------------------------

/** A snapshot-conflict the collab loader recognises by its code: re-read the Page and start again. */
export class CollabSnapshotMovedError extends Error {
  readonly code = 'collab-snapshot-conflict';

  constructor() {
    super('collab page snapshot conflict');
    this.name = 'CollabSnapshotMovedError';
  }
}

/** A handle this adapter did not mint, or minted for another attempt. */
export class CollabHandleError extends Error {
  readonly code = 'collab-handle-invalid';

  constructor() {
    super('collab persistence handle is invalid');
    this.name = 'CollabHandleError';
  }
}

interface SnapshotState {
  readonly evidence: Readonly<PageVersionEvidence>;
}

interface CheckpointState {
  readonly pageId: Types.ObjectId;
  readonly base: ProtectedWriteBaseEvidence;
  readonly yjsState: RawFieldEvidence<Buffer | null>;
  readonly yjsCheckpointAt: RawFieldEvidence<Date | null>;
  readonly save: SaveState | null;
  used: boolean;
}

interface SaveState {
  readonly pageId: Types.ObjectId;
  readonly user: UserDocument;
  readonly base: ProtectedWriteBaseEvidence;
  readonly expectedVector: AccessVector;
  readonly evidence: Readonly<PageVersionEvidence>;
  readonly snapshot: CollabSaveSnapshot;
  checkpointed: boolean;
  candidate: { handle: PreparedCollabRevision; revision: RevisionDocument } | null;
  stageId: Types.ObjectId | null;
  committed: CollabCommittedSnapshot | null;
}

interface CommittedState {
  readonly base: ProtectedWriteBaseEvidence;
  readonly commandSet: Readonly<Record<string, unknown>>;
  readonly revision: RevisionDocument;
  readonly previousEpoch: number;
}

const MAX_BASE_READS = 3;

const hexOf = (id: Types.ObjectId | null): string | null => (id ? id.toHexString() : null);
const canonicalOf = (evidence: Readonly<PageVersionEvidence>): Types.ObjectId | null => evidence.currentRevision ?? evidence.revision;

/** A detached byte copy of a stored binary (a driver `Binary` or a Buffer). */
function bytesOf(value: unknown): Buffer | null {
  if (value === null || value === undefined) return null;
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === 'object' && 'buffer' in value) {
    const binary = value as { buffer: unknown; position?: unknown };
    const inner = binary.buffer;
    const length = typeof binary.position === 'number' ? binary.position : undefined;
    if (Buffer.isBuffer(inner) || inner instanceof Uint8Array) return Buffer.from(length === undefined ? inner : inner.subarray(0, length));
  }
  return null;
}

const rawOf = <T>(row: Record<string, unknown>, field: string, map: (value: unknown) => T | null): RawFieldEvidence<T | null> =>
  Object.hasOwn(row, field) ? { present: true, value: row[field] === null ? null : map(row[field]) } : { present: false };

/** A raw field as a filter clause: absent as absent, null as a stored null only, a value exactly. */
function exactClause(evidence: RawFieldEvidence<unknown>): unknown {
  if (!evidence.present) return { $exists: false };
  if (evidence.value === null) return { $type: 'null' };
  return evidence.value;
}

const sameRaw = <T>(a: RawFieldEvidence<T | null>, b: RawFieldEvidence<T | null>): boolean =>
  a.present === b.present && (!a.present || !b.present || sameIdOrValue(a.value, b.value));

/** Whether two evidence reads of one Page agree on everything a checkpoint is pinned to. */
function sameCheckpointBase(a: Readonly<PageVersionEvidence>, b: Readonly<PageVersionEvidence>): boolean {
  return (
    a.pageId.equals(b.pageId) &&
    sameRaw(a.raw.path, b.raw.path) &&
    sameRaw(a.raw.revision, b.raw.revision) &&
    sameRaw(a.raw.currentRevision, b.raw.currentRevision) &&
    sameRaw(a.raw.collabLifecycleVersion, b.raw.collabLifecycleVersion) &&
    sameRaw(a.raw.redirectTo, b.raw.redirectTo) &&
    sameRaw(a.raw.status as RawFieldEvidence<unknown>, b.raw.status as RawFieldEvidence<unknown>) &&
    sameRaw(a.raw.creator, b.raw.creator) &&
    sameRaw(a.raw.grant as RawFieldEvidence<unknown>, b.raw.grant as RawFieldEvidence<unknown>) &&
    sameRaw(a.raw.effectiveAccessPolicyId, b.raw.effectiveAccessPolicyId) &&
    sameRaw(a.raw.accessGeneration, b.raw.accessGeneration) &&
    a.grantedUsers.length === b.grantedUsers.length &&
    a.grantedUsers.every((id, i) => id.equals(b.grantedUsers[i])) &&
    a.contentType === b.contentType &&
    (a.accessPolicyTransition === null) === (b.accessPolicyTransition === null) &&
    (a.historyTransition === null) === (b.historyTransition === null)
  );
}

/** Whether a fresh read still shows the save's own path, pointers and epoch. */
const sameContentBase = (a: Readonly<PageVersionEvidence>, b: Readonly<PageVersionEvidence>): boolean =>
  sameRaw(a.raw.path, b.raw.path) &&
  sameRaw(a.raw.revision, b.raw.revision) &&
  sameRaw(a.raw.currentRevision, b.raw.currentRevision) &&
  sameRaw(a.raw.collabLifecycleVersion, b.raw.collabLifecycleVersion);

const readEvidenceRow = async (
  crowi: Crowi,
  pageId: Types.ObjectId,
): Promise<{ row: Record<string, unknown>; evidence: Readonly<PageVersionEvidence> } | null | 'malformed'> => {
  const row = (await readRawPageRowForAuthorization(crowi, pageId, { collabState: true })) as Record<string, unknown> | null;
  if (!row) return null;
  try {
    return { row, evidence: buildRawPageWriteSnapshot(row).evidence };
  } catch (err) {
    if (err instanceof PageEvidenceMalformedError) return 'malformed';
    throw err;
  }
};

const isGone = (evidence: Readonly<PageVersionEvidence>): boolean =>
  evidence.status === 'deleted' || evidence.contentType !== 'markdown' || evidence.redirectTo !== null;
const isHeld = (evidence: Readonly<PageVersionEvidence>): boolean => evidence.accessPolicyTransition !== null || evidence.historyTransition !== null;

// ---------------------------------------------------------------------------------------------
// The adapter
// ---------------------------------------------------------------------------------------------

export interface CollabPersistenceAdapter extends CollabPersistencePort {
  /** The Page document an accepted save announces: the base it began from, the exact set it wrote and its Revision. */
  committedPage(committed: CollabCommittedSnapshot): Promise<PageDocument | null>;
}

export function createCollabPersistenceAdapter(crowi: Crowi): CollabPersistenceAdapter {
  const snapshots = new WeakMap<object, SnapshotState>();
  const checkpoints = new WeakMap<object, CheckpointState>();
  const saves = new WeakMap<object, SaveState>();
  const candidates = new WeakMap<object, SaveState>();
  const committedStates = new WeakMap<object, CommittedState>();

  const PageYjsUpdate = () => crowi.model('PageYjsUpdate');
  const stagingArmed = (): boolean => getActivationSnapshot(crowi).arms['revision-staging'];

  /** RFC-0020 §1 — the Revisions the evidence points at, not the Page hint alone, keep an artifact body out of collab. */
  const pointsAtMarkdown = async (evidence: Readonly<PageVersionEvidence>): Promise<boolean> =>
    (await readPointedBodyKind(crowi, [evidence.revision, evidence.currentRevision])) === 'markdown';

  function snapshotOf(row: Record<string, unknown>, evidence: Readonly<PageVersionEvidence>, markdownBody = true): CollabPageSnapshot {
    const canonical = canonicalOf(evidence);
    const yjsState = bytesOf(row.yjsState);
    const checkpointAt = row.yjsCheckpointAt instanceof Date ? new Date(row.yjsCheckpointAt.getTime()) : null;
    const snapshot = Object.freeze({
      pageId: evidence.pageId.toHexString(),
      path: evidence.path,
      status: evidence.status,
      contentType: evidence.contentType === 'artifact' || !markdownBody ? 'artifact' : 'markdown',
      epoch: evidence.collabLifecycleVersion,
      canonicalRevisionId: hexOf(canonical),
      held: evidence.redirectTo !== null || isHeld(evidence),
      yjsState: yjsState ? new Uint8Array(yjsState) : null,
      yjsCheckpointAt: checkpointAt,
    }) as unknown as CollabPageSnapshot;
    snapshots.set(snapshot, { evidence });
    return snapshot;
  }

  /** Open a checkpoint attempt from a fresh maintenance base and the stored checkpoint of the same base. */
  async function openCheckpoint(pageId: Types.ObjectId, epoch: number, save: SaveState | null): Promise<CollabCheckpointBegin> {
    for (let attempt = 1; attempt <= MAX_BASE_READS; attempt++) {
      const begun = await beginMaintenancePageWrite(crowi, pageId);
      if (begun.kind !== 'ok') return { kind: 'gone' };
      const base = getProtectedPageWriteBaseEvidence(begun.base);
      if (save && !sameContentBase(base, save.evidence)) return { kind: 'base-moved' };
      if (isGone(base) || base.collabLifecycleVersion !== epoch) return save ? { kind: 'base-moved' } : { kind: 'gone' };
      if (!(await pointsAtMarkdown(base))) return { kind: 'gone' };
      if (isHeld(base)) return { kind: 'held' };
      const read = await readEvidenceRow(crowi, pageId);
      if (read === null || read === 'malformed') return { kind: 'gone' };
      // The checkpoint bytes come from a second read: it must show the very base the write will be pinned to.
      if (!sameCheckpointBase(base, read.evidence)) continue;
      const handle = Object.freeze({}) as CollabCheckpointAttempt;
      checkpoints.set(handle, {
        pageId,
        base: begun.base,
        yjsState: rawOf(read.row, 'yjsState', bytesOf),
        yjsCheckpointAt: rawOf(read.row, 'yjsCheckpointAt', (value) => (value instanceof Date ? new Date(value.getTime()) : null)),
        save,
        used: false,
      });
      const stored = bytesOf(read.row.yjsState);
      return { kind: 'ok', attempt: handle, state: stored ? new Uint8Array(stored) : null, page: snapshotOf(read.row, read.evidence) };
    }
    return { kind: 'held' };
  }

  const saveOf = (attempt: CollabSaveAttempt): SaveState => {
    const save = saves.get(attempt);
    if (!save) throw new CollabHandleError();
    return save;
  };

  async function readPage(pageId: string): Promise<CollabPageSnapshot | null> {
    if (!Types.ObjectId.isValid(pageId)) return null;
    const read = await readEvidenceRow(crowi, new Types.ObjectId(pageId));
    if (read === null || read === 'malformed') return null;
    return snapshotOf(read.row, read.evidence, await pointsAtMarkdown(read.evidence));
  }

  /**
   * R-B: the body of exactly the snapshot's canonical revision. The primary must still show the snapshot's path,
   * pointers and epoch; then one Revision query pins the canonical id, the snapshot's own Page as owner, and the
   * snapshot's reachability (the staging clause is dropped only with the arm off). No later read replaces the
   * evidence; a missing, foreign, orphan or malformed-stage row is `null`.
   */
  async function readCanonicalRevision(page: CollabPageSnapshot): ReturnType<CollabPersistencePort['readCanonicalRevision']> {
    const state = snapshots.get(page);
    if (!state) throw new CollabHandleError();
    const evidence = state.evidence;
    const fresh = await readEvidenceRow(crowi, evidence.pageId);
    if (fresh === null || fresh === 'malformed' || !sameContentBase(fresh.evidence, evidence)) throw new CollabSnapshotMovedError();
    const canonical = canonicalOf(evidence);
    if (!canonical) return null;
    requireRevisionReaderSnapshot(crowi);
    const Revision = crowi.model('Revision');
    const filter = stagingArmed()
      ? { $and: [{ _id: canonical, page: evidence.pageId }, revisionReachabilityClause(evidence)] }
      : { _id: canonical, page: evidence.pageId };
    const row = (await guarded('revision', () =>
      Revision.collection.findOne(filter, {
        projection: { body: 1, createdAt: 1, authorizationStage: 1, liveWriteBase: 1, savedBy: 1, editVia: 1 },
        readPreference: 'primary',
      }),
    )) as { body?: unknown; createdAt?: unknown; authorizationStage?: unknown; liveWriteBase?: unknown; savedBy?: unknown; editVia?: unknown } | null;
    if (!row || typeof row.body !== 'string' || revisionStageOf(row).kind === 'corrupt') return null;
    const editVia = row.editVia === 'web' || row.editVia === 'oauth' || row.editVia === 'pat' ? row.editVia : undefined;
    return {
      body: row.body,
      createdAt: row.createdAt instanceof Date ? new Date(row.createdAt.getTime()) : new Date(0),
      ...(typeof row.liveWriteBase === 'string' ? { liveWriteBase: row.liveWriteBase } : {}),
      ...(isObjectId(row.savedBy) ? { savedBy: row.savedBy.toHexString() } : {}),
      ...(editVia ? { editVia } : {}),
    };
  }

  async function readJournal(pageId: string): Promise<readonly CollabJournalRow[]> {
    if (!Types.ObjectId.isValid(pageId)) return [];
    const rows = (await PageYjsUpdate()
      .collection.find({ pageId: new Types.ObjectId(pageId) }, { sort: { createdAt: 1, _id: 1 }, readPreference: 'primary' })
      .toArray()) as Array<Record<string, unknown>>;
    const out: CollabJournalRow[] = [];
    for (const row of rows) {
      const payload = bytesOf(row.payload);
      if (!payload || !isObjectId(row._id)) continue;
      out.push(
        Object.freeze({
          id: row._id.toHexString(),
          payload: new Uint8Array(payload),
          createdAt: row.createdAt instanceof Date ? new Date(row.createdAt.getTime()) : new Date(0),
          collabLifecycleVersion: typeof row.collabLifecycleVersion === 'number' ? row.collabLifecycleVersion : null,
        }),
      );
    }
    return out;
  }

  async function countJournal(pageId: string): Promise<number> {
    if (!Types.ObjectId.isValid(pageId)) return 0;
    return PageYjsUpdate()
      .countDocuments({ pageId: new Types.ObjectId(pageId) })
      .exec();
  }

  async function appendJournal(row: CollabJournalAppend): Promise<void> {
    await PageYjsUpdate().create({
      pageId: new Types.ObjectId(row.pageId),
      payload: Buffer.from(row.payload),
      createdAt: new Date(row.createdAt.getTime()),
      collabLifecycleVersion: row.collabLifecycleVersion,
    });
  }

  async function pruneJournal(pageId: string, rowIds: readonly string[]): Promise<void> {
    const ids = rowIds.filter((id) => Types.ObjectId.isValid(id)).map((id) => new Types.ObjectId(id));
    if (ids.length === 0 || !Types.ObjectId.isValid(pageId)) return;
    await PageYjsUpdate()
      .deleteMany({ pageId: new Types.ObjectId(pageId), _id: { $in: ids } })
      .exec();
  }

  async function beginCheckpoint(pageId: string, documentEpoch: number): Promise<CollabCheckpointBegin> {
    if (!Types.ObjectId.isValid(pageId)) return { kind: 'gone' };
    return openCheckpoint(new Types.ObjectId(pageId), documentEpoch, null);
  }

  async function beginSaveCheckpoint(attempt: CollabSaveAttempt): Promise<CollabCheckpointBegin> {
    const save = saveOf(attempt);
    return openCheckpoint(save.pageId, save.evidence.collabLifecycleVersion, save);
  }

  async function commitCheckpoint(attempt: CollabCheckpointAttempt, bytes: Uint8Array): Promise<CollabCheckpointCommit> {
    const state = checkpoints.get(attempt);
    if (!state || state.used) throw new CollabHandleError();
    state.used = true;
    const validation = await revalidateMaintenancePageWrite(crowi, state.base);
    if (validation.kind !== 'ok' || isGone(validation.pageEvidence)) return { kind: 'skipped', reason: 'cas-miss' };
    const filter: Record<string, unknown> = {
      ...validation.predicate,
      contentType: { $ne: 'artifact' },
      yjsState: exactClause(state.yjsState),
      yjsCheckpointAt: exactClause(state.yjsCheckpointAt),
    };
    const written = await commitCollabCheckpoint(crowi, filter, { yjsState: Buffer.from(bytes), yjsCheckpointAt: new Date() });
    if (written.matchedCount !== 1) return { kind: 'skipped', reason: 'cas-miss' };
    if (state.save) state.save.checkpointed = true;
    return { kind: 'accepted' };
  }

  async function beginSave(input: Readonly<{ pageId: string; userId: string; snapshot: CollabSaveSnapshot }>): Promise<CollabSaveBegin> {
    if (!Types.ObjectId.isValid(input.pageId)) return { kind: 'error', code: 'PAGE_NOT_FOUND' };
    if (!Types.ObjectId.isValid(input.userId)) return { kind: 'error', code: 'USER_NOT_FOUND' };
    const pageId = new Types.ObjectId(input.pageId);
    try {
      const user = (await crowi.model('User').findById(new Types.ObjectId(input.userId)).read('primary').exec()) as UserDocument | null;
      if (!user) return { kind: 'error', code: 'USER_NOT_FOUND' };
      const begun = await beginProtectedPageWrite(crowi, { pageId, actorId: user._id, requiredLevel: 'edit' });
      if (begun.kind === 'not-found') return { kind: 'error', code: 'PAGE_NOT_FOUND' };
      if (begun.kind === 'denied') return { kind: 'error', code: 'READONLY' };
      const evidence = getProtectedPageWriteBaseEvidence(begun.base);
      const canonical = hexOf(canonicalOf(evidence));
      if (evidence.contentType !== 'markdown' || input.snapshot.docBase !== canonical || input.snapshot.epoch !== evidence.collabLifecycleVersion) {
        return { kind: 'error', code: 'CONFLICT' };
      }
      if (!(await pointsAtMarkdown(evidence))) return { kind: 'error', code: 'CONFLICT' };
      const snapshot: CollabSaveSnapshot = Object.freeze({ ...input.snapshot, bytes: new Uint8Array(input.snapshot.bytes) });
      const attempt = Object.freeze({}) as CollabSaveAttempt;
      saves.set(attempt, {
        pageId,
        user,
        base: begun.base,
        expectedVector: begun.expectedVector,
        evidence,
        snapshot,
        checkpointed: false,
        candidate: null,
        stageId: null,
        committed: null,
      });
      return { kind: 'ok', attempt, draft: evidence.status === 'draft' };
    } catch {
      return { kind: 'error', code: 'DB_ERROR' };
    }
  }

  async function prepareRevision(attempt: CollabSaveAttempt, input: Parameters<CollabPersistencePort['prepareRevision']>[1]): Promise<CollabPrepareResult> {
    const save = saveOf(attempt);
    if (save.candidate) throw new CollabHandleError();
    const contributors = input.contributors.filter((id) => Types.ObjectId.isValid(id)).map((id) => new Types.ObjectId(id));
    const Revision = crowi.model('Revision');
    let revision: RevisionDocument;
    try {
      revision = await Revision.prepareRevision(
        { _id: save.pageId, path: save.evidence.path, revision: save.evidence.revision, contentType: 'markdown' } as never,
        save.snapshot.body,
        save.user,
        {
          savedBy: save.user._id,
          contributors,
          message: input.message,
          type: 'snapshot',
          parentRevisionId: canonicalOf(save.evidence),
          contentType: 'markdown',
          editVia: input.editVia,
          liveWriteBase: input.liveWriteBase,
        },
      );
    } catch {
      return { kind: 'error', code: 'RENDERER_FAILED' };
    }
    const handle = Object.freeze({}) as PreparedCollabRevision;
    save.candidate = { handle, revision };
    candidates.set(handle, save);
    return { kind: 'ok', prepared: handle };
  }

  /** The candidate of an attempt: its own, never another's. */
  const candidateOf = (save: SaveState, candidate: PreparedCollabRevision): RevisionDocument => {
    if (candidates.get(candidate) !== save || save.candidate?.handle !== candidate) throw new CollabHandleError();
    return save.candidate.revision;
  };

  async function commitPointer(attempt: CollabSaveAttempt, candidate: PreparedCollabRevision): Promise<CollabCommitOutcome> {
    const save = saveOf(attempt);
    const revision = candidateOf(save, candidate);
    if (save.committed) return { kind: 'accepted', committed: save.committed };
    if (!save.checkpointed) return { kind: 'not-applied', reason: 'checkpoint-required' };
    const pageId = save.pageId;
    const staging = stagingArmed();
    save.stageId ??= new Types.ObjectId();
    const identity = Object.freeze({ stageId: save.stageId, revisionId: revision._id });

    try {
      await assertOutboxAllowsContentSave(crowi, pageId, getProtectedPageWritePendingHistoryEntry(save.base));
    } catch {
      return { kind: 'recovery-required' };
    }

    // 1. The candidate.
    if (staging) {
      const published = await publishProtectedBaseRevisions(crowi, { pageId, pointers: [save.evidence.revision, save.evidence.currentRevision] });
      if (published.kind === 'recovery-required') return { kind: 'recovery-required' };
      if (published.kind !== 'accepted') return { kind: 'lost' };
      const staged = await stageProtectedRevision(crowi, {
        revision,
        identity,
        pageId,
        accessVectorDigest: revisionStageDigest(save.base, save.expectedVector),
      });
      if (staged.kind === 'recovery-required') return { kind: 'recovery-required' };
      if (staged.kind !== 'accepted') return { kind: 'lost' };
    } else {
      try {
        await revision.save();
      } catch {
        return { kind: 'recovery-required' };
      }
    }

    // Without a stage a row is history for every reader, so one that is known not to have become the page's has to go: a
    // save that is tried again would leave an entry for each time. A staged one is seen by nobody until the sweep.
    const discardCandidate = async (): Promise<void> => {
      if (staging) return;
      try {
        await revision.deleteOne();
      } catch {
        // It stays as an entry of its own; the save goes on.
      }
    };

    // 2. The same base and vector, re-checked immediately before the compare-and-set.
    let validation: Awaited<ReturnType<typeof revalidateProtectedPageWrite>>;
    try {
      validation = await revalidateProtectedPageWrite(crowi, {
        pageId,
        actorId: save.user._id,
        requiredLevel: 'edit',
        expectedVector: save.expectedVector,
        base: save.base,
      });
    } catch {
      return { kind: 'recovery-required' };
    }
    if (validation.kind !== 'ok') await discardCandidate();
    if (validation.kind === 'denied') return { kind: 'not-applied', reason: 'denied' };
    if (validation.kind === 'conflict') return { kind: 'not-applied', reason: validation.reason === 'access-vector-changed' ? 'vector-changed' : 'base-moved' };

    const set: CollabPointerSet = Object.freeze({
      revision: revision._id,
      currentRevision: revision._id,
      contentType: 'markdown',
      lastUpdateUser: save.user._id,
      updatedAt: new Date(),
    });
    let accepted: boolean;
    let answered = true;
    try {
      accepted = (await commitCollabPointer(crowi, { ...validation.predicate, contentType: { $ne: 'artifact' } }, set)).matchedCount === 1;
    } catch {
      answered = false;
      const outcome = await classifyPageCasReadback(crowi, {
        pageId,
        base: {
          revision: save.evidence.revision,
          currentRevision: save.evidence.currentRevision,
          collabLifecycleVersion: save.evidence.collabLifecycleVersion,
        },
        target: { revision: revision._id, currentRevision: revision._id, collabLifecycleVersion: null },
        candidate: staging ? { revisionId: revision._id, stageId: identity.stageId } : null,
      });
      if (outcome.kind === 'recovery-required') return { kind: 'recovery-required' };
      accepted = outcome.kind === 'accepted';
    }
    if (!accepted) {
      // Without an answer it may have been the page's Revision for a moment, and then it is history.
      if (answered) await discardCandidate();
      return { kind: 'lost' };
    }

    // 3. The accepted candidate is published; a lost publish leaves a canonical staged row every reader accepts.
    if (staging) await publishProtectedRevision(crowi, { revisionId: revision._id, pageId, stageId: identity.stageId });

    const committed = Object.freeze({
      pageId: pageId.toHexString(),
      revisionId: revision._id.toHexString(),
      userId: save.user._id.toHexString(),
    }) as unknown as CollabCommittedSnapshot;
    committedStates.set(committed, { base: save.base, commandSet: set, revision, previousEpoch: save.evidence.collabLifecycleVersion });
    save.committed = committed;
    return { kind: 'accepted', committed };
  }

  async function tryCoalesce(attempt: CollabSaveAttempt, observedDocBase: string | null): Promise<CollabCommittedSnapshot | null> {
    const save = saveOf(attempt);
    const fresh = await beginProtectedPageWrite(crowi, { pageId: save.pageId, actorId: save.user._id, requiredLevel: 'edit' }).catch(() => null);
    if (!fresh || fresh.kind !== 'ok') return null;
    const evidence = getProtectedPageWriteBaseEvidence(fresh.base);
    if (evidence.path !== save.evidence.path || evidence.collabLifecycleVersion !== save.evidence.collabLifecycleVersion) return null;
    const winner = canonicalOf(evidence);
    if (!winner || observedDocBase !== winner.toHexString()) return null;
    if (save.candidate && winner.equals(save.candidate.revision._id)) return null;

    requireRevisionReaderSnapshot(crowi);
    const Revision = crowi.model('Revision');
    const staging = stagingArmed();
    const filter = staging ? { $and: [{ _id: winner, page: save.pageId }, revisionReachabilityClause(evidence)] } : { _id: winner, page: save.pageId };
    const row = (await guarded('revision', () =>
      Revision.collection.findOne(filter, { projection: { body: 1, authorizationStage: 1 }, readPreference: 'primary' }),
    ).catch(() => null)) as { body?: unknown; authorizationStage?: unknown } | null;
    if (!row || row.body !== save.snapshot.body) return null;
    const stage = revisionStageOf(row);
    if (stage.kind === 'corrupt') return null;
    if (stage.kind === 'ok') {
      const published = await publishProtectedRevision(crowi, { revisionId: winner, pageId: save.pageId, stageId: stage.stage.id });
      if (published.kind !== 'accepted') return null;
    }
    try {
      await Revision.collection.updateOne({ _id: winner, page: save.pageId }, { $addToSet: { contributors: save.user._id } });
    } catch {
      // Best effort: the winner is canonical either way.
    }
    return Object.freeze({
      pageId: save.pageId.toHexString(),
      revisionId: winner.toHexString(),
      userId: save.user._id.toHexString(),
    }) as unknown as CollabCommittedSnapshot;
  }

  function committedSnapshot(attempt: CollabSaveAttempt, candidate: PreparedCollabRevision): CollabCommittedSnapshot {
    const save = saveOf(attempt);
    candidateOf(save, candidate);
    if (!save.committed) throw new CollabHandleError();
    return save.committed;
  }

  async function committedPage(committed: CollabCommittedSnapshot): Promise<PageDocument | null> {
    const state = committedStates.get(committed);
    if (!state) return null;
    const write: CommittedContentPointerWrite = Object.freeze({
      pageId: new Types.ObjectId(committed.pageId),
      revision: state.revision,
      commandSet: state.commandSet,
      base: state.base,
      previousEpoch: state.previousEpoch,
    });
    return crowi.model('Page').snapshotCommittedWrite(write);
  }

  return Object.freeze({
    readPage,
    readCanonicalRevision,
    readJournal,
    countJournal,
    appendJournal,
    pruneJournal,
    beginCheckpoint,
    beginSaveCheckpoint,
    commitCheckpoint,
    beginSave,
    prepareRevision,
    commitPointer,
    tryCoalesce,
    committedSnapshot,
    committedPage,
  });
}
