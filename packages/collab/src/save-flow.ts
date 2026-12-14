import Debug from 'debug';
import { Types } from 'mongoose';
import * as Y from 'yjs';
import type { CollabConnectionAccess } from './authorization';
import type { Compactor } from './compaction';
import type { ContributorsTracker } from './contributors';
import type { DocBaseRevisionStore } from './doc-base-revision';
import type { DocEpochStore } from './doc-epoch';
import type {
  CollabCommittedSnapshot,
  CollabContentSequenceAllocator,
  CollabDraftPublisher,
  CollabEditVia,
  CollabPersistencePort,
  CollabSaveAttempt,
  CollabSaveErrorCode,
  CollabSaveSnapshot,
} from './models';
import type { CollabPageEventPublisher } from './types';
import { CONTENT_FIELD } from './yjs-doc';

const debug = Debug('crowi:collab:save');

export type { CollabSaveErrorCode } from './models';

/**
 * A collab save failure with the code the stateless handler sends as `crowi:save-error`. The message is fixed per
 * code: nothing about the Page, the actor or the database leaves through it.
 */
export class CollabSaveError extends Error {
  readonly code: CollabSaveErrorCode;
  constructor(code: CollabSaveErrorCode, message: string) {
    super(message);
    this.code = code;
    this.name = 'CollabSaveError';
  }
}

const MESSAGES: Readonly<Record<CollabSaveErrorCode, string>> = {
  RENDERER_FAILED: 'renderer pipeline failed',
  DB_ERROR: 'the save could not be completed',
  PAGE_NOT_FOUND: 'page not found',
  USER_NOT_FOUND: 'user not found',
  READONLY: 'connection is readonly',
  CONFLICT: 'the page changed since this document was loaded; reload required',
};

const fail = (code: CollabSaveErrorCode): CollabSaveError => new CollabSaveError(code, MESSAGES[code]);

export interface ExecuteSaveInput {
  /** PageId being saved (Hocuspocus's `documentName`). */
  pageId: string;
  /** The saving connection's actor. */
  userId: string;
  /** The saving connection's registry entry: its last decision gates the save before any read. */
  access: CollabConnectionAccess;
  /** Live Y.Doc the Hocuspocus session is editing. */
  document: Y.Doc;
  message?: string;
}

export interface ExecuteSaveResult {
  revisionId: string;
}

export interface SaveSnapshotInput {
  pageId: string;
  /** The actor the Revision is saved by; the protected write decides their EDIT permission. */
  userId: string;
  /** Taken from the live document in one synchronous span by the caller. */
  snapshot: CollabSaveSnapshot;
  message?: string;
  editVia?: CollabEditVia;
  /** Whether an accepted save of a draft Page publishes it. */
  publishDraft: boolean;
  /** Kept on the Revision; such a save is never coalesced, since a winner's Revision would not carry it. */
  liveWriteBase?: string;
}

export interface SaveSnapshotResult extends ExecuteSaveResult {
  /** The accepted write, or the same-process winner this save was coalesced into. */
  committed: CollabCommittedSnapshot;
}

export interface SaveFlow {
  executeSave(input: ExecuteSaveInput): Promise<ExecuteSaveResult>;
  /** A save that no connection asked for: the same protected write, without a connection's own access check. */
  saveSnapshot(input: SaveSnapshotInput): Promise<SaveSnapshotResult>;
}

export interface CreateSaveFlowOptions {
  persistence: CollabPersistencePort;
  compactor: Pick<Compactor, 'saveCheckpoint'>;
  contributorsTracker: ContributorsTracker;
  pageEventPublisher: CollabPageEventPublisher;
  docBaseRevisions: DocBaseRevisionStore;
  docEpochRevisions: Pick<DocEpochStore, 'documentEpoch'>;
  contentSequenceAllocator?: CollabContentSequenceAllocator;
  /** Required: a save never flips a draft's status itself. */
  draftPublisher: CollabDraftPublisher;
}

/**
 * Same-process coalescing: a pointer loser re-probes a few times for a winner whose doc-base advance may land a few
 * microticks after the loser's compare-and-set missed. Read-only and strictly bounded.
 */
const COALESCE_MICRO_RETRIES = 5;
const COALESCE_MICRO_RETRY_MS = 8;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The collab save.
 *
 *   1. Before anything awaits, the request's body, encoded bytes, server-doc base and document epoch are taken in
 *      one synchronous span. Typing that arrives while the save runs goes on in the same live document but never into
 *      this Revision, and nothing read later replaces what this save is of.
 *   2. The connection's last decision must still allow editing; then the persistence port begins a protected write
 *      with a fresh EDIT decision and pins it to the snapshot (a moved pointer, epoch or path is a CONFLICT).
 *   3. The snapshot's bytes are merged into the checkpoint by the same compare-and-set every checkpoint uses, before
 *      the pointer moves — so once the save is acknowledged its body survives in both the Revision and the Yjs
 *      lineage, and the journal is never pruned here.
 *   4. The Revision is prepared from the attempt alone, and the pointer write runs the staging and compare-and-set
 *      protocol. A pointer-only loser whose same-process winner saved the identical body is coalesced into it.
 *   5. After an accepted write the doc base advances first, then the content sequence, the draft publisher and the
 *      event — each handed this save's own committed snapshot.
 */
