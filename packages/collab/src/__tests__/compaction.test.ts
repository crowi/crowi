import { Types } from 'mongoose';
import * as Y from 'yjs';
import { type Compactor, createCompactor } from '../compaction';
import { createDocEpochStore } from '../doc-epoch';
import { createOnLoadDocument } from '../hooks/on-load-document';
import { createOnStoreDocument } from '../hooks/on-store-document';
import { payloadToUint8Array } from '../yjs-payload';
import { CONTENT_FIELD } from '../yjs-doc';
import { createTestPersistence, encodeYjsDelta, makeBroadcastDoc, makeFixtures } from './fixtures';
import { registerTestModels, type SmokeMongo, startInMemoryMongo, type TestModels } from './setup';

/**
 * D-6: every checkpoint is a maintenance compare-and-set that merges the existing checkpoint, the captured live
 * bytes and exactly the document epoch's journal rows, prunes only what it folded after an accepted write, and hands
 * anything it could not finish to a retry job that does not wait for new input.
 */

const textOf = (bytes: Uint8Array | null | undefined): string => {
  const doc = new Y.Doc();
  if (bytes && bytes.length > 0) Y.applyUpdate(doc, bytes);
  return doc.getText(CONTENT_FIELD).toString();
};

const docOf = (text: string): Y.Doc => {
  const doc = new Y.Doc();
  doc.getText(CONTENT_FIELD).insert(0, text);
  return doc;
};

