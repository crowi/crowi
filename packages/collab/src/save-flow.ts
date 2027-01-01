import Debug from 'debug';
import { Types } from 'mongoose';
import * as Y from 'yjs';
import type { CollabConnectionAccess } from './authorization';
import type { Compactor } from './compaction';
import type { ContributorsTracker } from './contributors';
import type { DocEpochStore } from './doc-epoch';
import {
  type CollabCommittedSnapshot,
  type CollabContentSequenceAllocator,
  type CollabDraftPublisher,
  type CollabEditVia,
  type CollabPageSnapshot,
  type CollabPersistencePort,
  type CollabSaveErrorCode,
  type CollabSaveSnapshot,
  isSnapshotConflict,
} from './models';
import type { CollabPageEventPublisher } from './types';
import { judgeStoredCheckpoint } from './stored-checkpoint';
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
  /** The live document the bytes are from. */
  document: Y.Doc;
  /** The document's encoded state, taken by the caller in one synchronous span with `epoch`. */
  bytes: Uint8Array;
  epoch: number;
  message?: string;
  editVia?: CollabEditVia;
  /** Whether an accepted save of a draft Page publishes it. */
  publishDraft: boolean;
  /**
   * The body a live write's author sent. It is kept on the Revision when the saved body is another one; such a save is
   * never coalesced, since a winner's Revision would not carry it.
   */
  sentBody?: string;
}

export interface SaveSnapshotResult extends ExecuteSaveResult {
  /** The accepted write, or the save this one was coalesced into. */
  committed: CollabCommittedSnapshot;
}

export interface SaveFlow {
  executeSave(input: ExecuteSaveInput): Promise<ExecuteSaveResult>;
  /** A save that no connection asked for: the same save from step 2 on, without a connection's own access check. */
  saveSnapshot(input: SaveSnapshotInput): Promise<SaveSnapshotResult>;
}

export interface CreateSaveFlowOptions {
  persistence: CollabPersistencePort;
  compactor: Pick<Compactor, 'saveCheckpoint'>;
  contributorsTracker: ContributorsTracker;
  pageEventPublisher: CollabPageEventPublisher;
  docEpochRevisions: Pick<DocEpochStore, 'documentEpoch'>;
  contentSequenceAllocator?: CollabContentSequenceAllocator;
  /** Required: a save never flips a draft's status itself. */
  draftPublisher: CollabDraftPublisher;
}

/** How often a save that lost the page to another one is taken up again before it is a CONFLICT after all. */
const MAX_RETRIES = 3;

/**
 * The origin of a stored checkpoint applied to the live document. The engine and the relay take it for an update from
 * another replica, which is what it can add: no store becomes due and it is not relayed. The hooks of this package know
 * it by identity, since it needs no journal row and no checkpoint either: it is what the database has.
 */
export const CHECKPOINT_ORIGIN = Object.freeze({ source: 'redis' as const });

/**
 * The collab save.
 *
 * Whether a save may go ahead is the page's generation alone (`collabLifecycleVersion`): every write that replaces the
 * body from outside the editor moves it, and within one only a collab save moves the pointer. Which Revision this
 * process last saw says nothing, since another replica may have saved in the meantime. What a save owes the one before
 * it is that save's text, and the database has it.
 *
 *   1. Before anything awaits, the encoded bytes and the document's epoch are taken. Typing that arrives while the save
 *      runs goes on in the same live document, which is not read again.
 *   2. The page is read once: its epoch, its pointer and its checkpoint. A save puts its bytes into the checkpoint
 *      before it moves the pointer, so this checkpoint holds all that the Revision at the pointer holds. The save is of
 *      the request's bytes merged with it, so a Revision never drops what the one before it had, with or without Redis.
 *      That is also the one way text from after the request gets in: it was in the checkpoint by then.
 *   3. The connection's last decision must still allow editing; the persistence port then begins a protected write with
 *      a fresh EDIT decision, pinned to the pointer and epoch of that read.
 *   4. The bytes are merged into the checkpoint by the same compare-and-set every checkpoint uses, before the pointer
 *      moves, so once the save is acknowledged its body survives in both the Revision and the Yjs lineage. The
 *      journal, which is unsaved edits, is left alone.
 *   5. The Revision is prepared from the attempt alone, and the pointer write runs the staging and compare-and-set
 *      protocol.
 *   6. After an accepted write come the content sequence, the draft publisher and the event, each handed this save's own
 *      committed snapshot.
 *
 * A save that loses the page between 2 and 5 starts again from 2, a few times at most. It is a CONFLICT only when the
 * page has left the generation, or is no longer a Markdown page.
 */
