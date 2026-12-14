import { Types } from 'mongoose';
import * as Y from 'yjs';
import { createDocBaseRevisionStore } from '../doc-base-revision';
import { createInvalidatedPagesStore, createPageInvalidator, INVALIDATED_DOC_BASE } from '../invalidation';
import { CONTENT_FIELD } from '../yjs-doc';
import { type CollabFixtures, createSaveHarness, makeFixtures } from './fixtures';
import { registerTestModels, type SmokeMongo, startInMemoryMongo, type TestModels } from './setup';

/**
 * feature-editor-preview-reliability G1 — external-edit invalidation of a
 * live collab doc (single-instance). Verifies:
 *   - an external edit on a page with a live doc broadcasts crowi:force-reload
 *     AND a reconnect re-materialises from the NEW revision body (not the
 *     stale doc);
 *   - while one connection delays its reload, a NEW connection during the
 *     drain does NOT re-attach to / re-record the stale doc base (tombstone
 *     holds), so an in-flight stale save still CONFLICTs;
 *   - the doc base is tombstoned so an old-base save after an external edit
 *     CONFLICTs.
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

  /** Simulate an external `Page.updatePage`: new revision, bump pointer, null yjsState. */
  const externalEdit = async (pageId: string, body: string, authorId: Types.ObjectId, opts: { advanceEpoch?: boolean } = {}): Promise<string> => {
    const page = await Page().collection.findOne({ _id: new Types.ObjectId(pageId) });
    const rev = await Revision().collection.insertOne({ path: page.path, page: page._id, body, author: authorId, format: 'markdown', createdAt: new Date() });
    const epoch = opts.advanceEpoch ? { collabLifecycleVersion: (page.collabLifecycleVersion ?? 0) + 1 } : {};
    await Page().collection.updateOne(
      { _id: page._id },
      { $set: { revision: rev.insertedId, currentRevision: rev.insertedId, yjsState: null, yjsCheckpointAt: null, ...epoch } },
    );
    return rev.insertedId.toString();
  };

  test('broadcasts crowi:force-reload AND a reconnect re-materialises the NEW revision body', async () => {
    const h = createSaveHarness(models);
    const { docBases: docBaseRevisions, invalidatedPages, flow } = h;
    const { pageId } = await fixtures.seedPage();
    const user = await fixtures.seedUser();

    // A live collab session: materialise + save so the page has a yjsState
    // and the doc base is r1.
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
    const newRevId = await externalEdit(pageId, 'EXTERNAL EDIT BODY — the canonical new content', user._id);

    // Drive the invalidator synchronously (test scheduler).
    const drains: Array<() => void> = [];
    const invalidator = createPageInvalidator({
      instance,
      docBaseRevisions,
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

    // (b) the doc base is tombstoned (an in-flight stale save would CONFLICT).
    expect(docBaseRevisions.get(pageId)).toBe(INVALIDATED_DOC_BASE);

    // Run the drain (force-close). AC-34 — the invalidator closes the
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
    // and the doc base now tracks the external revision.
    expect(docBaseRevisions.get(pageId)).toBe(newRevId);
  });

  test('while one connection delays its reload, a NEW connection during the drain does NOT re-record the stale doc base (tombstone holds)', async () => {
    const h = createSaveHarness(models);
    const { docBases: docBaseRevisions, invalidatedPages, flow } = h;
    const { pageId } = await fixtures.seedPage();
    const user = await fixtures.seedUser();

    const { document: doc, access } = await h.open(pageId, user._id.toHexString());
    doc.getText(CONTENT_FIELD).insert(0, 'two editors are here');
    await flow.executeSave({ pageId, userId: user._id.toHexString(), access, document: doc });

    const instance = makeFakeInstance();
    instance.documents.set(pageId, makeFakeDoc(pageId));

    await externalEdit(pageId, 'external body that wins', user._id);

    // Hold the drain open (do NOT run the scheduled close yet) so we are in
    // the window where one client lingers on the stale doc.
    const invalidator = createPageInvalidator({
      instance,
      docBaseRevisions,
      invalidatedPages,
      graceMs: 5000,
      schedule: () => {
        /* hold — never fire during this test */
      },
    });
    await invalidator.invalidatePages([pageId], 'page-body-replaced');
    expect(invalidatedPages.isInvalidating(pageId)).toBe(true);

    // A NEW connection arrives DURING the drain. Its onLoadDocument must NOT
    // overwrite the sentinel base (which would let a racing save match the
    // advanced pointer and clobber the external edit).
    const { document: newConn } = await h.open(pageId, user._id.toHexString());
    // The base is STILL the tombstone (not the external revision).
    expect(docBaseRevisions.get(pageId)).toBe(INVALIDATED_DOC_BASE);
    // The new connection still sees the correct (external) body, because the
    // external write nulled yjsState so it re-materialises from the body.
    expect(newConn.getText(CONTENT_FIELD).toString()).toBe('external body that wins');

    // An in-flight stale save during the drain CONFLICTs (base is the
    // tombstone, can never match the live pointer).
    doc.getText(CONTENT_FIELD).insert(doc.getText(CONTENT_FIELD).length, ' stale append');
    await expect(flow.executeSave({ pageId, userId: user._id.toHexString(), access, document: doc })).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  test('a document materialised during the drain saves normally once the drain ends; a racing pointer move still CONFLICTs', async () => {
    const h = createSaveHarness(models);
    const { docBases: docBaseRevisions, invalidatedPages, flow } = h;
    const { pageId } = await fixtures.seedPage();
    const user = await fixtures.seedUser();
    const userId = user._id.toHexString();

    const { document: stale, access: staleAccess } = await h.open(pageId, userId);
    stale.getText(CONTENT_FIELD).insert(0, 'before the external write');
    await flow.executeSave({ pageId, userId, access: staleAccess, document: stale });

    const instance = makeFakeInstance();
    instance.documents.set(pageId, makeFakeDoc(pageId));
    const externalRevId = await externalEdit(pageId, 'external body', user._id, { advanceEpoch: true });
    const drains: Array<() => void> = [];
    // A grace far longer than the test, so the tombstone cannot expire by the clock before the held drain runs.
    const invalidator = createPageInvalidator({ instance, docBaseRevisions, invalidatedPages, graceMs: 60_000, schedule: (fn) => drains.push(fn) });
    await invalidator.invalidatePages([pageId], 'page-body-replaced');

    // The force-reloaded client comes back inside the drain window.
    const { document: fresh, access: freshAccess } = await h.open(pageId, userId);
    expect(fresh.getText(CONTENT_FIELD).toString()).toBe('external body');
    expect(docBaseRevisions.get(pageId)).toBe(INVALIDATED_DOC_BASE);

    drains.forEach((fn) => fn());

    // The drain is over: the document loaded inside it now saves against the revision it was seeded from.
    expect(docBaseRevisions.get(pageId)).toBe(externalRevId);
    fresh.getText(CONTENT_FIELD).insert(0, 'after the drain: ');
    const saved = await flow.executeSave({ pageId, userId, access: freshAccess, document: fresh });
    expect(String((await Page().collection.findOne({ _id: new Types.ObjectId(pageId) })).currentRevision)).toBe(saved.revisionId);

    // The old document still cannot save over it.
    stale.getText(CONTENT_FIELD).insert(0, 'stale ');
    await expect(flow.executeSave({ pageId, userId, access: staleAccess, document: stale })).rejects.toMatchObject({ code: 'CONFLICT' });

    // A pointer moved under the document by another writer still CONFLICTs its next save.
    const page = await Page().collection.findOne({ _id: new Types.ObjectId(pageId) });
    const raced = await Revision().collection.insertOne({
      path: page.path,
      page: page._id,
      body: 'raced',
      author: user._id,
      format: 'markdown',
      createdAt: new Date(),
    });
    await Page().collection.updateOne({ _id: page._id }, { $set: { revision: raced.insertedId, currentRevision: raced.insertedId } });
    fresh.getText(CONTENT_FIELD).insert(0, 'x');
    await expect(flow.executeSave({ pageId, userId, access: freshAccess, document: fresh })).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  test('an older drain never hands its document the base of a load that a newer invalidation superseded', async () => {
    const h = createSaveHarness(models);
    const { docBases: docBaseRevisions, invalidatedPages, flow } = h;
    const { pageId } = await fixtures.seedPage();
    const user = await fixtures.seedUser();
    const userId = user._id.toHexString();

    const { document: first, access: firstAccess } = await h.open(pageId, userId);
    first.getText(CONTENT_FIELD).insert(0, 'first');
    await flow.executeSave({ pageId, userId, access: firstAccess, document: first });

    const instance = makeFakeInstance();
    const drains: Array<() => void> = [];
    const invalidator = createPageInvalidator({ instance, docBaseRevisions, invalidatedPages, graceMs: 60_000, schedule: (fn) => drains.push(fn) });

    instance.documents.set(pageId, makeFakeDoc(pageId));
    await externalEdit(pageId, 'second', user._id, { advanceEpoch: true });
    await invalidator.invalidatePages([pageId], 'page-body-replaced');
    // Loaded inside the first drain from the second revision.
    await h.open(pageId, userId);

    // A second external write lands before the first drain ends and invalidates that document in turn.
    instance.documents.set(pageId, makeFakeDoc(pageId));
    const thirdRevId = await externalEdit(pageId, 'third', user._id, { advanceEpoch: true });
    await invalidator.invalidatePages([pageId], 'page-body-replaced');

    // The first drain ends: the second revision is no longer what any live document should save against.
    drains.shift()?.();
    expect(docBaseRevisions.get(pageId)).toBe(INVALIDATED_DOC_BASE);
    drains.shift()?.();

    const { document: latest, access: latestAccess } = await h.open(pageId, userId);
    expect(latest.getText(CONTENT_FIELD).toString()).toBe('third');
    expect(docBaseRevisions.get(pageId)).toBe(thirdRevId);
    latest.getText(CONTENT_FIELD).insert(0, 'ok ');
    await expect(flow.executeSave({ pageId, userId, access: latestAccess, document: latest })).resolves.toMatchObject({ revisionId: expect.any(String) });
  });

  test('the tombstoned doc base makes an old-base save after an external edit CONFLICT', async () => {
    const h = createSaveHarness(models);
    const { docBases: docBaseRevisions, invalidatedPages, flow } = h;
    const { pageId } = await fixtures.seedPage();
    const user = await fixtures.seedUser();

    const { document: doc, access } = await h.open(pageId, user._id.toHexString());
    doc.getText(CONTENT_FIELD).insert(0, 'original content');
    await flow.executeSave({ pageId, userId: user._id.toHexString(), access, document: doc });

    const instance = makeFakeInstance();
    instance.documents.set(pageId, makeFakeDoc(pageId));
    const externalRevId = await externalEdit(pageId, 'wholly different external content', user._id);

    const invalidator = createPageInvalidator({
      instance,
      docBaseRevisions,
      invalidatedPages,
      graceMs: 50,
      schedule: () => {
        /* hold so the tombstone stays for the assertion */
      },
    });
    await invalidator.invalidatePages([pageId], 'page-body-replaced');

    // The stale doc tries to save its old content — must CONFLICT (the
    // tombstone base can never match the external currentRevision).
    doc.getText(CONTENT_FIELD).insert(doc.getText(CONTENT_FIELD).length, ' + stale local edit');
    await expect(flow.executeSave({ pageId, userId: user._id.toHexString(), access, document: doc })).rejects.toMatchObject({ code: 'CONFLICT' });

    // The external edit is untouched (the page still points at it).
    const page = await Page().collection.findOne({ _id: new Types.ObjectId(pageId) });
    expect(page.currentRevision.toString()).toBe(externalRevId);
  });

  test('invalidating a page with NO active doc is a no-op (clears the tombstone immediately)', async () => {
    const docBaseRevisions = createDocBaseRevisionStore();
    const invalidatedPages = createInvalidatedPagesStore();
    const { pageId } = await fixtures.seedPage();

    const instance = makeFakeInstance(); // no documents registered
    const invalidator = createPageInvalidator({ instance, docBaseRevisions, invalidatedPages, graceMs: 50 });
    await invalidator.invalidatePages([pageId], 'page-body-replaced');

    // No live doc → nothing to drain; the tombstone is cleared right away so
    // the next connection records a real base normally.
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
    const docBaseRevisions = createDocBaseRevisionStore();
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
      docBaseRevisions,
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

    // AC-35 — while the stale connections are still open (mid-grace), a
    // fresh materialisation must not be able to clobber the tombstone base
    // (already covered by the other tests above; re-asserted here for the
    // specific "connections never disconnected" shape).
    expect(invalidatedPages.isInvalidating(pageId)).toBe(true);

    // Run the drain — BOTH lingering connections must be closed, reached
    // only through the captured `staleDoc` reference (not a fresh registry
    // lookup, which would find nothing).
    drains.forEach((fn) => fn());
    expect(staleDoc.connections.every((c) => c.closed)).toBe(true);
    expect(invalidatedPages.isInvalidating(pageId)).toBe(false);
  });
});
