import type { CollabLiveActor, CollabLiveEdit } from '@crowi/api-contract';
import Debug from 'debug';
import * as Y from 'yjs';
import type { DocEpochStore } from './doc-epoch';
import { type AvoidLines, dropsAbsorbedInput, type LiveTextOp, mergeWithOurs, type PreparedTheirs, prepareTheirs } from './live-merge';
import {
  type CollabAuthorizationPort,
  type CollabCommittedSnapshot,
  type CollabEditVia,
  type CollabPageSnapshot,
  type CollabPersistencePort,
  type CollabSaveErrorCode,
  isSnapshotConflict,
} from './models';
import { describeLiveChange } from './live-change-runs';
import { DELETED_STATUS } from './page-status';
import { CHECKPOINT_ORIGIN, CollabSaveError, type SaveFlow } from './save-flow';
import { judgeStoredCheckpoint } from './stored-checkpoint';
import { CONTENT_FIELD, normalizeBodyNewlines } from './yjs-doc';

const debug = Debug('crowi:collab:live-write');

/**
 * A full-body write from outside the editor (REST, MCP, CLI) into a document people are editing: only the writer's
 * change is applied to the live `Y.Text`, and the whole document is then saved once, so nobody's unsaved typing is
 * discarded and nobody has to reload.
 *
 * The change is merged against the body of the canonical Revision, so the live text has to hold that body's edits first.
 * Another replica may have saved some that the relay did not bring here; the page's checkpoint has them (a save puts its
 * bytes there before it moves the pointer) and is folded into the document right before the merge. Within one
 * generation that is always safe, and on a single replica it adds nothing. The save is the editor's own
 * (`SaveFlow.saveSnapshot`): it starts again when another save got in first.
 *
 * Only a document live in this process is written to; one is never loaded for a write. The server-side direct
 * connection API of the engine is not usable for this, because the engine only materialises documents for an
 * authenticated connection.
 */

/** The slice of a Hocuspocus `Document` a live write touches. `broadcastStateless` is absent on a bare `Y.Doc`. */
export type LiveDocument = Y.Doc & { isLoading?: boolean; isDestroyed?: boolean; broadcastStateless?: (payload: string) => void };

export type LiveWriteInput = Readonly<{
  pageId: string;
  userId: string;
  body: string;
  /** The revision the writer read; `null` when it named none. */
  expectedRevisionId: string | null;
  editVia?: CollabEditVia;
  /** Who wrote, for the notice shown in the editor; without it no notice is sent. */
  actor?: CollabLiveActor;
}>;

/** Why a write left the document alone and belongs on the ordinary write path. */
export type LiveWriteNotLiveReason =
  | 'no-document'
  | 'page-not-eligible'
  | 'snapshot-moved'
  | 'epoch-mismatch'
  | 'empty-body'
  | 'not-authorized'
  | 'too-complex';

export type LiveWriteResult =
  | Readonly<{ kind: 'saved'; revisionId: string; committed: CollabCommittedSnapshot }>
  | Readonly<{ kind: 'not-live'; reason: LiveWriteNotLiveReason }>
  | Readonly<{ kind: 'stale' }>
  /**
   * The change overlaps unsaved typing and is not in the document, which at most took in what another replica had
   * stored. `avoid` names the lines of the saved revision
   * `revisionId` that hold unsaved edits, when the overlap was found against that revision's body.
   */
  | Readonly<{ kind: 'conflict'; avoid?: LiveWriteAvoid }>
  /** Applied to the document, but the save lost to another write or the writer may no longer save. */
  | Readonly<{ kind: 'save-conflict'; code: CollabSaveErrorCode }>
  /** Applied to the document, but no Revision was made; sending the same write again saves it without applying twice. */
  | Readonly<{ kind: 'applied-unsaved'; code: CollabSaveErrorCode }>;

export type LiveWriteAvoid = Readonly<{ revisionId: string }> & AvoidLines;

export interface LiveWriter {
  writeLive(input: LiveWriteInput): Promise<LiveWriteResult>;
}

export interface CreateLiveWriterOptions {
  getDocument(pageId: string): LiveDocument | undefined;
  persistence: Pick<CollabPersistencePort, 'readPage' | 'readCanonicalRevision'>;
  authorization: Pick<CollabAuthorizationPort, 'probe'>;
  saveFlow: Pick<SaveFlow, 'saveSnapshot'>;
  docEpochRevisions: Pick<DocEpochStore, 'documentEpoch'>;
}

