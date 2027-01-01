import { Types } from 'mongoose';
import { createInvalidatedPagesStore, createPageInvalidator } from '../invalidation';
import { CONTENT_FIELD } from '../yjs-doc';
import { type CollabFixtures, createSaveHarness, makeFixtures } from './fixtures';
import { registerTestModels, type SmokeMongo, startInMemoryMongo, type TestModels } from './setup';

/**
 * An external write to a page with a live document: the clients are told to reload, the next connection loads the new
 * body, nothing of the old document can be saved any more, and its connections are closed after the grace.
 */

/**
 * A fake connection — models `@hocuspocus/server`'s `Connection`, which the
 * real `Document.getConnections()` returns. `close()` is independent of the
 * document REGISTRY (`instance.documents`): it stays reachable through a
 * captured `FakeDoc` reference even after that reference was removed from
 * `instance.documents` — this is exactly the AC-34 regression this fake
 * exists to catch (see `invalidation.ts`'s `InvalidatorInstance` doc
 * comment for the real-Hocuspocus behaviour this models).
 */
interface FakeConnection {
  closed: boolean;
  close(event?: { code: number; reason: string }): void;
}

/** A minimal Hocuspocus `Document` stand-in tracking broadcasts + connections. */
interface FakeDoc {
  name: string;
  broadcasts: string[];
  connections: FakeConnection[];
  broadcastStateless(payload: string): void;
  getConnections(): FakeConnection[];
}

/** A minimal Hocuspocus engine stand-in with just `documents` (get/delete). */
interface FakeInstance {
  documents: Map<string, FakeDoc>;
}

const makeFakeConnection = (): FakeConnection => {
  const conn: FakeConnection = {
    closed: false,
    close() {
      conn.closed = true;
    },
  };
  return conn;
};

/**
 * `connectionCount` defaults to 1 (a single connected client) — tests that
 * want to assert the AC-34 fix reaches a lingering connection after detach
 * don't need to pass anything; tests with no live connections (the "no-op"
 * case) pass 0.
 */
const makeFakeDoc = (name: string, connectionCount = 1): FakeDoc => {
  const broadcasts: string[] = [];
  const connections = Array.from({ length: connectionCount }, () => makeFakeConnection());
  return {
    name,
    broadcasts,
    connections,
    broadcastStateless(payload) {
      broadcasts.push(payload);
    },
    getConnections() {
      return connections;
    },
  };
};

const makeFakeInstance = (): FakeInstance => {
  const documents = new Map<string, FakeDoc>();
  return { documents };
};

