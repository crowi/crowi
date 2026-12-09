import type { Types } from 'mongoose';
import { readPolicyByScope } from 'src/models/page-access-policy';
import { binding, clearCollections, collectionOf, makeUser, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import { armOff, armOn, confirmationOf, loadUser, pagesUnder, planFor, randomTag, readyPage, runHierarchyCommand } from 'src/test/hierarchy-fixtures';
import { crowi } from 'src/test/setup';
import * as movePreview from './move-preview';
import { buildMovePlan, type MovePlanRequest } from './move-preview';

/**
 * Where a subtree move lands under model authority: no moved Page may arrive in an area another Page's policy governs,
 * no moved anchor may take over Pages that stay, and a Page the caller cannot read is never named.
 */

type Actor = { _id: Types.ObjectId };
type Bindings = Parameters<typeof publishPolicy>[1];

/** Make an existing Page the anchor of its own policy. */
async function anchorOn(page: { _id: Types.ObjectId; path: string }, bindings: Bindings) {
  const head = await publishPolicy(crowi, bindings, { kind: 'page', anchorPageId: page._id });
  await collectionOf('pages').updateOne({ _id: page._id }, { $set: { effectiveAccessPolicyId: head._id, authorizationPath: page.path } });
  return head;
}

const folderMove = (actor: Actor, oldPath: string, newPath: string) => ({
  command: 'subtree-rename' as const,
  actor,
  pageId: null,
  oldPath,
  newPath,
  includeDescendants: true,
  createRedirect: false,
  strategy: null,
});

const treeMove = (actor: Actor, pageId: Types.ObjectId, newPath: string) => ({ ...folderMove(actor, '', newPath), pageId, oldPath: null });

type Move = Omit<MovePlanRequest, 'actor'> & { actor: Actor };

const build = async (move: Move) => buildMovePlan(crowi, { ...move, actor: await loadUser(move.actor._id) });

const execute = async (move: Move) => runHierarchyCommand({ ...move, ...confirmationOf(await planFor(move)) });

const treeRefusal = (message: string, reason: string, paths: string[]) => ({
  ok: false,
  refusal: {
    status: 400,
    body: { error: { code: 'PAGE_RENAME_TREE_FAILED', message, conflicts: paths.map((path) => ({ path, reasons: [reason] })) } },
  },
});

const scopeRefusal = (...paths: string[]) =>
  treeRefusal('Some pages would land in an area that has its own access policy. Move them separately.', 'DESTINATION_SCOPE_DIFFERS', paths);

const occupiedRefusal = (...paths: string[]) => treeRefusal('Some pages cannot be moved to the destination path.', 'rename_tree.error.already_exists', paths);

const HIDDEN = { ok: false, refusal: { status: 404 } };

describe('move landing scope', () => {
  let alice: Actor;
  let mallory: Actor;
  let root: Awaited<ReturnType<typeof readPolicyByScope>>;
  let rootPolicy: string;

  beforeAll(async () => {
    alice = await makeUser(crowi);
    mallory = await makeUser(crowi);
    root = await readPolicyByScope(crowi, { kind: 'root' });
    rootPolicy = String(root?._id);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await armOff();
    await clearCollections('pages', 'authorizationoperations', 'pagehistoryoperations');
    await resetNonRootPolicies();
  });

  /** `/hr/salaries` is an area of its own; mallory holds `/x/salaries/2026` outside it. */
  async function salaries(areaBindings: Bindings = [binding('user', alice._id, 'manage')]) {
    const tag = randomTag();
    const hr = `/hr-${tag}`;
    const x = `/x-${tag}`;
    const area = await plain(`${hr}/salaries`, alice);
    const top = await plain(x, mallory);
    const leaf = await plain(`${x}/salaries/2026`, mallory);
    const head = await anchorOn(area, areaBindings);
    return { tag, hr, x, area, top, leaf, head };
  }

  /** A Page following the wiki-wide default. */
  async function plain(path: string, user: Actor, options: Parameters<typeof readyPage>[2] = {}) {
    return readyPage(path, user, { head: root, ...options });
  }

  it('refuses a subtree move whose descendant lands in a narrower area the caller cannot read', async () => {
    const { hr, top, leaf } = await salaries();
    await armOn('model');
    const move = treeMove(mallory, top._id, hr);
    expect(await build(move)).toEqual(HIDDEN);
    const outcome = await runHierarchyCommand(move);
    expect(outcome).toEqual({ kind: 'refused', refusal: { status: 404 } });
    const stored = await collectionOf('pages').findOne({ _id: leaf._id });
    expect(stored?.path).toBe(leaf.path);
    expect(String(stored?.effectiveAccessPolicyId)).toBe(rootPolicy);
  });

  it('refuses the same landing for a folder moved by path onto an existing page', async () => {
    const { hr, x, top, leaf } = await salaries();
    await plain(hr, alice);
    await collectionOf('pages').deleteOne({ _id: top._id });
    await armOn('model');
    const move = folderMove(mallory, x, hr);
    expect(await build(move)).toEqual(HIDDEN);
    expect(await runHierarchyCommand(move)).toEqual({ kind: 'refused', refusal: { status: 404 } });
    expect((await collectionOf('pages').findOne({ _id: leaf._id }))?.path).toBe(leaf.path);
  });

  it('lists the landing path for callers who can read the area, with or without edit', async () => {
    const reader = await makeUser(crowi);
    const editor = await makeUser(crowi);
    const { hr, top, leaf } = await salaries([binding('user', alice._id, 'manage'), binding('user', reader._id, 'read'), binding('user', editor._id, 'edit')]);
    await armOn('model');
    const landing = `${hr}/salaries/2026`;
    expect(await build(treeMove(reader, top._id, hr))).toEqual(scopeRefusal(landing));
    expect(await build(treeMove(editor, top._id, hr))).toEqual(scopeRefusal(landing));

    // A moved anchor landing below another area is refused the same way.
    await anchorOn(leaf, [binding('user', editor._id, 'manage')]);
    expect(await build(treeMove(editor, top._id, hr))).toEqual(scopeRefusal(landing));
  });

  it('keeps moves without a foreign anchor below the destination unchanged', async () => {
    const tag = randomTag();
    const plainTop = await plain(`/p-${tag}`, mallory);
    await plain(`/p-${tag}/child`, mallory);
    const besideTop = await plain(`/q-${tag}`, mallory);
    await plain(`/q-${tag}/child`, mallory);
    const other = await plain(`/dest-${tag}/other`, alice);
    const otherHead = await anchorOn(other, [binding('user', alice._id, 'manage')]);
    const aTop = await plain(`/a-${tag}`, mallory);
    const inner = await plain(`/a-${tag}/b`, mallory);
    const innerHead = await anchorOn(inner, [binding('user', mallory._id, 'manage')]);
    await armOn('model');

    expect(await execute(treeMove(mallory, plainTop._id, `/free-${tag}`))).toMatchObject({ kind: 'completed' });
    expect(await execute(treeMove(mallory, besideTop._id, `/dest-${tag}`))).toMatchObject({ kind: 'completed' });
    expect(await execute(treeMove(mallory, aTop._id, `/a-${tag}/sub`))).toMatchObject({ kind: 'completed' });

    const pointers = async (prefix: string) =>
      Object.fromEntries(Object.entries(await pagesUnder(prefix)).map(([path, row]) => [path, String(row.effectiveAccessPolicyId)]));
    expect(await pointers(`/free-${tag}`)).toEqual({ [`/free-${tag}`]: rootPolicy, [`/free-${tag}/child`]: rootPolicy });
    expect(await pointers(`/dest-${tag}`)).toEqual({
      [`/dest-${tag}`]: rootPolicy,
      [`/dest-${tag}/child`]: rootPolicy,
      [`/dest-${tag}/other`]: String(otherHead._id),
    });
    expect(await pointers(`/a-${tag}/sub`)).toEqual({ [`/a-${tag}/sub`]: rootPolicy, [`/a-${tag}/sub/b`]: String(innerHead._id) });
  });

  it('answers a hidden non-moving occupant with 404 and keeps moving occupants listed', async () => {
    const tag = randomTag();
    const top = await plain(`/x-${tag}`, mallory);
    await plain(`/x-${tag}/child`, mallory);
    const occupant = await plain(`/dest-${tag}/child`, alice, { status: 'draft' });
    const own = await plain(`/a-${tag}`, mallory);
    await plain(`/a-${tag}/b`, mallory);
    await armOn('model');

    const move = treeMove(mallory, top._id, `/dest-${tag}`);
    expect(await build(move)).toEqual(HIDDEN);
    await collectionOf('pages').updateOne({ _id: occupant._id }, { $set: { status: 'published' } });
    expect(await build(move)).toEqual(occupiedRefusal(`/dest-${tag}/child`));

    expect(await build(treeMove(mallory, own._id, `/a-${tag}/b`))).toEqual(occupiedRefusal(`/a-${tag}/b`));
    expect(await build(treeMove(mallory, own._id, `/a-${tag}/`))).toEqual(occupiedRefusal(`/a-${tag}/b`));
  });

  /** `/x/a` and `/x/a/c` hold their own policies; `/x` itself does not. */
  async function innerAnchors() {
    const tag = randomTag();
    const top = await plain(`/x-${tag}`, mallory);
    const a = await plain(`/x-${tag}/a`, mallory);
    const c = await plain(`/x-${tag}/a/c`, mallory);
    await anchorOn(a, [binding('user', mallory._id, 'manage')]);
    await anchorOn(c, [binding('user', mallory._id, 'manage')]);
    return { tag, top, move: treeMove(mallory, top._id, `/y-${tag}`) };
  }

  it('refuses a moved inner anchor landing above non-moving pages', async () => {
    const { tag, move } = await innerAnchors();
    const staying = await plain(`/y-${tag}/a/b`, alice);
    await armOn('model');
    expect(await build(move)).toEqual(scopeRefusal(`/y-${tag}/a`));

    await collectionOf('pages').updateOne({ _id: staying._id }, { $set: { status: 'draft' } });
    expect(await build(move)).toEqual(HIDDEN);

    await collectionOf('pages').deleteOne({ _id: staying._id });
    expect(await execute(move)).toMatchObject({ kind: 'completed' });
  });

  it('keeps the re-pointing of a moved anchor that is the root of the move', async () => {
    const tag = randomTag();
    const top = await plain(`/x-${tag}`, mallory);
    const head = await anchorOn(top, [binding('user', mallory._id, 'manage')]);
    const staying = await plain(`/y-${tag}/a/b`, alice);
    await armOn('model');
    expect(await execute(treeMove(mallory, top._id, `/y-${tag}`))).toMatchObject({ kind: 'completed' });
    expect(String((await collectionOf('pages').findOne({ _id: staying._id }))?.effectiveAccessPolicyId)).toBe(String(head._id));
  });

  /** Run `change` between the accept of the operation and the plan it rebuilds under the gate. */
  const beforeRebuild = (change: () => Promise<unknown>) => {
    const real = movePreview.buildMovePlan;
    let calls = 0;
    jest.spyOn(movePreview, 'buildMovePlan').mockImplementation(async (c, request) => {
      calls += 1;
      if (calls === 2) await change();
      return real(c, request);
    });
  };

  it('an execute rebuilt after a new anchor appears ends without moving, and an unusable area answers 409', async () => {
    for (const [bindingsFor, code] of [
      [(caller: Actor) => [binding('user', alice._id, 'manage'), binding('user', caller._id, 'read')], 'page-transition-in-progress'],
      [() => [binding('user', alice._id, 'manage')], 'page-hidden'],
    ] as const) {
      const tag = randomTag();
      const top = await plain(`/x-${tag}`, mallory);
      const leaf = await plain(`/x-${tag}/s/2026`, mallory);
      const over = await plain(`/hr-${tag}/s`, alice);
      const head = await publishPolicy(crowi, bindingsFor(mallory), { kind: 'page', anchorPageId: over._id });
      await armOn('model');
      const move = treeMove(mallory, top._id, `/hr-${tag}`);
      const confirmation = confirmationOf(await planFor(move));
      beforeRebuild(() => collectionOf('pages').updateOne({ _id: over._id }, { $set: { effectiveAccessPolicyId: head._id } }));

      expect(await runHierarchyCommand({ ...move, ...confirmation })).toMatchObject({ kind: 'failed', code });
      expect((await collectionOf('pages').findOne({ _id: leaf._id }))?.path).toBe(leaf.path);
      jest.restoreAllMocks();

      // The area's policy can no longer be verified.
      await collectionOf('pageaccesssnapshotmanifests').deleteMany({ policyId: head._id });
      expect(await build(move)).toEqual({ ok: false, refusal: { status: 409, code: 'POLICY_UNUSABLE' } });
      await armOff();
    }
  });
});