type ApplyLiveMergeResult =
  | Readonly<{ kind: 'applied'; document: LiveDocument; bytes: Uint8Array; epoch: number }>
  | Readonly<{ kind: 'conflict'; avoidLines?: AvoidLines }>
  | Readonly<{ kind: 'too-complex'; oursEqualsBase: boolean }>;

/**
 * Read the live text, merge, apply and take the bytes to save. Synchronous on purpose: an update arriving between
 * the read and the apply would be missing from the merge and would shift every position.
 */
export function applyLiveMerge(
  input: Readonly<{
    document: LiveDocument;
    prepared: PreparedTheirs;
    epoch: number;
    actor: Readonly<{ userId: string; pageId: string }>;
    /** Who wrote, shown to the editors once the change is in. */
    notice?: CollabLiveActor;
  }>,
): ApplyLiveMergeResult {
  const { document, prepared, epoch, actor, notice } = input;
  const text = document.getText(CONTENT_FIELD);
  const ours = text.toString();
  const merge = mergeWithOurs(prepared, ours);
  if (merge.kind === 'conflict') return merge;
  if (merge.kind === 'too-complex') return { kind: 'too-complex', oursEqualsBase: ours === prepared.base };

  if (merge.ops.length > 0) {
    // The `local` origin journals and broadcasts the update without recording a contributor.
    document.transact(
      () => {
        for (let i = merge.ops.length - 1; i >= 0; i -= 1) {
          const op = merge.ops[i];
          if (op.deleteLength > 0) text.delete(op.index, op.deleteLength);
          if (op.insert !== '') text.insert(op.index, op.insert);
        }
      },
      { source: 'local', context: actor },
    );
  }
  const bytes = Y.encodeStateAsUpdate(document);
  if (notice && merge.ops.length > 0) announceLiveEdit(document, text, merge.ops, notice);
  return { kind: 'applied', document, bytes, epoch };
}

/**
 * Tell the document's connections who changed what. Runs right after the transaction, before anything else can move
 * the text, so the positions describe exactly this change. A failure here never touches the write or its save.
 */
function announceLiveEdit(document: LiveDocument, text: Y.Text, ops: readonly LiveTextOp[], actor: CollabLiveActor): void {
  try {
    if (typeof document.broadcastStateless !== 'function') return;
    const { spans, last, total } = describeLiveChange(text, ops);
    const message: CollabLiveEdit = { kind: 'crowi:live-edit', actor, spans: [...spans], last, total };
    document.broadcastStateless(JSON.stringify(message));
  } catch (err) {
    debug('live edit notice failed: %s', err instanceof Error ? err.message : String(err));
  }
}

/** Save failures that sending the same write again does not fix: the writer has to read the page first. */
const SAVE_CONFLICT_CODES: ReadonlySet<CollabSaveErrorCode> = new Set(['CONFLICT', 'PAGE_NOT_FOUND', 'READONLY', 'USER_NOT_FOUND']);

type Rejected = Extract<LiveWriteResult, { kind: 'not-live' | 'stale' | 'conflict' }>;
type Merged =
  | Extract<ApplyLiveMergeResult, { kind: 'applied' }>
  /** The merge against `liveWriteBase` overlapped or was too complex: try once more against the revision body. */
  | Readonly<{ kind: 'retry-on-body' }>
  | Rejected;

const notLive = (reason: LiveWriteNotLiveReason): Rejected => ({ kind: 'not-live', reason });
const conflict: Rejected = { kind: 'conflict' };

