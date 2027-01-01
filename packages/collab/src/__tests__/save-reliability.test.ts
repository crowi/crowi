import { Types } from 'mongoose';
import * as Y from 'yjs';
import { CONTENT_FIELD } from '../yjs-doc';
import { createSaveHarness, makeFixtures, testCredential } from './fixtures';
import { registerTestModels, type SmokeMongo, startInMemoryMongo, type TestModels } from './setup';

/**
 * Save reliability under co-editing (D-1/D-2, D-7):
 *   - a draft's first save publishes it and a link claim (a vector-only change) keeps the session saving;
 *   - a same-process pointer loser with the winner's exact body is coalesced into the winner, a different body or an
 *     out-of-band update is a CONFLICT, and ordinary checkpoints and typing never cause a false conflict.
 */

describe('save reliability', () => {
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

  describe('D-1/2: draft publish、link claim/vector更新後save-okと継続編集', () => {
    test('a draft’s author saves, the draft is published, and the next save in the same session is still save-ok', async () => {
      const fixtures = makeFixtures(models);
      const user = await fixtures.seedUser();
      const { pageId } = await fixtures.seedPage({ status: 'draft', creator: user._id });
      const published: string[] = [];
      const h = createSaveHarness(models, {
        draftPublisher: async (id) => {
          published.push(String(id));
          await models.Page.collection.updateOne({ _id: id, status: 'draft' }, { $set: { status: 'published' } });
        },
      });
      const { document, access } = await h.open(pageId, user._id.toHexString());
      document.getText(CONTENT_FIELD).insert(0, 'first');
      await h.flow.executeSave({ pageId, userId: user._id.toHexString(), access, document });
      expect((await page(pageId))?.status).toBe('published');
      await h.rechecker.recheckConnections({ pageId });
      expect(access.current()).toMatchObject({ open: true, lastDecided: { read: 'allow', edit: 'allow' } });
      document.getText(CONTENT_FIELD).insert(5, ' second');
      const second = await h.flow.executeSave({ pageId, userId: user._id.toHexString(), access, document });
      expect(String((await page(pageId))?.currentRevision)).toBe(second.revisionId);
      expect(published).toEqual([pageId]);
    });

    test('a link claim that only changes the access vector neither closes the connection nor fails its saves', async () => {
      const fixtures = makeFixtures(models);
      const user = await fixtures.seedUser();
      const { pageId } = await fixtures.seedPage();
      const h = createSaveHarness(models);
      const { document, access } = await h.open(pageId, user._id.toHexString());
      h.authorization.controls.vectorVersion += 1;
      await h.rechecker.recheckConnections({ userId: user._id.toHexString() });
      expect(access.current().open).toBe(true);
      document.getText(CONTENT_FIELD).insert(0, 'after claim');
      await expect(h.flow.executeSave({ pageId, userId: user._id.toHexString(), access, document })).resolves.toHaveProperty('revisionId');
    });
  });

  describe('D-7: 同本文winner、異本文/HTTP/別replica conflict、checkpoint進行と後続typingでfalse conflictなし', () => {
    const setup = async () => {
      const fixtures = makeFixtures(models);
      const { pageId } = await fixtures.seedPage();
      await fixtures.seedRevision(pageId, 'base');
      const a = await fixtures.seedUser();
      const b = await fixtures.seedUser();
      const h = createSaveHarness(models);
      const editorA = await h.open(pageId, a._id.toHexString());
      // Both editors share the one server document.
      const accessB = h.rechecker.createAccess(
        {
          userId: b._id.toHexString(),
          pageId,
          readonly: false,
          epoch: editorA.access.current().epoch,
          av: editorA.access.current().av,
          credential: testCredential,
        },
        { read: 'allow', edit: 'allow' },
        null,
      );
      h.rechecker.bindConnection(
        { document: editorA.document },
        { connectionId: accessB.connectionId, userId: b._id.toHexString(), pageId, epoch: editorA.access.current().epoch },
      );
      return {
        fixtures,
        pageId,
        h,
        document: editorA.document,
        a: { id: a._id.toHexString(), access: editorA.access },
        b: { id: b._id.toHexString(), access: accessB },
      };
    };

    test('two editors saving the same body at once both get save-ok with the winner’s revision; the loser is never published', async () => {
      const { pageId, h, document, a, b } = await setup();
      document.getText(CONTENT_FIELD).insert(4, ' shared');
      let pointerCalls = 0;
      let releaseFirst!: () => void;
      const firstHeld = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      h.persistence.controls.beforePointerCommit = async () => {
        pointerCalls += 1;
        if (pointerCalls === 2) releaseFirst();
        if (pointerCalls === 1) await firstHeld;
      };
      const [ra, rb] = await Promise.all([
        h.flow.executeSave({ pageId, userId: a.id, access: a.access, document }),
        (async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return h.flow.executeSave({ pageId, userId: b.id, access: b.access, document });
        })(),
      ]);
      expect(ra.revisionId).toBe(rb.revisionId);
      expect(String((await page(pageId))?.currentRevision)).toBe(ra.revisionId);
      expect(h.events).toHaveLength(1);
      expect(h.allocations).toHaveLength(1);
    });

    test('a pointer loser whose body differs from the winner saves on top of it', async () => {
      const { pageId, h, document, a, b } = await setup();
      document.getText(CONTENT_FIELD).insert(4, ' one');
      let pointerCalls = 0;
      let releaseFirst!: () => void;
      const firstHeld = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let aAtPointer!: () => void;
      const aReachedPointer = new Promise<void>((resolve) => {
        aAtPointer = resolve;
      });
      h.persistence.controls.beforePointerCommit = async () => {
        pointerCalls += 1;
        if (pointerCalls === 1) {
          aAtPointer();
          await firstHeld;
        }
      };
      const saveA = h.flow.executeSave({ pageId, userId: a.id, access: a.access, document });
      // B's save snapshots the document after more typing: a different body on the same base. Waiting for A to reach
      // its pointer write (not a fixed delay) makes sure A's request-time body was taken before the typing.
      await aReachedPointer;
      document.getText(CONTENT_FIELD).insert(0, 'changed ');
      const saveB = h.flow.executeSave({ pageId, userId: b.id, access: b.access, document });
      // A is held at its pointer write until B's save settled, so B wins and A is the different-body loser.
      const [rb] = await Promise.allSettled([saveB]);
      releaseFirst();
      const [ra] = await Promise.allSettled([saveA]);
      // B's Revision already holds all of A's: it answers both.
      expect(rb.status).toBe('fulfilled');
      expect(ra).toEqual(rb);
      expect(String((await page(pageId))?.currentRevision)).toBe((rb as PromiseFulfilledResult<{ revisionId: string }>).value.revisionId);
      expect(h.events).toHaveLength(1);
    });

    test('an external update is never coalesced nor saved over, even with the same body', async () => {
      const { fixtures, pageId, h, document, a } = await setup();
      const external = await fixtures.seedRevision(pageId, 'base');
      await models.Page.collection.updateOne(
        { _id: new Types.ObjectId(pageId) },
        { $set: { currentRevision: new Types.ObjectId(external), collabLifecycleVersion: 1 } },
      );
      await expect(h.flow.executeSave({ pageId, userId: a.id, access: a.access, document })).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(String((await page(pageId))?.currentRevision)).toBe(external);
    });

    test('checkpoints running and the next keystrokes during a save never produce a false conflict', async () => {
      const { pageId, h, document, a } = await setup();
      document.getText(CONTENT_FIELD).insert(4, ' typed');
      let checkpoints = 0;
      h.persistence.controls.beforeCheckpointCommit = async () => {
        checkpoints += 1;
        if (checkpoints === 1) {
          // A debounced store of another replica checkpoints first; the save merges it and retries.
          const other = new Y.Doc();
          other.getText(CONTENT_FIELD).insert(0, 'other replica ');
          await models.Page.collection.updateOne(
            { _id: new Types.ObjectId(pageId) },
            { $set: { yjsState: Buffer.from(Y.encodeStateAsUpdate(other)), yjsCheckpointAt: new Date() } },
          );
        }
        document.getText(CONTENT_FIELD).insert(0, 'k');
      };
      const result = await h.flow.executeSave({ pageId, userId: a.id, access: a.access, document });
      expect(String((await page(pageId))?.currentRevision)).toBe(result.revisionId);
      document.getText(CONTENT_FIELD).insert(0, 'more ');
      await expect(h.compactor.compactDocument(pageId, document, 0)).resolves.not.toBeNull();
      await expect(h.flow.executeSave({ pageId, userId: a.id, access: a.access, document })).resolves.toHaveProperty('revisionId');
    });
  });
});