export function createSaveFlow(opts: CreateSaveFlowOptions): SaveFlow {
  const port = opts.persistence;
  const { docEpochRevisions, contentSequenceAllocator, draftPublisher } = opts;
  if (typeof draftPublisher !== 'function') throw new Error('createSaveFlow: draftPublisher is required');

  type Merged = Readonly<{ snapshot: CollabSaveSnapshot; stored: Uint8Array | null }>;

  /** The request's bytes merged with the page's checkpoint, which is `stored` unless a load would not use it either. */
  async function mergeCheckpoint(requested: Uint8Array, page: CollabPageSnapshot | null, epoch: number): Promise<Merged> {
    let stored: Uint8Array | null = null;
    if (page?.epoch === epoch && page.contentType === 'markdown') {
      const verdict = await judgeStoredCheckpoint(page.yjsState, async () => (await port.readCanonicalRevision(page))?.body ?? null);
      if (verdict.kind === 'usable') stored = page.yjsState;
    }
    const merged = new Y.Doc();
    try {
      Y.applyUpdate(merged, requested);
      if (stored) Y.applyUpdate(merged, stored);
      const snapshot = Object.freeze({
        body: merged.getText(CONTENT_FIELD).toString(),
        bytes: Y.encodeStateAsUpdate(merged),
        docBase: page?.canonicalRevisionId ?? null,
        epoch,
      });
      return { snapshot, stored };
    } finally {
      merged.destroy();
    }
  }

  type Attempt = Readonly<{ kind: 'done'; committed: CollabCommittedSnapshot }> | Readonly<{ kind: 'moved' }>;

  /** Steps 3 to 6 for one snapshot. `moved`: the page is no longer where it was read, and the pointer was not written. */
  async function attemptSave(input: SaveSnapshotInput, { snapshot, stored }: Merged, contributors: Set<string>, overtaken: boolean): Promise<Attempt> {
    const { pageId, userId, message, editVia, publishDraft, sentBody } = input;
    const liveWriteBase = sentBody === snapshot.body ? undefined : sentBody;
    // 3. The protected write, decided afresh.
    const begun = await port.beginSave({ pageId, userId, snapshot });
    if (begun.kind === 'error') {
      if (begun.code === 'CONFLICT') return { kind: 'moved' };
      throw fail(begun.code);
    }
    const { attempt } = begun;
    // The editors see what is saved, also where the relay did not bring it. On a single replica this adds nothing.
    if (stored) Y.applyUpdate(input.document, stored, CHECKPOINT_ORIGIN);
    // Revision.body is required, so an empty save would fail at the pointer; refusing it here keeps its empty bytes
    // out of the checkpoint, where they would otherwise sit over the non-empty body the pointer still names.
    if (snapshot.body === '') throw fail('DB_ERROR');
    // The save that got in first may well have had this one's bytes from the checkpoint. If its Revision has this very
    // body it answers both, unless this one has a message of its own to record or a draft to publish.
    if (overtaken && message === undefined && liveWriteBase === undefined && !(begun.draft && publishDraft)) {
      const winner = await port.tryCoalesce(attempt, snapshot.docBase).catch(() => null);
      if (winner) {
        // The names drained for a Revision that is not made go to the next one.
        for (const id of contributors) opts.contributorsTracker.record(pageId, snapshot.epoch, id);
        debug('save coalesced for page %s — winner revision=%s', pageId, winner.revisionId);
        return { kind: 'done', committed: winner };
      }
    }

    // 4. The checkpoint guarantee, before the pointer.
    const checkpoint = await opts.compactor.saveCheckpoint(pageId, attempt, snapshot.bytes, snapshot.epoch);
    if (checkpoint === 'base-moved') return { kind: 'moved' };
    if (checkpoint !== 'accepted') throw fail('DB_ERROR');

    // 5. The Revision and the pointer. The drain empties the set, so an attempt that loses hands its names to the next.
    for (const id of await opts.contributorsTracker.drain(pageId, snapshot.epoch)) {
      if (id !== userId && Types.ObjectId.isValid(id)) contributors.add(id);
    }
    const prepared = await port.prepareRevision(attempt, { message, contributors: [...contributors], editVia, liveWriteBase });
    if (prepared.kind === 'error') throw fail(prepared.code);
    const outcome = await port.commitPointer(attempt, prepared.prepared);
    if (outcome.kind !== 'accepted') {
      if (outcome.kind === 'lost' || (outcome.kind === 'not-applied' && outcome.reason === 'base-moved')) return { kind: 'moved' };
      if (outcome.kind === 'not-applied' && outcome.reason === 'denied') throw fail('READONLY');
      if (outcome.kind === 'not-applied' && outcome.reason === 'vector-changed') throw fail('CONFLICT');
      throw fail('DB_ERROR');
    }

    // 6. After the accepted write, in this order.
    const committed = outcome.committed;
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
    debug('save complete for page %s — revision=%s contributors=%d', pageId, committed.revisionId, contributors.size);
    return { kind: 'done', committed };
  }

  /** Steps 2 to 6, for bytes already taken. */
  async function saveSnapshot(input: SaveSnapshotInput): Promise<SaveSnapshotResult> {
    const { pageId, bytes, epoch } = input;
    const contributors = new Set<string>();
    let previousBase: string | null | undefined;
    for (let retries = 0; ; retries += 1) {
      // 2. The page as it is now. What is wrong with it, a missing one included, is for the protected write to say.
      let page: CollabPageSnapshot | null;
      let merged: Merged;
      try {
        page = await port.readPage(pageId);
        merged = await mergeCheckpoint(bytes, page, epoch);
      } catch (err) {
        // The page moved between its two reads.
        if (isSnapshotConflict(err) && retries < MAX_RETRIES) continue;
        throw fail('DB_ERROR');
      }
      const { docBase } = merged.snapshot;
      const overtaken = previousBase !== undefined && previousBase !== docBase;
      previousBase = docBase;
      const outcome = await attemptSave(input, merged, contributors, overtaken);
      if (outcome.kind === 'done') return { revisionId: outcome.committed.revisionId, committed: outcome.committed };
      if (retries === MAX_RETRIES || page?.epoch !== epoch || page.contentType !== 'markdown') throw fail('CONFLICT');
      debug('save of page %s lost the page, starting again (%d)', pageId, retries + 1);
    }
  }

  return {
    async executeSave({ pageId, userId, access, document, message }) {
      // 1. The request-time bytes: no await before this block ends.
      const current = access.current();
      const epoch = docEpochRevisions.documentEpoch(document);
      const bytes = Y.encodeStateAsUpdate(document);
      if (!current.open || current.readonly || current.lastDecided.read !== 'allow' || current.lastDecided.edit !== 'allow') throw fail('READONLY');
      if (epoch === undefined || epoch !== current.epoch || current.document !== document) throw fail('CONFLICT');

      const { revisionId } = await saveSnapshot({ pageId, userId, document, bytes, epoch, message, publishDraft: true });
      return { revisionId };
    },
    saveSnapshot,
  };
}