export function createLiveWriter(opts: CreateLiveWriterOptions): LiveWriter {
  const { persistence, authorization, saveFlow, docEpochRevisions } = opts;

  const liveDocument = (pageId: string): LiveDocument | null => {
    const document = opts.getDocument(pageId);
    return document && !document.isLoading && !document.isDestroyed ? document : null;
  };

  async function readBase(page: CollabPageSnapshot) {
    try {
      const revision = await persistence.readCanonicalRevision(page);
      return revision ? { kind: 'ok' as const, revision } : notLive('page-not-eligible');
    } catch (err) {
      // Matched on the code: the host's adapter throws its own class.
      if (isSnapshotConflict(err)) return notLive('snapshot-moved');
      throw err;
    }
  }

  async function merge(input: LiveWriteInput, theirs: string, onBody: boolean): Promise<Merged> {
    const { pageId, userId } = input;
    const page = await persistence.readPage(pageId);
    if (!page || page.contentType === 'artifact' || page.held || page.status === DELETED_STATUS || page.canonicalRevisionId === null) {
      return notLive('page-not-eligible');
    }
    if (input.expectedRevisionId !== null && input.expectedRevisionId !== page.canonicalRevisionId) return { kind: 'stale' };
    const read = await readBase(page);
    if (read.kind !== 'ok') return read;
    const { revision } = read;

    // Only the author of a live write is merged against what it sent: everyone else read the saved body.
    const sent = revision.savedBy === userId && revision.editVia === input.editVia ? revision.liveWriteBase : undefined;
    const onSent = sent !== undefined && !onBody;
    const body = normalizeBodyNewlines(revision.body);
    const base = onSent ? normalizeBodyNewlines(sent) : body;
    const prepared = await prepareTheirs({ base, theirs });
    if (sent !== undefined && onBody && dropsAbsorbedInput({ liveWriteBase: normalizeBodyNewlines(sent), body, theirs })) return conflict;
    const stored = await judgeStoredCheckpoint(page.yjsState, async () => revision.body);

    const probe = await authorization.probe(pageId, userId);
    if (probe.kind !== 'versioned' || probe.decisions.edit !== 'allow') return notLive('not-authorized');

    // From here to the end of `applyLiveMerge` nothing is awaited.
    const document = liveDocument(pageId);
    if (!document) return notLive('no-document');
    if (docEpochRevisions.documentEpoch(document) !== page.epoch) return notLive('epoch-mismatch');
    if (stored.kind === 'usable' && page.yjsState) Y.applyUpdate(document, page.yjsState, CHECKPOINT_ORIGIN);

    // A merge too complex to do may still go the ordinary way, but only when that way discards no unsaved typing. Against
    // `liveWriteBase` it is retried on the saved body, where `dropsAbsorbedInput` refuses to lose others' input.
    const tooComplex = (oursEqualsBase: boolean): Merged => {
      if (onSent) return { kind: 'retry-on-body' };
      return oursEqualsBase ? notLive('too-complex') : conflict;
    };
    if (prepared.kind === 'too-complex') return tooComplex(document.getText(CONTENT_FIELD).toString() === base);
    const applied = applyLiveMerge({ document, prepared, epoch: page.epoch, actor: { userId, pageId }, notice: input.actor });
    if (applied.kind === 'too-complex') return tooComplex(applied.oursEqualsBase);
    if (applied.kind === 'conflict') {
      // Lines counted in what the writer sent before would not match any revision it can read.
      if (onSent) return { kind: 'retry-on-body' };
      const { avoidLines } = applied;
      return avoidLines ? { kind: 'conflict', avoid: { revisionId: page.canonicalRevisionId, ...avoidLines } } : conflict;
    }
    return applied;
  }

  async function write(input: LiveWriteInput): Promise<LiveWriteResult> {
    const theirs = normalizeBodyNewlines(input.body);
    if (theirs === '') return notLive('empty-body');
    if (!liveDocument(input.pageId)) return notLive('no-document');

    let merged = await merge(input, theirs, false);
    if (merged.kind === 'retry-on-body') merged = await merge(input, theirs, true);
    if (merged.kind === 'retry-on-body') return conflict;
    if (merged.kind !== 'applied') return merged;

    try {
      const saved = await saveFlow.saveSnapshot({
        pageId: input.pageId,
        userId: input.userId,
        document: merged.document,
        bytes: merged.bytes,
        epoch: merged.epoch,
        editVia: input.editVia,
        publishDraft: false,
        sentBody: theirs,
      });
      return { kind: 'saved', revisionId: saved.revisionId, committed: saved.committed };
    } catch (err) {
      // The document keeps the change either way: a Yjs transaction cannot be rolled back.
      const code = err instanceof CollabSaveError ? err.code : 'DB_ERROR';
      return { kind: SAVE_CONFLICT_CODES.has(code) ? 'save-conflict' : 'applied-unsaved', code };
    }
  }

  return {
    async writeLive(input) {
      const result = await write(input);
      const detail = result.kind === 'not-live' ? result.reason : 'code' in result ? result.code : '';
      debug('live write for page %s: %s %s', input.pageId, result.kind, detail);
      return result;
    },
  };
}