/** A manual timer seam: scheduled callbacks run only when the test says so. */
function manualSchedule() {
  const pending: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
  return {
    pending,
    schedule: (fn: () => void, ms: number) => {
      const entry = { fn, ms, cancelled: false };
      pending.push(entry);
      return {
        cancel: () => {
          entry.cancelled = true;
        },
      };
    },
    /**
     * Fires the due callbacks and waits until the jobs they started have settled. A fired callback does not hand
     * back its job's promise, and a job's Mongo round trips can take any time on a loaded machine, so this waits for
     * the state every finished job leaves behind: it has re-armed a timer, or it is gone from `pendingJobs()`.
     */
    async runAll(compactor: Compactor) {
      const due = pending.splice(0).filter((entry) => !entry.cancelled);
      for (const entry of due) entry.fn();
      const deadline = Date.now() + 10_000;
      while (!pending.some((entry) => !entry.cancelled) && compactor.pendingJobs().length > 0) {
        if (Date.now() > deadline) throw new Error('manualSchedule.runAll: the fired jobs neither re-armed nor finished within 10s');
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    },
  };
}

describe('createCompactor', () => {
  let memMongo: SmokeMongo;
  let models: TestModels;

  beforeAll(async () => {
    memMongo = await startInMemoryMongo();
    models = registerTestModels().models;
  });
  afterAll(async () => {
    await memMongo.stop();
  });

  const pageRow = (pageId: string) => models.Page.collection.findOne({ _id: new Types.ObjectId(pageId) });
  const appendRow = (pageId: string, text: string | Buffer, epoch: number | null) =>
    models.PageYjsUpdate.collection.insertOne({
      pageId: new Types.ObjectId(pageId),
      payload: typeof text === 'string' ? encodeYjsDelta(text) : text,
      createdAt: new Date(),
      ...(epoch === null ? {} : { collabLifecycleVersion: epoch }),
    });

  describe('D-6: load/replay/count/time互換、snapshot後append保持、readonly最後接続でも受理済編集checkpoint、0 journalでも既存checkpointをmerge', () => {
    test('folds this epoch’s rows with the live bytes, prunes exactly them, and keeps a row appended after the journal snapshot', async () => {
      const fixtures = makeFixtures(models);
      const { pageId } = await fixtures.seedPage();
      await appendRow(pageId, 'journalled ', 0);
      const persistence = createTestPersistence(models);
      let lateRow: Types.ObjectId | null = null;
      persistence.controls.beforeCheckpointCommit = async () => {
        if (!lateRow) lateRow = (await appendRow(pageId, 'late', 0)).insertedId;
      };
      const compactor = createCompactor({ persistence: persistence.port });
      const result = await compactor.compactDocument(pageId, docOf('live '), 0);
      expect(result).toMatchObject({ compactedCount: 1 });
      const row = await pageRow(pageId);
      const text = textOf(payloadToUint8Array(row?.yjsState));
      expect(text).toContain('live');
      expect(text).toContain('journalled');
      expect(text).not.toContain('late');
      const remaining = await models.PageYjsUpdate.collection.find({ pageId: new Types.ObjectId(pageId) }).toArray();
      expect(remaining.map((r) => String(r._id))).toEqual([String(lateRow)]);
    });

    test('with no journal rows the existing checkpoint (another replica’s) is still merged, never overwritten', async () => {
      const fixtures = makeFixtures(models);
      const other = docOf('from replica B ');
      const { pageId } = await fixtures.seedPage({ yjsState: Buffer.from(Y.encodeStateAsUpdate(other)), yjsCheckpointAt: new Date() });
      const persistence = createTestPersistence(models);
      const compactor = createCompactor({ persistence: persistence.port });
      await compactor.compactDocument(pageId, docOf('from replica A'), 0);
      const text = textOf(payloadToUint8Array((await pageRow(pageId))?.yjsState));
      expect(text).toContain('from replica B');
      expect(text).toContain('from replica A');
    });

    test('a concurrent winner that checkpoints between this begin and commit makes it miss, and the retry merges the winner', async () => {
      const fixtures = makeFixtures(models);
      const { pageId } = await fixtures.seedPage();
      const persistence = createTestPersistence(models);
      let raced = false;
      persistence.controls.beforeCheckpointCommit = async () => {
        if (raced) return;
        raced = true;
        await models.Page.collection.updateOne(
          { _id: new Types.ObjectId(pageId) },
          { $set: { yjsState: Buffer.from(Y.encodeStateAsUpdate(docOf('winner '))), yjsCheckpointAt: new Date() } },
        );
      };
      const compactor = createCompactor({ persistence: persistence.port });
      await compactor.compactDocument(pageId, docOf('loser'), 0);
      expect(persistence.controls.checkpointCommits).toBe(2);
      const text = textOf(payloadToUint8Array((await pageRow(pageId))?.yjsState));
      expect(text).toContain('winner');
      expect(text).toContain('loser');
    });

    test('a store whose last change came from a connection that is now readonly still checkpoints the admitted edits', async () => {
      const fixtures = makeFixtures(models);
      const { pageId } = await fixtures.seedPage();
      const persistence = createTestPersistence(models);
      const docEpochs = createDocEpochStore();
      const compactor = createCompactor({ persistence: persistence.port });
      const onStore = createOnStoreDocument({ persistence: persistence.port, compactor, docEpochs });
      const doc = docOf('admitted before readonly');
      docEpochs.bindDocument(doc, 0);
      await onStore({ documentName: pageId, document: doc, lastContext: { readonly: true } } as never);
      expect(textOf(payloadToUint8Array((await pageRow(pageId))?.yjsState))).toBe('admitted before readonly');
    });

    test('the time trigger re-runs a store that wrote nothing once the last checkpoint is older than ten minutes', async () => {
      const fixtures = makeFixtures(models);
      const { pageId } = await fixtures.seedPage({ yjsCheckpointAt: new Date(Date.now() - 11 * 60 * 1000) });
      const persistence = createTestPersistence(models);
      const docEpochs = createDocEpochStore();
      const compactDocument = jest.fn().mockResolvedValue(null);
      const onStore = createOnStoreDocument({ persistence: persistence.port, compactor: { compactDocument }, docEpochs });
      const doc = docOf('x');
      docEpochs.bindDocument(doc, 0);
      await onStore({ documentName: pageId, document: doc } as never);
      expect(compactDocument).toHaveBeenCalledTimes(2);
    });

    test('an empty automatic candidate over a non-empty body is refused and nothing is pruned', async () => {
      const fixtures = makeFixtures(models);
      const { pageId } = await fixtures.seedPage();
      await fixtures.seedRevision(pageId, 'real body');
      const deletion = new Y.Doc();
      deletion.getText(CONTENT_FIELD).insert(0, 'x');
      deletion.getText(CONTENT_FIELD).delete(0, 1);
      await appendRow(pageId, Buffer.from(Y.encodeStateAsUpdate(deletion)), 0);
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const schedule = manualSchedule();
      const compactor = createCompactor({ persistence: createTestPersistence(models).port, schedule: schedule.schedule });
      const result = await compactor.compactDocument(pageId, new Y.Doc(), 0);
      warnSpy.mockRestore();
      expect(result).toBeNull();
      expect((await pageRow(pageId))?.yjsState ?? null).toBeNull();
      expect(await fixtures.countPending(pageId)).toBe(1);
      // Trying again would be refused again, until the process ends.
      expect(compactor.pendingJobs()).toEqual([]);
      expect(schedule.pending).toEqual([]);
    });

    test('a page emptied without a save: the refused checkpoint ends the job that carried it, and later text is stored', async () => {
      const fixtures = makeFixtures(models);
      const { pageId } = await fixtures.seedPage();
      await fixtures.seedRevision(pageId, 'real body');
      const persistence = createTestPersistence(models);
      const schedule = manualSchedule();
      const compactor = createCompactor({ persistence: persistence.port, schedule: schedule.schedule });
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const document = docOf('real body');
        const text = document.getText(CONTENT_FIELD);
        // A checkpoint that failed for another reason is waiting to be tried again when the text goes.
        persistence.controls.checkpointCommitFailures = 1;
        await compactor.compactDocument(pageId, document, 0);
        text.delete(0, text.length);
        await appendRow(pageId, Buffer.from(Y.encodeStateAsUpdate(document)), 0);
        await compactor.compactDocument(pageId, document, 0);
        await schedule.runAll(compactor);
        expect(compactor.pendingJobs()).toEqual([]);
        expect((await pageRow(pageId))?.yjsState ?? null).toBeNull();
        // The deletion is where it was: in the journal, for whoever opens the page within the hour.
        expect(await fixtures.countPending(pageId)).toBe(1);

        text.insert(0, 'written anew');
        expect(await compactor.compactDocument(pageId, document, 0)).not.toBeNull();
        expect(textOf(payloadToUint8Array((await pageRow(pageId))?.yjsState))).toBe('written anew');
      } finally {
        warnSpy.mockRestore();
      }
    });

    test('text that arrives while a refused checkpoint runs is not dropped with the job', async () => {
      const fixtures = makeFixtures(models);
      const { pageId } = await fixtures.seedPage();
      await fixtures.seedRevision(pageId, 'real body');
      const persistence = createTestPersistence(models);
      const schedule = manualSchedule();
      const compactor = createCompactor({ persistence: persistence.port, schedule: schedule.schedule });
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const document = new Y.Doc();
        // Becomes a job without having been refused yet.
        const begin = persistence.port.beginCheckpoint;
        persistence.port.beginCheckpoint = async () => ({ kind: 'held' });
        await compactor.compactDocument(pageId, document, 0);
        persistence.port.beginCheckpoint = begin;
        const readCanonical = persistence.port.readCanonicalRevision;
        persistence.port.readCanonicalRevision = async (snapshot) => {
          persistence.port.readCanonicalRevision = readCanonical;
          document.getText(CONTENT_FIELD).insert(0, 'typed meanwhile');
          await compactor.compactDocument(pageId, document, 0);
          return readCanonical(snapshot);
        };
        await schedule.runAll(compactor);
        await schedule.runAll(compactor);
        expect(textOf(payloadToUint8Array((await pageRow(pageId))?.yjsState))).toBe('typed meanwhile');
        expect(compactor.pendingJobs()).toEqual([]);
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe('D-6/8: rename後に旧epoch journalを残しcleanupを遅延、旧行のlate appendも混在させcount/store/retry/save前candidateを作る。新epoch行だけfold/pruneし旧checkpointは保持、旧行の本文/delete setがcheckpoint/reloadに再混入しない。missing/nullはepoch 0だけ、未来epoch/破損/選別後0件も検査', () => {
    test('after a rename, old-epoch rows (late ones included), future and corrupt rows stay out of every candidate and every prune', async () => {
      const fixtures = makeFixtures(models);
      // The rename kept the epoch-0 checkpoint; the Page is now at epoch 1.
      const kept = docOf('kept checkpoint ');
      const { pageId } = await fixtures.seedPage({ collabLifecycleVersion: 1, yjsState: Buffer.from(Y.encodeStateAsUpdate(kept)) });
      const old = (await appendRow(pageId, 'OLD-EPOCH ', 0)).insertedId;
      const legacy = (await appendRow(pageId, 'LEGACY ', null)).insertedId;
      const fresh = (await appendRow(pageId, 'NEW-EPOCH ', 1)).insertedId;
      const future = (await appendRow(pageId, 'FUTURE ', 2)).insertedId;
      const corrupt = (await appendRow(pageId, Buffer.from([255, 254, 253]), 1)).insertedId;
      const persistence = createTestPersistence(models);
      let lateOld: Types.ObjectId | null = null;
      persistence.controls.beforeCheckpointCommit = async () => {
        if (!lateOld) lateOld = (await appendRow(pageId, 'LATE-OLD ', 0)).insertedId;
      };
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const compactor = createCompactor({ persistence: persistence.port });
      const live = new Y.Doc();
      const result = await compactor.compactDocument(pageId, live, 1);
      warnSpy.mockRestore();
      expect(result?.compactedCount).toBe(1);
      const text = textOf(payloadToUint8Array((await pageRow(pageId))?.yjsState));
      expect(text).toContain('kept checkpoint');
      expect(text).toContain('NEW-EPOCH');
      for (const excluded of ['OLD-EPOCH', 'LEGACY', 'FUTURE', 'LATE-OLD']) expect(text).not.toContain(excluded);
      const remaining = (await models.PageYjsUpdate.collection.find({ pageId: new Types.ObjectId(pageId) }).toArray()).map((r) => String(r._id)).sort();
      expect(remaining).toEqual([String(old), String(legacy), String(future), String(corrupt), String(lateOld)].sort());
      expect(remaining).not.toContain(String(fresh));

      // Reloading the Page never brings the old lineage back either.
      const docEpochs = createDocEpochStore();
      const onLoad = createOnLoadDocument({
        persistence: persistence.port,
        docEpochRevisions: docEpochs,
      });
      const reloaded = makeBroadcastDoc();
      await onLoad({ documentName: pageId, document: reloaded, instance: { documents: new Map() } } as never);
      const reloadedText = reloaded.getText(CONTENT_FIELD).toString();
      expect(reloadedText).toContain('NEW-EPOCH');
      expect(reloadedText).not.toContain('OLD-EPOCH');
    });

    test('a row with no epoch is folded only on an epoch-0 page', async () => {
      const fixtures = makeFixtures(models);
      const { pageId } = await fixtures.seedPage();
      await appendRow(pageId, 'legacy row', null);
      const compactor = createCompactor({ persistence: createTestPersistence(models).port });
      expect(await compactor.compactDocument(pageId, new Y.Doc(), 0)).toMatchObject({ compactedCount: 1 });
      expect(textOf(payloadToUint8Array((await pageRow(pageId))?.yjsState))).toBe('legacy row');
    });

    test('a document captured at an epoch the Page has left writes nothing and leaves no job', async () => {
      const fixtures = makeFixtures(models);
      const { pageId } = await fixtures.seedPage({ collabLifecycleVersion: 2 });
      const compactor = createCompactor({ persistence: createTestPersistence(models).port });
      expect(await compactor.compactDocument(pageId, docOf('stale document'), 1)).toBeNull();
      expect((await pageRow(pageId))?.yjsState ?? null).toBeNull();
      expect(compactor.pendingJobs()).toEqual([]);
    });

    test('the save-linked candidate excludes other epochs as well and prunes nothing', async () => {
      const fixtures = makeFixtures(models);
      const user = await fixtures.seedUser();
      const { pageId } = await fixtures.seedPage({ collabLifecycleVersion: 1 });
      await appendRow(pageId, 'OLD ', 0);
      await appendRow(pageId, 'SAME ', 1);
      const persistence = createTestPersistence(models);
      const begun = await persistence.port.beginSave({
        pageId,
        userId: user._id.toHexString(),
        snapshot: { body: 'saved', bytes: Y.encodeStateAsUpdate(docOf('saved')), docBase: null, epoch: 1 },
      });
      if (begun.kind !== 'ok') throw new Error('begin failed');
      const compactor = createCompactor({ persistence: persistence.port });
      expect(await compactor.saveCheckpoint(pageId, begun.attempt, Y.encodeStateAsUpdate(docOf('saved')), 1)).toBe('accepted');
      const text = textOf(payloadToUint8Array((await pageRow(pageId))?.yjsState));
      expect(text).toContain('saved');
      expect(text).toContain('SAME');
      expect(text).not.toContain('OLD');
      expect(await fixtures.countPending(pageId)).toBe(2);
    });
  });

  describe('D-6: 保存がpointerを進めcheckpointがmiss→入力停止→独立timerで成功、TTL相当削除/reload後も保存後の編集を保持。inflight dirty/unload後retry/shutdown、epoch変更では旧jobを書かない', () => {
    const setupMissing = async (misses: number) => {
      const fixtures = makeFixtures(models);
      const { pageId } = await fixtures.seedPage();
      const persistence = createTestPersistence(models);
      let left = misses;
      persistence.controls.beforeCheckpointCommit = async () => {
        if (left <= 0) return;
        left -= 1;
        // A pointer-moving save checkpointed in between: the stored bytes changed under every attempt. The stamp is a
        // counter, not the clock: two attempts 1ms apart would otherwise write the same value and the CAS would match.
        await models.Page.collection.updateOne({ _id: new Types.ObjectId(pageId) }, { $set: { yjsCheckpointAt: new Date(misses - left) } });
      };
      const schedule = manualSchedule();
      const compactor: Compactor = createCompactor({ persistence: persistence.port, schedule: schedule.schedule });
      return { fixtures, pageId, persistence, schedule, compactor };
    };

    test('three misses hand the bytes to a job that succeeds on its own timer with no new input, and survives the TTL', async () => {
      const { fixtures, pageId, schedule, compactor } = await setupMissing(3);
      const live = docOf('typed after the save');
      expect(await compactor.compactDocument(pageId, live, 0)).toBeNull();
      expect(compactor.pendingJobs()).toEqual([{ pageId, epoch: 0 }]);
      expect(schedule.pending.map((entry) => entry.ms)).toEqual([5000]);
      live.destroy();
      await schedule.runAll(compactor);
      expect(compactor.pendingJobs()).toEqual([]);
      // The journal is gone (TTL), the document unloaded: the reload still has the edit.
      await models.PageYjsUpdate.collection.deleteMany({ pageId: new Types.ObjectId(pageId) });
      expect(textOf(payloadToUint8Array((await pageRow(pageId))?.yjsState))).toBe('typed after the save');
      expect(await fixtures.countPending(pageId)).toBe(0);
    });

    test('input arriving while a job exists is merged into it (dirty), never dropped', async () => {
      const { pageId, schedule, compactor } = await setupMissing(3);
      await compactor.compactDocument(pageId, docOf('first '), 0);
      const second = docOf('second');
      expect(await compactor.compactDocument(pageId, second, 0)).toBeNull();
      await schedule.runAll(compactor);
      await schedule.runAll(compactor);
      const text = textOf(payloadToUint8Array((await pageRow(pageId))?.yjsState));
      expect(text).toContain('first');
      expect(text).toContain('second');
      expect(compactor.pendingJobs()).toEqual([]);
    });

    test('a failed attempt backs off exponentially up to the ceiling', async () => {
      const { pageId, persistence, schedule, compactor } = await setupMissing(0);
      persistence.controls.checkpointCommitFailures = 100;
      await compactor.compactDocument(pageId, docOf('x'), 0);
      const delays: number[] = [];
      for (let i = 0; i < 6; i++) {
        delays.push(schedule.pending[schedule.pending.length - 1].ms);
        await schedule.runAll(compactor);
      }
      expect(delays).toEqual([5000, 10000, 20000, 40000, 60000, 60000]);
    });

    test('an epoch change ends the job without writing the old bytes into the new generation', async () => {
      const { pageId, persistence, schedule, compactor } = await setupMissing(0);
      persistence.controls.checkpointCommitFailures = 1;
      await compactor.compactDocument(pageId, docOf('old generation'), 0);
      expect(compactor.pendingJobs()).toHaveLength(1);
      await models.Page.collection.updateOne({ _id: new Types.ObjectId(pageId) }, { $set: { collabLifecycleVersion: 1 } });
      await schedule.runAll(compactor);
      expect(compactor.pendingJobs()).toEqual([]);
      expect((await pageRow(pageId))?.yjsState ?? null).toBeNull();
    });

    test('shutdown runs every pending job once more and leaves no timer armed', async () => {
      const { pageId, persistence, schedule, compactor } = await setupMissing(0);
      persistence.controls.checkpointCommitFailures = 1;
      await compactor.compactDocument(pageId, docOf('flushed at shutdown'), 0);
      await compactor.flush();
      expect(textOf(payloadToUint8Array((await pageRow(pageId))?.yjsState))).toBe('flushed at shutdown');
      expect(schedule.pending.every((entry) => entry.cancelled)).toBe(true);
    });

    test('a document has unstored changes from an update until its bytes are taken, whatever becomes of that checkpoint', async () => {
      const { pageId, persistence, compactor } = await setupMissing(0);
      const document = docOf('x');
      expect(compactor.hasUnstoredChanges(document)).toBe(false);
      compactor.noteChange(document);
      expect(compactor.hasUnstoredChanges(document)).toBe(true);
      persistence.controls.checkpointCommitFailures = 1;
      const stored = compactor.compactDocument(pageId, document, 0);
      expect(compactor.hasUnstoredChanges(document)).toBe(false);
      // Typing while it runs is not in those bytes.
      compactor.noteChange(document);
      await stored;
      expect(compactor.hasUnstoredChanges(document)).toBe(true);
      expect(compactor.pendingJobs()).toHaveLength(1);
      await compactor.flush();
    });

    test('shutdown waits for a job that is already running and runs it again for the input it received meanwhile', async () => {
      const { pageId, persistence, schedule, compactor } = await setupMissing(0);
      persistence.controls.checkpointCommitFailures = 1;
      await compactor.compactDocument(pageId, docOf('first '), 0);
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        persistence.controls.beforeCheckpointCommit = async () => {
          resolve();
          await held;
        };
      });
      schedule.pending.splice(0).forEach((entry) => entry.fn());
      await entered;
      await compactor.compactDocument(pageId, docOf('second'), 0);
      const flushed = compactor.flush();
      release();
      await flushed;
      const text = textOf(payloadToUint8Array((await pageRow(pageId))?.yjsState));
      expect(text).toContain('first');
      expect(text).toContain('second');
      expect(compactor.pendingJobs()).toEqual([]);
    });

    test('an outcome nobody could judge cleans up nothing', async () => {
      const { fixtures, pageId, persistence, compactor } = await setupMissing(0);
      await appendRow(pageId, 'row', 0);
      persistence.controls.checkpointCommitFailures = 1;
      await compactor.compactDocument(pageId, docOf('x'), 0);
      expect(await fixtures.countPending(pageId)).toBe(1);
    });
  });
});
