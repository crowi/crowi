import type { PolicySnapshotHead } from 'src/models/page-access-policy';
import { readCurrentPolicy, readPolicyByScope } from 'src/models/page-access-policy';
import { makeUser } from 'src/test/authorization-fixtures';
import { nextKey, permissionsOf, useBatchMoveExecution } from 'src/test/batch-move-execution-fixtures';
import { loadUser, readyPage } from 'src/test/hierarchy-fixtures';
import { crowi } from 'src/test/setup';
import { planBatchMove } from './batch-move-planner';
import { isFollowsDefaultHead } from './default-overlay';
import { ensureUserHomeAccess } from './user-home-access';

/** A user page stores only its owner's permission and takes the rest from the default, which a batch move has to read too. */
describe('batch move under a user page', () => {
  const { user, under, page, rowOf, previewToken, execute } = useBatchMoveExecution();

  beforeAll(() => {
    crowi.authorizationInvalidation = { publish: async () => undefined } as never;
  });

  /** Someone else's user page with one Page below it; the mover may manage it only through the default. */
  async function othersHome() {
    const owner = await loadUser((await makeUser(crowi))._id);
    const head = (await readPolicyByScope(crowi, { kind: 'root' })) as PolicySnapshotHead;
    const home = `/user/${owner.username}`;
    await readyPage(home, owner, { head });
    const child = await readyPage(`${home}/a`, owner, { head });
    expect(await ensureUserHomeAccess(crowi, owner.username)).toEqual({ state: 'done' });
    const followed = await readCurrentPolicy(crowi, (await rowOf(child._id)).effectiveAccessPolicyId);
    expect(followed && isFollowsDefaultHead(followed)).toBe(true);
    return { home, child };
  }

  it('moves Pages within it for someone the default lets manage them', async () => {
    const { home, child } = await othersHome();
    const before = permissionsOf(await rowOf(child._id));
    const moves = [{ from_path: `${home}/a`, to_path: `${home}/b` }];

    expect(await execute(moves, await previewToken(moves), nextKey())).toMatchObject({ kind: 'completed' });

    const moved = await rowOf(child._id);
    expect(moved.path).toBe(`${home}/b`);
    expect(permissionsOf(moved)).toEqual(before);
  });

  it('refuses a move into or out of it, which would change who can manage the Page', async () => {
    const { home } = await othersHome();
    await page('/outside');
    const moves = [
      { from_path: `${home}/a`, to_path: under('/taken') },
      { from_path: under('/outside'), to_path: `${home}/given` },
    ];

    const planned = await planBatchMove(crowi, { actor: user(), moves });

    expect(planned.ok && planned.plan.previewToken).toBeNull();
    expect(planned.ok && planned.plan.conflicts.map(({ code, entryIndexes }) => ({ code, entryIndexes }))).toEqual([
      { code: 'BATCH_MOVE_ACCESS_CHANGE', entryIndexes: [0] },
      { code: 'BATCH_MOVE_ACCESS_CHANGE', entryIndexes: [1] },
    ]);
  });
});