export function createSaveFlow(opts: CreateSaveFlowOptions): SaveFlow {
  const port = opts.persistence;
  const { docBaseRevisions, docEpochRevisions, contentSequenceAllocator, draftPublisher } = opts;
  if (typeof draftPublisher !== 'function') throw new Error('createSaveFlow: draftPublisher is required');

  async function coalesce(attempt: CollabSaveAttempt, pageId: string): Promise<CollabCommittedSnapshot | null> {
    for (let probe = 0; probe <= COALESCE_MICRO_RETRIES; probe += 1) {
      const winner = await port.tryCoalesce(attempt, docBaseRevisions.get(pageId) ?? null).catch(() => null);
      if (winner) return winner;
      if (probe < COALESCE_MICRO_RETRIES) await sleep(COALESCE_MICRO_RETRY_MS);
    }
    return null;
  }

  /** Steps 2 to 5 of a save, of a snapshot already taken. */
  async function commitSnapshot(input: SaveSnapshotInput): Promise<SaveSnapshotResult> {
    const { pageId, userId, snapshot, message, editVia, publishDraft, liveWriteBase } = input;
    const coalesced = async (attempt: CollabSaveAttempt): Promise<SaveSnapshotResult> => {
      const winner = liveWriteBase === undefined ? await coalesce(attempt, pageId) : null;
      if (!winner) throw fail('CONFLICT');
      debug('save coalesced for page %s — winner revision=%s', pageId, winner.revisionId);
      return { revisionId: winner.revisionId, committed: winner };
    };

    // 2. The protected write, decided afresh.
    const begun = await port.beginSave({ pageId, userId, snapshot });
    if (begun.kind === 'error') throw fail(begun.code);
    const { attempt } = begun;
    // Revision.body is required, so an empty save would fail at the pointer; refusing it here keeps its empty bytes
    // out of the checkpoint, where they would otherwise sit over the non-empty body the pointer still names.
    if (snapshot.body === '') throw fail('DB_ERROR');

    // 3. The checkpoint guarantee, before the pointer.
    const checkpoint = await opts.compactor.saveCheckpoint(pageId, attempt, snapshot.bytes, snapshot.epoch);
    if (checkpoint === 'base-moved') return coalesced(attempt);
    if (checkpoint !== 'accepted') throw fail('DB_ERROR');

    // 4. The Revision and the pointer.
    const contributors = (await opts.contributorsTracker.drain(pageId, snapshot.epoch)).filter((id) => id !== userId && Types.ObjectId.isValid(id));
    const prepared = await port.prepareRevision(attempt, { message, contributors, editVia, liveWriteBase });
    if (prepared.kind === 'error') throw fail(prepared.code);
    const outcome = await port.commitPointer(attempt, prepared.prepared);
    if (outcome.kind !== 'accepted') {
      if (outcome.kind === 'lost' || (outcome.kind === 'not-applied' && outcome.reason === 'base-moved')) return coalesced(attempt);
      if (outcome.kind === 'not-applied' && outcome.reason === 'denied') throw fail('READONLY');
      if (outcome.kind === 'not-applied' && outcome.reason === 'vector-changed') throw fail('CONFLICT');
      throw fail('DB_ERROR');
    }

    // 5. After the accepted write, in this order.
    const committed = outcome.committed;
    docBaseRevisions.set(pageId, committed.revisionId);
    const pageObjectId = new Types.ObjectId(pageId);
    const revisionObjectId = new Types.ObjectId(committed.revisionId);
    if (contentSequenceAllocator) {
      try {
        await contentSequenceAllocator(pageObjectId, revisionObjectId);
      } catch (err) {
        debug('save: contentSequenceAllocator failed for page %s: %s', pageId, (err as Error)?.message ?? err);
      }
    }
    if (begun.draft && publishDraft) {
      try {
        await draftPublisher(pageObjectId, new Types.ObjectId(userId));
      } catch {
        // The saved Revision stands; the next save publishes the draft.
        debug('save: draftPublisher unexpected rejection for page %s', pageId);
      }
    }
    await opts.pageEventPublisher.publish('update', committed);
    debug('save complete for page %s — revision=%s contributors=%d', pageId, committed.revisionId, contributors.length);
    return { revisionId: committed.revisionId, committed };
  }

  return {
    async executeSave({ pageId, userId, access, document, message }) {
      // 1. The request-time snapshot: no await before this block ends.
      const current = access.current();
      const epoch = docEpochRevisions.documentEpoch(document);
      const snapshot: CollabSaveSnapshot = Object.freeze({
        body: document.getText(CONTENT_FIELD).toString(),
        bytes: Y.encodeStateAsUpdate(document),
        docBase: docBaseRevisions.get(pageId) ?? null,
        epoch: epoch ?? -1,
      });
      if (!current.open || current.readonly || current.lastDecided.read !== 'allow' || current.lastDecided.edit !== 'allow') throw fail('READONLY');
      if (epoch === undefined || epoch !== current.epoch || current.document !== document) throw fail('CONFLICT');

      const { revisionId } = await commitSnapshot({ pageId, userId, snapshot, message, publishDraft: true });
      return { revisionId };
    },
    saveSnapshot: commitSnapshot,
  };
}
