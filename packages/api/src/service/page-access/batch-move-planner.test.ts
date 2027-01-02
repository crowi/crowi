import { BATCH_MOVE_HIDDEN_PAGES_NOTICE, type BatchMoveEntry } from '@crowi/api-contract';
import type { Types } from 'mongoose';
import { type PolicySnapshotHead, readPolicyByScope } from 'src/models/page-access-policy';
import { binding, clearCollections, collectionOf, makeUser, newId, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import { armOff, armOn, loadUser, randomTag, rawStub, readyPage } from 'src/test/hierarchy-fixtures';
import { crowi } from 'src/test/setup';
import { type BatchMovePlan, type BatchPlanResult, planBatchMove, toBatchMovePreview } from './batch-move-planner';
import { buildMovePlan, isHierarchyBusy } from './move-preview';

/**
 * The plan of a batch move: the conflicts it lists, the chains and cycles of its mapping table, and the moves it refuses
 * because they would change who can read or edit a Page.
 */

type Actor = { _id: Types.ObjectId };

describe('batch move planner', () => {
  let alice: Actor;
  let bob: Actor;
  let root: PolicySnapshotHead;
  let tag: string;

  beforeAll(async () => {
    alice = await makeUser(crowi);
    bob = await makeUser(crowi);
    root = (await readPolicyByScope(crowi, { kind: 'root' })) as PolicySnapshotHead;
  });

  beforeEach(async () => {
    tag = `/bm-${randomTag()}`;
    await armOn('model');
  });

  afterEach(async () => {
    await armOff();
    await clearCollections('pages', 'authorizationoperations', 'pagehistoryoperations');
    await resetNonRootPolicies();
  });

  const page = (path: string, head: PolicySnapshotHead = root, owner: Actor = alice) => readyPage(`${tag}${path}`, owner, { head });

  /** A Page that is the anchor of its own policy. */
  async function anchor(path: string, bindings = [binding('user', alice._id, 'manage')]) {
    const made = await page(path);
    const head = await publishPolicy(crowi, bindings, { kind: 'page', anchorPageId: made._id });
    await collectionOf('pages').updateOne({ _id: made._id }, { $set: { effectiveAccessPolicyId: head._id, authorizationPath: made.path } });
    return { page: made, head };
  }

  const under = (path: string): string => `${tag}${path}`;
  const move = (from: string, to: string, extra: Partial<BatchMoveEntry> = {}): BatchMoveEntry => ({
    from_path: under(from),
    to_path: under(to),
    ...extra,
  });

  const run = async (moves: BatchMoveEntry[], actor: Actor = alice): Promise<BatchPlanResult> =>
    planBatchMove(crowi, { actor: await loadUser(actor._id), moves });

  const plan = async (moves: BatchMoveEntry[], actor: Actor = alice): Promise<BatchMovePlan> => {
    const result = await run(moves, actor);
    if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.refusal)}`);
    return result.plan;
  };

  const codes = (result: BatchMovePlan) => result.conflicts.map((conflict) => ({ code: conflict.code, entryIndexes: conflict.entryIndexes }));

  it('returns every kind of conflict in one answer, with no token (AC-2)', async () => {
    for (const path of ['/a', '/b', '/c', '/d', '/e', '/f', '/g', '/s1', '/s2', '/occupied', '/twin/']) await page(path);

    const result = await plan([
      move('/a', '/x'),
      move('/b', '/x'),
      move('/c', '/c2?'),
      move('/d', '/occupied'),
      move('/e', '/e/sub'),
      move('/f', '/twin'),
      move('/g', '/g1'),
      move('/g', '/g2'),
      move('/s1', '/s2'),
      move('/s2', '/s1'),
    ]);

    expect(codes(result)).toEqual(
      expect.arrayContaining([
        { code: 'BATCH_MOVE_DUPLICATE_DESTINATION', entryIndexes: [0, 1] },
        { code: 'BATCH_MOVE_INVALID_NAME', entryIndexes: [2] },
        { code: 'BATCH_MOVE_DESTINATION_OCCUPIED', entryIndexes: [3] },
        { code: 'BATCH_MOVE_DESTINATION_IN_SOURCE', entryIndexes: [4] },
        { code: 'BATCH_MOVE_DESTINATION_TWIN', entryIndexes: [5] },
        { code: 'BATCH_MOVE_DUPLICATE_SOURCE', entryIndexes: [6, 7] },
        { code: 'BATCH_MOVE_CYCLE', entryIndexes: [8, 9] },
      ]),
    );
    expect(result.conflicts).toHaveLength(7);
    expect(result.previewToken).toBeNull();
    expect(toBatchMovePreview(result)).toMatchObject({ canExecute: false, accessChange: null, previewToken: null });
    expect(result.conflicts.find((conflict) => conflict.code === 'BATCH_MOVE_DESTINATION_OCCUPIED')?.path).toBe(under('/occupied'));
  });

  it('refuses a destination with a control character or a lone surrogate, as a single move does', async () => {
    await page('/named');
    await page('/folder/child');

    for (const bad of ['\u0007', '\ud800']) {
      const result = await plan([move('/named', `/x${bad}`), move('/folder', `/y${bad}`, { include_descendants: true })]);
      expect(codes(result)).toEqual([0, 1].map((index) => ({ code: 'BATCH_MOVE_INVALID_NAME', entryIndexes: [index] })));
    }
  });

  it('accepts a chain in either order and its reverse, and refuses a stub in the middle of it (AC-3)', async () => {
    const a = await page('/A');
    const b = await page('/B');

    for (const moves of [
      [move('/A', '/B'), move('/B', '/C')],
      [move('/B', '/C'), move('/A', '/B')],
    ]) {
      const result = await plan(moves);
      expect(result.conflicts).toEqual([]);
      expect(result.previewToken).toMatch(/^v1\./);
    }

    const collided = await plan([move('/A', '/B'), move('/B', '/C', { create_redirect: true })]);
    expect(codes(collided)).toEqual([{ code: 'BATCH_MOVE_REDIRECT_COLLISION', entryIndexes: [0, 1] }]);

    // The tree the forward batch leaves, then its reverse table.
    await collectionOf('pages').updateOne({ _id: b._id }, { $set: { path: under('/C') } });
    await collectionOf('pages').updateOne({ _id: a._id }, { $set: { path: under('/B') } });
    const reverse = await plan([move('/C', '/B'), move('/B', '/A')]);
    expect(reverse.conflicts).toEqual([]);
  });

  it('refuses a swap and overlapping folder and child, but not a parent without descendants and its child (AC-4)', async () => {
    await page('/s1');
    await page('/s2');
    expect(codes(await plan([move('/s1', '/s2'), move('/s2', '/s1')]))).toEqual([{ code: 'BATCH_MOVE_CYCLE', entryIndexes: [0, 1] }]);

    await page('/p');
    await page('/p/c');
    const overlapping = await plan([move('/p', '/q', { include_descendants: true }), move('/p/c', '/r')]);
    expect(codes(overlapping)).toContainEqual({ code: 'BATCH_MOVE_OVERLAPPING_RULE', entryIndexes: [0, 1] });

    const apart = await plan([move('/p', '/q'), move('/p/c', '/r')]);
    expect(apart.conflicts).toEqual([]);
  });

  it('refuses each way a single entry would change access, naming the entry and the single-page move (AC-5)', async () => {
    await anchor('/hr');
    await page('/pub');
    const secret = await anchor('/private');
    await page('/private/child', secret.head);
    await anchor('/anc');
    await page('/dest/kid');
    await page('/tree');
    await anchor('/tree/inner');
    await page('/moved/inner/kid');

    const cases: BatchMoveEntry[] = [
      // into another scope
      move('/pub', '/hr/pub'),
      // a private anchor leaves its child behind
      move('/private', '/private2'),
      // an anchor lands over existing pages
      move('/anc', '/dest'),
      // an anchor inside the moved tree lands over an existing page
      move('/tree', '/moved', { include_descendants: true }),
    ];
    for (const entry of cases) {
      const result = await plan([entry]);
      expect({ entry: entry.from_path, codes: codes(result) }).toEqual({
        entry: entry.from_path,
        codes: [{ code: 'BATCH_MOVE_ACCESS_CHANGE', entryIndexes: [0] }],
      });
      expect(result.conflicts[0].message).toContain('single-page move');
      expect(result.conflicts[0].path).toBe(entry.to_path);
      expect(result.previewToken).toBeNull();
    }
  });

  it('refuses a landing below another entry’s anchor, with a redirect stub counted as a landing (AC-6)', async () => {
    await anchor('/team');
    await page('/open');
    const direct = await plan([move('/team', '/archive/team'), move('/open', '/archive/team/x')]);
    expect(codes(direct)).toEqual([{ code: 'BATCH_MOVE_ACCESS_CHANGE', entryIndexes: [0, 1] }]);

    await anchor('/a');
    await page('/x/y');
    const viaStub = await plan([move('/a', '/x'), move('/x/y', '/z', { create_redirect: true })]);
    expect(codes(viaStub)).toEqual([{ code: 'BATCH_MOVE_ACCESS_CHANGE', entryIndexes: [0, 1] }]);
    const withoutStub = await plan([move('/a', '/x'), move('/x/y', '/z')]);
    expect(withoutStub.conflicts).toEqual([]);
  });

  it('accepts a tree holding an anchor, and an anchor as the root of a tree, where nothing is covered (AC-7)', async () => {
    await page('/tree');
    const inner = await anchor('/tree/inner');
    await page('/tree/inner/leaf', inner.head);
    const nested = await plan([move('/tree', '/fresh', { include_descendants: true })]);
    expect(nested.conflicts).toEqual([]);
    expect(nested.movers.map((mover) => mover.expected.pointer?.toString()).sort()).toEqual(
      [root._id, inner.head._id, inner.head._id].map((id) => id.toString()).sort(),
    );

    await page('/pubparent');
    const own = await anchor('/pubparent/secret');
    await page('/pubparent/secret/leaf', own.head);
    const rooted = await plan([move('/pubparent/secret', '/elsewhere', { include_descendants: true })]);
    expect(rooted.conflicts).toEqual([]);
  });

  it('answers only the permission conflicts of what the caller cannot read, whatever else is in the request (AC-8)', async () => {
    const hidden = await publishPolicy(crowi, [binding('user', bob._id, 'manage')], { kind: 'page', anchorPageId: newId() });
    await collectionOf('pages').insertMany(
      Array.from({ length: 501 }, (_, i) => ({
        path: under(`/hidden/${i}`),
        status: 'published',
        grant: 1,
        redirectTo: null,
        effectiveAccessPolicyId: hidden._id,
        creator: bob._id,
        grantedUsers: [],
      })),
    );
    await page('/one-hidden/secret', hidden, bob);
    await page('/mine');
    await page('/occupied');

    for (const folder of ['/one-hidden', '/hidden']) {
      const result = await plan([move(folder, '/away'), move('/mine', '/occupied')]);
      expect(codes(result)).toEqual([{ code: 'BATCH_MOVE_PAGE_NOT_FOUND', entryIndexes: [0] }]);
      expect(result.conflicts[0].path).toBeNull();
      expect(result.entries[0]).toMatchObject({ pageCount: 0, redirectPaths: [] });
    }

    // A destination in an area the caller cannot read is not found, never an access change.
    const vault = await page('/vault', root, bob);
    const vaultHead = await publishPolicy(crowi, [binding('user', bob._id, 'manage')], { kind: 'page', anchorPageId: vault._id });
    await collectionOf('pages').updateOne({ _id: vault._id }, { $set: { effectiveAccessPolicyId: vaultHead._id, authorizationPath: vault.path } });
    const intoVault = await plan([move('/mine', '/vault/mine')]);
    expect(codes(intoVault)).toEqual([{ code: 'BATCH_MOVE_PAGE_NOT_FOUND', entryIndexes: [0] }]);
  });

  it('counts only the pages of a readable folder against the limit of 500 moved pages', async () => {
    await collectionOf('pages').insertMany(
      Array.from({ length: 501 }, (_, i) => ({
        path: under(`/big/${i}`),
        status: 'published',
        grant: 1,
        redirectTo: null,
        effectiveAccessPolicyId: root._id,
        creator: alice._id,
        grantedUsers: [],
      })),
    );
    expect(await run([move('/big', '/bigger')])).toEqual({ ok: false, refusal: { status: 400, code: 'BATCH_MOVE_TOO_LARGE' } });
  });

  it('rejects a malformed request before reading anything', async () => {
    const invalid = { ok: false, refusal: { status: 400, code: 'BATCH_MOVE_ENTRY_INVALID' } };
    expect(await run([])).toEqual(invalid);
    expect(await run([{ to_path: '/x' }])).toEqual(invalid);
    expect(await run([{ page_id: newId().toHexString(), from_path: '/a', to_path: '/x' }])).toEqual(invalid);
    expect(await run([{ page_id: 'nope', to_path: '/x' }])).toEqual(invalid);
    expect(await run(Array.from({ length: 101 }, () => ({ from_path: '/a', to_path: '/b' })))).toEqual(invalid);
  });

  it('replaces a destination stub only when it shares the pointer of the page landing on it (AC-25)', async () => {
    const secret = await publishPolicy(crowi, [binding('user', alice._id, 'manage')], { kind: 'page', anchorPageId: newId() });
    await page('/pub');
    await rawStub(under('/left'), under('/gone'), { head: secret });
    const refused = await plan([move('/pub', '/left')]);
    expect(codes(refused)).toEqual([{ code: 'BATCH_MOVE_ACCESS_CHANGE', entryIndexes: [0] }]);

    await rawStub(under('/open'), under('/gone'), { head: root });
    const accepted = await plan([move('/pub', '/open')]);
    expect(accepted.conflicts).toEqual([]);
    expect(accepted.stubs.map((stub) => stub.path)).toEqual([under('/open')]);
    expect(accepted.stubs[0].policyHeadRevision).toBe(root.headRevision);

    // A subtree move replaces a stub at a member’s destination under the same rule.
    await page('/tree');
    await page('/tree/child');
    await rawStub(under('/copy/child'), under('/gone'), { head: secret });
    const subtree = await plan([move('/tree', '/copy', { include_descendants: true })]);
    expect(codes(subtree)).toEqual([{ code: 'BATCH_MOVE_ACCESS_CHANGE', entryIndexes: [0] }]);
  });

  it('keeps a single move as it was without movingPageIds, and judges overlap against the one prefix of an older operation (AC-23)', async () => {
    const a = await page('/a');
    const b = await page('/b');
    const request = {
      command: 'rename' as const,
      actor: await loadUser(alice._id),
      pageId: a._id,
      oldPath: null,
      newPath: b.path,
      includeDescendants: false,
      createRedirect: false,
      strategy: null,
    };
    const alone = await buildMovePlan(crowi, request);
    expect(alone).toMatchObject({ ok: false, refusal: { status: 400, body: { error: { code: 'PAGE_EXISTS' } } } });
    const batched = await buildMovePlan(crowi, { ...request, movingPageIds: [a._id, b._id] });
    expect(batched).toMatchObject({ ok: true, plan: { occupant: null, sameScope: true } });

    await collectionOf('authorizationoperations').insertOne({
      state: 'pending',
      actorKey: newId().toHexString(),
      command: 'pages.hierarchy.test',
      idempotencyKey: newId().toHexString(),
      intent: { transition: { region: { kind: 'path-prefix', prefix: under('/held') } } },
    });
    expect(await isHierarchyBusy(crowi, [under('/elsewhere'), under('/held/child')])).toBe(true);
    expect(await isHierarchyBusy(crowi, [under('/elsewhere'), under('/held-not')])).toBe(false);
  });

  it('moves a hidden draft in a folder with it, counting only what the caller can read (AC-27)', async () => {
    await page('/folder/visible');
    await readyPage(under('/folder/draft'), bob, { head: root, status: 'draft' });
    const result = await plan([move('/folder', '/moved', { create_redirect: true })]);
    expect(result.conflicts).toEqual([]);
    expect(result.movers).toHaveLength(2);
    const preview = toBatchMovePreview(result);
    expect(preview.entries[0]).toMatchObject({ pageCount: 1, redirectPaths: [under('/folder/visible')] });
    expect(preview.limits.pages).toBe(1);
    expect(preview.notice).toBe(BATCH_MOVE_HIDDEN_PAGES_NOTICE);
  });
});
