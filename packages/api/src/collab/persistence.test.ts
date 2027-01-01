import type { CollabCheckpointAttempt, CollabPageSnapshot, CollabSaveAttempt } from '@crowi/collab';
import mongoose, { Types } from 'mongoose';
import { findReachableRevision } from 'src/service/page-access/revision-reachability';
import { loadRawPageVersionEvidence, setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { collectionOf, makeUser, newId } from 'src/test/authorization-fixtures';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';
import * as Y from 'yjs';
import { createCollabPersistenceAdapter } from './persistence';

/**
 * The collab persistence adapter (D-5..D-7, D-9) against the real Page and Revision collections:
 *   - the checkpoint compare-and-set pins the maintenance base and the exact stored checkpoint bytes and time;
 *   - the pointer write is the base-pinned protected write with Revision staging under the arm;
 *   - the R-B readers return only the snapshot's own canonical revision under its reachability.
 */

const encode = (text: string): Uint8Array => {
  const doc = new Y.Doc();
  doc.getText('content').insert(0, text);
  return Y.encodeStateAsUpdate(doc);
};
const decode = (value: unknown): string => {
  const doc = new Y.Doc();
  const bytes = value as { buffer?: Buffer } | null;
  if (bytes?.buffer) Y.applyUpdate(doc, new Uint8Array(bytes.buffer));
  return doc.getText('content').toString();
};

const pages = () => collectionOf('pages');
const revisions = () => collectionOf('revisions');
const journal = () => collectionOf('pageyjsupdates');

describe('collab persistence adapter', () => {
  let user: { _id: Types.ObjectId };
  let seq = 0;

  beforeAll(async () => {
    user = await makeUser(crowi);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
  });

  /** A published Markdown Page whose two pointers name one committed Revision. */
  const seedPage = async (body = 'base', fields: Record<string, unknown> = {}) => {
    seq += 1;
    const pageId = newId();
    const revisionId = newId();
    const path = `/collab-persistence/${seq}-${pageId.toHexString()}`;
    await revisions().insertOne({ _id: revisionId, page: pageId, path, body, format: 'markdown', author: user._id, createdAt: new Date() });
    await pages().insertOne({
      _id: pageId,
      path,
      status: 'published',
      grant: 1,
      creator: user._id,
      grantedUsers: [],
      redirectTo: null,
      revision: revisionId,
      currentRevision: revisionId,
      collabLifecycleVersion: 0,
      contentType: 'markdown',
      ...fields,
    });
    return { pageId, revisionId, hex: pageId.toHexString() };
  };

  const adapter = () => createCollabPersistenceAdapter(crowi);

  const okBegin = async (port: ReturnType<typeof adapter>, pageId: string, epoch = 0) => {
    const begun = await port.beginCheckpoint(pageId, epoch);
    if (begun.kind !== 'ok') throw new Error(`begin ${begun.kind}`);
    return begun;
  };

  describe('D-6: path/pointers/epoch/markers/authority fieldとbytes/時刻CAS、missing/null区別、同時writerのmiss→再merge、anti-shrink、DB応答喪失はcleanupゼロ', () => {
    it('writes exactly the two Yjs fields on an untouched base', async () => {
      const { hex, pageId } = await seedPage();
      const port = adapter();
      const begun = await okBegin(port, hex);
      expect(begun.state).toBeNull();
      expect(await port.commitCheckpoint(begun.attempt, encode('checkpointed'))).toEqual({ kind: 'accepted' });
      const row = await pages().findOne({ _id: pageId });
      expect(decode(row?.yjsState)).toBe('checkpointed');
      expect(row?.yjsCheckpointAt).toBeInstanceOf(Date);
      expect(row?.collabLifecycleVersion).toBe(0);
    });

    it.each([
      ['the path', { $set: { path: '/collab-persistence/moved' } }],
      ['the revision pointer', { $set: { revision: new Types.ObjectId() } }],
      ['the current pointer', { $set: { currentRevision: new Types.ObjectId() } }],
      ['the epoch', { $set: { collabLifecycleVersion: 1 } }],
      ['a history marker', { $set: { historyTransition: { operationId: 'op', kind: 'rename' } } }],
      ['an authorization marker', { $set: { accessPolicyTransition: { operationId: new Types.ObjectId(), kind: 'k', fence: 'f' } } }],
      ['the status (deleted)', { $set: { status: 'deleted' } }],
      ['the kind (artifact)', { $set: { contentType: 'artifact' } }],
      ['the stored checkpoint bytes', { $set: { yjsState: Buffer.from(encode('winner')) } }],
      ['the stored checkpoint time', { $set: { yjsCheckpointAt: new Date() } }],
    ])('misses when %s moved after the attempt began, and writes nothing', async (_label, update) => {
      const { hex, pageId } = await seedPage();
      const port = adapter();
      const begun = await okBegin(port, hex);
      await pages().updateOne({ _id: pageId }, update);
      const before = await pages().findOne({ _id: pageId });
      expect(await port.commitCheckpoint(begun.attempt, encode('stale'))).toEqual({ kind: 'skipped', reason: 'cas-miss' });
      expect(await pages().findOne({ _id: pageId })).toEqual(before);
    });

    it('is independent of who may edit: a visibility change after begin does not stop the checkpoint, which pins the final authorization fields', async () => {
      const { hex, pageId } = await seedPage();
      const port = adapter();
      const begun = await okBegin(port, hex);
      await pages().updateOne({ _id: pageId }, { $set: { grant: 4 } });
      expect(await port.commitCheckpoint(begun.attempt, encode('kept'))).toEqual({ kind: 'accepted' });
      expect(decode((await pages().findOne({ _id: pageId }))?.yjsState)).toBe('kept');
    });

    it('tells an absent checkpoint from a stored null in both directions', async () => {
      const absent = await seedPage();
      const port = adapter();
      const fromAbsent = await okBegin(port, absent.hex);
      await pages().updateOne({ _id: absent.pageId }, { $set: { yjsState: null, yjsCheckpointAt: null } });
      expect(await port.commitCheckpoint(fromAbsent.attempt, encode('x'))).toEqual({ kind: 'skipped', reason: 'cas-miss' });

      const nulled = await seedPage('base', { yjsState: null, yjsCheckpointAt: null });
      const fromNull = await okBegin(port, nulled.hex);
      await pages().updateOne({ _id: nulled.pageId }, { $unset: { yjsState: '', yjsCheckpointAt: '' } });
      expect(await port.commitCheckpoint(fromNull.attempt, encode('x'))).toEqual({ kind: 'skipped', reason: 'cas-miss' });

      const fresh = await okBegin(port, nulled.hex);
      expect(await port.commitCheckpoint(fresh.attempt, encode('y'))).toEqual({ kind: 'accepted' });
    });

    it('a concurrent writer that checkpointed first makes the stale attempt miss; the fresh attempt sees and can merge its bytes', async () => {
      const { hex, pageId } = await seedPage();
      const port = adapter();
      const loser = await okBegin(port, hex);
      const winner = await okBegin(port, hex);
      expect(await port.commitCheckpoint(winner.attempt, encode('winner'))).toEqual({ kind: 'accepted' });
      expect(await port.commitCheckpoint(loser.attempt, encode('loser'))).toEqual({ kind: 'skipped', reason: 'cas-miss' });
      const retry = await okBegin(port, hex);
      const merged = new Y.Doc();
      Y.applyUpdate(merged, retry.state as Uint8Array);
      expect(merged.getText('content').toString()).toBe('winner');
      expect(decode((await pages().findOne({ _id: pageId }))?.yjsState)).toBe('winner');
    });

    it('a transition holds the begin; a deleted, artifact or redirect Page or another epoch is gone', async () => {
      const port = adapter();
      const held = await seedPage('b', { historyTransition: { operationId: 'op', kind: 'rename' } });
      expect((await port.beginCheckpoint(held.hex, 0)).kind).toBe('held');
      for (const fields of [{ status: 'deleted' }, { contentType: 'artifact' }, { redirectTo: '/elsewhere' }]) {
        const gone = await seedPage('b', fields);
        expect((await port.beginCheckpoint(gone.hex, 0)).kind).toBe('gone');
      }
      const moved = await seedPage('b', { collabLifecycleVersion: 3 });
      expect((await port.beginCheckpoint(moved.hex, 2)).kind).toBe('gone');
    });

    it('an outcome nobody could judge throws instead of reporting either answer, and an attempt is used once', async () => {
      const { hex } = await seedPage();
      const port = adapter();
      const begun = await okBegin(port, hex);
      jest.spyOn(mongoose.model('Page'), 'updateOne').mockImplementationOnce((() => ({ exec: async () => Promise.reject(new Error('lost')) })) as never);
      await expect(port.commitCheckpoint(begun.attempt, encode('x'))).rejects.toThrow();
      await expect(port.commitCheckpoint(begun.attempt, encode('x'))).rejects.toThrow('handle');
      await expect(port.commitCheckpoint({} as CollabCheckpointAttempt, encode('x'))).rejects.toThrow('handle');
    });

    it('a second read that disagrees with the maintenance base opens no attempt from it', async () => {
      const { hex, pageId } = await seedPage();
      const port = adapter();
      const evaluator = await import('src/service/page-authorization-evaluator');
      const build = evaluator.buildRawPageWriteSnapshot;
      let calls = 0;
      jest.spyOn(evaluator, 'buildRawPageWriteSnapshot').mockImplementation((row) => {
        calls += 1;
        return build(row);
      });
      const models = await import('src/models/page');
      const read = models.readRawPageRowForAuthorization;
      let reads = 0;
      jest.spyOn(models, 'readRawPageRowForAuthorization').mockImplementation(async (c, id, opt) => {
        reads += 1;
        const row = await read(c, id, opt);
        if (reads === 1) await pages().updateOne({ _id: pageId }, { $set: { grant: 4 } });
        return row;
      });
      const begun = await port.beginCheckpoint(hex, 0);
      expect(begun.kind).toBe('ok');
      expect(calls).toBeGreaterThan(1);
      expect(reads).toBeGreaterThan(2);
    });
  });

  describe('the pointer write', () => {
    const snapshotFor = (body: string, revisionId: Types.ObjectId | null, epoch = 0) => ({
      body,
      bytes: encode(body),
      docBase: revisionId ? revisionId.toHexString() : null,
      epoch,
    });

    const begin = async (port: ReturnType<typeof adapter>, hex: string, body: string, revisionId: Types.ObjectId | null, epoch = 0) => {
      const begun = await port.beginSave({ pageId: hex, userId: user._id.toHexString(), snapshot: snapshotFor(body, revisionId, epoch) });
      if (begun.kind !== 'ok') throw new Error(`beginSave ${begun.code}`);
      return begun.attempt;
    };
    const checkpoint = async (port: ReturnType<typeof adapter>, attempt: CollabSaveAttempt, body: string) => {
      const opened = await port.beginSaveCheckpoint(attempt);
      if (opened.kind !== 'ok') throw new Error(`save checkpoint ${opened.kind}`);
      expect(await port.commitCheckpoint(opened.attempt, encode(body))).toEqual({ kind: 'accepted' });
    };
    const prepared = async (port: ReturnType<typeof adapter>, attempt: CollabSaveAttempt) => {
      const result = await port.prepareRevision(attempt, { contributors: [] });
      if (result.kind !== 'ok') throw new Error(`prepare ${result.code}`);
      return result.prepared;
    };

    describe('D-7: 全vector drift、base固定、4stage boundaryのACK喪失/supersede、orphan不可視、canonical reachability', () => {
      it.each([
        ['arm off', false],
        ['arm on', true],
      ])('%s: an accepted save moves both pointers to the candidate, never the epoch, and the Revision is readable', async (_label, armed) => {
        if (armed) await enableArmsForTest('revision-staging');
        const { hex, pageId, revisionId } = await seedPage();
        const port = adapter();
        const attempt = await begin(port, hex, 'saved body', revisionId);
        await checkpoint(port, attempt, 'saved body');
        const candidate = await prepared(port, attempt);
        const outcome = await port.commitPointer(attempt, candidate);
        if (outcome.kind !== 'accepted') throw new Error(outcome.kind);
        const row = await pages().findOne({ _id: pageId });
        expect(String(row?.revision)).toBe(outcome.committed.revisionId);
        expect(String(row?.currentRevision)).toBe(outcome.committed.revisionId);
        expect(row?.collabLifecycleVersion).toBe(0);
        const saved = await revisions().findOne({ _id: new Types.ObjectId(outcome.committed.revisionId) });
        expect(saved).toMatchObject({ body: 'saved body', page: pageId });
        expect(saved?.authorizationStage).toBeUndefined();
        // The previous canonical revision stays readable in history.
        const evidence = await loadRawPageVersionEvidence(crowi, pageId);
        if (!evidence) throw new Error('missing');
        expect(await findReachableRevision(crowi, revisionId, evidence)).not.toBeNull();
        expect(port.committedSnapshot(attempt, candidate)).toBe(outcome.committed);
      });

      it('refuses to move the pointer before the save’s own checkpoint was accepted', async () => {
        const { hex, revisionId } = await seedPage();
        const port = adapter();
        const attempt = await begin(port, hex, 'x', revisionId);
        expect(await port.commitPointer(attempt, await prepared(port, attempt))).toEqual({ kind: 'not-applied', reason: 'checkpoint-required' });
      });

      it('begins only on the request-time base: a moved pointer, another epoch or an artifact Page is a conflict', async () => {
        const { hex, revisionId } = await seedPage();
        const port = adapter();
        expect(await port.beginSave({ pageId: hex, userId: user._id.toHexString(), snapshot: snapshotFor('x', newId()) })).toEqual({
          kind: 'error',
          code: 'CONFLICT',
        });
        expect(await port.beginSave({ pageId: hex, userId: user._id.toHexString(), snapshot: snapshotFor('x', revisionId, 1) })).toEqual({
          kind: 'error',
          code: 'CONFLICT',
        });
        const artifact = await seedPage('a', { contentType: 'artifact' });
        expect(await port.beginSave({ pageId: artifact.hex, userId: user._id.toHexString(), snapshot: snapshotFor('x', artifact.revisionId) })).toEqual({
          kind: 'error',
          code: 'CONFLICT',
        });
        expect(await port.beginSave({ pageId: newId().toHexString(), userId: user._id.toHexString(), snapshot: snapshotFor('x', null) })).toEqual({
          kind: 'error',
          code: 'PAGE_NOT_FOUND',
        });
        expect(await port.beginSave({ pageId: hex, userId: newId().toHexString(), snapshot: snapshotFor('x', revisionId) })).toEqual({
          kind: 'error',
          code: 'USER_NOT_FOUND',
        });
        const hidden = await seedPage('h', { grant: 4, creator: newId() });
        expect(await port.beginSave({ pageId: hidden.hex, userId: user._id.toHexString(), snapshot: snapshotFor('x', hidden.revisionId) })).toEqual({
          kind: 'error',
          code: 'READONLY',
        });
      });

      it('a vector change between begin and commit is not applied; a moved base is not applied either', async () => {
        const vectorPage = await seedPage();
        const port = adapter();
        const attempt = await begin(port, vectorPage.hex, 'x', vectorPage.revisionId);
        await checkpoint(port, attempt, 'x');
        const candidate = await prepared(port, attempt);
        await pages().updateOne({ _id: vectorPage.pageId }, { $set: { grantedUsers: [newId()] } });
        expect(await port.commitPointer(attempt, candidate)).toEqual({ kind: 'not-applied', reason: 'vector-changed' });

        const basePage = await seedPage();
        const second = await begin(port, basePage.hex, 'y', basePage.revisionId);
        await checkpoint(port, second, 'y');
        const secondCandidate = await prepared(port, second);
        await pages().updateOne({ _id: basePage.pageId }, { $set: { currentRevision: newId(), revision: newId() } });
        expect(await port.commitPointer(second, secondCandidate)).toEqual({ kind: 'not-applied', reason: 'base-moved' });
      });

      it('arm off: a losing candidate leaves no Revision behind, whatever it lost to', async () => {
        const moved = await seedPage();
        const port = adapter();
        const loser = await begin(port, moved.hex, 'loser', moved.revisionId);
        const winner = await begin(port, moved.hex, 'winner', moved.revisionId);
        await checkpoint(port, loser, 'loser');
        await checkpoint(port, winner, 'winner');
        expect((await port.commitPointer(winner, await prepared(port, winner))).kind).toBe('accepted');
        expect(await port.commitPointer(loser, await prepared(port, loser))).toEqual({ kind: 'not-applied', reason: 'base-moved' });
        expect(await revisions().countDocuments({ page: moved.pageId, body: 'loser' })).toBe(0);
        expect(await revisions().countDocuments({ page: moved.pageId, body: 'winner' })).toBe(1);

        const vector = await seedPage();
        const attempt = await begin(port, vector.hex, 'x', vector.revisionId);
        await checkpoint(port, attempt, 'x');
        const candidate = await prepared(port, attempt);
        await pages().updateOne({ _id: vector.pageId }, { $set: { grantedUsers: [newId()] } });
        expect(await port.commitPointer(attempt, candidate)).toEqual({ kind: 'not-applied', reason: 'vector-changed' });
        expect(await revisions().countDocuments({ page: vector.pageId, body: 'x' })).toBe(0);
      });

      it('arm on: a losing candidate stays staged and is visible to no reader', async () => {
        await enableArmsForTest('revision-staging');
        const { hex, pageId, revisionId } = await seedPage();
        const port = adapter();
        const loser = await begin(port, hex, 'loser', revisionId);
        const winner = await begin(port, hex, 'winner', revisionId);
        await checkpoint(port, loser, 'loser');
        await checkpoint(port, winner, 'winner');
        const winnerOutcome = await port.commitPointer(winner, await prepared(port, winner));
        expect(winnerOutcome.kind).toBe('accepted');
        const loserOutcome = await port.commitPointer(loser, await prepared(port, loser));
        expect(loserOutcome).toEqual({ kind: 'not-applied', reason: 'base-moved' });
        const staged = await revisions()
          .find({ page: pageId, authorizationStage: { $exists: true } })
          .toArray();
        expect(staged.map((row) => row.body)).toEqual(['loser']);
        const evidence = await loadRawPageVersionEvidence(crowi, pageId);
        if (!evidence) throw new Error('missing');
        expect(await findReachableRevision(crowi, staged[0]._id, evidence)).toBeNull();
        expect(await port.readCanonicalRevision((await port.readPage(hex)) as CollabPageSnapshot)).toMatchObject({ body: 'winner' });
      });

      it('arm on: every stage boundary that lost its acknowledgement is judged from the primary', async () => {
        await enableArmsForTest('revision-staging');
        const { hex, pageId, revisionId } = await seedPage();
        const port = adapter();
        const attempt = await begin(port, hex, 'acked', revisionId);
        await checkpoint(port, attempt, 'acked');
        const candidate = await prepared(port, attempt);
        const Revision = mongoose.model('Revision');
        // insert-stage: the insert landed but its answer was lost.
        const insertOne = Revision.collection.insertOne.bind(Revision.collection);
        jest.spyOn(Revision.collection, 'insertOne').mockImplementationOnce((async (doc: unknown) => {
          await insertOne(doc as never);
          throw new Error('ack lost');
        }) as never);
        // page-cas: the compare-and-set landed but its answer was lost.
        const Page = mongoose.model('Page');
        const updateOne = Page.updateOne.bind(Page);
        jest.spyOn(Page, 'updateOne').mockImplementationOnce(((filter: unknown, update: unknown) => ({
          exec: async () => {
            await updateOne(filter as never, update as never).exec();
            throw new Error('ack lost');
          },
        })) as never);
        // publish-candidate: never applied; the canonical staged row stays reachable for the sweep.
        jest.spyOn(Revision.collection, 'updateOne').mockImplementationOnce((async () => {
          throw new Error('publish lost');
        }) as never);
        const outcome = await port.commitPointer(attempt, candidate);
        expect(outcome.kind).toBe('accepted');
        const row = await pages().findOne({ _id: pageId });
        if (outcome.kind !== 'accepted') throw new Error('not accepted');
        expect(String(row?.currentRevision)).toBe(outcome.committed.revisionId);
        const staged = await revisions().findOne({ _id: new Types.ObjectId(outcome.committed.revisionId) });
        expect(staged?.authorizationStage).toBeDefined();
        const evidence = await loadRawPageVersionEvidence(crowi, pageId);
        if (!evidence) throw new Error('missing');
        expect(await findReachableRevision(crowi, new Types.ObjectId(outcome.committed.revisionId), evidence)).not.toBeNull();
        // The adapter's own canonical read sees it too.
        const page = await port.readPage(hex);
        expect(await port.readCanonicalRevision(page as CollabPageSnapshot)).toMatchObject({ body: 'acked' });
      });

      it('refuses handles of another attempt or another adapter', async () => {
        const { hex, revisionId } = await seedPage();
        const port = adapter();
        const other = adapter();
        const attempt = await begin(port, hex, 'x', revisionId);
        const second = await begin(port, hex, 'y', revisionId);
        const candidate = await prepared(port, attempt);
        await expect(port.commitPointer(second, candidate)).rejects.toThrow('handle');
        await expect(other.commitPointer(attempt, candidate)).rejects.toThrow('handle');
        expect(() => port.committedSnapshot(second, candidate)).toThrow('handle');
      });
    });

    describe('D-5/7: A accepted後B保存、Aのevent/responseはA、save中にjournal追加して全行保全', () => {
      it('the committed page event is the accepted save’s own, even after a later save moved the pointer', async () => {
        const { hex, revisionId } = await seedPage();
        const port = adapter();
        const a = await begin(port, hex, 'A body', revisionId);
        await checkpoint(port, a, 'A body');
        const aCandidate = await prepared(port, a);
        const aOutcome = await port.commitPointer(a, aCandidate);
        if (aOutcome.kind !== 'accepted') throw new Error('A');
        const b = await begin(port, hex, 'B body', new Types.ObjectId(aOutcome.committed.revisionId));
        await checkpoint(port, b, 'B body');
        expect((await port.commitPointer(b, await prepared(port, b))).kind).toBe('accepted');
        const event = await port.committedPage(aOutcome.committed);
        expect(String((event?.revision as unknown as { _id: Types.ObjectId })._id)).toBe(aOutcome.committed.revisionId);
        expect((event?.revision as unknown as { body: string }).body).toBe('A body');
        // A's response is still A's own snapshot after B moved the pointer.
        expect(port.committedSnapshot(a, aCandidate)).toBe(aOutcome.committed);
      });

      it('a save never prunes the journal, including rows appended while it ran', async () => {
        const { hex, pageId, revisionId } = await seedPage();
        await journal().insertOne({ pageId, payload: Buffer.from(encode('before')), createdAt: new Date(), collabLifecycleVersion: 0 });
        const port = adapter();
        const attempt = await begin(port, hex, 'body', revisionId);
        await checkpoint(port, attempt, 'body');
        await journal().insertOne({ pageId, payload: Buffer.from(encode('during')), createdAt: new Date(), collabLifecycleVersion: 0 });
        expect((await port.commitPointer(attempt, await prepared(port, attempt))).kind).toBe('accepted');
        expect(await journal().countDocuments({ pageId })).toBe(2);
      });
    });
  });

  describe('D-9: arm on/off、stage-less互換、load/compaction/coalesceそれぞれcanonical・foreign・orphan・malformed stage・valid canonical stage、同一evidence/ownerとdocBase整合。coalesceはstage publish確認後だけ返し、eventは後続save後もaccepted copy。pointer/staging/reachability/cleanupの一体有効化', () => {
    it.each([
      ['arm off', false],
      ['arm on', true],
    ])('%s: the canonical committed body is read; a foreign, orphan or malformed-stage pointer reads nothing', async (_label, armed) => {
      if (armed) await enableArmsForTest('revision-staging');
      const port = adapter();
      const committed = await seedPage('canonical');
      expect(await port.readCanonicalRevision((await port.readPage(committed.hex)) as CollabPageSnapshot)).toMatchObject({ body: 'canonical' });

      const foreign = await seedPage('foreign-owner');
      await revisions().updateOne({ _id: foreign.revisionId }, { $set: { page: newId() } });
      expect(await port.readCanonicalRevision((await port.readPage(foreign.hex)) as CollabPageSnapshot)).toBeNull();

      const orphan = await seedPage('orphan');
      await pages().updateOne({ _id: orphan.pageId }, { $set: { currentRevision: newId() } });
      expect(await port.readCanonicalRevision((await port.readPage(orphan.hex)) as CollabPageSnapshot)).toBeNull();

      const malformed = await seedPage('malformed stage');
      await revisions().updateOne({ _id: malformed.revisionId }, { $set: { authorizationStage: { id: 'x' } } });
      expect(await port.readCanonicalRevision((await port.readPage(malformed.hex)) as CollabPageSnapshot)).toBeNull();

      // A well-formed stage of this Page on its canonical pointer is reachable.
      const staged = await seedPage('valid canonical stage');
      await revisions().updateOne(
        { _id: staged.revisionId },
        { $set: { authorizationStage: { id: newId(), pageId: staged.pageId, accessVectorDigest: 'd' } } },
      );
      expect(await port.readCanonicalRevision((await port.readPage(staged.hex)) as CollabPageSnapshot)).toMatchObject({ body: 'valid canonical stage' });
    });

    it('a snapshot whose pointer moved is a conflict, never a re-read of another revision', async () => {
      const { hex, pageId } = await seedPage('first');
      const port = adapter();
      const snapshot = (await port.readPage(hex)) as CollabPageSnapshot;
      const second = newId();
      await revisions().insertOne({
        _id: second,
        page: pageId,
        path: snapshot.path,
        body: 'second',
        format: 'markdown',
        author: user._id,
        createdAt: new Date(),
      });
      await pages().updateOne({ _id: pageId }, { $set: { currentRevision: second, revision: second } });
      await expect(port.readCanonicalRevision(snapshot)).rejects.toMatchObject({ code: 'collab-snapshot-conflict' });
      await expect(port.readCanonicalRevision({} as CollabPageSnapshot)).rejects.toThrow('handle');
    });

    it('coalesces only into the same-path same-epoch fresh winner with the identical body, publishing a staged winner first', async () => {
      await enableArmsForTest('revision-staging');
      const { hex, pageId, revisionId } = await seedPage('base');
      const port = adapter();
      const loser = await port.beginSave({
        pageId: hex,
        userId: user._id.toHexString(),
        snapshot: { body: 'same', bytes: encode('same'), docBase: revisionId.toHexString(), epoch: 0 },
      });
      if (loser.kind !== 'ok') throw new Error('begin');
      // The winner: a staged canonical revision with the same body.
      const winner = newId();
      const stageId = newId();
      await revisions().insertOne({
        _id: winner,
        page: pageId,
        path: '/x',
        body: 'same',
        format: 'markdown',
        author: user._id,
        createdAt: new Date(),
        authorizationStage: { id: stageId, pageId, accessVectorDigest: 'd' },
      });
      await pages().updateOne({ _id: pageId }, { $set: { currentRevision: winner, revision: winner } });
      // A doc base that did not advance to the winner is an out-of-band move: never coalesced.
      expect(await port.tryCoalesce(loser.attempt, revisionId.toHexString())).toBeNull();
      const coalesced = await port.tryCoalesce(loser.attempt, winner.toHexString());
      expect(coalesced?.revisionId).toBe(winner.toHexString());
      expect((await revisions().findOne({ _id: winner }))?.authorizationStage).toBeUndefined();
      expect((await revisions().findOne({ _id: winner }))?.contributors?.map(String)).toContain(user._id.toHexString());

      // A different body is never coalesced.
      const other = await port.beginSave({
        pageId: hex,
        userId: user._id.toHexString(),
        snapshot: { body: 'different', bytes: encode('different'), docBase: winner.toHexString(), epoch: 0 },
      });
      if (other.kind !== 'ok') throw new Error('begin');
      expect(await port.tryCoalesce(other.attempt, winner.toHexString())).toBeNull();
    });

    it('a staged winner whose publish cannot be confirmed is not coalesced', async () => {
      await enableArmsForTest('revision-staging');
      const { hex, pageId, revisionId } = await seedPage('base');
      const port = adapter();
      const loser = await port.beginSave({
        pageId: hex,
        userId: user._id.toHexString(),
        snapshot: { body: 'same', bytes: encode('same'), docBase: revisionId.toHexString(), epoch: 0 },
      });
      if (loser.kind !== 'ok') throw new Error('begin');
      const winner = newId();
      const stageId = newId();
      await revisions().insertOne({
        _id: winner,
        page: pageId,
        path: '/x',
        body: 'same',
        format: 'markdown',
        author: user._id,
        createdAt: new Date(),
        authorizationStage: { id: stageId, pageId, accessVectorDigest: 'd' },
      });
      await pages().updateOne({ _id: pageId }, { $set: { currentRevision: winner, revision: winner } });
      const Revision = mongoose.model('Revision');
      const updateOne = jest.spyOn(Revision.collection, 'updateOne').mockImplementation((async () => {
        throw new Error('publish lost');
      }) as never);
      // Reads go to the real collection, so the publish readback finds the row still staged under its own stage.
      // The spy must not call `findOne` on the collection: mongoose caches one collection object per name, so that
      // would be the spy itself, and the overflow would make the winner read fail before publish is ever tried.
      const findOne = jest.spyOn(Revision.collection, 'findOne');
      expect(await port.tryCoalesce(loser.attempt, winner.toHexString())).toBeNull();
      expect(updateOne).toHaveBeenCalledWith(expect.objectContaining({ _id: winner, 'authorizationStage.id': stageId }), expect.anything());
      expect(findOne.mock.calls.length).toBeGreaterThanOrEqual(2);
      updateOne.mockRestore();
      findOne.mockRestore();
      expect((await revisions().findOne({ _id: winner }))?.authorizationStage?.id).toEqual(stageId);
      expect((await revisions().findOne({ _id: winner }))?.contributors ?? []).toHaveLength(0);
    });
  });

  describe('RFC-0020 §1: the Revisions a Page points at, not its hint alone, keep an artifact body out of collab', () => {
    const save = (hex: string, revisionId: Types.ObjectId) => ({
      pageId: hex,
      userId: user._id.toHexString(),
      snapshot: { body: 'x', bytes: encode('x'), docBase: revisionId.toHexString(), epoch: 0 },
    });

    it.each([
      [
        'an artifact Revision behind a Markdown hint',
        async (revisionId: Types.ObjectId) => revisions().updateOne({ _id: revisionId }, { $set: { contentType: 'artifact' } }),
      ],
      ['a pointer whose Revision is missing', async (revisionId: Types.ObjectId) => revisions().deleteOne({ _id: revisionId })],
      [
        'a Revision holding an unknown kind',
        async (revisionId: Types.ObjectId) => revisions().updateOne({ _id: revisionId }, { $set: { contentType: 'html' } }),
      ],
    ])('%s: the load sees no Markdown body, a checkpoint is gone and a save is a conflict', async (_label, alter) => {
      const { hex, revisionId } = await seedPage();
      await alter(revisionId);
      const port = adapter();
      expect((await port.readPage(hex))?.contentType).toBe('artifact');
      expect((await port.beginCheckpoint(hex, 0)).kind).toBe('gone');
      expect(await port.beginSave(save(hex, revisionId))).toEqual({ kind: 'error', code: 'CONFLICT' });
    });

    it('a Markdown Page whose Revision carries no kind field stays eligible', async () => {
      const { hex } = await seedPage();
      const port = adapter();
      expect((await port.readPage(hex))?.contentType).toBe('markdown');
      expect((await port.beginCheckpoint(hex, 0)).kind).toBe('ok');
    });
  });
});
