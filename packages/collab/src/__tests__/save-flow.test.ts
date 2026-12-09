import { Types } from 'mongoose';
import * as Y from 'yjs';
import type { CollabPersistencePort } from '../models';
import { CollabSaveError } from '../save-flow';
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
      expect(h.docBases.get(pageId)).toBe(result.revisionId);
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
});
