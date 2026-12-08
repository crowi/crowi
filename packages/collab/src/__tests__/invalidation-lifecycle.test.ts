import { Types } from 'mongoose';
import * as Y from 'yjs';
import { createCompactor } from '../compaction';
import { createDocBaseRevisionStore, type DocBaseRevisionStore } from '../doc-base-revision';
import { createDocEpochStore, type DocEpochStore } from '../doc-epoch';
import { createContributorsTracker } from '../contributors';
import { createOnChange } from '../hooks/on-change';
import { createOnLoadDocument } from '../hooks/on-load-document';
import { createOnStoreDocument } from '../hooks/on-store-document';
import { createInvalidatedPagesStore, createPageInvalidator, type InvalidatedPagesStore, type PageInvalidator } from '../invalidation';
import type { CollabContext } from '../types';
import { CONTENT_FIELD } from '../yjs-doc';
import { payloadToUint8Array } from '../yjs-payload';
import {
  type CollabFixtures,
  createTestAuthorization,
  createTestPersistence,
  createTestRechecker,
  encodeYjsDelta,
  makeFixtures,
  testVector,
  testCredential,
} from './fixtures';
import { registerTestModels, type SmokeMongo, startInMemoryMongo, type TestModels } from './setup';

/**
 * G1 regression tests that exercise the Hocuspocus document lifecycle shape.
 *
 * Jest cannot import `@hocuspocus/server` directly in this package because its
 * CJS bundle requires `crossws`'s ESM adapter (the rest of the suite has the
 * same limitation). Instead this harness intentionally models the exact
 * lifecycle edges that matter here while reusing the production Crowi hooks:
 *
 *   - `createDocument` returns an existing live document without calling
 *     `onLoadDocument` (Hocuspocus's existing-doc fast path);
 *   - a last close runs `onStoreDocument` before the document is unloaded;
 *   - a fresh document materialisation goes through the real
 *     `createOnLoadDocument` hook and residual-row replay;
 *   - document edits go through the real `createOnChange` hook.
 *
 * The tests therefore avoid the previous fake `createOnLoadDocument` direct
 * calls that missed these races, while staying deterministic under Jest/CJS.
 */

/**
 * Mirrors `@hocuspocus/server`'s `Connection` (returned by the real
 * `Document.getConnections()`) — the AC-34 invalidator drain fix closes
 * these directly, bypassing a by-name registry lookup that fails once the
 * document has been detached from `instance.documents`.
 */
interface HarnessConnectionHandle {
  closed: boolean;
  close(event?: { code: number; reason: string }): void;
}

class HarnessDocument extends Y.Doc {
  readonly name: string;
  readonly broadcasts: string[] = [];
  readonly liveConnections = new Set<HarnessConnectionHandle>();

  constructor(name: string) {
    super();
    this.name = name;
  }

  broadcastStateless(payload: string): void {
    this.broadcasts.push(payload);
  }

  getConnectionsCount(): number {
    return this.liveConnections.size;
  }

  /** AC-34/AC-36 — the surface `createPageInvalidator`'s drain calls directly. */
  getConnections(): HarnessConnectionHandle[] {
    return [...this.liveConnections];
  }
}

interface HarnessConnection {
  document: HarnessDocument | null;
  transact(fn: (document: HarnessDocument) => void): Promise<void>;
  disconnect(): Promise<void>;
}

// Every harness built in this file, so `afterEach` can wait out the
// checkpoints a last close starts before the next test (or the Mongo
// teardown) runs.
const harnesses = new Set<HocuspocusLifecycleHarness>();

class HocuspocusLifecycleHarness {
  readonly documents = new Map<string, HarnessDocument>();
  // A last close starts the checkpoint without awaiting it, like Hocuspocus;
  // tracked so teardown can wait for it instead of closing Mongo under it.
  private readonly pendingStores = new Set<Promise<void>>();
  readonly invalidator: PageInvalidator;
  readonly docBaseRevisions: DocBaseRevisionStore;
  readonly invalidatedPages: InvalidatedPagesStore;

  private readonly onLoadDocument: ReturnType<typeof createOnLoadDocument>;
  private readonly onChange: ReturnType<typeof createOnChange>;
  private readonly onStoreDocument: ReturnType<typeof createOnStoreDocument>;

  readonly docEpochs: DocEpochStore;
  readonly persistence: ReturnType<typeof createTestPersistence>;

