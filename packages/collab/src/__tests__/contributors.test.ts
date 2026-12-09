import { createContributorsTracker } from '../contributors';

describe('createContributorsTracker', () => {
  test('record + drain returns the recorded ids and clears the set', async () => {
    const t = createContributorsTracker();
    t.record('page-a', 0, 'alice');
    t.record('page-a', 0, 'bob');
    expect((await t._peek('page-a', 0)).sort()).toEqual(['alice', 'bob']);

    expect((await t.drain('page-a', 0)).sort()).toEqual(['alice', 'bob']);
    // Second drain is empty — drain has read-and-clear semantics.
    expect(await t.drain('page-a', 0)).toEqual([]);
  });

  test('record is idempotent (Set semantics)', async () => {
    const t = createContributorsTracker();
    t.record('page-a', 0, 'alice');
    t.record('page-a', 0, 'alice');
    t.record('page-a', 0, 'alice');
    expect(await t.drain('page-a', 0)).toEqual(['alice']);
  });

  test('per-pageId isolation: page A drain does not affect page B', async () => {
    const t = createContributorsTracker();
    t.record('page-a', 0, 'alice');
    t.record('page-b', 0, 'bob');
    expect(await t.drain('page-a', 0)).toEqual(['alice']);
    expect(await t.drain('page-b', 0)).toEqual(['bob']);
  });

  test('in-process tracker separates epochs and drains asynchronously', async () => {
    const t = createContributorsTracker();
    t.record('page-a', 1, 'alice');
    t.record('page-a', 2, 'bob');
    const drained = t.drain('page-a', 2);
    expect(drained).toBeInstanceOf(Promise);
    expect(await drained).toEqual(['bob']);
    expect(await t.drain('page-a', 1)).toEqual(['alice']);
  });

  test('drain on an unseen page returns []', async () => {
    const t = createContributorsTracker();
    expect(await t.drain('never-recorded', 0)).toEqual([]);
  });

  test('empty pageId / userId are silently dropped (defensive)', async () => {
    const t = createContributorsTracker();
    t.record('', 0, 'alice');
    t.record('page-a', 0, '');
    expect(await t._peek('page-a', 0)).toEqual([]);
    expect(await t.drain('', 0)).toEqual([]);
  });

  test('clear() drops the entry of one epoch', async () => {
    const t = createContributorsTracker();
    t.record('page-a', 0, 'alice');
    await t.clear('page-a', 0);
    expect(await t.drain('page-a', 0)).toEqual([]);
  });
});
