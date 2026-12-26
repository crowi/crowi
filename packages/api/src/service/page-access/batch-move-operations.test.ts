import { Types } from 'mongoose';
import * as batchModel from 'src/models/batch-move';
import * as historyOperation from 'src/service/page-history/operation';
import * as transition from 'src/service/page-history/transition';
import { collectionOf } from 'src/test/authorization-fixtures';
import { batchPages, crash, nextKey, pages, permissionsOf, type Row, useBatchMoveExecution } from 'src/test/batch-move-execution-fixtures';
import { acceptingDispatcher } from 'src/test/hierarchy-fixtures';
import { pushRevisionForTest } from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';
import * as searchIndex from 'src/util/page-search-index';
import { runAdminAuthorizationSweep } from './admin-sweep';
import * as planner from './batch-move-planner';
import { readPageTransitionIntent } from './page-transition';

/**
 * The execution of a batch move: it lands every Page, resumes from any stop, and whatever happens, leaves every Page
 * readable by exactly the people who could read it before. Changes met while sealing are in
 * `batch-move-operations-changes.test.ts` and a stop at each write in `batch-move-operations-stops-*.test.ts`, apart so
 * no file holds a shard.
 */

describe('batch move execution', () => {
  const { user, under, move, page, rowOf, previewToken, execute, operationOf, expire, readable, scenario, expectFinished, expectUntouched } =
    useBatchMoveExecution();

  it('records the finished rows with the Pages as they are (AC-18)', async () => {
    const s = await scenario();
    const key = nextKey();
    expect(await execute(s.moves, s.token, key)).toMatchObject({ kind: 'completed' });
    await expectFinished(s, key);
    const operation = await operationOf(key);
    const rows = await batchPages().find({ batchId: operation._id }).toArray();
    for (const row of rows as Row[]) {
      if (row.role === 'stub') {
        expect(row).toMatchObject({ status: 'deleted', post: null });
        continue;
      }
      const current = await rowOf(row.pageId);
      expect(row.status).toBe('released');
      expect(row.post).toMatchObject({ path: current.path, generation: current.accessGeneration, status: current.status });
      expect(String(row.post.pointer)).toBe(String(current.effectiveAccessPolicyId));
      expect(String(row.post.revision)).toBe(String(current.revision));
      expect(current.collabLifecycleVersion).toBe(row.expected.collabLifecycleVersion + 1);
    }
  });

  it('resumes by the sweep once a lease ran out (AC-16)', async () => {
    const s = await scenario();
    const key = nextKey();
    const injected = crash({ label: 'mid', module: transition, name: 'enterJointTransition', when: 'after', call: 1 });
    await expect(execute(s.moves, s.token, key)).rejects.toThrow('crash');
    injected.spy.mockRestore();
    await expire(key);

    await runAdminAuthorizationSweep(crowi, acceptingDispatcher());
    await expectFinished(s, key);
  });

  it('ends failed without moving anything when its rows were never written', async () => {
    const s = await scenario();
    const key = nextKey();
    const injected = crash({ label: 'rows', module: batchModel, name: 'createBatchMoveRows', when: 'before' });
    await expect(execute(s.moves, s.token, key)).rejects.toThrow('crash');
    injected.spy.mockRestore();
    await expire(key);

    expect(await execute(s.moves, s.token, key)).toMatchObject({ kind: 'failed', code: 'preview-stale' });
    await expectUntouched(s);
    expect(await Promise.all(s.ids.map(async (id) => permissionsOf(await rowOf(id))))).toEqual(s.before);
    await readable(s.ids);
  });

  it('keeps every seal when the search fails and continues after the cursor (AC-15)', async () => {
    const s = await scenario();
    const original = searchIndex.indexPageInSearchByIdStrict;
    const indexed: string[] = [];
    let failing = true;
    jest.spyOn(searchIndex, 'indexPageInSearchByIdStrict').mockImplementation(async (...args) => {
      if (failing && indexed.length === 2) return { ok: false, reason: 'SEARCH_UNAVAILABLE' } as never;
      indexed.push(String(args[1]));
      return original(...args);
    });
    const key = nextKey();

    expect(await execute(s.moves, s.token, key)).toMatchObject({ kind: 'pending' });
    for (const id of s.ids) expect((await rowOf(id)).accessPolicyTransition).toBeTruthy();
    const done = [...indexed];

    failing = false;
    await expire(key);
    expect(await execute(s.moves, s.token, key)).toMatchObject({ kind: 'completed' });
    // The two Pages already indexed are not indexed again by the marked-Page barrier.
    expect(indexed.filter((id) => done.includes(id))).toHaveLength(done.length);
    await expectFinished(s, key);
  });

  it('gives its lease back at the deadline, takes over at once on a resend, and refuses another body (AC-15)', async () => {
    const s = await scenario();
    const realNow = Date.now.bind(Date);
    const original = planner.planBatchMove;
    let calls = 0;
    jest.spyOn(planner, 'planBatchMove').mockImplementation(async (...args) => {
      const result = await original(...args);
      // The second plan is the re-check under the gate: the clock passes the request budget there.
      if (++calls === 2) jest.spyOn(Date, 'now').mockImplementation(() => realNow() + 60_000);
      return result;
    });
    const key = nextKey();

    expect(await execute(s.moves, s.token, key)).toMatchObject({ kind: 'pending', retryAt: null });
    expect((await operationOf(key)).progress.extensionSealed).toBe(true);
    jest.restoreAllMocks();

    expect(await execute([...s.moves].reverse(), s.token, key)).toEqual({ kind: 'idempotency-conflict' });
    const replanned = jest.spyOn(planner, 'planBatchMove');
    expect(await execute(s.moves, s.token, key)).toMatchObject({ kind: 'completed' });
    expect(replanned).not.toHaveBeenCalled();
    await expectFinished(s, key);
  });

  it('replays a finished batch without planning again', async () => {
    const s = await scenario();
    const key = nextKey();
    await execute(s.moves, s.token, key);
    const replanned = jest.spyOn(planner, 'planBatchMove');
    expect(await execute(s.moves, s.token, key)).toMatchObject({ kind: 'completed' });
    expect(replanned).not.toHaveBeenCalled();
  });

  it('moves a batch back over the redirect stub the first one left (AC-11)', async () => {
    const a = await page('/a');
    const forward = [move('/a', '/b', { create_redirect: true })];
    expect(await execute(forward, await previewToken(forward), nextKey())).toMatchObject({ kind: 'completed' });

    const back = [move('/b', '/a')];
    const key = nextKey();
    expect(await execute(back, await previewToken(back), key)).toMatchObject({ kind: 'completed' });

    expect((await rowOf(a._id)).path).toBe(under('/a'));
    expect(await pages().countDocuments({ path: under('/a') })).toBe(1);
    await readable([a._id]);
  });

  it('reindexes, re-registers relative backlinks by the new path, and advances the collab version (AC-10)', async () => {
    const source = await page('/docs/from');
    const oldSibling = await page('/docs/sibling');
    const newSibling = await page('/moved/sibling');
    const revision = await crowi.model('Revision').prepareRevision(source, '[s](./sibling)', user(), { format: 'markdown' });
    await pushRevisionForTest(source, revision, user());
    const version = (await rowOf(source._id)).collabLifecycleVersion ?? 0;
    const indexed = jest.spyOn(searchIndex, 'indexPageInSearchByIdStrict');
    const moves = [move('/docs/from', '/moved/from')];

    expect(await execute(moves, await previewToken(moves), nextKey())).toMatchObject({ kind: 'completed' });

    expect((await rowOf(source._id)).collabLifecycleVersion).toBe(version + 1);
    expect(indexed.mock.calls.map((call) => call[1])).toContain(String(source._id));
    const backlinks = async () =>
      (
        await collectionOf('backlinks' as never)
          .find({ fromPage: source._id })
          .toArray()
      ).map((row: Row) => String(row.page));
    for (let attempt = 0; attempt < 100 && !(await backlinks()).includes(String(newSibling._id)); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(await backlinks()).toEqual([String(newSibling._id)]);
    expect(await backlinks()).not.toContain(String(oldSibling._id));
  });

  describe('a release whose records were lost (AC-26)', () => {
    const untrack = (id: Types.ObjectId) => pages().updateOne({ _id: id }, { $unset: { historyTracking: 1 } });
    const save = (id: Types.ObjectId) => pages().updateOne({ _id: id }, { $set: { historyTracking: { state: 'ready' } } });

    async function single(options: { untracked: boolean }) {
      const a = await page('/a');
      if (options.untracked) await untrack(a._id);
      const moves = [move('/a', '/b')];
      return { a, moves, token: await previewToken(moves), key: nextKey() };
    }

    const childOf = async () => (await collectionOf('pagehistoryoperations').findOne({ command: 'hierarchy_subtree_rename_member' })) as Row;

    it('completes a tracked Page by its history event', async () => {
      const { a, moves, token, key } = await single({ untracked: false });
      const injected = crash({ label: 'after release', module: transition, name: 'exitJointTransition', when: 'after' });
      await expect(execute(moves, token, key)).rejects.toThrow('crash');
      injected.spy.mockRestore();
      await expire(key);

      expect(await execute(moves, token, key)).toMatchObject({ kind: 'completed' });
      expect((await childOf()).jointProgress).toMatchObject({ released: true, eventless: false });
      await readable([a._id]);
    });

    it('completes a Page without history that was saved before the resume', async () => {
      const { a, moves, token, key } = await single({ untracked: true });
      const injected = crash({ label: 'after release', module: transition, name: 'exitJointTransition', when: 'after' });
      await expect(execute(moves, token, key)).rejects.toThrow('crash');
      injected.spy.mockRestore();
      await save(a._id);
      await expire(key);

      expect(await execute(moves, token, key)).toMatchObject({ kind: 'completed' });
      expect((await childOf()).jointProgress).toMatchObject({ released: true, eventless: true });
      await readable([a._id]);
    });

    it.each(['before', 'after'] as const)('completes a Page without history after a stop %s the untracked release is recorded', async (when) => {
      const { a, moves, token, key } = await single({ untracked: true });
      const injected = crash({
        label: 'untracked record',
        module: historyOperation,
        name: 'recordJointChildProgress',
        when,
        match: ([, , patch]) => 'releaseUntracked' in patch,
      });
      await expect(execute(moves, token, key)).rejects.toThrow('crash');
      expect(injected.fired()).toBe(true);
      injected.spy.mockRestore();
      await expire(key);

      expect(await execute(moves, token, key)).toMatchObject({ kind: 'completed' });
      expect((await childOf()).jointProgress).toMatchObject({ released: true, eventless: true });
      await readable([a._id]);
    });

    it('completes after a second stop right after the cleanup recorded it', async () => {
      const { a, moves, token, key } = await single({ untracked: true });
      const first = crash({ label: 'after release', module: transition, name: 'exitJointTransition', when: 'after' });
      await expect(execute(moves, token, key)).rejects.toThrow('crash');
      first.spy.mockRestore();
      await expire(key);
      const second = crash({ label: 'after cleanup row', module: batchModel, name: 'updateBatchMovePage', when: 'after' });
      await expect(execute(moves, token, key)).rejects.toThrow('crash');
      second.spy.mockRestore();
      await save(a._id);
      await expire(key);

      expect(await execute(moves, token, key)).toMatchObject({ kind: 'completed' });
      await readable([a._id]);
    });

    it('stays pending when neither the evidence nor the record proves the release', async () => {
      const { a, moves, token, key } = await single({ untracked: false });
      const injected = crash({ label: 'before release', module: transition, name: 'exitJointTransition', when: 'before' });
      await expect(execute(moves, token, key)).rejects.toThrow('crash');
      injected.spy.mockRestore();
      // Unsealed by something else, without a history entry.
      await pages().updateOne({ _id: a._id }, { $set: { accessPolicyTransition: null }, $inc: { accessGeneration: 1 } });
      await expire(key);

      expect(await execute(moves, token, key)).toMatchObject({ kind: 'pending' });
      expect((await operationOf(key)).state).toBe('pending');
    });
  });

  it('keeps the operation small and free of per-Page lists (AC-21)', async () => {
    const s = await scenario();
    const key = nextKey();
    await execute(s.moves, s.token, key);
    const operation = await operationOf(key);
    expect(readPageTransitionIntent(operation as never)).toBeTruthy();
    expect(JSON.stringify([operation.intent, operation.progress, operation.result])).not.toContain(String(s.ids[0]));
    expect(operation.result).toMatchObject({ kind: 'applied', command: 'batch-move', entryCount: 4, pageCount: 4 });
  });
});
