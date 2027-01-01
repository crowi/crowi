import type { SerializedAccessVectorV1, WsCredentialRef } from '@crowi/api-contract';
import type { Types } from 'mongoose';

/**
 * The typed ports the host api process hands `@crowi/collab`. The collab library never holds a Page or Revision
 * model: every read and write of those collections goes through the persistence port, and every authorization
 * question through the authorization port. Both are implemented on the api side, which owns the protected write
 * protocol, Revision staging and reachability; this package keeps the Yjs load / fold / render orchestration.
 *
 * Every DTO crossing the port is a detached copy, and every handle the port returns is opaque: the api keeps the
 * state behind it in a private WeakMap and refuses a handle it did not mint, one minted for another Page, or one
 * of another attempt.
 */

/**
 * Renderer surface kept for hosts that pass a renderer through. Structurally compatible with `@crowi/api`'s
 * `Renderer` interface.
 */
export interface CollabRenderer {
  runRender(body: string, options?: { mode?: string; pageId?: string }): Promise<{ metadata: unknown; renderedAst: unknown }>;
  warmup?: () => Promise<void>;
}

// ---------------------------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------------------------

/** The four outcomes of an authorization decision, structurally the api's own. */
export type CollabDecision = 'allow' | 'deny-hidden' | 'deny-forbidden' | 'pending';

/** The readonly facts of the primary Page row a probe's decisions rest on. */
export type CollabProbeFacts = Readonly<{
  epoch: number;
  status: string | null;
  creatorId: string | null;
  contentType: 'markdown' | 'artifact';
}>;

export type CollabProbeResult =
  | Readonly<{ kind: 'versioned'; decisions: Readonly<{ read: CollabDecision; edit: CollabDecision }>; av: SerializedAccessVectorV1; facts: CollabProbeFacts }>
  | Readonly<{ kind: 'denied' }>;

/** What an admission needs to know about the primary Page: one light read, no policy evaluation. */
export type CollabAdmissionFacts = Readonly<{ epoch: number; status: string | null; contentType: 'markdown' | 'artifact' }>;

export type CollabCredentialState = 'live' | 'revoked';

/**
 * The authorization questions collab asks. `probe` answers a full read / edit decision with the vector and facts it
 * rests on; a hidden or unversioned denial is `denied`, and a database failure or an unstable authorization state
 * throws. `readCollabAdmissionFacts` is the light primary read of one Page an editable delta is admitted on; `null`
 * means the Page is gone. `checkCredential` says whether the credential a connection was opened with is still valid for
 * `scope`; a failed read throws, it is never `revoked`.
 */
export interface CollabAuthorizationPort {
  probe(pageId: string, userId: string): Promise<CollabProbeResult>;
  readCollabAdmissionFacts(pageId: string): Promise<CollabAdmissionFacts | null>;
  checkCredential(userId: string, cred: WsCredentialRef, scope: 'pages:read' | 'pages:write'): Promise<CollabCredentialState>;
}

// ---------------------------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------------------------

declare const collabHandleBrand: unique symbol;
type Opaque<Name extends string> = { readonly [collabHandleBrand]: Name };

/**
 * One primary read of a Page, as collab may see it: normalized pointers, path, status and epoch, and copies of the
 * stored checkpoint. It is also a handle: `readCanonicalRevision` accepts only a snapshot the port produced, and reads
 * the body its own pointers name.
 */
export type CollabPageSnapshot = Readonly<{
  pageId: string;
  path: string;
  status: string | null;
  contentType: 'markdown' | 'artifact';
  epoch: number;
  /** `currentRevision ?? revision` of this read: the revision a document seeded from it is based on. */
  canonicalRevisionId: string | null;
  /** A redirect stub or a Page held by a history or authorization transition. */
  held: boolean;
  yjsState: Uint8Array | null;
  yjsCheckpointAt: Date | null;
}> &
  Opaque<'page-snapshot'>;

export type CollabJournalRow = Readonly<{ id: string; payload: Uint8Array; createdAt: Date; collabLifecycleVersion: number | null }>;

export type CollabJournalAppend = Readonly<{ pageId: string; payload: Uint8Array; createdAt: Date; collabLifecycleVersion: number }>;

export type CollabCheckpointAttempt = Opaque<'checkpoint-attempt'>;
export type CollabSaveAttempt = Opaque<'save-attempt'>;
export type PreparedCollabRevision = Opaque<'prepared-revision'>;

/** An accepted save's fixed response and event: the Revision it made, never a pointer read afterwards. */
export type CollabCommittedSnapshot = Readonly<{ pageId: string; revisionId: string; userId: string }> & Opaque<'committed-snapshot'>;

export type CollabCheckpointBegin =
  | Readonly<{ kind: 'ok'; attempt: CollabCheckpointAttempt; state: Uint8Array | null; page: CollabPageSnapshot }>
  /** The Page is gone, deleted, an artifact or a redirect, or its epoch is not the document's: the job ends. */
  | Readonly<{ kind: 'gone' }>
  /** A history or authorization transition holds the Page: retry later. */
  | Readonly<{ kind: 'held' }>
  /** A save-linked begin whose fixed base, path or epoch moved. */
  | Readonly<{ kind: 'base-moved' }>;

export type CollabCheckpointCommit = Readonly<{ kind: 'accepted' }> | Readonly<{ kind: 'skipped'; reason: 'cas-miss' }>;