describe('external-edit invalidation (G1)', () => {
  let memMongo: SmokeMongo;
  let models: TestModels;
  let fixtures: CollabFixtures;
  let warnSpy: jest.SpyInstance;

  beforeAll(async () => {
    memMongo = await startInMemoryMongo();
    const reg = registerTestModels();
    models = reg.models;
    fixtures = makeFixtures(models);
  });

  afterAll(async () => {
    await memMongo.stop();
  });

  beforeEach(() => {
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const Page = () => models.Page as any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const Revision = () => models.Revision as any;

  /** Simulate an external `Page.updatePage`: new revision, both pointers, no checkpoint, the next epoch. */
  const externalEdit = async (pageId: string, body: string, authorId: Types.ObjectId): Promise<string> => {
    const page = await Page().collection.findOne({ _id: new Types.ObjectId(pageId) });
    const rev = await Revision().collection.insertOne({ path: page.path, page: page._id, body, author: authorId, format: 'markdown', createdAt: new Date() });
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

  test('broadcasts crowi:force-reload AND a reconnect re-materialises the NEW revision body', async () => {
    const h = createSaveHarness(models);
    const { invalidatedPages, flow } = h;
    const { pageId } = await fixtures.seedPage();
    const user = await fixtures.seedUser();

    // A live collab session: materialise + save so the page has a yjsState
    const { document: doc, access } = await h.open(pageId, user._id.toHexString());
    doc.getText(CONTENT_FIELD).insert(0, 'collab content');
    await flow.executeSave({ pageId, userId: user._id.toHexString(), access, document: doc });
    expect((await Page().collection.findOne({ _id: new Types.ObjectId(pageId) })).yjsState).toBeTruthy();

    // The live doc is registered with the engine. Capture the reference now:
    // the invalidator detaches the doc from `instance.documents` synchronously
    // (Blocker 1) so a reconnect during the drain can't re-attach to it, so we
    // assert the broadcast on the captured reference rather than re-fetching
    // via `documents.get` (which is undefined post-detach).
    const instance = makeFakeInstance();
    const liveFake = makeFakeDoc(pageId);
    instance.documents.set(pageId, liveFake);

    // An external edit lands (HTTP / MCP path): new body, pointer moved,
    // yjsState nulled.
    await externalEdit(pageId, 'EXTERNAL EDIT BODY — the canonical new content', user._id);

    // Drive the invalidator synchronously (test scheduler).
    const drains: Array<() => void> = [];
    const invalidator = createPageInvalidator({
      instance,
      invalidatedPages,
      graceMs: 50,
      schedule: (fn) => drains.push(fn),
    });
    await invalidator.invalidatePages([pageId], 'page-body-replaced');

    // (a) force-reload was broadcast to the live connections (asserted on the
    // captured reference — the invalidator detached it from the registry).
    expect(liveFake.broadcasts).toHaveLength(1);
    expect(JSON.parse(liveFake.broadcasts[0])).toMatchObject({ kind: 'crowi:force-reload', reason: 'page-body-replaced' });
    // The stale doc was synchronously detached so a reconnect re-materialises.
    expect(instance.documents.has(pageId)).toBe(false);

    // (b) Run the drain (force-close). AC-34 — the invalidator closes the
    // CAPTURED `liveFake`'s own connection directly; it must reach it even
    // though `liveFake` is no longer reachable via `instance.documents` (it
    // was detached above). Asserting on the captured reference — not a
    // fresh `instance.documents.get(pageId)` lookup — is the whole point.
    drains.forEach((fn) => fn());
    expect(liveFake.connections.every((c) => c.closed)).toBe(true);
    expect(invalidatedPages.isInvalidating(pageId)).toBe(false);

    // (c) the reconnect re-materialises from the NEW revision body, not the
    // stale (now-null) yjsState.
    const { document: reconnect } = await h.open(pageId, user._id.toHexString());
    expect(reconnect.getText(CONTENT_FIELD).toString()).toBe('EXTERNAL EDIT BODY — the canonical new content');
  });

  test('during the drain the document loaded from the new body saves, and the old one does not; nor after a further write', async () => {
    const h = createSaveHarness(models);
    const { invalidatedPages, flow } = h;
    const { pageId } = await fixtures.seedPage();
    const user = await fixtures.seedUser();
    const userId = user._id.toHexString();
    const current = async () => Page().collection.findOne({ _id: new Types.ObjectId(pageId) });

    const { document: stale, access: staleAccess } = await h.open(pageId, userId);
    stale.getText(CONTENT_FIELD).insert(0, 'before the external write');
    await flow.executeSave({ pageId, userId, access: staleAccess, document: stale });

    const instance = makeFakeInstance();
    instance.documents.set(pageId, makeFakeDoc(pageId));
    const externalRevId = await externalEdit(pageId, 'external body', user._id);
    // The drain is held for the whole test.
    const invalidator = createPageInvalidator({ instance, invalidatedPages, graceMs: 60_000, schedule: () => undefined });
    await invalidator.invalidatePages([pageId], 'page-body-replaced');

    const { document: fresh, access: freshAccess } = await h.open(pageId, userId);
    expect(fresh.getText(CONTENT_FIELD).toString()).toBe('external body');
    stale.getText(CONTENT_FIELD).insert(0, 'stale ');
    await expect(flow.executeSave({ pageId, userId, access: staleAccess, document: stale })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(String((await current()).currentRevision)).toBe(externalRevId);

    fresh.getText(CONTENT_FIELD).insert(0, 'after it: ');
    const saved = await flow.executeSave({ pageId, userId, access: freshAccess, document: fresh });
    expect(String((await current()).currentRevision)).toBe(saved.revisionId);
    expect((await Revision().collection.findOne({ _id: new Types.ObjectId(saved.revisionId) })).body).toBe('after it: external body');
    await expect(flow.executeSave({ pageId, userId, access: staleAccess, document: stale })).rejects.toMatchObject({ code: 'CONFLICT' });

    const racedId = await externalEdit(pageId, 'raced', user._id);
    fresh.getText(CONTENT_FIELD).insert(0, 'x');
    await expect(flow.executeSave({ pageId, userId, access: freshAccess, document: fresh })).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(String((await current()).currentRevision)).toBe(racedId);
  });

  test('invalidating a page with NO active doc is a no-op (clears the mark immediately)', async () => {
    const invalidatedPages = createInvalidatedPagesStore();
    const { pageId } = await fixtures.seedPage();

    const instance = makeFakeInstance(); // no documents registered
    const invalidator = createPageInvalidator({ instance, invalidatedPages, graceMs: 50 });
    await invalidator.invalidatePages([pageId], 'page-body-replaced');

    expect(invalidatedPages.isInvalidating(pageId)).toBe(false);
  });

  // AC-34/AC-35 — the invalidator drain must reach a connection that never
  // voluntarily reloads (a client that ignores the force-reload broadcast
  // and keeps its socket open through the grace period). Before the fix
  // this connection was UNREACHABLE once its document was detached from
  // `instance.documents` (see `invalidation.ts`'s `InvalidatorInstance` doc
  // comment) — `instance.closeConnections(pageId)` re-looks-up the
  // registry by name and finds nothing there.
  test('a connection that never voluntarily disconnects is still force-closed after the grace period (detach does not strand it)', async () => {
    const invalidatedPages = createInvalidatedPagesStore();
    const { pageId } = await fixtures.seedPage();

    const instance = makeFakeInstance();
    // Two "clients" connected to the same live doc — neither ever calls
    // `.disconnect()` / reloads on its own.
    const staleDoc = makeFakeDoc(pageId, 2);
    instance.documents.set(pageId, staleDoc);

    const drains: Array<() => void> = [];
    const invalidator = createPageInvalidator({
      instance,
      invalidatedPages,
      graceMs: 50,
      schedule: (fn) => drains.push(fn),
    });
    await invalidator.invalidatePages([pageId], 'page-renamed');

    // Detach already happened synchronously (Blocker 1) — a registry lookup
    // by name would find nothing, exactly the state that used to strand
    // `instance.closeConnections(pageId)`.
    expect(instance.documents.has(pageId)).toBe(false);
    expect(staleDoc.connections.some((c) => c.closed)).toBe(false);

    expect(invalidatedPages.isInvalidating(pageId)).toBe(true);

    // Run the drain — BOTH lingering connections must be closed, reached
    // only through the captured `staleDoc` reference (not a fresh registry
    // lookup, which would find nothing).
    drains.forEach((fn) => fn());
    expect(staleDoc.connections.every((c) => c.closed)).toBe(true);
    expect(invalidatedPages.isInvalidating(pageId)).toBe(false);
  });
});
