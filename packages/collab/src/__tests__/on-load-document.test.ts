import { Types } from 'mongoose';
import * as Y from 'yjs';
import { createDocBaseRevisionStore } from '../doc-base-revision';
import { createDocEpochStore } from '../doc-epoch';
import { createOnLoadDocument } from '../hooks/on-load-document';
import { createInvalidatedPagesStore } from '../invalidation';
import { CONTENT_FIELD } from '../yjs-doc';
import { createTestPersistence, encodeYjsDelta, makeBroadcastDoc, makeFixtures } from './fixtures';
import { registerTestModels, type SmokeMongo, startInMemoryMongo, type TestModels } from './setup';

/**
 * `onLoadDocument` through the persistence port: one Page snapshot seeds everything (checkpoint, its own canonical
 * body, its epoch), the epoch is fixed on the document object, and the HEAD restore / replay / sweep rules hold.
 */

describe('createOnLoadDocument', () => {
  let memMongo: SmokeMongo;
  let models: TestModels;

  beforeAll(async () => {
    memMongo = await startInMemoryMongo();
    models = registerTestModels().models;
  });
  afterAll(async () => {
    await memMongo.stop();
  });

  const setup = () => {
    const persistence = createTestPersistence(models);
    const docBaseRevisions = createDocBaseRevisionStore();
    const docEpochRevisions = createDocEpochStore();
    const invalidatedPages = createInvalidatedPagesStore();
    const compactDocument = jest.fn(async () => null);
    const onLoad = createOnLoadDocument({
      persistence: persistence.port,
      compactor: { compactDocument },
      docBaseRevisions,
      docEpochRevisions,
      invalidatedPages,
    });
    const load = async (pageId: string, doc = makeBroadcastDoc()) => {
      await onLoad({ documentName: pageId, document: doc, instance: { documents: new Map([[pageId, doc]]) } } as never);
      return doc;
    };
    return { persistence, compactDocument, docBaseRevisions, docEpochRevisions, invalidatedPages, load };
  };

  const appendRow = (pageId: string, text: string, epoch: number | null, createdAt = new Date()) =>
    models.PageYjsUpdate.collection.insertOne({
      pageId: new Types.ObjectId(pageId),
      payload: encodeYjsDelta(text),
      createdAt,
      ...(epoch === null ? {} : { collabLifecycleVersion: epoch }),
    });

  test('a null checkpoint seeds the canonical body (CRLF → LF), records base and epoch, and broadcasts nothing', async () => {
    const fixtures = makeFixtures(models);
    const { pageId } = await fixtures.seedPage({ collabLifecycleVersion: 3 });
    const revisionId = await fixtures.seedRevision(pageId, 'line1\r\nline2\rline3');
    const { load, docBaseRevisions, docEpochRevisions } = setup();
    const doc = await load(pageId);
    expect(doc.getText(CONTENT_FIELD).toString()).toBe('line1\nline2\nline3');
    expect(docBaseRevisions.get(pageId)).toBe(revisionId);
    expect(docEpochRevisions.documentEpoch(doc)).toBe(3);
    expect(doc.broadcasts).toEqual([]);
  });

  test('a valid checkpoint restores as-is and replays only this epoch’s rows; other epochs are swept by id', async () => {
    const fixtures = makeFixtures(models);
    const state = new Y.Doc();
    state.getText(CONTENT_FIELD).insert(0, 'checkpoint ');
    const { pageId } = await fixtures.seedPage({ collabLifecycleVersion: 1, yjsState: Buffer.from(Y.encodeStateAsUpdate(state)) });
    await appendRow(pageId, 'current', 1);
    await appendRow(pageId, 'stale', 0);
    await appendRow(pageId, 'legacy', null);
    const { load } = setup();
    const doc = await load(pageId);
    const text = doc.getText(CONTENT_FIELD).toString();
    expect(text).toContain('checkpoint');
    expect(text).toContain('current');
    expect(text).not.toContain('stale');
    expect(text).not.toContain('legacy');
    expect(await fixtures.countPending(pageId)).toBe(1);
    expect(doc.broadcasts).toEqual([]);
  });

  test('a row with no epoch replays on a never-transitioned page (epoch 0)', async () => {
    const fixtures = makeFixtures(models);
    const { pageId } = await fixtures.seedPage();
    await appendRow(pageId, 'legacy-row', null);
    const { load } = setup();
    const doc = await load(pageId);
    expect(doc.getText(CONTENT_FIELD).toString()).toBe('legacy-row');
  });

  test('a corrupt checkpoint falls back to the body, drops the abandoned rows and broadcasts yjs-state-corruption', async () => {
    const fixtures = makeFixtures(models);
    const { pageId } = await fixtures.seedPage({ yjsState: Buffer.from([255, 255, 255, 1]) });
    await fixtures.seedRevision(pageId, 'body');
    await appendRow(pageId, 'abandoned', 0);
    const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { load } = setup();
    const doc = await load(pageId);
    warnSpy.mockRestore();
    expect(doc.getText(CONTENT_FIELD).toString()).toBe('body');
    expect(doc.broadcasts.map((b) => JSON.parse(b).reason)).toEqual(['yjs-state-corruption']);
    expect(await fixtures.countPending(pageId)).toBe(0);
  });

  test('a checkpoint decoding empty over a non-empty body seeds the body and broadcasts page-body-replaced', async () => {
    const fixtures = makeFixtures(models);
    const { pageId } = await fixtures.seedPage({ yjsState: Buffer.from(Y.encodeStateAsUpdate(new Y.Doc())) });
    await fixtures.seedRevision(pageId, 'the body');
    const { load } = setup();
    const doc = await load(pageId);
    expect(doc.getText(CONTENT_FIELD).toString()).toBe('the body');
    expect(doc.broadcasts.map((b) => JSON.parse(b).reason)).toEqual(['page-body-replaced']);
  });

  test('an empty body seed keeps the rows that carry the only content (C2)', async () => {
    const fixtures = makeFixtures(models);
    const { pageId } = await fixtures.seedPage({ yjsState: Buffer.from(Y.encodeStateAsUpdate(new Y.Doc())) });
    await appendRow(pageId, 'only content', 0);
    const { load } = setup();
    const doc = await load(pageId);
    expect(doc.getText(CONTENT_FIELD).toString()).toBe('only content');
  });

  test('rows older than the seeded revision descend from a superseded lineage and are swept; newer ones replay', async () => {
    const fixtures = makeFixtures(models);
    const { pageId } = await fixtures.seedPage();
    await appendRow(pageId, 'superseded', 0, new Date(Date.now() - 60_000));
    await fixtures.seedRevision(pageId, 'external ');
    await appendRow(pageId, 'fresh', 0, new Date(Date.now() + 1000));
    const { load } = setup();
    const doc = await load(pageId);
    const text = doc.getText(CONTENT_FIELD).toString();
    expect(text).toContain('external');
    expect(text).toContain('fresh');
    expect(text).not.toContain('superseded');
    expect(await fixtures.countPending(pageId)).toBe(1);
  });

  const update = (doc: Y.Doc, since?: Y.Doc) => Y.encodeStateAsUpdate(doc, since && Y.encodeStateVector(since));
  const textOf = (doc: Y.Doc) => doc.getText(CONTENT_FIELD).toString();

  test('two loads of a page without a checkpoint are the same document: merging them does not repeat the body', async () => {
    const fixtures = makeFixtures(models);
    const { pageId } = await fixtures.seedPage();
    await fixtures.seedRevision(pageId, '# title\r\nbody');
    const first = await setup().load(pageId);
    const second = await setup().load(pageId);
    Y.applyUpdate(first, update(second));
    Y.applyUpdate(second, update(first));
    expect([textOf(first), textOf(second)]).toEqual(['# title\nbody', '# title\nbody']);
  });

  test('an edit journalled before the first checkpoint is there when the page is loaded again', async () => {
    const fixtures = makeFixtures(models);
    const { pageId } = await fixtures.seedPage();
    await fixtures.seedRevision(pageId, 'body');
    const { load } = setup();
    const server = await load(pageId);
    const client = new Y.Doc();
    Y.applyUpdate(client, update(server));
    client.getText(CONTENT_FIELD).insert(4, ' typed');
    await models.PageYjsUpdate.collection.insertOne({
      pageId: new Types.ObjectId(pageId),
      payload: Buffer.from(update(client, server)),
      createdAt: new Date(Date.now() + 1000),
      collabLifecycleVersion: 0,
    });
    expect(textOf(await load(pageId))).toBe('body typed');
  });

  test('edits replayed from the journal are checkpointed at once, and a load that replays nothing writes nothing', async () => {
    const fixtures = makeFixtures(models);
    const { pageId } = await fixtures.seedPage({ collabLifecycleVersion: 2 });
    await fixtures.seedRevision(pageId, 'body');
    const { load, compactDocument, invalidatedPages } = setup();
    await load(pageId);
    expect(compactDocument).not.toHaveBeenCalled();

    await appendRow(pageId, 'typed', 2, new Date(Date.now() + 1000));
    const doc = await load(pageId);
    expect(compactDocument).toHaveBeenCalledTimes(1);
    expect(compactDocument).toHaveBeenCalledWith(pageId, doc, 2);

    invalidatedPages.mark(pageId, 60_000);
    await load(pageId);
    expect(compactDocument).toHaveBeenCalledTimes(1);
  });

  test('no checkpoint is taken while a superseded row could not be swept: the candidate would fold it', async () => {
    const fixtures = makeFixtures(models);
    const { pageId } = await fixtures.seedPage();
    await appendRow(pageId, 'superseded', 0, new Date(Date.now() - 60_000));
    await fixtures.seedRevision(pageId, 'body');
    await appendRow(pageId, 'typed', 0, new Date(Date.now() + 1000));
    const { persistence, load, compactDocument } = setup();
    persistence.port.pruneJournal = async () => {
      throw new Error('primary stepped down');
    };
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await load(pageId);
    warn.mockRestore();
    expect(compactDocument).not.toHaveBeenCalled();
  });

  test('a checkpoint whose text was all deleted still gets the body back, the same one on every load', async () => {
    const fixtures = makeFixtures(models);
    const { pageId } = await fixtures.seedPage();
    await fixtures.seedRevision(pageId, 'body');
    const emptied = await setup().load(pageId);
    emptied.getText(CONTENT_FIELD).delete(0, 4);
    await models.Page.collection.updateOne({ _id: new Types.ObjectId(pageId) }, { $set: { yjsState: Buffer.from(update(emptied)) } });
    const first = await setup().load(pageId);
    const second = await setup().load(pageId);
    Y.applyUpdate(first, update(second));
    expect([textOf(first), textOf(second)]).toEqual(['body', 'body']);
  });

  test('a deleted, missing or artifact Page is refused before anything is materialised', async () => {
    const fixtures = makeFixtures(models);
    const { load, docEpochRevisions } = setup();
    const deleted = await fixtures.seedPage({ status: 'deleted' });
    const artifact = await fixtures.seedPage({ contentType: 'artifact' });
    for (const pageId of [deleted.pageId, artifact.pageId, new Types.ObjectId().toHexString()]) {
      const doc = makeBroadcastDoc();
      await expect(load(pageId, doc)).rejects.toThrow('page not found');
      expect(doc.getText(CONTENT_FIELD).toString()).toBe('');
      expect(docEpochRevisions.documentEpoch(doc)).toBeUndefined();
    }
  });

  test('the epoch is recorded during an external-edit drain while the sentinel doc base stays', async () => {
    const fixtures = makeFixtures(models);
    const { pageId } = await fixtures.seedPage({ collabLifecycleVersion: 2 });
    const { load, docBaseRevisions, docEpochRevisions, invalidatedPages } = setup();
    docBaseRevisions.set(pageId, '__crowi_invalidated__');
    invalidatedPages.mark(pageId, 60_000);
    const doc = await load(pageId);
    expect(docEpochRevisions.documentEpoch(doc)).toBe(2);
    expect(docBaseRevisions.get(pageId)).toBe('__crowi_invalidated__');
  });

  test('a pointer that moves under the snapshot restarts the load: the body and the doc base come from the same read', async () => {
    const fixtures = makeFixtures(models);
    const { pageId } = await fixtures.seedPage();
    await fixtures.seedRevision(pageId, 'first');
    const { persistence, load, docBaseRevisions } = setup();
    const original = persistence.port.readCanonicalRevision;
    let moved = false;
    let secondId = '';
    persistence.port.readCanonicalRevision = async (page) => {
      if (!moved) {
        moved = true;
        secondId = await fixtures.seedRevision(pageId, 'second');
      }
      return original(page);
    };
    const doc = await load(pageId);
    expect(doc.getText(CONTENT_FIELD).toString()).toBe('second');
    expect(docBaseRevisions.get(pageId)).toBe(secondId);
  });
});