  constructor(models: TestModels, opts: { schedule?: (fn: () => void, ms: number) => void } = {}) {
    harnesses.add(this);
    this.docBaseRevisions = createDocBaseRevisionStore();
    this.invalidatedPages = createInvalidatedPagesStore();
    this.docEpochs = createDocEpochStore();
    this.persistence = createTestPersistence(models);
    const persistence = this.persistence.port;
    const compactor = createCompactor({ persistence });
    this.onLoadDocument = createOnLoadDocument({
      persistence,
      docBaseRevisions: this.docBaseRevisions,
      docEpochRevisions: this.docEpochs,
      invalidatedPages: this.invalidatedPages,
    });
    this.onChange = createOnChange({ persistence, compactor, docEpochs: this.docEpochs, contributorsTracker: createContributorsTracker() });
    // The sentinel base and the tombstone are wired exactly as in `server.ts`: a forced close during a drain must
    // skip the checkpoint instead of persisting the stale live document over the external edit.
    this.onStoreDocument = createOnStoreDocument({
      persistence,
      compactor,
      docEpochs: this.docEpochs,
      docBaseRevisions: this.docBaseRevisions,
      invalidatedPages: this.invalidatedPages,
    });
    this.invalidator = createPageInvalidator({
      instance: this,
      docBaseRevisions: this.docBaseRevisions,
      invalidatedPages: this.invalidatedPages,
      graceMs: 50,
      schedule: opts.schedule,
    });
  }

  /** Waits for every checkpoint started by a close; rethrows the first failure. */
  async settle(): Promise<void> {
    while (this.pendingStores.size > 0) {
      const results = await Promise.allSettled([...this.pendingStores]);
      const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
      if (failure) throw failure.reason;
    }
  }

  async openDirectConnection(pageId: string, context: CollabContext): Promise<HarnessConnection> {
    const document = await this.createDocument(pageId, context);

    // AC-34/AC-36 — register a connection HANDLE on the document itself
    // (mirrors `Document.connections`, a `Map` keyed by connection, not by
    // registry name). The invalidator's drain closes these directly via
    // `document.getConnections()`, which stays valid even after
    // `instance.documents.delete(pageId)` has already run — unlike the old
    // `instance.closeConnections(documentName)` approach this harness used
    // to model, which re-looked-up the registry by name and would find
    // nothing post-detach (the very bug this fix + harness now covers).
    const handle: HarnessConnectionHandle = {
      closed: false,
      close: () => {
        if (handle.closed) return;
        handle.closed = true;
        document.liveConnections.delete(handle);
        if (document.liveConnections.size === 0) {
          const store = this.storeAndUnload(pageId, document, context);
          this.pendingStores.add(store);
          store.finally(() => this.pendingStores.delete(store)).catch(() => undefined);
        }
      },
    };
    document.liveConnections.add(handle);

    return {
      document,
      transact: async (fn) => {
        const updates: Uint8Array[] = [];
        const capture = (update: Uint8Array) => updates.push(update);
        document.on('update', capture);
        try {
          document.transact(() => fn(document), { source: 'local', context });
        } finally {
          document.off('update', capture);
        }
        for (const update of updates) {
          await this.onChange({
            documentName: pageId,
            document,
            update,
            context,
            instance: this,
            clientsCount: document.getConnectionsCount(),
            requestHeaders: new Headers(),
            requestParameters: new URLSearchParams(),
            socketId: 'direct-test',
            transactionOrigin: { source: 'local', context },
            connection: undefined,
          } as never);
        }
      },
      disconnect: async () => {
        if (this.documents.get(pageId) !== document) {
          return;
        }
        handle.close();
      },
    };
  }

  private async createDocument(pageId: string, context: CollabContext): Promise<HarnessDocument> {
    const existing = this.documents.get(pageId);
    if (existing) {
      return existing;
    }

    const document = new HarnessDocument(pageId);
    await this.onLoadDocument({
      documentName: pageId,
      document,
      instance: this,
      context,
      connectionConfig: { isAuthenticated: true, readOnly: false },
      socketId: 'direct-test',
      requestHeaders: new Headers(),
      requestParameters: new URLSearchParams(),
    } as never);
    this.documents.set(pageId, document);
    return document;
  }

  private async storeAndUnload(pageId: string, document: HarnessDocument, context: CollabContext): Promise<void> {
    await this.onStoreDocument({
      documentName: pageId,
      document,
      instance: this,
      clientsCount: 0,
      lastContext: context,
      lastTransactionOrigin: { source: 'local', context },
    } as never);
    if (document.liveConnections.size === 0 && this.documents.get(pageId) === document) {
      this.documents.delete(pageId);
      document.destroy();
    }
  }
}

