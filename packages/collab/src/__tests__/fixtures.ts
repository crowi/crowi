import { createHash } from 'node:crypto';
import type { SerializedAccessVectorV1, WsCredentialRef } from '@crowi/api-contract';
import mongoose, { type Model, Types } from 'mongoose';
import * as Y from 'yjs';
import { type CollabAuthorizationRechecker, type CollabConnectionAccess, createCollabAuthorizationRechecker } from '../authorization';
import { createCompactor } from '../compaction';
import { createContributorsTracker } from '../contributors';
import { createDocBaseRevisionStore } from '../doc-base-revision';
import { createDocEpochStore, type DocEpochStore } from '../doc-epoch';
import { createOnLoadDocument } from '../hooks/on-load-document';
import { createInvalidatedPagesStore } from '../invalidation';
import { createSaveFlow } from '../save-flow';
import type {
  CollabAdmissionFacts,
  CollabAuthorizationPort,
  CollabCheckpointAttempt,
  CollabCheckpointBegin,
  CollabCommitOutcome,
  CollabCommittedSnapshot,
  CollabDecision,
  CollabEditVia,
  CollabJournalRow,
  CollabPageSnapshot,
  CollabPersistencePort,
  CollabProbeResult,
  CollabSaveAttempt,
  CollabSaveErrorCode,
  CollabSaveSnapshot,
  PreparedCollabRevision,
} from '../models';
import { CollabSnapshotConflictError } from '../models';
import { CONTENT_FIELD } from '../yjs-doc';
import { payloadToUint8Array } from '../yjs-payload';
import type { TestModels } from './setup';

/**
 * Test fixtures for the collab suites: seeding helpers, plus a Mongo-backed implementation of the persistence and
 * authorization ports with the same contract the api adapter honours (a snapshot-pinned checkpoint compare-and-set
 * on the exact stored bytes, a base-pinned pointer compare-and-set, opaque handles). It deliberately implements no
 * Revision staging: staging and reachability belong to the api adapter and are tested there.
 */

// biome-ignore lint/suspicious/noExplicitAny: test models come from the api dist untyped
type AnyModel = Model<any>;

export function encodeYjsDelta(text: string): Buffer {
  const doc = new Y.Doc();
  doc.getText(CONTENT_FIELD).insert(0, text);
  return Buffer.from(Y.encodeStateAsUpdate(doc));
}

export interface CollabFixtures {
  seedPage(overrides?: Record<string, unknown>): Promise<{ pageId: string }>;
  seedRevision(pageId: string, body: string): Promise<string>;
  seedUser(overrides?: Record<string, unknown>): Promise<{ _id: Types.ObjectId }>;
  countPending(pageId: string): Promise<number>;
}

