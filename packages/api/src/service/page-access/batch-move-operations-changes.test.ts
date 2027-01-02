import { Types } from 'mongoose';
import { newId } from 'src/test/authorization-fixtures';
import { crash, nextKey, pages, permissionsOf, useBatchMoveExecution } from 'src/test/batch-move-execution-fixtures';
import * as hierarchy from './hierarchy-operations';
import * as pageTransition from './page-transition';

/**
 * A batch move that meets a change while it seals its Pages: it releases every seal and moves nothing, waits for the
 * operation in its way, or keeps the seals and asks for a person.
 */
describe('batch move execution met by a change while sealing', () => {
  const { under, rowOf, execute, operationOf, expire, readable, scenario, expectFinished, expectUntouched } = useBatchMoveExecution();

  /** A change made once `members` members are sealed, while the sealing goes on. */
  const changeWhileSealing = (members: number, change: () => Promise<unknown>) => {
    const original = pageTransition.setPageAccessTransition;
    let calls = 0;
    jest.spyOn(pageTransition, 'setPageAccessTransition').mockImplementation(async (...args) => {
      const result = await original(...args);
      if (++calls === members) await change();
      return result;
    });
  };

  it.each([
    ['the content', { currentRevision: new Types.ObjectId() }],
    ['a permission field', { grant: 4 }],
  ])('releases every seal and moves nothing when %s changes while sealed (AC-13 / AC-20)', async (_label, set) => {
    const s = await scenario();
    changeWhileSealing(1, () => pages().updateOne({ _id: s.ids[3] }, { $set: set }));
    const key = nextKey();

    expect(await execute(s.moves, s.token, key)).toMatchObject({ kind: 'failed', code: 'preview-stale' });

    expect((await operationOf(key)).state).toBe('failed');
    await expectUntouched(s);
    // Apart from what this test rewrote itself, no permission field differs.
    const after = await Promise.all(s.ids.map(async (id) => permissionsOf(await rowOf(id))));
    expect(after).toEqual(s.before.map((permissions, index) => (index === 3 ? { ...permissions, ...set, currentRevision: undefined } : permissions)));
    await readable(s.ids);
  });

  it.each([
    ['before a Page seal', { module: pageTransition, name: 'clearPageAccessTransition', when: 'before' as const, call: 1 }],
    ['after a Page seal', { module: pageTransition, name: 'clearPageAccessTransition', when: 'after' as const, call: 1 }],
    ['before the stub seal', { module: hierarchy, name: 'unmarkRedirectStub', when: 'before' as const }],
    ['after the stub seal', { module: hierarchy, name: 'unmarkRedirectStub', when: 'after' as const }],
  ])('finishes releasing the seals after a stop %s is released (AC-17 / AC-20)', async (label, point) => {
    const s = await scenario();
    changeWhileSealing(1, () => pages().updateOne({ _id: s.ids[3] }, { $set: { currentRevision: new Types.ObjectId() } }));
    const injected = crash({ label, ...point });
    const key = nextKey();

    const stopped = await execute(s.moves, s.token, key).then(
      (outcome) => outcome.kind,
      () => 'thrown',
    );
    expect(['thrown', 'pending']).toContain(stopped);
    expect(injected.fired()).toBe(true);
    injected.spy.mockRestore();
    await expire(key);

    expect(await execute(s.moves, s.token, key)).toMatchObject({ kind: 'failed', code: 'preview-stale' });
    await expectUntouched(s);
    expect(await Promise.all(s.ids.map(async (id) => permissionsOf(await rowOf(id))))).toEqual(s.before);
    await readable(s.ids);
  });

  it('keeps the seals and asks for a person when a permission field changes on a sealed Page (AC-19)', async () => {
    const s = await scenario();
    changeWhileSealing(s.ids.length, () => pages().updateOne({ _id: s.ids[1] }, { $set: { grant: 4 } }));
    const key = nextKey();

    expect(await execute(s.moves, s.token, key)).toMatchObject({ kind: 'pending' });

    expect((await operationOf(key)).progress.recovery).toBe('required');
    expect((await rowOf(s.ids[1])).accessPolicyTransition).toBeTruthy();
    for (const [index, id] of s.ids.entries()) expect((await rowOf(id)).path).toBe(under(['/a', '/b', '/d', '/f'][index]));
  });

  it.each(['a Page', 'the replaced stub'])('waits while another operation holds %s, then finishes (AC-13)', async (held) => {
    const s = await scenario();
    const target = held === 'a Page' ? s.ids[3] : s.stub;
    const generation = (await pages().findOne({ _id: target }))?.accessGeneration;
    const original = pageTransition.setPageAccessTransition;
    let placed = false;
    jest.spyOn(pageTransition, 'setPageAccessTransition').mockImplementation(async (...args) => {
      if (!placed) {
        placed = true;
        await pages().updateOne(
          { _id: target },
          { $set: { accessPolicyTransition: { operationId: newId(), kind: 'hierarchy', fence: 'f'.repeat(64), sourceDigestInputs: {} } } },
        );
      }
      return original(...args);
    });
    const key = nextKey();

    expect(await execute(s.moves, s.token, key)).toMatchObject({ kind: 'pending' });
    jest.restoreAllMocks();
    await pages().updateOne({ _id: target }, { $set: { accessPolicyTransition: null, accessGeneration: generation ?? 0 } });
    if (generation === undefined) await pages().updateOne({ _id: target }, { $unset: { accessGeneration: 1 } });

    await expire(key);
    expect(await execute(s.moves, s.token, key)).toMatchObject({ kind: 'completed' });
    await expectFinished(s, key);
  });
});