const waitFor = async (predicate: () => boolean | Promise<boolean>, timeoutMs = 1000): Promise<void> => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('waitFor timed out');
};

describe('external-edit invalidation real lifecycle edges (G1)', () => {
  let memMongo: SmokeMongo | undefined;
  let models: TestModels;
  let fixtures: CollabFixtures;
  let warnSpy: jest.SpyInstance | undefined;

  beforeAll(async () => {
    memMongo = await startInMemoryMongo();
    const reg = registerTestModels();
    models = reg.models;
    fixtures = makeFixtures(models);
  });

  afterAll(async () => {
    await memMongo?.stop();
  });

  beforeEach(() => {
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    try {
      for (const harness of harnesses) await harness.settle();
    } finally {
      harnesses.clear();
      warnSpy?.mockRestore();
    }
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const Page = () => models.Page as any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const Revision = () => models.Revision as any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const PageYjsUpdate = () => models.PageYjsUpdate as any;

  const contextFor = (pageId: string): CollabContext => {
    const userId = new Types.ObjectId().toString();
    return { userId, pageId, readonly: false, epoch: 0, av: testVector(pageId, userId), connectionId: `conn-${userId}`, credential: testCredential };
  };

  const seedPageWithRevision = async (body: string): Promise<{ pageId: string; revisionId: string }> => {
    const { pageId } = await fixtures.seedPage();
    const revisionId = await fixtures.seedRevision(pageId, body);
    await Page().collection.updateOne({ _id: new Types.ObjectId(pageId) }, { $set: { currentRevision: new Types.ObjectId(revisionId) } });
    return { pageId, revisionId };
  };

  /** What `Page.updatePage` does to the row: a new body, the Yjs lineage reset and the epoch advanced in one write. */
  const externalEdit = async (pageId: string, body: string): Promise<string> => {
    const page = await Page().collection.findOne({ _id: new Types.ObjectId(pageId) });
    if (!page) throw new Error(`externalEdit: page ${pageId} not found`);
    const rev = await Revision().collection.insertOne({
      path: page.path,
      page: page._id,
      body,
      author: page.creator,
      format: 'markdown',
      createdAt: new Date(),
    });
    await Page().collection.updateOne(
      { _id: page._id },
      {
        $set: {
          revision: rev.insertedId,
          currentRevision: rev.insertedId,
          yjsState: null,
          yjsCheckpointAt: null,
          collabLifecycleVersion: (page.collabLifecycleVersion ?? 0) + 1,
        },
      },
    );
    return rev.insertedId.toString();
  };

  const decodeYjsState = (state: Buffer | null | undefined): string | null => {
    if (!state || state.length === 0) return null;
    const doc = new Y.Doc();
    Y.applyUpdate(doc, payloadToUint8Array(state));
    return doc.getText(CONTENT_FIELD).toString();
  };

  test('drain-window reconnect cannot attach to the stale existing Document and eventually rematerialises from the external revision body', async () => {
    const heldDrains: Array<() => void> = [];
    const harness = new HocuspocusLifecycleHarness(models, { schedule: (fn) => heldDrains.push(fn) });
    const { pageId } = await seedPageWithRevision('initial body');

    const staleConn = await harness.openDirectConnection(pageId, contextFor(pageId));
    await staleConn.transact((doc) => {
      const text = doc.getText(CONTENT_FIELD);
      text.delete(0, text.length);
      text.insert(0, 'STALE LIVE DOC BODY');
    });
    expect(staleConn.document?.getText(CONTENT_FIELD).toString()).toBe('STALE LIVE DOC BODY');

    await externalEdit(pageId, 'EXTERNAL BODY WINS');
    await harness.invalidator.invalidatePages([pageId], 'page-body-replaced');

    // Reconnect while the stale document is still present in the registry.
    // Correct behaviour is to reject/hold this connection until the drain
    // finishes; it must never receive the stale existing Y.Doc.
    const reconnectDuringDrain = await harness.openDirectConnection(pageId, contextFor(pageId));
    expect(reconnectDuringDrain.document?.getText(CONTENT_FIELD).toString()).toBe('EXTERNAL BODY WINS');

    await reconnectDuringDrain.disconnect();
    await staleConn.disconnect();
    heldDrains.forEach((fn) => fn());
    await waitFor(() => !harness.documents.has(pageId));

    const afterDrain = await harness.openDirectConnection(pageId, contextFor(pageId));
    expect(afterDrain.document?.getText(CONTENT_FIELD).toString()).toBe('EXTERNAL BODY WINS');
    await afterDrain.disconnect();
  });

  test('last-close store during invalidation does not persist the stale live document back into Page.yjsState', async () => {
    const drains: Array<() => void> = [];
    const harness = new HocuspocusLifecycleHarness(models, { schedule: (fn) => drains.push(fn) });
    const { pageId } = await seedPageWithRevision('initial body');

    const conn = await harness.openDirectConnection(pageId, contextFor(pageId));
    await conn.transact((doc) => {
      const text = doc.getText(CONTENT_FIELD);
      text.delete(0, text.length);
      text.insert(0, 'STALE DOC THAT MUST NOT BE CHECKPOINTED');
    });

    await externalEdit(pageId, 'EXTERNAL BODY AFTER HTTP SAVE');
    expect((await Page().collection.findOne({ _id: new Types.ObjectId(pageId) }))?.yjsState ?? null).toBeNull();

    await harness.invalidator.invalidatePages([pageId], 'page-body-replaced');
    drains.forEach((fn) => fn());
    await waitFor(() => !harness.documents.has(pageId));

    const page = await Page().collection.findOne({ _id: new Types.ObjectId(pageId) });
    expect(decodeYjsState(page.yjsState as Buffer | null | undefined)).not.toBe('STALE DOC THAT MUST NOT BE CHECKPOINTED');
    expect(page.yjsState ?? null).toBeNull();

    const reconnect = await harness.openDirectConnection(pageId, contextFor(pageId));
    expect(reconnect.document?.getText(CONTENT_FIELD).toString()).toBe('EXTERNAL BODY AFTER HTTP SAVE');
    await reconnect.disconnect();
  });

  test('residual PageYjsUpdate rows from the old lineage are not replayed onto the external edit body', async () => {
    const harness = new HocuspocusLifecycleHarness(models);
    const { pageId } = await seedPageWithRevision('initial body');

    // Simulate a pre-external-edit collab delta that made it to the append
    // log but was not checkpointed. A fresh materialisation must not replay
    // this old-lineage row on top of the external edit body.
    await PageYjsUpdate().collection.insertOne({ pageId: new Types.ObjectId(pageId), payload: encodeYjsDelta('OLD LINEAGE ROW'), createdAt: new Date() });
    expect(await fixtures.countPending(pageId)).toBe(1);

    await externalEdit(pageId, 'EXTERNAL BODY ONLY');

    const conn = await harness.openDirectConnection(pageId, contextFor(pageId));
    expect(conn.document?.getText(CONTENT_FIELD).toString()).toBe('EXTERNAL BODY ONLY');
    await conn.disconnect();
  });

  // AC-34/AC-35/AC-36 — a client that ignores the force-reload broadcast and
  // never calls `.disconnect()` itself must still be force-closed once the
  // grace period elapses. Before the fix this connection was reachable ONLY
  // through the (already-detached) document reference — a by-name registry
  // lookup, which is what the OLD `instance.closeConnections(documentName)`
  // approach used, finds nothing once `instance.documents.delete(...)` has
  // run (verified against the installed `@hocuspocus/server@4.0.0` — see
  // `invalidation.ts`'s `InvalidatorInstance` doc comment).
  test('a connection that never calls disconnect() is still force-closed by the drain, and the document is evicted + destroyed', async () => {
    const drains: Array<() => void> = [];
    const harness = new HocuspocusLifecycleHarness(models, { schedule: (fn) => drains.push(fn) });
    const { pageId } = await seedPageWithRevision('initial body');

    const stubbornConn = await harness.openDirectConnection(pageId, contextFor(pageId));
    await stubbornConn.transact((doc) => {
      const text = doc.getText(CONTENT_FIELD);
      text.delete(0, text.length);
      text.insert(0, 'STALE — NEVER RELOADED');
    });
    const staleDocument = stubbornConn.document;
    if (!staleDocument) throw new Error('document not materialised');

    await externalEdit(pageId, 'EXTERNAL BODY WINS');
    await harness.invalidator.invalidatePages([pageId], 'page-body-replaced');

    // Detach already happened synchronously — the registry no longer has
    // this document under `pageId`.
    expect(harness.documents.has(pageId)).toBe(false);
    // The stubborn connection never called `.disconnect()` — it is still
    // "live" from its own point of view.
    expect(staleDocument.getConnectionsCount()).toBe(1);

    // Run the drain. Without the AC-34 fix, this would be a no-op (a
    // by-name `closeConnections(pageId)` call finds nothing post-detach)
    // and `staleDocument` would leak forever with its connection still
    // attached. With the fix, the captured document's own connection is
    // closed directly.
    drains.forEach((fn) => fn());
    await waitFor(() => staleDocument.getConnectionsCount() === 0);

    // A fresh connection now materialises the external body — proving the
    // stale document was actually evicted/destroyed (the harness only
    // destroys via `storeAndUnload`'s last-connection branch, which the
    // force-close above just triggered).
    const fresh = await harness.openDirectConnection(pageId, contextFor(pageId));
    expect(fresh.document).not.toBe(staleDocument);
    expect(fresh.document?.getText(CONTENT_FIELD).toString()).toBe('EXTERNAL BODY WINS');
    await fresh.disconnect();
  });

  describe('D-4: invalidatorのrename/delete理由をforce-reloadへ通し、認可通知でcheckpointを削除しない（command配線は別行）', () => {
    test('the invalidator passes the rename / delete reason to force-reload, and an authorization re-check deletes no checkpoint', async () => {
      const drains: Array<() => void> = [];
      const harness = new HocuspocusLifecycleHarness(models, { schedule: (fn) => drains.push(fn) });
      const { pageId } = await seedPageWithRevision('body');
      const conn = await harness.openDirectConnection(pageId, contextFor(pageId));
      await conn.transact((doc) => doc.getText(CONTENT_FIELD).insert(0, 'checkpointed '));
      await harness.persistence.port.readPage(pageId);
      const compactor = createCompactor({ persistence: harness.persistence.port });
      const document = conn.document as HarnessDocument;
      await compactor.compactDocument(pageId, document, 0);
      const before = (await Page().collection.findOne({ _id: new Types.ObjectId(pageId) }))?.yjsState;
      expect(before).toBeTruthy();

      const authorization = createTestAuthorization(models);
      const rechecker = createTestRechecker(authorization.port, harness.docEpochs);
      await rechecker.recheckConnections({ pageId });
      await rechecker.stop();
      const after = (await Page().collection.findOne({ _id: new Types.ObjectId(pageId) }))?.yjsState;
      expect(Buffer.from(payloadToUint8Array(after)).equals(Buffer.from(payloadToUint8Array(before)))).toBe(true);

      await harness.invalidator.invalidatePages([pageId], 'page-renamed');
      expect(document.broadcasts.map((b) => JSON.parse(b).reason)).toEqual(['page-renamed']);
      drains.splice(0).forEach((fn) => fn());

      const deleted = await seedPageWithRevision('gone');
      const other = await harness.openDirectConnection(deleted.pageId, contextFor(deleted.pageId));
      await harness.invalidator.invalidatePages([deleted.pageId], 'page-deleted');
      expect((other.document as HarnessDocument).broadcasts.map((b) => JSON.parse(b).reason)).toEqual(['page-deleted']);
      drains.splice(0).forEach((fn) => fn());
    });
  });

  describe('D-8: checkpoint済未保存本文がrename後も復元される、journal-only自動carryは保証しない', () => {
    test('a rename keeps the checkpointed unsaved text; a journal-only edit is not carried to the new epoch', async () => {
      const harness = new HocuspocusLifecycleHarness(models);
      const { pageId } = await seedPageWithRevision('saved ');
      const conn = await harness.openDirectConnection(pageId, contextFor(pageId));
      await conn.transact((doc) => doc.getText(CONTENT_FIELD).insert(6, 'checkpointed-unsaved '));
      const compactor = createCompactor({ persistence: harness.persistence.port });
      await compactor.compactDocument(pageId, conn.document as HarnessDocument, 0);
      await conn.transact((doc) => doc.getText(CONTENT_FIELD).insert(0, 'journal-only '));
      // The rename advances the epoch and keeps the checkpoint.
      await Page().collection.updateOne({ _id: new Types.ObjectId(pageId) }, { $inc: { collabLifecycleVersion: 1 }, $set: { path: `/renamed-${pageId}` } });
      harness.documents.delete(pageId);

      const reopened = await harness.openDirectConnection(pageId, contextFor(pageId));
      const text = reopened.document?.getText(CONTENT_FIELD).toString() ?? '';
      expect(text).toContain('checkpointed-unsaved');
      expect(text).not.toContain('journal-only');
    });
  });
});
