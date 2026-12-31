import { inspect, isDeepStrictEqual } from 'node:util';
import mongoose, { Types } from 'mongoose';
import * as mentionDispatch from 'src/events/mention-dispatch';
import { creationStageDigest } from 'src/service/page-access/protected-page-write';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { binding, collectionOf, hexOf, makeUser, newId } from 'src/test/authorization-fixtures';
import { captureWarnings } from 'src/test/capture-warnings';
import { withSearchDriver } from 'src/test/reader-fixtures';
import { EXECUTION_AT, hexId, type RevisionStepOptions, TestImportRun } from 'src/test/import-fixtures';
import { interceptWrites, oid, type PageCreationActors, raw, registerPageCreationHooks } from 'src/test/import-page-helpers';
import { recordMongoOps } from 'src/test/mongo-ops';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';
import * as autoWatch from 'src/util/auto-watch';
import { closeImportAuthority, type ImportAuthority } from './authority';
import { checkRevisionAppendResume, executeRevisionAppendStep, type PlannedRevisionAppend } from './ordered-history';
import type { PlannedPageCreation } from './page-publication';

/** Appending a later version to an imported Page: what it writes, where it can stop and what it refuses. */

type Doc = Record<string, any>;

describe('ordered import history', () => {
  const actors = {} as PageCreationActors;
  registerPageCreationHooks(actors);

  beforeEach(async () => {
    await enableArmsForTest('model-authority');
  });

  const own = () => [binding('user', actors.reader._id, 'manage')];

  /** The accounts the versions are attributed to are planned (mapped) like any other person. */
  async function mapAuthor(run: TestImportRun, id: Types.ObjectId) {
    const user = (await crowi.model('User').findById(id))!;
    const step = run.mapPerson({
      userId: hexOf(id),
      username: user.username,
      name: user.name,
      email: user.email,
      status: user.status as number,
      admin: false,
    });
    expect((await run.run(step)).kind).toMatch(/applied/);
  }

  type World = { run: TestImportRun; page: PlannedPageCreation; path: string };
  async function world(options: { inherit?: boolean; path?: string; authors?: Types.ObjectId[] } = {}): Promise<World> {
    const run = new TestImportRun(crowi);
    const path = options.path ?? '/import/history';
    for (const author of options.authors ?? [actors.author._id]) await mapAuthor(run, author);
    const page = await run.page({ path, creatorId: actors.creator._id, authorId: actors.author._id, own: options.inherit ? undefined : own() });
    return { run, page, path };
  }
  /** A published page and `count` planned later versions, none of them executed. */
  async function published(count = 1, options: Parameters<typeof world>[0] = {}) {
    const w = await world(options);
    expect((await w.run.run(w.page)).kind).toBe('applied');
    const appends = Array.from({ length: count }, () => w.run.revision(w.page));
    return { ...w, appends };
  }

  const pageRow = (w: World) => raw('pages').findOne({ _id: oid(w.page.page.pageId) }) as Promise<Doc>;
  const revisionRow = (id: string) => raw('revisions').findOne({ _id: oid(id) }) as Promise<Doc | null>;
  const snapshot = async () => ({
    pages: await raw('pages').find({}).sort({ _id: 1 }).toArray(),
    revisions: await raw('revisions').find({}).sort({ _id: 1 }).toArray(),
  });

  /** Every stored value of one completed append, and the Page pointing at it. */
  async function expectAppended(w: World, step: PlannedRevisionAppend) {
    const prepared = w.run.prepared.get(step.revision.ref)!;
    const revision = (await revisionRow(step.revision.revisionId))!;
    expect(revision.authorizationStage).toBeUndefined();
    expect(hexOf(revision.page)).toBe(step.pageId);
    expect(revision.path).toBe(w.path);
    expect(revision.body).toBe(prepared.body);
    expect(hexOf(revision.author)).toBe(step.revision.authorId);
    expect(revision.createdAt.toISOString()).toBe(step.revision.createdAt);
    expect(revision.format).toBe('markdown');
    expect(revision.contentType).toBe('markdown');
    expect(revision.type).toBe('snapshot');
    expect('dateKnown' in revision ? revision.dateKnown : true).toBe(step.revision.dateKnown);
    for (const field of ['parentRevisionId', 'yjsUpdate', 'savedBy', 'message', 'editVia', 'liveWriteBase', 'renderedAst', 'rendererVersion']) {
      expect([field, field in revision]).toEqual([field, false]);
    }
    expect(revision.contributors ?? []).toEqual([]);
    expect(revision.historySequence).toBe(step.revision.sequence);
    expect(revision.historyOperationId).toBe(step.revision.historyOperationId);
    const page = await pageRow(w);
    expect(hexOf(page.revision)).toBe(step.revision.revisionId);
    expect(hexOf(page.lastUpdateUser)).toBe(step.revision.authorId);
    expect(page.updatedAt.toISOString()).toBe(step.revision.createdAt);
    expect(page.historySequence).toBe(step.revision.sequence);
    expect(page.pendingHistoryEntry ?? null).toBeNull();
    expect(page.historyTracking.trackingStartedAt.toISOString()).toBe(EXECUTION_AT);
    expect(page.currentRevision ?? null).toBeNull();
    expect(page.yjsState ?? null).toBeNull();
  }

  const runAll = async (w: World, appends: PlannedRevisionAppend[]) => {
    for (const step of appends) await expect(w.run.run(step)).resolves.toMatchObject({ kind: 'applied', targetId: step.revision.revisionId });
  };

  /** The six writes of one append, in order: stage, pointer, release, number claim, numbering, outbox. */
  const STATES = ['R-1', 'R-2', 'R-3', 'R-4', 'R-5', 'R-6'] as const;
  /** Stop the process before the `nth` write of this append, leaving the store at R-n. */
  async function stopAt(w: World, step: PlannedRevisionAppend, nth: number) {
    const stopped = interceptWrites({ at: nth, when: 'before' });
    await expect(w.run.execute(step).finally(stopped.restore)).resolves.toMatchObject({ kind: 'recovery-required' });
  }

  describe('the authority and the accepted values (AC-1)', () => {
    it('writes only for the live, writable step of this run', async () => {
      const w = await published(2);
      const [first, second] = w.appends;
      const before = await snapshot();
      const other = new TestImportRun(crowi);
      const closed = w.run.open();
      closeImportAuthority(closed);
      for (const authority of [{} as ImportAuthority, closed, other.open()]) {
        await expect(executeRevisionAppendStep(first, authority, 'apply')).resolves.toMatchObject({ kind: 'conflict', code: 'authority-invalid' });
      }
      await expect(w.run.execute({ ...first, pageId: hexId() })).resolves.toMatchObject({ kind: 'conflict', code: 'authority-invalid' });
      await expect(w.run.execute(second)).resolves.toMatchObject({ kind: 'conflict', code: 'authority-invalid' });
      w.run.verifyOnly = true;
      await expect(w.run.execute(first)).resolves.toMatchObject({ kind: 'recovery-required', code: 'operation-missing' });
      w.run.verifyOnly = false;
      await expect(w.run.execute(first, 'verify')).resolves.toMatchObject({ kind: 'recovery-required', code: 'operation-missing' });
      w.run.claimLost = true;
      await expect(w.run.execute(first)).resolves.toMatchObject({ kind: 'conflict', code: 'authority-invalid' });
      w.run.claimLost = false;
      expect(await snapshot()).toEqual(before);
    });

    it.each<[string, (w: World, step: PlannedRevisionAppend) => PlannedRevisionAppend | void]>([
      ['another author', (w, step) => void w.run.prepared.set(step.revision.ref, { ...w.run.prepared.get(step.revision.ref)!, authorId: hexId() })],
      ['another body', (w, step) => void w.run.prepared.set(step.revision.ref, { ...w.run.prepared.get(step.revision.ref)!, body: 'other' })],
      [
        'another date',
        (w, step) => void w.run.prepared.set(step.revision.ref, { ...w.run.prepared.get(step.revision.ref)!, createdAt: '2000-01-01T00:00:00.000Z' }),
      ],
      ['another parent', (_w, step) => ({ ...step, revision: { ...step.revision, parentRevisionId: hexId() } })],
      ['a skipped ordinal', (_w, step) => ({ ...step, revision: { ...step.revision, sequence: 3 } })],
      ['an unselected version', (_w, step) => ({ ...step, revision: { ...step.revision, selected: false } })],
      ['another creation', (_w, step) => ({ ...step, creationId: hexId() })],
    ])('refuses %s before any write', async (_name, edit) => {
      const w = await published(1);
      const [step] = w.appends;
      const changed = edit(w, step) ?? step;
      w.run.plan[changed.index] = changed;
      const before = await snapshot();
      await expect(w.run.execute(changed)).resolves.toMatchObject({ kind: 'conflict', code: 'plan-value-invalid' });
      expect(await snapshot()).toEqual(before);
    });

    it('refuses an author that is not what the plan made of it, before staging', async () => {
      const author = await makeUser(crowi);
      const w = await world({ authors: [actors.author._id, author._id] });
      expect((await w.run.run(w.page)).kind).toBe('applied');
      const step = w.run.revision(w.page, { authorId: author._id });
      await crowi.model('User').updateOne({ _id: author._id }, { $set: { name: 'Renamed' } });
      const before = await snapshot();
      await expect(w.run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'target-changed' });
      expect(await snapshot()).toEqual(before);
      // An author the plan never named is a wrong plan.
      w.run.plan.splice(0, 2, w.run.plan[0], { ...(w.run.plan[1] as object), kind: 'role.create' } as never);
      await expect(w.run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'plan-value-invalid' });
      expect(await snapshot()).toEqual(before);
    });

    it('accepts a created person who is still what the plan created, and refuses one who is not', async () => {
      const run = new TestImportRun(crowi);
      await mapAuthor(run, actors.author._id);
      const person = run.person();
      expect((await run.run(person)).kind).toBe('applied');
      const page = await run.page({ path: '/import/history', creatorId: actors.creator._id, authorId: actors.author._id, own: own() });
      expect((await run.run(page)).kind).toBe('applied');
      const step = run.revision(page, { authorId: oid(person.userId) });
      await crowi.model('User').updateOne({ _id: oid(person.userId) }, { $set: { name: 'Else' } });
      await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'target-changed' });
      await crowi.model('User').updateOne({ _id: oid(person.userId) }, { $set: { name: person.name } });
      await expect(run.execute(step)).resolves.toMatchObject({ kind: 'applied' });
    });
  });

  describe('the appended values (AC-2)', () => {
    it.each(['own policy', 'inherited policy'])('appends later versions with any ids, bodies and dates (%s)', async (kind) => {
      const suspended = await makeUser(crowi, { status: crowi.model('User').STATUS_SUSPENDED });
      const w = await world({ inherit: kind === 'inherited policy', authors: [actors.author._id, suspended._id] });
      expect((await w.run.run(w.page)).kind).toBe('applied');
      const same: RevisionStepOptions = { body: 'same body', createdAt: '2018-01-01T00:00:00.000Z' };
      const appends = [
        w.run.revision(w.page, { ...same, revisionId: '000000000000000000000003' }),
        w.run.revision(w.page, { ...same, revisionId: '000000000000000000000002', authorId: suspended._id }),
        w.run.revision(w.page, { revisionId: '000000000000000000000001', dateKnown: false, createdAt: '2001-02-03T04:05:06.007Z' }),
      ];
      for (const step of appends) {
        await expect(w.run.run(step)).resolves.toMatchObject({ kind: 'applied' });
        await expectAppended(w, step);
      }
      expect(await raw('revisions').countDocuments({})).toBe(4);
      const seed = (await revisionRow(w.page.seed.revisionId))!;
      expect(seed.historySequence).toBe(1);
      expect(seed.parentRevisionId).toBeNull();
      // A completed step answers again without writing.
      const writes = interceptWrites();
      for (const step of appends) {
        for (const mode of ['apply', 'verify'] as const) await expect(w.run.execute(step, mode)).resolves.toMatchObject({ kind: 'already-applied' });
      }
      writes.restore();
      expect(writes.written).toEqual([]);
    });
  });

  describe('interruptions (AC-3, AC-4, AC-17)', () => {
    it.each(STATES.map((state, index) => [state, index + 1] as const))('resumes from %s with the same ids and number', async (state, nth) => {
      for (const when of ['before', 'after'] as const) {
        const w = await published(1, { path: `/import/${state}-${when}` });
        const [step] = w.appends;
        // `after` stops right after the write that leaves the next state.
        if (when === 'before') await stopAt(w, step, nth);
        else {
          const stopped = interceptWrites({ at: nth, when: 'after' });
          await w.run.execute(step).finally(stopped.restore);
        }
        await expect(w.run.execute(w.page, 'verify')).resolves.toMatchObject({ kind: 'already-applied' });
        await expect(w.run.run(step)).resolves.toMatchObject({ kind: when === 'after' && nth === 6 ? 'already-applied' : 'applied' });
        await expectAppended(w, step);
        expect(await raw('revisions').countDocuments({ page: oid(step.pageId) })).toBe(2);
        await expect(w.run.execute(step)).resolves.toMatchObject({ kind: 'already-applied' });
        await expect(w.run.execute(w.page, 'verify')).resolves.toMatchObject({ kind: 'already-applied' });
      }
    });

    it('classifies each state on resume without writing, and refuses another index (AC-15)', async () => {
      const w = await published(2);
      const [step, next] = w.appends;
      const check = () => checkRevisionAppendResume(step, w.run.open());
      const verifies = async (expected: object) => {
        const before = await snapshot();
        const writes = interceptWrites();
        const result = await check().finally(writes.restore);
        expect(result).toEqual(expect.objectContaining(expected));
        expect(writes.written).toEqual([]);
        expect(await snapshot()).toEqual(before);
      };
      await verifies({ kind: 'untouched' });
      await stopAt(w, step, 2);
      await verifies({ kind: 'resumable' });
      await expect(checkRevisionAppendResume(next, w.run.open())).resolves.toMatchObject({ kind: 'conflict', code: 'authority-invalid' });
      await w.run.run(step);
      await expect(check()).resolves.toMatchObject({ kind: 'conflict', code: 'authority-invalid' });
      w.run.completedSteps = step.index;
      await verifies({ kind: 'complete' });
      await raw('pages').updateOne({ _id: oid(step.pageId) }, { $set: { historySequence: 9 } });
      await verifies({ kind: 'conflict', code: 'page-history-incomplete' });
    });

    it('reports resumable at each of R-2 to R-6', async () => {
      for (let nth = 2; nth <= 6; nth++) {
        const w = await published(1, { path: `/import/check-${nth}` });
        await stopAt(w, w.appends[0], nth);
        await expect(checkRevisionAppendResume(w.appends[0], w.run.open())).resolves.toEqual({ kind: 'resumable' });
        await expect(w.run.execute(w.appends[0], 'verify')).resolves.toMatchObject({
          kind: 'recovery-required',
          code: nth <= 2 ? 'operation-missing' : 'page-history-incomplete',
        });
      }
    });

    it('returns applied from the same call when a write lands and only its answer is lost (AC-18)', async () => {
      for (let nth = 1; nth <= 6; nth++) {
        const w = await published(1, { path: `/import/lost-${nth}` });
        const [step] = w.appends;
        const lost = interceptWrites({ at: nth, when: 'lost-ack' });
        await expect(w.run.execute(step).finally(lost.restore)).resolves.toMatchObject({ kind: 'applied' });
        await expectAppended(w, step);
        expect(await raw('revisions').countDocuments({ page: oid(step.pageId) })).toBe(2);
      }
    });
  });

  describe('a state the plan does not describe (AC-5)', () => {
    const edit = (collection: string, filter: (w: World, step: PlannedRevisionAppend) => Doc, update: Doc) => async (w: World, step: PlannedRevisionAppend) => {
      await raw(collection).updateOne(filter(w, step), update);
    };
    const targetOf = (_w: World, step: PlannedRevisionAppend) => ({ _id: oid(step.revision.revisionId) });
    const pageOf = (_w: World, step: PlannedRevisionAppend) => ({ _id: oid(step.pageId) });
    const seedOf = (w: World) => ({ _id: oid(w.page.seed.revisionId) });
    const headOf = (w: World) => ({ _id: oid((w.page.policy as { allocation: { policyId: string } }).allocation.policyId) });

    // `at` is the write the run stops before, so that the tampered row already exists.
    const cases: [string, number, (w: World, step: PlannedRevisionAppend) => Promise<void>, string, ('conflict' | 'recovery-required')?][] = [
      ['a stage of another id', 2, edit('revisions', targetOf, { $set: { 'authorizationStage.id': newId() } }), 'revision-stage-conflict'],
      ['a changed body', 2, edit('revisions', targetOf, { $set: { body: 'edited' } }), 'revision-stage-conflict'],
      ['a changed meta', 2, edit('revisions', targetOf, { $set: { 'meta.mentions': ['someone'] } }), 'revision-stage-conflict'],
      ['a changed author', 2, edit('revisions', targetOf, { $set: { author: newId() } }), 'revision-stage-conflict'],
      ['a changed date', 2, edit('revisions', targetOf, { $set: { createdAt: new Date() } }), 'revision-stage-conflict'],
      ['a changed seed', 1, edit('revisions', seedOf, { $set: { body: 'edited' } }), 'creation-seed-conflict'],
      ['a missing previous version', 1, async (w) => void (await raw('revisions').deleteOne(seedOf(w))), 'target-missing'],
      ['a missing page', 1, async (w, step) => void (await raw('pages').deleteOne(pageOf(w, step))), 'target-missing'],
      ['a pointer whose version is missing', 3, async (w, step) => void (await raw('revisions').deleteOne(targetOf(w, step))), 'target-missing'],
      ["a person's edit", 1, edit('pages', pageOf, { $set: { revision: newId(), updatedAt: new Date() } }), 'target-changed'],
      ['a rename', 1, edit('pages', pageOf, { $set: { path: '/import/renamed' } }), 'target-changed'],
      ['a changed status', 1, edit('pages', pageOf, { $set: { status: 'deleted' } }), 'target-changed'],
      ['a collaborative draft', 1, edit('pages', pageOf, { $set: { yjsState: Buffer.from('draft') } }), 'target-changed'],
      ['another plan digest', 1, edit('pages', pageOf, { $set: { 'creationReceipt.importOwner.planDigest': 'c'.repeat(64) } }), 'receipt-conflict'],
      ['a fenced receipt', 1, edit('pages', pageOf, { $set: { 'creationReceipt.lastFencedBy': newId() } }), 'creation-scope-changed'],
      [
        'a changed policy head',
        1,
        async (w) => void (await collectionOf('pageaccesspolicies').updateOne(headOf(w), { $inc: { authorizationEpoch: 1 } })),
        'policy-snapshot-conflict',
      ],
      [
        "another writer's outbox entry",
        1,
        edit('pages', pageOf, { $set: { pendingHistoryEntry: { entryId: newId(), type: 'content_revision' } } }),
        'page-history-incomplete',
      ],
      ['a number behind', 1, edit('pages', pageOf, { $set: { historySequence: 0 } }), 'page-history-incomplete'],
      ['a number ahead', 1, edit('pages', pageOf, { $set: { historySequence: 3 } }), 'page-history-incomplete'],
      [
        'a missing previous version and a fenced receipt, naming the missing row first',
        1,
        async (w, step) => {
          await raw('revisions').deleteOne(seedOf(w));
          await raw('pages').updateOne(pageOf(w, step), { $set: { 'creationReceipt.lastFencedBy': newId() } });
        },
        'target-missing',
      ],
    ];

    it.each(cases)('stops at %s and changes no row', async (_name, at, tamper, code) => {
      const w = await published(1);
      const [step] = w.appends;
      if (at > 1) await stopAt(w, step, at);
      await tamper(w, step);
      const before = await snapshot();
      const writes = interceptWrites();
      const result = await w.run.execute(step).finally(writes.restore);
      expect(result).toEqual({ kind: 'conflict', code, targetId: step.revision.revisionId, operationId: step.revision.historyOperationId });
      expect(writes.written).toEqual([]);
      expect(await snapshot()).toEqual(before);
    });

    it("stops when the inherited parent's policy changed", async () => {
      const run = new TestImportRun(crowi);
      await mapAuthor(run, actors.author._id);
      const parent = await run.page({ path: '/import/parent', creatorId: actors.creator._id, authorId: actors.author._id, own: own() });
      expect((await run.run(parent)).kind).toBe('applied');
      const child = await run.page({ path: '/import/parent/child', creatorId: actors.creator._id, authorId: actors.author._id });
      expect((await run.run(child)).kind).toBe('applied');
      const step = run.revision(child);
      await collectionOf('pageaccesspolicies').updateOne({ _id: oid(child.parentScope.policyId) }, { $set: { headRevision: hexId() } });
      const before = await snapshot();
      await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'creation-scope-changed' });
      expect(await snapshot()).toEqual(before);
    });

    it('reports a failing read and writes nothing while an arm is off or the pointers are held', async () => {
      const w = await published(1);
      const [step] = w.appends;
      const before = await snapshot();
      await resetArmsForTest();
      await enableArmsForTest('page-marker-producers');
      await expect(w.run.execute(step)).resolves.toMatchObject({ kind: 'recovery-required', code: 'page-permission-model-required' });
      await enableArmsForTest('model-authority');
      await raw('pointeroperationgates').updateOne({ _id: 'global' as never }, { $set: { epoch: 1, operationId: newId() } }, { upsert: true });
      await expect(w.run.execute(step)).resolves.toMatchObject({ kind: 'recovery-required', code: 'page-permission-model-required' });
      await raw('pointeroperationgates').deleteMany({});
      const read = jest.spyOn(mongoose.connection.collection('revisions'), 'findOne').mockRejectedValue(new Error('down'));
      await expect(w.run.execute(step)).resolves.toMatchObject({ kind: 'recovery-required', code: 'storage-error' });
      read.mockRestore();
      expect(await snapshot()).toEqual(before);
    });

    it('never moves the pointer back to an older version', async () => {
      const w = await published(3);
      const [first, second, third] = w.appends;
      await runAll(w, [first, second]);
      await raw('pages').updateOne(
        { _id: oid(first.pageId) },
        { $set: { revision: oid(first.revision.revisionId), updatedAt: new Date(first.revision.createdAt) } },
      );
      const before = await snapshot();
      await expect(w.run.execute(third)).resolves.toMatchObject({ kind: 'conflict', code: 'target-changed' });
      expect(await snapshot()).toEqual(before);
    });
  });

  describe('completed steps (AC-6)', () => {
    it('accepts every legal state of the version in flight and the final version', async () => {
      const w = await published(2);
      const [first, next] = w.appends;
      await runAll(w, [first]);
      await expect(w.run.execute(first, 'verify')).resolves.toMatchObject({ kind: 'already-applied' });
      for (let nth = 2; nth <= 6; nth++) {
        const fresh = await published(2, { path: `/import/flight-${nth}` });
        await runAll(fresh, [fresh.appends[0]]);
        await stopAt(fresh, fresh.appends[1], nth);
        for (const mode of ['apply', 'verify'] as const) {
          await expect(fresh.run.execute(fresh.appends[0], mode)).resolves.toMatchObject({ kind: 'already-applied' });
        }
      }
      // The version in flight is wholly written, but the run has not counted it yet.
      await expect(w.run.execute(next)).resolves.toMatchObject({ kind: 'applied' });
      await expect(w.run.execute(first, 'verify')).resolves.toMatchObject({ kind: 'already-applied' });
      w.run.completedSteps = next.index + 1;
      for (const step of [first, next]) await expect(w.run.execute(step, 'verify')).resolves.toMatchObject({ kind: 'already-applied' });
    });

    it('stops at a changed or deleted version, a left stage and a number past the plan, restoring nothing', async () => {
      const w = await published(3);
      const [first, second, third] = w.appends;
      await runAll(w, [first, second, third]);
      const stage = { id: newId(), pageId: oid(first.pageId), accessVectorDigest: 'a'.repeat(64) };
      const cases: [PlannedRevisionAppend, Doc, string, string][] = [
        [first, { $set: { body: 'edited' } }, 'conflict', 'revision-stage-conflict'],
        [first, { $set: { historySequence: 7 } }, 'conflict', 'page-history-incomplete'],
        [first, { $set: { authorizationStage: stage } }, 'conflict', 'revision-stage-conflict'],
      ];
      for (const [step, update, kind, code] of cases) {
        const filter = { _id: oid(step.revision.revisionId) };
        const original = (await raw('revisions').findOne(filter))!;
        await raw('revisions').updateOne(filter, update);
        await expect(w.run.execute(step, 'verify')).resolves.toMatchObject({ kind, code });
        await raw('revisions').replaceOne(filter, original);
      }
      // Its own stage left behind needs recovery, and is not released again.
      const filter = { _id: oid(first.revision.revisionId) };
      const planned = { id: oid(first.revision.stageId), pageId: oid(first.pageId), importCreationId: oid(first.creationId) };
      await raw('revisions').updateOne(filter, {
        $set: { authorizationStage: { ...planned, accessVectorDigest: creationStageDigest(planned.pageId, planned.importCreationId) } },
      });
      await expect(w.run.execute(first)).resolves.toMatchObject({ kind: 'recovery-required', code: 'page-history-incomplete' });
      expect((await raw('revisions').findOne(filter))!.authorizationStage).toBeDefined();
      await raw('revisions').updateOne(filter, { $unset: { authorizationStage: '' } });

      await raw('pages').updateOne({ _id: oid(first.pageId) }, { $set: { historySequence: 9 } });
      await expect(w.run.execute(first, 'verify')).resolves.toMatchObject({ kind: 'conflict', code: 'page-history-incomplete' });
      await raw('pages').updateOne({ _id: oid(first.pageId) }, { $set: { historySequence: third.revision.sequence } });
      await raw('revisions').deleteOne(filter);
      await expect(w.run.execute(first, 'verify')).resolves.toMatchObject({ kind: 'conflict', code: 'target-missing' });
      expect(await raw('revisions').findOne(filter)).toBeNull();
    });

    it('refuses a version in flight that is not as planned', async () => {
      const w = await published(2);
      const [first, next] = w.appends;
      await runAll(w, [first]);
      await stopAt(w, next, 3);
      await raw('revisions').updateOne({ _id: oid(next.revision.revisionId) }, { $set: { body: 'edited' } });
      await expect(w.run.execute(first, 'verify')).resolves.toMatchObject({ kind: 'conflict', code: 'revision-stage-conflict' });
    });
  });

  describe('effects and reports (AC-9, AC-13)', () => {
    /** Every way a save reaches beyond its own rows, watched. */
    function watchSideEffects() {
      const events = (['Activity', 'Bookmark', 'Notification', 'Page', 'User', 'Config', 'Comment'] as const).map((name) =>
        jest.spyOn(crowi.event(name), 'emit'),
      );
      const [Activity, Notification, Watcher, Backlink, Page] = [
        crowi.model('Activity'),
        crowi.model('Notification'),
        crowi.model('Watcher'),
        crowi.model('Backlink'),
        crowi.model('Page'),
      ];
      const renderer = crowi.getRenderer();
      return [
        ...events,
        jest.spyOn(Notification, 'upsertByActivity'),
        jest.spyOn(Activity, 'createByParameters'),
        jest.spyOn(Activity, 'createByPageUpdate'),
        jest.spyOn(Activity, 'createByPageMention'),
        jest.spyOn(Activity, 'startWatcherFanOut'),
        jest.spyOn(Watcher, 'upsertWatcher'),
        jest.spyOn(Watcher, 'watchByPageId'),
        jest.spyOn(autoWatch, 'autoWatchPage'),
        jest.spyOn(mentionDispatch, 'dispatchMentions'),
        jest.spyOn(Backlink, 'createBySavedPage'),
        jest.spyOn(Backlink, 'createByParameters'),
        jest.spyOn(Backlink, 'replaceSourceBacklinks'),
        jest.spyOn(renderer, 'run'),
        jest.spyOn(renderer, 'runMetadata'),
        jest.spyOn(renderer.cache, 'invalidatePage'),
        jest.spyOn(Page, 'invalidateLiveCollabDoc'),
        jest.spyOn(globalThis, 'fetch'),
      ];
    }

    it('adds only the version, changes only the Page and reaches nothing else', async () => {
      const w = await world({ authors: [actors.author._id, actors.creator._id] });
      expect((await w.run.run(w.page)).kind).toBe('applied');
      // Another author, so that the last editor is among what changes.
      const step = w.run.revision(w.page, { authorId: actors.creator._id });
      const counts = async () => {
        const collections = await mongoose.connection.db!.collections();
        return Object.fromEntries(await Promise.all(collections.map(async (c) => [c.collectionName, await c.countDocuments({})] as const)));
      };
      await crowi.drainSideEffects();
      const before = await counts();
      const pageBefore = await pageRow(w);
      const seedBefore = await revisionRow(w.page.seed.revisionId);
      const spies = watchSideEffects();
      const [index, remove, invalidatePages] = [jest.fn(), jest.fn(), jest.fn().mockResolvedValue(undefined)];
      const collab = crowi.collabAttachment;
      crowi.collabAttachment = { invalidatePages } as never;
      try {
        await withSearchDriver({ index, remove }, async () => {
          await runAll(w, [step]);
          await crowi.drainSideEffects();
        });
      } finally {
        crowi.collabAttachment = collab;
      }

      for (const spy of [...spies, index, remove, invalidatePages]) expect(spy).not.toHaveBeenCalled();
      expect(await counts()).toEqual({ ...before, revisions: before.revisions + 1 });
      const pageAfter = await pageRow(w);
      const changed = Object.keys({ ...pageBefore, ...pageAfter }).filter((key) => !isDeepStrictEqual(pageBefore[key], pageAfter[key]));
      expect(changed.sort()).toEqual(['historySequence', 'lastUpdateUser', 'revision', 'updatedAt']);
      expect(await revisionRow(w.page.seed.revisionId)).toEqual(seedBefore);
    });

    it('stops after the same state three times, reporting only fixed codes and ids', async () => {
      const w = await published(1);
      const [step] = w.appends;
      const body = w.run.prepared.get(step.revision.ref)!.body;
      const attempts: unknown[] = [];
      const insert = jest.spyOn(mongoose.connection.collection('revisions'), 'insertOne').mockImplementation(async () => {
        attempts.push(1);
        throw new Error(`driver said ${body} ${w.path} secret-token`);
      });
      const warnings = captureWarnings();
      const result = await w.run.execute(step);
      insert.mockRestore();
      expect(result).toEqual({
        kind: 'recovery-required',
        code: 'storage-error',
        targetId: step.revision.revisionId,
        operationId: step.revision.historyOperationId,
      });
      expect(attempts).toHaveLength(2);
      const logged = inspect(warnings, { depth: 8 });
      for (const secret of [body, w.path, 'secret-token', hexOf(actors.reader._id)]) expect(logged).not.toContain(secret);
    });

    it('answers model-required when the authority leaves the model', async () => {
      const w = await published(1, { inherit: true, path: '/import/inherit-legacy' });
      setRequestAuthorityForTests(crowi, { mode: 'legacy', version: 1 });
      const before = await snapshot();
      await expect(w.run.execute(w.appends[0])).resolves.toMatchObject({ kind: 'conflict', code: 'page-permission-model-required' });
      expect(await snapshot()).toEqual(before);
    });
  });

  describe('query counts (AC-16)', () => {
    // The queries by name and in order, so a count that differs shows which ones were added and after what.
    const opsOf = async (run: () => Promise<unknown>) =>
      (await recordMongoOps(run)).filter((op) => op.collection !== 'authorizationactivationstates').map((op) => `${op.collection}.${op.method}`);

    it('costs the same for the 3rd and the 50th version, whatever the accounts and pages, and reads the grants once', async () => {
      const w = await published(50);
      const { run, appends } = w;
      // One adapter, as one invocation of the runner holds.
      const authority = run.open();
      const apply = async (step: PlannedRevisionAppend) => {
        const ops = await opsOf(async () => {
          const result = await run.execute(step, 'apply', authority);
          expect(result).toMatchObject({ kind: 'applied' });
        });
        run.completedSteps = step.index + 1;
        return ops;
      };
      const measured: Record<number, string[]> = {};
      const grantsRead = (ops: string[]) => ops.filter((op) => op.startsWith('pageaccessgrants.')).length;
      const counted: number[] = [];
      for (const [position, step] of appends.entries()) {
        const ops = await apply(step);
        counted.push(grantsRead(ops));
        if (position === 2 || position === 49) measured[position] = ops;
      }
      expect(counted.reduce((total, value) => total + value, 0)).toBe(1);
      expect(measured[2].length).toBeLessThanOrEqual(60);
      expect(measured[49]).toEqual(measured[2]);

      const verify = async (step: PlannedRevisionAppend) =>
        (
          await opsOf(async () => {
            await expect(run.execute(step, 'verify', authority)).resolves.toMatchObject({ kind: 'already-applied' });
          })
        ).length;
      const third = await verify(appends[2]);
      expect(third).toBeLessThanOrEqual(8);
      expect(await verify(appends[49])).toBeLessThanOrEqual(third);

      // More accounts and another Page change neither count.
      await Promise.all(Array.from({ length: 10 }, () => makeUser(crowi)));
      const crowded = await published(3, { path: '/import/crowded' });
      const session = crowded.run.open();
      let last: string[] = [];
      for (const step of crowded.appends) {
        const ops = await opsOf(async () => {
          expect(await crowded.run.execute(step, 'apply', session)).toMatchObject({ kind: 'applied' });
        });
        crowded.run.completedSteps = step.index + 1;
        last = ops;
      }
      expect(last).toEqual(measured[2]);
      const verified = await opsOf(async () => {
        expect(await crowded.run.execute(crowded.appends[0], 'verify', session)).toMatchObject({ kind: 'already-applied' });
      });
      expect(verified.length).toBe(third);
    });
  });
});