/**
 * What one save writes: the body and bytes to save, the document's epoch, and in `docBase` the canonical Revision of the
 * page read whose checkpoint was merged into them. The save is accepted only while that Revision is still canonical.
 */
export type CollabSaveSnapshot = Readonly<{ body: string; bytes: Uint8Array; docBase: string | null; epoch: number }>;

/** Which kind of credential a save came through, kept on its Revision. */
export type CollabEditVia = 'web' | 'oauth' | 'pat';

export type CollabSaveErrorCode = 'RENDERER_FAILED' | 'DB_ERROR' | 'PAGE_NOT_FOUND' | 'USER_NOT_FOUND' | 'READONLY' | 'CONFLICT';

/** `draft` says whether the Page the save began from is a draft: an accepted save then runs the draft publisher. */
export type CollabSaveBegin = Readonly<{ kind: 'ok'; attempt: CollabSaveAttempt; draft: boolean }> | Readonly<{ kind: 'error'; code: CollabSaveErrorCode }>;

export type CollabPrepareResult = Readonly<{ kind: 'ok'; prepared: PreparedCollabRevision }> | Readonly<{ kind: 'error'; code: CollabSaveErrorCode }>;

/**
 * The pointer write's outcome, in the vocabulary of the staging boundaries. `not-applied` names why nothing was
 * written; only a `base-moved` or a `lost` write may be tried again or coalesced.
 */
export type CollabCommitOutcome =
  | Readonly<{ kind: 'accepted'; committed: CollabCommittedSnapshot }>
  | Readonly<{ kind: 'not-applied'; reason: 'denied' | 'vector-changed' | 'base-moved' | 'checkpoint-required' }>
  | Readonly<{ kind: 'lost' }>
  | Readonly<{ kind: 'recovery-required' }>;

export interface CollabPersistencePort {
  readPage(pageId: string): Promise<CollabPageSnapshot | null>;
  /**
   * The body of the snapshot's own canonical revision, read under the snapshot's reachability. Throws
   * `CollabSnapshotConflictError` when the primary no longer shows the snapshot's path, pointers or epoch; `null`
   * when the revision is missing, foreign or unreachable.
   */
  readCanonicalRevision(
    page: CollabPageSnapshot,
  ): Promise<Readonly<{ body: string; createdAt: Date; liveWriteBase?: string; savedBy?: string; editVia?: CollabEditVia }> | null>;
  readJournal(pageId: string): Promise<readonly CollabJournalRow[]>;
  countJournal(pageId: string): Promise<number>;
  appendJournal(row: CollabJournalAppend): Promise<void>;
  pruneJournal(pageId: string, rowIds: readonly string[]): Promise<void>;
  beginCheckpoint(pageId: string, documentEpoch: number): Promise<CollabCheckpointBegin>;
  beginSaveCheckpoint(attempt: CollabSaveAttempt): Promise<CollabCheckpointBegin>;
  /** The checkpoint compare-and-set. Throws when the outcome could not be judged: nothing may be cleaned up then. */
  commitCheckpoint(attempt: CollabCheckpointAttempt, bytes: Uint8Array): Promise<CollabCheckpointCommit>;
  beginSave(input: Readonly<{ pageId: string; userId: string; snapshot: CollabSaveSnapshot }>): Promise<CollabSaveBegin>;
  /**
   * `liveWriteBase` is the body a live write's author sent, kept on the Revision when the saved body also holds input of
   * others: that author's next write is merged against it.
   */
  prepareRevision(
    attempt: CollabSaveAttempt,
    input: Readonly<{ message?: string; contributors: readonly string[]; editVia?: CollabEditVia; liveWriteBase?: string }>,
  ): Promise<CollabPrepareResult>;
  commitPointer(attempt: CollabSaveAttempt, candidate: PreparedCollabRevision): Promise<CollabCommitOutcome>;
  /** The save at `observedDocBase`, when it is still canonical and has this attempt's very body, or null. A loser candidate is never published. */
  tryCoalesce(attempt: CollabSaveAttempt, observedDocBase: string | null): Promise<CollabCommittedSnapshot | null>;
  committedSnapshot(attempt: CollabSaveAttempt, candidate: PreparedCollabRevision): CollabCommittedSnapshot;
}

/** `readCanonicalRevision` found the primary moved off the snapshot: re-read the Page and start again. */
export class CollabSnapshotConflictError extends Error {
  readonly code = 'collab-snapshot-conflict';

  constructor() {
    super('collab page snapshot conflict');
    this.name = 'CollabSnapshotConflictError';
  }
}

/** The port is another package's, so its error is known by the code. */
export const isSnapshotConflict = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'collab-snapshot-conflict';

/**
 * RFC-0021 §D-7 — the api-side content-sequence allocator, injected as a verbatim function: `@crowi/collab` never
 * depends on `@crowi/api`. Its result is never inspected and never fails a save.
 */
export type CollabContentSequenceAllocator = (pageId: Types.ObjectId, revisionId: Types.ObjectId) => Promise<unknown>;

/**
 * RFC-0021 §6.3/DC-6 — the api-side draft-publish command. Required: a save never flips a draft's status itself.
 * Its result is never inspected; a publish failure never fails a save and is retried by the next one.
 */
export type CollabDraftPublisher = (pageId: Types.ObjectId, actorId: Types.ObjectId | null) => Promise<unknown>;