export function makeFixtures(models: TestModels): CollabFixtures {
  const Page = models.Page as AnyModel;
  const Revision = models.Revision as AnyModel;
  const PageYjsUpdate = models.PageYjsUpdate as AnyModel;
  const User = models.User as AnyModel;
  return {
    async seedPage(overrides = {}) {
      const userId = new mongoose.Types.ObjectId();
      const page = await Page.collection.insertOne({
        path: `/__collab-fix-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        creator: userId,
        grant: 1,
        status: 'published',
        collabLifecycleVersion: 0,
        ...overrides,
      });
      return { pageId: page.insertedId.toString() };
    },
    async seedRevision(pageId, body) {
      const page = await Page.collection.findOne({ _id: new Types.ObjectId(pageId) });
      if (!page) throw new Error(`seedRevision: page ${pageId} not found`);
      const revision = await Revision.collection.insertOne({
        path: page.path,
        page: page._id,
        body,
        author: page.creator,
        format: 'markdown',
        createdAt: new Date(),
      });
      await Page.collection.updateOne({ _id: page._id }, { $set: { revision: revision.insertedId } });
      return revision.insertedId.toString();
    },
    async seedUser(overrides = {}) {
      const user = await User.collection.insertOne({
        email: `user-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@example.com`,
        username: `u${Date.now()}${Math.random().toString(36).slice(2, 6)}`,
        name: 'Test User',
        status: 2,
        ...overrides,
      });
      return { _id: user.insertedId };
    },
    async countPending(pageId) {
      return PageYjsUpdate.countDocuments({ pageId }).exec();
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The authorization port
// ---------------------------------------------------------------------------------------------

export interface TestAuthorizationControls {
  /** Per page/user decision override; default allow/allow. */
  decide: (pageId: string, userId: string) => { read: CollabDecision; edit: CollabDecision } | 'denied' | 'throw';
  /** What a credential check answers; default live. */
  credential: (userId: string, cred: WsCredentialRef, scope: 'pages:read' | 'pages:write') => 'live' | 'revoked' | 'throw';
  /** Bumped to change the vector a probe returns (a vector-only change). */
  vectorVersion: number;
  /** A probe delay (ms), to hold a re-check in flight. */
  probeDelayMs: number;
  /** Fail the next admission reads. */
  admissionFailures: number;
  probeCalls: number;
  admissionCalls: number;
}

export const testCredential: WsCredentialRef = { kind: 'web', authVersion: 0 };

const hex = (value: string): string => (Types.ObjectId.isValid(value) ? new Types.ObjectId(value).toHexString() : value);

export function testVector(pageId: string, userId: string, version = 0): SerializedAccessVectorV1 {
  return {
    version: 1,
    authorityMode: 'legacy',
    pageId: hex(pageId),
    pageAccessGeneration: 0,
    effectivePolicyId: null,
    actorId: hex(userId),
    authorityVersion: 0,
    legacyPageAuthorizationDigest: createHash('sha256').update(`v${version}`).digest('hex'),
  };
}

export function createTestAuthorization(models: TestModels): { port: CollabAuthorizationPort; controls: TestAuthorizationControls } {
  const Page = models.Page as AnyModel;
  const controls: TestAuthorizationControls = {
    decide: () => ({ read: 'allow', edit: 'allow' }),
    credential: () => 'live',
    vectorVersion: 0,
    probeDelayMs: 0,
    admissionFailures: 0,
    probeCalls: 0,
    admissionCalls: 0,
  };
  const readFacts = async (pageId: string) => {
    const row = await Page.collection.findOne({ _id: new Types.ObjectId(pageId) });
    if (!row) return null;
    return {
      epoch: typeof row.collabLifecycleVersion === 'number' ? row.collabLifecycleVersion : 0,
      status: (row.status ?? null) as string | null,
      creatorId: row.creator ? String(row.creator) : null,
      contentType: (row.contentType === 'artifact' ? 'artifact' : 'markdown') as 'markdown' | 'artifact',
    };
  };
  const port: CollabAuthorizationPort = {
    async probe(pageId, userId): Promise<CollabProbeResult> {
      controls.probeCalls += 1;
      if (controls.probeDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, controls.probeDelayMs));
      const decided = controls.decide(pageId, userId);
      if (decided === 'throw') throw new Error('probe failed');
      if (decided === 'denied') return { kind: 'denied' };
      const facts = await readFacts(pageId);
      if (!facts) return { kind: 'denied' };
      return { kind: 'versioned', decisions: decided, av: testVector(pageId, userId, controls.vectorVersion), facts };
    },
    async readCollabAdmissionFacts(pageId): Promise<CollabAdmissionFacts | null> {
      controls.admissionCalls += 1;
      if (controls.admissionFailures > 0) {
        controls.admissionFailures -= 1;
        throw new Error('admission read failed');
      }
      const facts = await readFacts(pageId);
      return facts ? { epoch: facts.epoch, status: facts.status, contentType: facts.contentType } : null;
    },
    async checkCredential(userId, cred, scope) {
      const state = controls.credential(userId, cred, scope);
      if (state === 'throw') throw new Error('credential read failed');
      return state;
    },
  };
  return { port, controls };
}

/** A registry entry for a document the test drives without Hocuspocus: authenticated, admitted editable and bound. */
export function bindTestAccess(
  rechecker: CollabAuthorizationRechecker,
  input: { pageId: string; userId: string; epoch: number; document: Y.Doc; readonly?: boolean; decisions?: { read: CollabDecision; edit: CollabDecision } },
): CollabConnectionAccess {
  const access = rechecker.createAccess(
    {
      userId: input.userId,
      pageId: input.pageId,
      readonly: input.readonly ?? false,
      epoch: input.epoch,
      av: testVector(input.pageId, input.userId),
      credential: testCredential,
    },
    input.decisions ?? { read: 'allow', edit: 'allow' },
    null,
  );
  rechecker.bindConnection({ document: input.document }, { connectionId: access.connectionId, userId: input.userId, pageId: input.pageId, epoch: input.epoch });
  return access;
}

export function createTestRechecker(authorization: CollabAuthorizationPort, docEpochs: DocEpochStore = createDocEpochStore()): CollabAuthorizationRechecker {
  return createCollabAuthorizationRechecker({ authorization, docEpochs, tickMs: 0, deadlineMs: 200 });
}

// ---------------------------------------------------------------------------------------------
// The persistence port
// ---------------------------------------------------------------------------------------------

export interface TestPersistenceControls {
  /** Throw on the next N checkpoint commits (an outcome nobody could judge). */
  checkpointCommitFailures: number;
  /** Run before each checkpoint commit (to inject a concurrent winner). */
  beforeCheckpointCommit: (() => Promise<void>) | null;
  /** Run before each pointer commit. */
  beforePointerCommit: (() => Promise<void>) | null;
  /** Throw on the next N journal appends. */
  appendFailures: number;
  /** The edit decision `beginSave` takes afresh. */
  saveDecision: (pageId: string, userId: string) => CollabDecision;
  checkpointCommits: number;
  pointerCommits: number;
}

interface SnapshotState {
  pageId: Types.ObjectId;
  path: string;
  revision: Types.ObjectId | null;
  currentRevision: Types.ObjectId | null;
  epoch: number;
  yjsState: Buffer | null;
  yjsCheckpointAt: Date | null;
}

interface CheckpointState {
  base: SnapshotState;
  save: SaveState | null;
}

interface SaveState {
  pageId: Types.ObjectId;
  userId: Types.ObjectId;
  base: SnapshotState;
  snapshot: CollabSaveSnapshot;
  checkpointed: boolean;
  candidate: Types.ObjectId | null;
  committed: CollabCommittedSnapshot | null;
}

const canonicalOf = (state: Pick<SnapshotState, 'revision' | 'currentRevision'>): Types.ObjectId | null => state.currentRevision ?? state.revision;

export function createTestPersistence(models: TestModels): { port: CollabPersistencePort; controls: TestPersistenceControls } {
  const Page = models.Page as AnyModel;
  const Revision = models.Revision as AnyModel;
  const PageYjsUpdate = models.PageYjsUpdate as AnyModel;
  const User = models.User as AnyModel;
  const controls: TestPersistenceControls = {
    checkpointCommitFailures: 0,
    beforeCheckpointCommit: null,
    beforePointerCommit: null,
    appendFailures: 0,
    saveDecision: () => 'allow',
    checkpointCommits: 0,
    pointerCommits: 0,
  };
  const snapshots = new WeakMap<object, SnapshotState>();
  const checkpoints = new WeakMap<object, CheckpointState>();
  const saves = new WeakMap<object, SaveState>();
  const prepared = new WeakMap<object, { save: SaveState; revision: { _id: Types.ObjectId; body: string } & Record<string, unknown> }>();
  const committedHandles = new WeakMap<object, true>();

  const readRow = async (pageId: string | Types.ObjectId) => Page.collection.findOne({ _id: new Types.ObjectId(String(pageId)) });

  function stateOf(row: Record<string, unknown>): SnapshotState {
    const yjs = row.yjsState ? Buffer.from(payloadToUint8Array(row.yjsState)) : null;
    return {
      pageId: row._id as Types.ObjectId,
      path: row.path as string,
      revision: (row.revision as Types.ObjectId | undefined) ?? null,
      currentRevision: (row.currentRevision as Types.ObjectId | undefined) ?? null,
      epoch: typeof row.collabLifecycleVersion === 'number' ? row.collabLifecycleVersion : 0,
      yjsState: yjs,
      yjsCheckpointAt: (row.yjsCheckpointAt as Date | undefined) ?? null,
    };
  }

  function snapshotOf(row: Record<string, unknown>): CollabPageSnapshot {
    const state = stateOf(row);
    const canonical = canonicalOf(state);
    const snapshot = Object.freeze({
      pageId: state.pageId.toHexString(),
      path: state.path,
      status: (row.status ?? null) as string | null,
      contentType: row.contentType === 'artifact' ? 'artifact' : 'markdown',
      epoch: state.epoch,
      canonicalRevisionId: canonical ? canonical.toHexString() : null,
      held: row.redirectTo != null || row.historyTransition != null || row.accessPolicyTransition != null,
      yjsState: state.yjsState ? new Uint8Array(state.yjsState) : null,
      yjsCheckpointAt: state.yjsCheckpointAt ? new Date(state.yjsCheckpointAt.getTime()) : null,
    }) as unknown as CollabPageSnapshot;
    snapshots.set(snapshot, state);
    return snapshot;
  }

  const sameBase = (row: Record<string, unknown>, base: SnapshotState): boolean => {
    const now = stateOf(row);
    return (
      now.path === base.path &&
      String(now.revision) === String(base.revision) &&
      String(now.currentRevision) === String(base.currentRevision) &&
      now.epoch === base.epoch
    );
  };

  async function beginFrom(base: SnapshotState | null, pageId: string, epoch: number, save: SaveState | null): Promise<CollabCheckpointBegin> {
    const row = await readRow(pageId);
    if (!row || row.status === 'deleted' || row.contentType === 'artifact' || row.redirectTo != null) return { kind: 'gone' };
    const state = stateOf(row);
    if (state.epoch !== epoch) return save ? { kind: 'base-moved' } : { kind: 'gone' };
    if (base && !sameBase(row, base)) return { kind: 'base-moved' };
    if (row.historyTransition != null || row.accessPolicyTransition != null) return { kind: 'held' };
    const attempt = Object.freeze({}) as CollabCheckpointAttempt;
    checkpoints.set(attempt, { base: state, save });
    return { kind: 'ok', attempt, state: state.yjsState ? new Uint8Array(state.yjsState) : null, page: snapshotOf(row) };
  }

  const port: CollabPersistencePort = {
    async readPage(pageId) {
      const row = await readRow(pageId);
      return row ? snapshotOf(row) : null;
    },
    async readCanonicalRevision(page) {
      const state = snapshots.get(page);
      if (!state) throw new Error('foreign snapshot');
      const row = await readRow(state.pageId);
      if (!row || !sameBase(row, state)) throw new CollabSnapshotConflictError();
      const canonical = canonicalOf(state);
      if (!canonical) return null;
      const revision = await Revision.collection.findOne({ _id: canonical });
      if (!revision || typeof revision.body !== 'string') return null;
      return {
        body: revision.body,
        createdAt: (revision.createdAt as Date | undefined) ?? new Date(0),
        ...(typeof revision.liveWriteBase === 'string' ? { liveWriteBase: revision.liveWriteBase } : {}),
        ...(revision.savedBy ? { savedBy: String(revision.savedBy) } : {}),
        ...(revision.editVia ? { editVia: revision.editVia as CollabEditVia } : {}),
      };
    },
    async readJournal(pageId) {
      const rows = await PageYjsUpdate.collection
        .find({ pageId: new Types.ObjectId(pageId) })
        .sort({ createdAt: 1, _id: 1 })
        .toArray();
      return rows.map(
        (row): CollabJournalRow =>
          Object.freeze({
            id: String(row._id),
            payload: new Uint8Array(payloadToUint8Array(row.payload)),
            createdAt: row.createdAt as Date,
            collabLifecycleVersion: typeof row.collabLifecycleVersion === 'number' ? row.collabLifecycleVersion : null,
          }),
      );
    },
    async countJournal(pageId) {
      return PageYjsUpdate.countDocuments({ pageId }).exec();
    },
    async appendJournal(row) {
      if (controls.appendFailures > 0) {
        controls.appendFailures -= 1;
        throw new Error('append failed');
      }
      await PageYjsUpdate.collection.insertOne({
        pageId: new Types.ObjectId(row.pageId),
        payload: Buffer.from(row.payload),
        createdAt: row.createdAt,
        collabLifecycleVersion: row.collabLifecycleVersion,
      });
    },
    async pruneJournal(pageId, rowIds) {
      await PageYjsUpdate.collection.deleteMany({ pageId: new Types.ObjectId(pageId), _id: { $in: rowIds.map((id) => new Types.ObjectId(id)) } });
    },
    beginCheckpoint(pageId, documentEpoch) {
      return beginFrom(null, pageId, documentEpoch, null);
    },
    async beginSaveCheckpoint(attempt) {
      const save = saves.get(attempt);
      if (!save) throw new Error('foreign save attempt');
      return beginFrom(save.base, save.pageId.toHexString(), save.base.epoch, save);
    },
    async commitCheckpoint(attempt, bytes) {
      const state = checkpoints.get(attempt);
      if (!state) throw new Error('foreign checkpoint attempt');
      checkpoints.delete(attempt);
      if (controls.beforeCheckpointCommit) await controls.beforeCheckpointCommit();
      if (controls.checkpointCommitFailures > 0) {
        controls.checkpointCommitFailures -= 1;
        throw new Error('checkpoint commit outcome unknown');
      }
      controls.checkpointCommits += 1;
      const base = state.base;
      const filter: Record<string, unknown> = {
        _id: base.pageId,
        path: base.path,
        revision: base.revision,
        currentRevision: base.currentRevision,
        collabLifecycleVersion: base.epoch,
        status: { $ne: 'deleted' },
        contentType: { $ne: 'artifact' },
        redirectTo: null,
        historyTransition: null,
        accessPolicyTransition: null,
        yjsState: base.yjsState ?? null,
        yjsCheckpointAt: base.yjsCheckpointAt ?? null,
      };
      const result = await Page.collection.updateOne(filter, { $set: { yjsState: Buffer.from(bytes), yjsCheckpointAt: new Date() } });
      if (result.matchedCount !== 1) return { kind: 'skipped', reason: 'cas-miss' };
      if (state.save) state.save.checkpointed = true;
      return { kind: 'accepted' };
    },
    async beginSave({ pageId, userId, snapshot }) {
      const [row, user] = await Promise.all([readRow(pageId), User.collection.findOne({ _id: new Types.ObjectId(userId) })]);
      if (!row) return { kind: 'error', code: 'PAGE_NOT_FOUND' as CollabSaveErrorCode };
      if (!user) return { kind: 'error', code: 'USER_NOT_FOUND' as CollabSaveErrorCode };
      if (controls.saveDecision(pageId, userId) !== 'allow' || row.status === 'deleted') return { kind: 'error', code: 'READONLY' as CollabSaveErrorCode };
      const base = stateOf(row);
      const canonical = canonicalOf(base);
      if (snapshot.docBase !== (canonical ? canonical.toHexString() : null) || snapshot.epoch !== base.epoch || row.contentType === 'artifact') {
        return { kind: 'error', code: 'CONFLICT' as CollabSaveErrorCode };
      }
      const attempt = Object.freeze({}) as CollabSaveAttempt;
      saves.set(attempt, { pageId: base.pageId, userId: user._id, base, snapshot, checkpointed: false, candidate: null, committed: null });
      return { kind: 'ok', attempt, draft: row.status === 'draft' };
    },
    async prepareRevision(attempt, input) {
      const save = saves.get(attempt);
      if (!save) throw new Error('foreign save attempt');
      const row = await readRow(save.pageId);
      const _id = new Types.ObjectId();
      const revision = {
        _id,
        path: save.base.path,
        page: save.pageId,
        body: save.snapshot.body,
        format: 'markdown',
        author: save.userId,
        savedBy: save.userId,
        contributors: input.contributors.map((id) => new Types.ObjectId(id)),
        parentRevisionId: canonicalOf(save.base),
        type: 'snapshot',
        contentType: 'markdown',
        createdAt: new Date(),
        ...(input.message ? { message: input.message } : {}),
        ...(input.editVia !== undefined ? { editVia: input.editVia } : {}),
        ...(input.liveWriteBase !== undefined ? { liveWriteBase: input.liveWriteBase } : {}),
      };
      void row;
      const handle = Object.freeze({}) as PreparedCollabRevision;
      prepared.set(handle, { save, revision });
      save.candidate = _id;
      return { kind: 'ok', prepared: handle };
    },
    async commitPointer(attempt, candidate): Promise<CollabCommitOutcome> {
      const save = saves.get(attempt);
      const prep = prepared.get(candidate);
      if (!save || !prep || prep.save !== save) throw new Error('foreign handle');
      if (!save.checkpointed) return { kind: 'not-applied', reason: 'checkpoint-required' };
      if (controls.saveDecision(save.pageId.toHexString(), save.userId.toHexString()) !== 'allow') return { kind: 'not-applied', reason: 'denied' };
      if (controls.beforePointerCommit) await controls.beforePointerCommit();
      controls.pointerCommits += 1;
      await Revision.collection.insertOne(prep.revision);
      const base = save.base;
      const result = await Page.collection.updateOne(
        {
          _id: base.pageId,
          path: base.path,
          revision: base.revision,
          currentRevision: base.currentRevision,
          collabLifecycleVersion: base.epoch,
          status: { $ne: 'deleted' },
          contentType: { $ne: 'artifact' },
          redirectTo: null,
          historyTransition: null,
          accessPolicyTransition: null,
        },
        {
          $set: {
            revision: prep.revision._id,
            currentRevision: prep.revision._id,
            contentType: 'markdown',
            lastUpdateUser: save.userId,
            updatedAt: new Date(),
          },
        },
      );
      if (result.matchedCount !== 1) return { kind: 'lost' };
      const committed = Object.freeze({
        pageId: base.pageId.toHexString(),
        revisionId: prep.revision._id.toHexString(),
        userId: save.userId.toHexString(),
      }) as unknown as CollabCommittedSnapshot;
      committedHandles.set(committed, true);
      save.committed = committed;
      return { kind: 'accepted', committed };
    },
    async tryCoalesce(attempt, observedDocBase) {
      const save = saves.get(attempt);
      if (!save) throw new Error('foreign save attempt');
      const row = await readRow(save.pageId);
      if (!row) return null;
      const fresh = stateOf(row);
      if (fresh.path !== save.base.path || fresh.epoch !== save.base.epoch) return null;
      const winner = canonicalOf(fresh);
      if (!winner || observedDocBase !== winner.toHexString()) return null;
      const winnerRow = await Revision.collection.findOne({ _id: winner, page: save.pageId });
      if (!winnerRow || winnerRow.body !== save.snapshot.body) return null;
      await Revision.collection.updateOne({ _id: winner }, { $addToSet: { contributors: save.userId } }).catch(() => undefined);
      const committed = Object.freeze({
        pageId: save.pageId.toHexString(),
        revisionId: winner.toHexString(),
        userId: save.userId.toHexString(),
      }) as unknown as CollabCommittedSnapshot;
      committedHandles.set(committed, true);
      return committed;
    },
    committedSnapshot(attempt, candidate) {
      const save = saves.get(attempt);
      const prep = prepared.get(candidate);
      if (!save || !prep || prep.save !== save || !save.committed) throw new Error('not accepted');
      return save.committed;
    },
  };
  return { port, controls };
}

// ---------------------------------------------------------------------------------------------
// Loading a document the way the engine does
// ---------------------------------------------------------------------------------------------

/** A Y.Doc that also records the stateless broadcasts a Hocuspocus `Document` would send. */
export function makeBroadcastDoc(): Y.Doc & { broadcasts: string[]; broadcastStateless(payload: string): void } {
  const doc = new Y.Doc() as Y.Doc & { broadcasts: string[]; broadcastStateless(payload: string): void };
  doc.broadcasts = [];
  doc.broadcastStateless = (payload: string) => {
    doc.broadcasts.push(payload);
  };
  return doc;
}

/** Everything a save-flow test needs, wired to the fixture ports. */
export function createSaveHarness(
  models: TestModels,
  options: { draftPublisher?: (pageId: Types.ObjectId, actorId: Types.ObjectId | null) => Promise<unknown> } = {},
) {
  const persistence = createTestPersistence(models);
  const authorization = createTestAuthorization(models);
  const docEpochs = createDocEpochStore();
  const docBases = createDocBaseRevisionStore();
  const rechecker = createTestRechecker(authorization.port, docEpochs);
  const compactor = createCompactor({ persistence: persistence.port });
  const tracker = createContributorsTracker();
  const events: CollabCommittedSnapshot[] = [];
  const allocations: string[] = [];
  const flow = createSaveFlow({
    persistence: persistence.port,
    compactor,
    contributorsTracker: tracker,
    pageEventPublisher: {
      async publish(_name, committed) {
        events.push(committed);
      },
    },
    docBaseRevisions: docBases,
    docEpochRevisions: docEpochs,
    contentSequenceAllocator: async (_pageId, revisionId) => {
      allocations.push(String(revisionId));
    },
    draftPublisher: options.draftPublisher ?? (async () => ({ status: 'skipped' })),
  });
  const invalidatedPages = createInvalidatedPagesStore();
  const onLoad = createOnLoadDocument({ persistence: persistence.port, docBaseRevisions: docBases, docEpochRevisions: docEpochs, invalidatedPages });
  /** Materialise a server document the way the engine does and bind an editable connection to it. */
  const open = async (pageId: string, userId: string, opts: { readonly?: boolean } = {}) => {
    const document = makeBroadcastDoc();
    await onLoad({ documentName: pageId, document, instance: { documents: new Map() } } as never);
    const epoch = docEpochs.documentEpoch(document) ?? 0;
    const access = bindTestAccess(rechecker, { pageId, userId, epoch, document, readonly: opts.readonly });
    return { document, access };
  };
  return { persistence, authorization, docEpochs, docBases, invalidatedPages, rechecker, compactor, tracker, events, allocations, flow, open };
}
