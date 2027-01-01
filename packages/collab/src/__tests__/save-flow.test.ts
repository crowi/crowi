import { Types } from 'mongoose';
import * as Y from 'yjs';
import type { CollabPersistencePort } from '../models';
import { CHECKPOINT_ORIGIN, CollabSaveError } from '../save-flow';
import { CONTENT_FIELD } from '../yjs-doc';
import { createSaveHarness, makeFixtures } from './fixtures';
import { registerTestModels, type SmokeMongo, startInMemoryMongo, type TestModels } from './setup';

/**
 * D-5 / D-7: a save is of the document as it stood when the request arrived. The body, bytes, server-doc base and
 * epoch are fixed before the first await; typing during the save, a slow authorization or render, and another save
 * never change what this save's Revision, checkpoint, response and event describe.
 */

const textOfRow = (row: Record<string, unknown> | null): string => {
  const doc = new Y.Doc();
  const state = row?.yjsState as { buffer?: Buffer } | Buffer | undefined;
  const bytes = state ? (Buffer.isBuffer(state) ? state : (state as { buffer: Buffer }).buffer) : null;
  if (bytes) Y.applyUpdate(doc, new Uint8Array(bytes));
  return doc.getText(CONTENT_FIELD).toString();
};

describe('createSaveFlow.executeSave', () => {
  let memMongo: SmokeMongo;
  let models: TestModels;

  beforeAll(async () => {
    memMongo = await startInMemoryMongo();
    models = registerTestModels().models;
  });
  afterAll(async () => {
    await memMongo.stop();
  });

  const page = (pageId: string) => models.Page.collection.findOne({ _id: new Types.ObjectId(pageId) });
  const revision = (id: string) => models.Revision.collection.findOne({ _id: new Types.ObjectId(id) });

  /** Delay one port method until `release()`; the call that was held is the first one. */
  const holdMethod = <K extends keyof CollabPersistencePort>(port: CollabPersistencePort, key: K) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const original = port[key] as unknown as (...args: unknown[]) => Promise<unknown>;
    let held = false;
    (port as unknown as Record<string, unknown>)[key] = async (...args: unknown[]) => {
      if (!held) {
        held = true;
        entered();
        await gate;
      }
      return original(...args);
    };
    return { release, started };
  };

  describe('D-5/7: save直後のtypingと遅いprobe/render、要求時body/bytes、別save/base再materialize後もepoch固定', () => {
    test('the accepted save writes a Revision of the request-time body, moves both pointers, checkpoints, keeps the journal and publishes its own snapshot', async () => {
      const fixtures = makeFixtures(models);
      const { pageId } = await fixtures.seedPage();
      const user = await fixtures.seedUser();
      const contributor = new Types.ObjectId().toHexString();
      const h = createSaveHarness(models);
      const { document, access } = await h.open(pageId, user._id.toHexString());
      h.tracker.record(pageId, 0, contributor);
      h.tracker.record(pageId, 0, user._id.toHexString());
      document.getText(CONTENT_FIELD).insert(0, '# Hello');
      await models.PageYjsUpdate.collection.insertOne({
        pageId: new Types.ObjectId(pageId),
        payload: Buffer.from([0, 0]),
        createdAt: new Date(),
        collabLifecycleVersion: 0,
      });

      const result = await h.flow.executeSave({ pageId, userId: user._id.toHexString(), access, document, message: 'msg' });

      const row = await page(pageId);
      expect(String(row?.revision)).toBe(result.revisionId);
      expect(String(row?.currentRevision)).toBe(result.revisionId);
      const saved = await revision(result.revisionId);
      expect(saved?.body).toBe('# Hello');
      expect(saved?.contributors.map(String)).toEqual([contributor]);
      expect(textOfRow(row)).toBe('# Hello');
      expect(await fixtures.countPending(pageId)).toBe(1);
      expect(h.events.map((event) => event.revisionId)).toEqual([result.revisionId]);
      expect(h.allocations).toEqual([result.revisionId]);
    });

    test('typing during a slow begin and a slow render is not part of this Revision, but stays in the live document', async () => {
      const fixtures = makeFixtures(models);
      const { pageId } = await fixtures.seedPage();
      const user = await fixtures.seedUser();
      const h = createSaveHarness(models);
      const { document, access } = await h.open(pageId, user._id.toHexString());
      document.getText(CONTENT_FIELD).insert(0, 'requested');
      const slowBegin = holdMethod(h.persistence.port, 'beginSave');
      const slowRender = holdMethod(h.persistence.port, 'prepareRevision');

      const saving = h.flow.executeSave({ pageId, userId: user._id.toHexString(), access, document });
      await slowBegin.started;
      document.getText(CONTENT_FIELD).insert(9, ' typed-during-begin');
      slowBegin.release();
      await slowRender.started;
      document.getText(CONTENT_FIELD).insert(0, 'typed-during-render ');
      slowRender.release();
      const result = await saving;

      expect((await revision(result.revisionId))?.body).toBe('requested');
      expect(textOfRow(await page(pageId))).toBe('requested');
      expect(document.getText(CONTENT_FIELD).toString()).toBe('typed-during-render requested typed-during-begin');
    });

    test('two saves in a row: each response and event describes its own Revision', async () => {
      const fixtures = makeFixtures(models);
      const { pageId } = await fixtures.seedPage();
      const user = await fixtures.seedUser();
      const h = createSaveHarness(models);
      const { document, access } = await h.open(pageId, user._id.toHexString());
      document.getText(CONTENT_FIELD).insert(0, 'A');
      const a = await h.flow.executeSave({ pageId, userId: user._id.toHexString(), access, document });
      document.getText(CONTENT_FIELD).insert(1, 'B');
      const b = await h.flow.executeSave({ pageId, userId: user._id.toHexString(), access, document });
      expect(a.revisionId).not.toBe(b.revisionId);
      expect((await revision(a.revisionId))?.body).toBe('A');
      expect((await revision(b.revisionId))?.body).toBe('AB');
      expect(h.events.map((event) => event.revisionId)).toEqual([a.revisionId, b.revisionId]);
    });

    test('a document materialised under an epoch the Page has left cannot save, even after a newer document re-materialised', async () => {
      const fixtures = makeFixtures(models);
      const { pageId } = await fixtures.seedPage();
      const user = await fixtures.seedUser();
      const h = createSaveHarness(models);
      const old = await h.open(pageId, user._id.toHexString());
      old.document.getText(CONTENT_FIELD).insert(0, 'stale');
      await models.Page.collection.updateOne({ _id: new Types.ObjectId(pageId) }, { $set: { collabLifecycleVersion: 1 } });
      await h.open(pageId, user._id.toHexString());
      await expect(h.flow.executeSave({ pageId, userId: user._id.toHexString(), access: old.access, document: old.document })).rejects.toMatchObject({
        code: 'CONFLICT',
      });
      expect((await page(pageId))?.revision ?? null).toBeNull();
    });
  });

  test('the connection’s last decision gates the save: readonly and a lost edit are READONLY without a database read', async () => {
    const fixtures = makeFixtures(models);
    const { pageId } = await fixtures.seedPage();
    const user = await fixtures.seedUser();
    const h = createSaveHarness(models);
    const readonly = await h.open(pageId, user._id.toHexString(), { readonly: true });
    const beginSpy = jest.spyOn(h.persistence.port, 'beginSave');
    await expect(h.flow.executeSave({ pageId, userId: user._id.toHexString(), access: readonly.access, document: readonly.document })).rejects.toMatchObject({
      code: 'READONLY',
    });
    expect(beginSpy).not.toHaveBeenCalled();
  });

  test('a fresh EDIT refusal fails this save only; the connection keeps its decision', async () => {
    const fixtures = makeFixtures(models);
    const { pageId } = await fixtures.seedPage();
    const user = await fixtures.seedUser();
    const h = createSaveHarness(models);
    const { document, access } = await h.open(pageId, user._id.toHexString());
    h.persistence.controls.saveDecision = () => 'pending';
    await expect(h.flow.executeSave({ pageId, userId: user._id.toHexString(), access, document })).rejects.toMatchObject({ code: 'READONLY' });
    expect(access.current()).toMatchObject({ open: true, lastDecided: { read: 'allow', edit: 'allow' } });
  });

  test('a missing Page or actor surfaces PAGE_NOT_FOUND / USER_NOT_FOUND with a fixed message', async () => {
    const fixtures = makeFixtures(models);
    const { pageId } = await fixtures.seedPage();
    const user = await fixtures.seedUser();
    const h = createSaveHarness(models);
    const { document, access } = await h.open(pageId, user._id.toHexString());
    await models.User.collection.deleteOne({ _id: user._id });
    const error = await h.flow.executeSave({ pageId, userId: user._id.toHexString(), access, document }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(CollabSaveError);
    expect(error).toMatchObject({ code: 'USER_NOT_FOUND', message: 'user not found' });
    await models.Page.collection.deleteOne({ _id: new Types.ObjectId(pageId) });
    await expect(h.flow.executeSave({ pageId, userId: user._id.toHexString(), access, document })).rejects.toMatchObject({ code: 'PAGE_NOT_FOUND' });
  });

  test('a checkpoint that cannot be judged keeps the pointer where it was and acknowledges nothing', async () => {
    const fixtures = makeFixtures(models);
    const { pageId } = await fixtures.seedPage();
    const user = await fixtures.seedUser();
    const h = createSaveHarness(models);
    const { document, access } = await h.open(pageId, user._id.toHexString());
    document.getText(CONTENT_FIELD).insert(0, 'not acknowledged');
    h.persistence.controls.checkpointCommitFailures = 3;
    await expect(h.flow.executeSave({ pageId, userId: user._id.toHexString(), access, document })).rejects.toMatchObject({ code: 'DB_ERROR' });
    expect((await page(pageId))?.revision ?? null).toBeNull();
    expect(h.events).toEqual([]);
  });

  test('an empty body save is refused with DB_ERROR before its checkpoint and leaves the pointer where it was', async () => {
    const fixtures = makeFixtures(models);
    const { pageId } = await fixtures.seedPage();
    await fixtures.seedRevision(pageId, 'had content');
    const before = await page(pageId);
    const user = await fixtures.seedUser();
    const h = createSaveHarness(models);
    const { document, access } = await h.open(pageId, user._id.toHexString());
    document.getText(CONTENT_FIELD).delete(0, document.getText(CONTENT_FIELD).length);
    await expect(h.flow.executeSave({ pageId, userId: user._id.toHexString(), access, document })).rejects.toMatchObject({ code: 'DB_ERROR' });
    const after = await page(pageId);
    expect(String(after?.revision)).toBe(String(before?.revision));
    expect(after?.yjsState ?? null).toEqual(before?.yjsState ?? null);
    expect(h.events).toEqual([]);
  });

  describe('a save that another replica got ahead of', () => {
    /** One page, and two harnesses on the same database: each has its own document, base and epoch store. */
    const twoReplicas = async (body = 'body') => {
      const fixtures = makeFixtures(models);
      const { pageId } = await fixtures.seedPage();
      const here = createSaveHarness(models);
      const there = createSaveHarness(models);
      const open = async (h: typeof here) => {
        const userId = (await fixtures.seedUser())._id.toHexString();
        const { document, access } = await h.open(pageId, userId);
        const text = document.getText(CONTENT_FIELD);
        return { h, userId, document, text, save: (message?: string) => h.flow.executeSave({ pageId, userId, access, document, message }) };
      };
      const first = await open(there);
      first.text.insert(0, body);
      await first.save();
      const a = await open(here);
      return { fixtures, pageId, a, b: first };
    };
    const bodyOf = async (saved: { revisionId: string }) => (await revision(saved.revisionId))?.body;
    const textIn = (document: Y.Doc) => document.getText(CONTENT_FIELD).toString();

    test('goes on from the other Revision and brings its text into the live document, as an update from another replica', async () => {
      const { a, b } = await twoReplicas();
      b.text.insert(0, 'B ');
      const theirs = await b.save();
      a.text.insert(4, ' A');
      const origins: unknown[] = [];
      a.document.on('update', (_update: Uint8Array, origin: unknown) => origins.push(origin));
      const ours = await a.save('mine');
      expect(await bodyOf(ours)).toBe('B body A');
      expect(await revision(ours.revisionId)).toMatchObject({ message: 'mine', parentRevisionId: new Types.ObjectId(theirs.revisionId) });
      expect(textIn(a.document)).toBe('B body A');
      expect(origins).toEqual([CHECKPOINT_ORIGIN]);
      expect(CHECKPOINT_ORIGIN.source).toBe('redis');
      // The next save begins from that Revision, and still has the other's text.
      a.text.insert(0, '!');
      expect(await bodyOf(await a.save())).toBe('!B body A');
      expect(await bodyOf(await b.save())).toBe('!B body A');
    });

    test('typing after the request stays out of the Revision, however often the save is taken up again', async () => {
      const { a, b } = await twoReplicas();
      b.text.insert(0, 'B ');
      await b.save();
      a.text.insert(4, ' A');
      const { release, started } = holdMethod(a.h.persistence.port, 'readPage');
      const saving = a.save();
      await started;
      a.text.insert(a.text.length, ' later');
      release();
      expect(await bodyOf(await saving)).toBe('B body A');
      expect(textIn(a.document)).toBe('B body A later');
    });

    /** Lets the other replica save right before this one writes its pointer, the first `times` times. */
    const overtake = (a: { h: ReturnType<typeof createSaveHarness> }, save: () => Promise<unknown>, times: number) => {
      let left = times;
      a.h.persistence.controls.beforePointerCommit = async () => {
        if (left === 0) return;
        left -= 1;
        await save();
      };
    };

    test('a pointer lost to a save that took this one’s text along is answered with that Revision; the contributors are kept', async () => {
      const { a, b, pageId, fixtures } = await twoReplicas();
      const contributor = (await fixtures.seedUser())._id.toHexString();
      a.h.tracker.record(pageId, 0, contributor);
      a.text.insert(4, ' A');
      b.text.insert(0, 'B ');
      let theirs: unknown;
      overtake(a, async () => (theirs = await b.save()), 1);
      const ours = await a.save();
      expect(ours).toEqual(theirs);
      expect(await bodyOf(ours)).toBe('B body A');
      expect((await revision((await a.save()).revisionId))?.contributors).toEqual([new Types.ObjectId(contributor)]);
    });

    test('a save with a message makes its own Revision however it is overtaken, with the contributors drained before', async () => {
      const { a, b, pageId, fixtures } = await twoReplicas();
      const contributor = (await fixtures.seedUser())._id.toHexString();
      a.h.tracker.record(pageId, 0, contributor);
      a.text.insert(4, ' A');
      overtake(a, () => b.save(), 3);
      const saved = await revision((await a.save('a note')).revisionId);
      expect(saved).toMatchObject({ body: 'body A', message: 'a note', contributors: [new Types.ObjectId(contributor)] });
    });

    test('gives up with a CONFLICT after the third retry', async () => {
      const { a, b } = await twoReplicas();
      overtake(a, () => b.save(), Number.POSITIVE_INFINITY);
      await expect(a.save('a note')).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(a.h.persistence.controls.pointerCommits).toBe(4);
    });

    test('a journalled deletion of everything does not empty the checkpoint under the Revision another save makes', async () => {
      const { a, b, pageId } = await twoReplicas();
      // B's deletion is in the journal only: an automatic checkpoint of an empty document is refused.
      b.text.delete(0, b.text.length);
      const row = { pageId, payload: Y.encodeStateAsUpdate(b.document), createdAt: new Date(), collabLifecycleVersion: 0 };
      await b.h.persistence.port.appendJournal(row);
      a.text.insert(4, ' A');
      const saved = await a.save();
      expect(await bodyOf(saved)).toBe('body A');
      expect(textOfRow(await page(pageId))).toBe('body A');
      // It still counts for whoever opens the page: an unsaved edit like any other.
      expect(await b.h.persistence.port.countJournal(pageId)).toBe(1);
    });

    test('an automatic checkpoint that lands while the save runs stays out of the Revision and is kept in the checkpoint', async () => {
      const { a, pageId } = await twoReplicas();
      a.text.insert(4, ' A');
      let once = true;
      a.h.persistence.controls.beforeCheckpointCommit = async () => {
        if (!once) return;
        once = false;
        a.text.insert(0, 'later ');
        await a.h.compactor.compactDocument(pageId, a.document, 0);
      };
      expect(await bodyOf(await a.save())).toBe('body A');
      expect(textOfRow(await page(pageId))).toBe('later body A');
    });

    test('a checkpoint a load would abandon is left out of the save and of the live document', async () => {
      const { a, pageId } = await twoReplicas();
      const emptied = new Y.Doc();
      Y.applyUpdate(emptied, Y.encodeStateAsUpdate(a.document));
      emptied.getText(CONTENT_FIELD).delete(0, 4);
      await models.Page.collection.updateOne({ _id: new Types.ObjectId(pageId) }, { $set: { yjsState: Buffer.from(Y.encodeStateAsUpdate(emptied)) } });
      a.text.insert(4, ' A');
      expect(await bodyOf(await a.save())).toBe('body A');
      expect(textOfRow(await page(pageId))).toBe('body A');
      expect(textIn(a.document)).toBe('body A');
    });

    test('a refused save leaves the live document as it was', async () => {
      const { a, b } = await twoReplicas();
      b.text.insert(0, 'B ');
      await b.save();
      a.h.persistence.controls.saveDecision = () => 'deny-forbidden';
      await expect(a.save()).rejects.toMatchObject({ code: 'READONLY' });
      expect(textIn(a.document)).toBe('body');
    });

    test('a page both would leave empty is still refused', async () => {
      const { a, b } = await twoReplicas();
      b.text.insert(0, 'B');
      await b.save();
      a.text.delete(0, 4);
      expect(await bodyOf(await a.save())).toBe('B');
      a.text.delete(0, a.text.length);
      await expect(a.save()).rejects.toMatchObject({ code: 'DB_ERROR' });
    });

    test.each<[string, Record<string, unknown>]>([
      ['another generation', { collabLifecycleVersion: 1, yjsState: null }],
      ['an artifact', { contentType: 'artifact' }],
    ])('%s is a CONFLICT and writes nothing', async (_label, fields) => {
      const { a, b, pageId } = await twoReplicas();
      b.text.insert(0, 'B ');
      await b.save();
      await models.Page.collection.updateOne({ _id: new Types.ObjectId(pageId) }, { $set: fields });
      const before = await page(pageId);
      a.text.insert(4, ' A');
      await expect(a.save()).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(await page(pageId)).toEqual(before);
      expect(a.h.persistence.controls.pointerCommits).toBe(0);
    });

    test('the checkpoint of another generation never reaches the live document', async () => {
      const { a, b, pageId } = await twoReplicas();
      await b.save();
      const other = new Y.Doc();
      other.getText(CONTENT_FIELD).insert(0, 'new body');
      await models.Page.collection.updateOne(
        { _id: new Types.ObjectId(pageId) },
        { $set: { collabLifecycleVersion: 1, yjsState: Buffer.from(Y.encodeStateAsUpdate(other)) } },
      );
      await expect(a.save()).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(textIn(a.document)).toBe('body');
    });

    test('a checkpoint that cannot be read back does not stop the save', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const { a, pageId } = await twoReplicas();
        await models.Page.collection.updateOne({ _id: new Types.ObjectId(pageId) }, { $set: { yjsState: Buffer.from([1, 2, 3]) } });
        a.text.insert(4, ' A');
        expect(await bodyOf(await a.save())).toBe('body A');
        expect(textIn(a.document)).toBe('body A');
      } finally {
        warn.mockRestore();
      }
    });

    test('a lost permission is READONLY, not taken up again', async () => {
      const { a, b } = await twoReplicas();
      b.text.insert(0, 'B ');
      await b.save();
      a.h.persistence.controls.saveDecision = () => 'deny-forbidden';
      await expect(a.save()).rejects.toMatchObject({ code: 'READONLY' });
      expect(a.h.persistence.controls.pointerCommits).toBe(0);
    });
  });
});
