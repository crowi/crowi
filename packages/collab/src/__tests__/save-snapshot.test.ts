import { Types } from 'mongoose';
import * as Y from 'yjs';
import type { CollabSaveSnapshot } from '../models';
import { CONTENT_FIELD } from '../yjs-doc';
import { createSaveHarness, makeFixtures } from './fixtures';
import { registerTestModels, type SmokeMongo, startInMemoryMongo, type TestModels } from './setup';

/** `saveSnapshot` is the collab save without a connection: the same writes, in the same order. */
describe('SaveFlow.saveSnapshot', () => {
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

  async function setup(overrides: Record<string, unknown> = {}) {
    const fixtures = makeFixtures(models);
    const { pageId } = await fixtures.seedPage(overrides);
    const seeded = await fixtures.seedRevision(pageId, 'seeded');
    const userId = (await fixtures.seedUser())._id.toHexString();
    const contributor = new Types.ObjectId().toHexString();
    const draftPublisher = jest.fn(async () => ({ status: 'published' }));
    const h = createSaveHarness(models, { draftPublisher });
    const { document, access } = await h.open(pageId, userId);
    document.getText(CONTENT_FIELD).insert(6, ' and typed');
    h.tracker.record(pageId, 0, contributor);
    h.tracker.record(pageId, 0, userId);
    const snapshot: CollabSaveSnapshot = {
      body: document.getText(CONTENT_FIELD).toString(),
      bytes: Y.encodeStateAsUpdate(document),
      docBase: seeded,
      epoch: 0,
    };
    return { pageId, seeded, userId, contributor, draftPublisher, h, document, access, snapshot };
  }

  test('writes a Revision of the snapshot, drains the contributors, advances the doc base and publishes one event', async () => {
    const s = await setup();
    s.document.getText(CONTENT_FIELD).insert(0, 'typed after the snapshot ');

    const result = await s.h.flow.saveSnapshot({ pageId: s.pageId, userId: s.userId, snapshot: s.snapshot, editVia: 'pat', publishDraft: false });

    const saved = await revision(result.revisionId);
    expect(saved).toMatchObject({ body: 'seeded and typed', editVia: 'pat' });
    expect(saved?.contributors.map(String)).toEqual([s.contributor]);
    expect(String((await page(s.pageId))?.currentRevision)).toBe(result.revisionId);
    expect(s.h.docBases.get(s.pageId)).toBe(result.revisionId);
    expect(result.committed.revisionId).toBe(result.revisionId);
    expect(s.h.events).toEqual([result.committed]);
    expect(await s.h.tracker._peek(s.pageId, 0)).toEqual([]);
  });

  test.each([
    [false, 0],
    [true, 1],
  ])('a draft with publishDraft=%s runs the draft publisher %i times', async (publishDraft, calls) => {
    const s = await setup({ status: 'draft' });
    await s.h.flow.saveSnapshot({ pageId: s.pageId, userId: s.userId, snapshot: s.snapshot, publishDraft });
    expect(s.draftPublisher).toHaveBeenCalledTimes(calls);
  });

  test('makes the same write as executeSave of the same document', async () => {
    const byConnection = await setup({ status: 'draft' });
    const bySnapshot = await setup({ status: 'draft' });

    const a = await byConnection.h.flow.executeSave({
      pageId: byConnection.pageId,
      userId: byConnection.userId,
      access: byConnection.access,
      document: byConnection.document,
    });
    const b = await bySnapshot.h.flow.saveSnapshot({
      pageId: bySnapshot.pageId,
      userId: bySnapshot.userId,
      snapshot: bySnapshot.snapshot,
      publishDraft: true,
    });

    const written = async (s: typeof byConnection, revisionId: string) => {
      const row = await revision(revisionId);
      return {
        fields: Object.keys(row ?? {}).sort(),
        body: row?.body,
        parentIsSeed: String(row?.parentRevisionId) === s.seeded,
        contributorIsDrained: String(row?.contributors) === s.contributor,
        pointer: String((await page(s.pageId))?.revision) === revisionId,
        docBase: s.h.docBases.get(s.pageId) === revisionId,
        events: s.h.events.length,
        published: s.draftPublisher.mock.calls.length,
      };
    };
    expect(await written(bySnapshot, b.revisionId)).toEqual(await written(byConnection, a.revisionId));
  });
});
