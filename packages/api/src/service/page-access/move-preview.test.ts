import type { Types } from 'mongoose';
import { type PolicySnapshotHead, readCurrentPolicy, readPolicyByScope } from 'src/models/page-access-policy';
import type { PageDocument } from 'src/models/page';
import * as gateModel from 'src/models/pointer-operation-gate';
import {
  binding,
  clearCollections,
  collectionOf,
  damageOnceUnderGate,
  damageRegionPage,
  makeUser,
  newId,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { armOff, armOn, confirmationOf, loadUser, planFor, randomTag, rawStub, readyPage, runHierarchyCommand } from 'src/test/hierarchy-fixtures';
import { crowi } from 'src/test/setup';
import * as adminOperations from './admin-operations';
import * as anchorResolver from './anchor-resolver';
import {
  buildMovePlan,
  buildRestorePreview,
  buildTrashPreview,
  checkMoveConfirmation,
  type MoveCommand,
  type MovePlan,
  toMovePreview,
  verifyMovePreviewToken,
} from './move-preview';

/**
 * M (AC-1 / AC-3): the preview a path operation answers — its type and visible counts by authority, scope and root —
 * and the token that binds an execute to exactly what was previewed.
 */

async function rootHead(): Promise<PolicySnapshotHead> {
  const root = await readPolicyByScope(crowi, { kind: 'root' });
  if (!root) throw new Error('no root policy');
  return root;
}

const plan = async (input: Parameters<typeof planFor>[0]) => {
  const built = await buildMovePlan(crowi, { ...input, actor: await loadUser(input.actor._id) });
  return built;
};

describe('move preview (M) — AC-1', () => {
  let alice: { _id: Types.ObjectId };
  let bob: { _id: Types.ObjectId };
  let root: PolicySnapshotHead;

  beforeEach(async () => {
    alice = await makeUser(crowi);
    bob = await makeUser(crowi);
    root = await rootHead();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await armOff();
    await clearCollections('pages', 'authorizationoperations', 'pagehistoryoperations');
    await resetNonRootPolicies();
  });

  it('answers 404 with no detail for a page the caller cannot read, and refuses a subtree holding one it cannot manage', async () => {
    const tag = randomTag();
    const anchorId = newId();
    const aliceOnly = await publishPolicy(crowi, [binding('user', alice._id, 'manage')], { kind: 'page', anchorPageId: anchorId });
    await armOn('model');
    const hidden = await readyPage(`/mp-${tag}/secret`, alice, { head: aliceOnly });
    await collectionOf('pages').updateOne({ _id: hidden._id }, { $set: { _id: hidden._id } });
    const refused = await plan({
      command: 'rename',
      actor: bob,
      pageId: hidden._id,
      oldPath: null,
      newPath: `/mp-${tag}/x`,
      includeDescendants: false,
      createRedirect: false,
      strategy: null,
    });
    expect(refused).toEqual({ ok: false, refusal: { status: 404 } });

    // A subtree with one member bob cannot read: moving it needs MANAGE on that member too, so the whole move is
    // refused, with nothing about the member.
    const top = await readyPage(`/mp-${tag}/top`, bob, { head: root });
    await readyPage(`/mp-${tag}/top/visible`, bob, { head: root });
    await readyPage(`/mp-${tag}/top/hidden`, alice, { head: aliceOnly });
    const subtree = await plan({
      command: 'subtree-rename',
      actor: bob,
      pageId: top._id,
      oldPath: null,
      newPath: `/mp-${tag}/moved`,
      includeDescendants: true,
      createRedirect: false,
      strategy: null,
    });
    expect(subtree).toEqual({ ok: false, refusal: { status: 403 } });
  });

  it('re-checks MANAGE over every moved Page policy under the gate, even when no pointer changes', async () => {
    const tag = randomTag();
    const anchorId = newId();
    const scope = await publishPolicy(crowi, [binding('user', alice._id, 'manage')], { kind: 'page', anchorPageId: anchorId });
    await collectionOf('pages').insertOne({
      _id: anchorId,
      path: `/mp-${tag}`,
      status: 'published',
      grant: 1,
      redirectTo: null,
      effectiveAccessPolicyId: scope._id,
      accessGeneration: 1,
      creator: alice._id,
    });
    const child = await readyPage(`/mp-${tag}/folder/a`, alice, { head: scope });
    await armOn('model');
    const request = {
      command: 'subtree-rename' as const,
      actor: alice,
      pageId: null,
      oldPath: `/mp-${tag}/folder`,
      newPath: `/mp-${tag}/moved`,
      includeDescendants: true,
      createRedirect: false,
      strategy: null,
    };
    const before = await planFor(request);
    expect(before.sameScope).toBe(true);
    // Only the check an accepted operation makes under the gate, after it marked the moved set.
    const underGate: string[][] = [];
    const real = anchorResolver.authorizeStructuralPolicy;
    jest.spyOn(anchorResolver, 'authorizeStructuralPolicy').mockImplementation(async (c, input) => {
      if ((await collectionOf('pages').countDocuments({ 'accessPolicyTransition.operationId': { $exists: true } })) > 0) {
        underGate.push(input.targets.map((target) => (target.policy ? String(target.policy._id) : 'legacy')));
      }
      return real(c, input);
    });
    const outcome = await runHierarchyCommand({ ...request, ...confirmationOf(before) });
    expect(outcome).toMatchObject({ kind: 'completed' });
    expect(underGate.length).toBeGreaterThan(0);
    expect(underGate.every((targets) => targets.includes(String(scope._id)))).toBe(true);
    expect(await collectionOf('pages').findOne({ _id: child._id })).toMatchObject({ path: `/mp-${tag}/moved/a` });
  });

  it('compares the source and destination parent policies, never the root page own anchor', async () => {
    const tag = randomTag();
    await armOn('model');
    // /a is an anchor of its own, under the root; moving it anywhere else under the root keeps its scope.
    const anchorId = newId();
    const own = await publishPolicy(crowi, [binding('user', alice._id, 'manage')], { kind: 'page', anchorPageId: anchorId });
    await collectionOf('pages').insertOne({
      _id: anchorId,
      path: `/mp-${tag}/a`,
      status: 'published',
      grant: 1,
      redirectTo: null,
      effectiveAccessPolicyId: own._id,
      accessGeneration: 1,
      creator: alice._id,
    });
    const same = await planFor({
      command: 'rename',
      actor: alice,
      pageId: anchorId,
      oldPath: null,
      newPath: `/mp-${tag}/b`,
      includeDescendants: false,
      createRedirect: false,
      strategy: null,
    });
    expect(same.sameScope).toBe(true);
    expect(same.allowedStrategies).toEqual([]);
    expect(same.canExecute).toBe(true);

    // Under another anchor the destination parent differs: two strategies, nothing executable until one is chosen.
    const otherId = newId();
    const other = await publishPolicy(crowi, [binding('user', alice._id, 'manage')], { kind: 'page', anchorPageId: otherId });
    await collectionOf('pages').insertOne({
      _id: otherId,
      path: `/mp-${tag}/other`,
      status: 'published',
      grant: 1,
      redirectTo: null,
      effectiveAccessPolicyId: other._id,
      accessGeneration: 1,
      creator: alice._id,
    });
    const moved = await planFor({
      command: 'rename',
      actor: alice,
      pageId: anchorId,
      oldPath: null,
      newPath: `/mp-${tag}/other/a`,
      includeDescendants: false,
      createRedirect: false,
      strategy: null,
    });
    expect(moved.sameScope).toBe(false);
    expect(moved.allowedStrategies).toEqual([
      { strategy: 'adopt-destination', allowed: true, reason: null },
      { strategy: 'keep-original', allowed: true, reason: null },
    ]);
    expect(moved.canExecute).toBe(false);
    const chosen = await planFor({
      command: 'rename',
      actor: alice,
      pageId: anchorId,
      oldPath: null,
      newPath: `/mp-${tag}/other/a`,
      includeDescendants: false,
      createRedirect: false,
      strategy: 'adopt-destination',
    });
    expect(chosen.canExecute).toBe(true);
    expect(chosen.effects.map((effect) => effect.kind)).toEqual(['source-remainder', 'destination-absorption', 'restore-self', 'flatten']);
  });

  it('answers legacy, a same-scope move, a trash and a restore without any strategy, executable as they are', async () => {
    const tag = randomTag();
    const page = await readyPage(`/mp-${tag}/page`, alice);
    await armOn('legacy');
    const legacy = await planFor({
      command: 'rename',
      actor: alice,
      pageId: page._id,
      oldPath: null,
      newPath: `/mp-${tag}/moved`,
      includeDescendants: false,
      createRedirect: true,
      strategy: null,
    });
    expect(toMovePreview(legacy)).toEqual({
      mode: 'legacy',
      sameScope: true,
      visiblePageCount: 1,
      visibleAnchorCount: 0,
      canExecute: true,
      allowedStrategies: [],
      previewToken: null,
      effects: [],
      confirmation: {},
    });

    await armOff();
    const root2 = await rootHead();
    const modelPage = await readyPage(`/mp-${tag}/model`, alice, { head: root2 });
    await armOn('model');
    const trash = await buildTrashPreview(crowi, { actor: await loadUser(alice._id), pageId: modelPage._id });
    if (!trash.ok) throw new Error('trash preview refused');
    expect(toMovePreview(trash.plan)).toMatchObject({ mode: 'model', allowedStrategies: [], canExecute: true });
    expect(trash.plan.previewToken).toMatch(/^v1\.[A-Za-z0-9_-]+$/);

    const trashed = await runHierarchyCommand({ command: 'trash', actor: alice, pageId: modelPage._id, ...confirmationOf(trash.plan) });
    expect(trashed.kind).toBe('completed');
    const restore = await buildRestorePreview(crowi, { actor: await loadUser(alice._id), pageId: modelPage._id });
    if (!restore.ok) throw new Error('restore preview refused');
    expect(toMovePreview(restore.plan)).toMatchObject({ mode: 'model', allowedStrategies: [], canExecute: true });
    expect(restore.plan.effects.find((effect) => effect.kind === 'restore-self')?.visiblePageCount).toBe(1);
  });

  it('marks keep-original unavailable for a folder with no page of its own, and never creates one', async () => {
    const tag = randomTag();
    const otherId = newId();
    const other = await publishPolicy(crowi, [binding('user', alice._id, 'manage')], { kind: 'page', anchorPageId: otherId });
    await readyPage(`/mp-${tag}/folder/child`, alice, { head: root });
    await armOn('model');
    await collectionOf('pages').insertOne({
      _id: otherId,
      path: `/mp-${tag}/dest`,
      status: 'published',
      grant: 1,
      redirectTo: null,
      effectiveAccessPolicyId: other._id,
      accessGeneration: 1,
      creator: alice._id,
    });
    const before = await collectionOf('pages').countDocuments({});
    const folder = await planFor({
      command: 'subtree-rename',
      actor: alice,
      pageId: null,
      oldPath: `/mp-${tag}/folder/`,
      newPath: `/mp-${tag}/dest/folder`,
      includeDescendants: true,
      createRedirect: false,
      strategy: 'keep-original',
    });
    expect(folder.allowedStrategies).toEqual([
      { strategy: 'adopt-destination', allowed: true, reason: null },
      { strategy: 'keep-original', allowed: false, reason: 'root-page-required' },
    ]);
    expect(folder.canExecute).toBe(false);
    expect(checkMoveConfirmation(folder, { strategy: 'keep-original', previewToken: folder.previewToken ?? undefined })).toEqual({
      code: 'POLICY_CHOICE_REQUIRED',
    });
    expect(await collectionOf('pages').countDocuments({})).toBe(before);
  });

  it('counts the anchors under a root that keeps its access as a policy created by the move', async () => {
    const tag = randomTag();
    const otherId = newId();
    const other = await publishPolicy(crowi, [binding('user', alice._id, 'manage'), binding('user', bob._id, 'manage')], {
      kind: 'page',
      anchorPageId: otherId,
    });
    await collectionOf('pages').insertOne({
      _id: otherId,
      path: `/mp-${tag}/dest`,
      status: 'published',
      grant: 1,
      redirectTo: null,
      effectiveAccessPolicyId: other._id,
      accessGeneration: 1,
      creator: alice._id,
    });
    const top = await readyPage(`/mp-${tag}/top`, alice, { head: root });
    const child = await readyPage(`/mp-${tag}/top/mine`, alice, { head: root });
    await armOn('model');
    const request = {
      command: 'subtree-rename' as const,
      actor: alice,
      pageId: top._id,
      oldPath: null,
      newPath: `/mp-${tag}/dest/top`,
      includeDescendants: true,
      createRedirect: false,
      strategy: 'keep-original' as const,
    };
    const plain = await planFor(request);
    expect(toMovePreview(plain)).toMatchObject({ visibleAnchorCount: 0 });

    const own = await publishPolicy(crowi, [binding('user', alice._id, 'manage')], { kind: 'page', anchorPageId: child._id });
    await collectionOf('pages').updateOne({ _id: child._id }, { $set: { effectiveAccessPolicyId: own._id } });
    const built = await planFor(request);
    const preview = toMovePreview(built);
    expect(preview.visibleAnchorCount).toBe(1);
    expect(preview.effects).toContainEqual({ kind: 'flatten', visiblePageCount: 1 });
    expect(built.previewToken).not.toBe(plain.previewToken);
    // Removing that policy takes MANAGE over it.
    await expect(plan({ ...request, actor: bob })).resolves.toEqual({ ok: false, refusal: { status: 403 } });

    const outcome = await runHierarchyCommand({ ...request, ...confirmationOf(built) });
    expect(outcome).toMatchObject({ kind: 'completed' });
    const moved = await collectionOf('pages').findOne({ _id: top._id });
    expect(await collectionOf('pages').findOne({ _id: child._id })).toMatchObject({ effectiveAccessPolicyId: moved?.effectiveAccessPolicyId });
  });
});

describe('move preview token (M-6 / M-7) — AC-3', () => {
  let alice: { _id: Types.ObjectId };
  let bob: { _id: Types.ObjectId };
  let root: PolicySnapshotHead;

  beforeEach(async () => {
    alice = await makeUser(crowi);
    bob = await makeUser(crowi);
    root = await rootHead();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await armOff();
    await clearCollections('pages', 'authorizationoperations', 'pagehistoryoperations', 'pointeroperationgates' as never);
    await resetNonRootPolicies();
  });

  const request = (pageId: Types.ObjectId | null, tag: string, over: Partial<Parameters<typeof planFor>[0]> = {}): Parameters<typeof planFor>[0] => ({
    command: 'rename',
    actor: alice,
    pageId,
    oldPath: null,
    newPath: `/mt-${tag}/b`,
    includeDescendants: false,
    createRedirect: false,
    strategy: null,
    ...over,
  });

  it('signs one canonical v1 HMAC form that a tampered or foreign token never matches', async () => {
    const tag = randomTag();
    const page = await readyPage(`/mt-${tag}/a`, alice, { head: root });
    await armOn('model');
    const first = await planFor(request(page._id, tag));
    const second = await planFor(request(page._id, tag));
    expect(first.previewToken).toMatch(/^v1\.[A-Za-z0-9_-]{43}$/);
    expect(second.previewToken).toBe(first.previewToken);
    expect(verifyMovePreviewToken(first, first.previewToken)).toBe(true);
    expect(verifyMovePreviewToken(first, `${first.previewToken}x`)).toBe(false);
    expect(verifyMovePreviewToken(first, `v2.${(first.previewToken as string).slice(3)}`)).toBe(false);
    expect(verifyMovePreviewToken(first, undefined)).toBe(false);
  });

  it('changes with the actor, the destination, the strategy, the redirect choice and the descendants choice; an omitted redirect equals false', async () => {
    const tag = randomTag();
    const page = await readyPage(`/mt-${tag}/a`, alice, { head: root });
    await readyPage(`/mt-${tag}/a/child`, alice, { head: root });
    await armOn('model');
    const base = (await planFor(request(page._id, tag))).previewToken;
    const tokens = [
      (await planFor(request(page._id, tag, { actor: bob }))).previewToken,
      (await planFor(request(page._id, tag, { newPath: `/mt-${tag}/c` }))).previewToken,
      (await planFor(request(page._id, tag, { createRedirect: true }))).previewToken,
      (await planFor(request(page._id, tag, { command: 'subtree-rename', includeDescendants: true }))).previewToken,
    ];
    for (const token of tokens) expect(token).not.toBe(base);
    expect(new Set(tokens).size).toBe(tokens.length);
    // The execute reads an omitted redirect as false, as the preview does: the same request signs the same.
    expect((await planFor(request(page._id, tag, { createRedirect: false }))).previewToken).toBe(base);

    // A portal destination suppresses the stub of a subtree member, but the redirect choice still signs apart.
    const portalTrue = await planFor(
      request(page._id, tag, { command: 'subtree-rename', includeDescendants: true, newPath: `/mt-${tag}/p/`, createRedirect: true }),
    );
    const portalFalse = await planFor(
      request(page._id, tag, { command: 'subtree-rename', includeDescendants: true, newPath: `/mt-${tag}/p/`, createRedirect: false }),
    );
    expect(portalTrue.previewToken).not.toBe(portalFalse.previewToken);
  });

  it('goes stale when a target revision, its generation, the set, an anchor head or the occupant changes, and the execute applies nothing', async () => {
    const tag = randomTag();
    const page = await readyPage(`/mt-${tag}/a`, alice, { head: root });
    await armOn('model');
    const stale = async (change: () => Promise<void>) => {
      const before = await planFor(request(page._id, tag, { command: 'subtree-rename', includeDescendants: true }));
      await change();
      const outcome = await runHierarchyCommand({
        command: 'subtree-rename',
        actor: alice,
        pageId: page._id,
        newPath: `/mt-${tag}/b`,
        includeDescendants: true,
        ...confirmationOf(before),
      });
      expect(outcome).toMatchObject({ kind: 'confirmation', code: 'PREVIEW_STALE' });
      expect(await collectionOf('pages').findOne({ _id: page._id })).toMatchObject({ path: `/mt-${tag}/a` });
    };
    await stale(async () => {
      await collectionOf('pages').updateOne({ _id: page._id }, { $set: { revision: newId() } });
    });
    await stale(async () => {
      await collectionOf('pages').updateOne({ _id: page._id }, { $inc: { accessGeneration: 1 } });
    });
    await stale(async () => {
      await readyPage(`/mt-${tag}/a/new-${randomTag()}`, alice, { head: root });
    });
    await stale(async () => {
      await rawStub(`/mt-${tag}/b`, `/mt-${tag}/elsewhere`, { head: root, creator: alice._id });
    });
    await stale(async () => {
      await collectionOf('pages').updateOne({ path: `/mt-${tag}/b` }, { $set: { updatedAt: new Date(), accessGeneration: 7 } });
    });
    expect(await collectionOf('authorizationoperations').countDocuments({})).toBe(0);
  });

  it('asks for the scope confirmation by digest, and a kept snapshot with no manager for the destructive one', async () => {
    const tag = randomTag();
    await armOn('model');
    // /a is under the root; /dest is an anchor alice manages: a move between them changes scope.
    const destId = newId();
    const dest = await publishPolicy(crowi, [binding('user', alice._id, 'manage')], { kind: 'page', anchorPageId: destId });
    await collectionOf('pages').insertOne({
      _id: destId,
      path: `/mt-${tag}/dest`,
      status: 'published',
      grant: 1,
      redirectTo: null,
      effectiveAccessPolicyId: dest._id,
      accessGeneration: 1,
      creator: alice._id,
    });
    await armOff();
    const page = await readyPage(`/mt-${tag}/a`, alice, { head: root });
    await armOn('model');
    const adopt = await planFor(request(page._id, tag, { newPath: `/mt-${tag}/dest/a`, strategy: 'adopt-destination' }));
    expect(adopt.confirmation.scopeEffect?.digest).toBe(adopt.previewToken);
    expect(checkMoveConfirmation(adopt, { strategy: 'adopt-destination', previewToken: adopt.previewToken ?? undefined })).toEqual({
      code: 'HIERARCHY_CONFIRMATION_REQUIRED',
      digest: adopt.previewToken,
    });
    expect(checkMoveConfirmation(adopt, { strategy: 'adopt-destination', ...confirmationOf(adopt) })).toBeNull();
    // A confirmation is not MANAGE: bob, who cannot manage the destination, is refused before any confirmation.
    const refused = await buildMovePlan(crowi, {
      ...request(page._id, tag, { newPath: `/mt-${tag}/dest/a`, strategy: 'adopt-destination' }),
      actor: await loadUser(bob._id),
    });
    expect(refused.ok).toBe(false);

    // A kept snapshot that would leave no actionable manager asks for its destructive confirmation by digest and
    // reason, after the scope confirmation; a confirmation never stands in for the MANAGE that was checked first.
    const keepish = { ...adopt, confirmation: { ...adopt.confirmation, destructive: { digest: 'd'.repeat(64), reason: 'no-actionable-manager' as const } } };
    expect(
      checkMoveConfirmation(keepish, {
        strategy: 'adopt-destination',
        previewToken: adopt.previewToken ?? undefined,
        scopeConfirmationDigest: adopt.previewToken ?? undefined,
      }),
    ).toEqual({
      code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED',
      digest: 'd'.repeat(64),
      reason: 'no-actionable-manager',
    });
    expect(
      checkMoveConfirmation(keepish, {
        strategy: 'adopt-destination',
        previewToken: adopt.previewToken ?? undefined,
        scopeConfirmationDigest: adopt.previewToken ?? undefined,
        confirmDestructive: true,
        confirmationDigest: 'd'.repeat(64),
        confirmationReason: 'root-everyone-lowered',
      }),
    ).toMatchObject({ code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED' });
    // The order of E-7: a missing strategy is reported before a stale token, a stale token before a confirmation.
    expect(checkMoveConfirmation(keepish, { strategy: null })).toEqual({ code: 'POLICY_CHOICE_REQUIRED' });
    expect(checkMoveConfirmation(keepish, { strategy: 'adopt-destination', previewToken: 'v1.other' })).toEqual({ code: 'PREVIEW_STALE' });
  });

  it('resumes an accepted operation from its stored intent without a new preview', async () => {
    const tag = randomTag();
    const page = await readyPage(`/mt-${tag}/a`, alice, { head: root });
    await armOn('model');
    const preview = await planFor(request(page._id, tag));
    // The invalidation port refuses once: the operation is accepted and stays pending.
    const real = adminOperations.createAdminAuthorizationDispatcher;
    let refuse = true;
    jest.spyOn(adminOperations, 'createAdminAuthorizationDispatcher').mockImplementation((c, ports) =>
      real(c, {
        invalidationPublisher: async () => {
          if (refuse) throw new Error('down');
        },
        ...ports,
      }),
    );
    const key = `resume-${tag}-0000000000`;
    const dispatcher = () => adminOperations.createAdminAuthorizationDispatcher(crowi);
    const first = await runHierarchyCommand({
      command: 'rename',
      actor: alice,
      pageId: page._id,
      newPath: `/mt-${tag}/b`,
      idempotencyKey: key,
      dispatcher: dispatcher(),
      ...confirmationOf(preview),
    });
    expect(first.kind).toBe('pending');
    // The state the preview read has changed since (the Page moved); the resend continues and never re-previews.
    refuse = false;
    await collectionOf('authorizationoperations').updateMany({ state: 'pending' }, { $set: { 'lease.until': new Date(0) } });
    const again = await runHierarchyCommand({
      command: 'rename',
      actor: alice,
      pageId: page._id,
      newPath: `/mt-${tag}/b`,
      idempotencyKey: key,
      dispatcher: dispatcher(),
      ...confirmationOf(preview),
    });
    expect(again).toMatchObject({ kind: 'completed' });
    expect(await collectionOf('pages').findOne({ _id: page._id })).toMatchObject({ path: `/mt-${tag}/b`, accessPolicyTransition: null });
  });
});

describe('move preview (M) — the top page follows the wiki-wide default', () => {
  let alice: { _id: Types.ObjectId };

  beforeEach(async () => {
    alice = await makeUser(crowi);
  });

  afterEach(async () => {
    await armOff();
    await clearCollections('pages', 'authorizationoperations', 'pagehistoryoperations');
    await resetNonRootPolicies();
  });

  /** A Page at `path` that holds its own page-scope policy. */
  async function anchorAt(path: string, status = 'published'): Promise<Types.ObjectId> {
    const id = newId();
    const own = await publishPolicy(crowi, [binding('user', alice._id, 'manage')], { kind: 'page', anchorPageId: id });
    await collectionOf('pages').insertOne({
      _id: id,
      path,
      status,
      grant: 1,
      redirectTo: null,
      effectiveAccessPolicyId: own._id,
      accessGeneration: 1,
      creator: alice._id,
    });
    return id;
  }

  const request = (pageId: Types.ObjectId, newPath: string, strategy: 'adopt-destination' | 'keep-original' | null = null) => ({
    command: 'rename' as const,
    actor: alice,
    pageId,
    oldPath: null,
    newPath,
    includeDescendants: false,
    createRedirect: false,
    strategy,
  });

  it('refuses renaming a Page that holds its own policy to `/`, which would make its region the whole wiki', async () => {
    await armOn('model');
    const anchor = await anchorAt(`/mp-top-${randomTag()}/a`);
    const refused = await plan(request(anchor, '/'));
    expect(refused).toMatchObject({ ok: false, refusal: { status: 409, code: 'ROOT_PAGE_FOLLOWS_DEFAULT' } });
  });

  it('refuses keeping the original grants as an own policy on `/`, and lets the same move adopt the default', async () => {
    await armOn('model');
    const tag = randomTag();
    const parent = await anchorAt(`/mp-top-${tag}/scope`);
    const parentPolicy = (await collectionOf('pages').findOne({ _id: parent }))?.effectiveAccessPolicyId as Types.ObjectId;
    const child = await readyPage(`/mp-top-${tag}/scope/child`, alice, { head: await readCurrentPolicy(crowi, parentPolicy) });
    const kept = await plan(request(child._id, '/', 'keep-original'));
    expect(kept).toMatchObject({ ok: false, refusal: { status: 409, code: 'ROOT_PAGE_FOLLOWS_DEFAULT' } });
    const adopted = await plan(request(child._id, '/', 'adopt-destination'));
    expect(adopted).toMatchObject({ ok: true, plan: { publish: null } });
  });

  it('refuses restoring a trashed `/` that still holds its own policy', async () => {
    await armOn('model');
    const trashed = await anchorAt('/trash/', 'deleted');
    const refused = await plan({ ...request(trashed, ''), command: 'restore', newPath: null });
    expect(refused).toMatchObject({ ok: false, refusal: { status: 409, code: 'ROOT_PAGE_FOLLOWS_DEFAULT' } });
  });

  it('lets a Page whose legacy grant is not public move or be restored onto `/` under the model authority, where that grant is inert', async () => {
    await armOn('model');
    const tag = randomTag();
    const owned = await readyPage(`/mp-top-${tag}/owned`, alice, { grant: 4, head: await rootHead() });
    await readyPage(`/mp-top-${tag}/owned/child`, alice, { grant: 1, head: await rootHead() });
    expect(await plan(request(owned._id, '/', 'adopt-destination'))).toMatchObject({ ok: true, plan: { rootTo: '/' } });
    expect(await plan({ ...request(owned._id, '/', 'adopt-destination'), command: 'subtree-rename', includeDescendants: true })).toMatchObject({
      ok: true,
      plan: { rootTo: '/' },
    });
    const trashed = await readyPage('/trash/', alice, { grant: 2, status: 'deleted', head: await rootHead() });
    expect(await plan({ ...request(trashed._id, ''), command: 'restore', newPath: null })).toMatchObject({ ok: true, plan: { rootTo: '/' } });
  });

  describe.each(['legacy'] as const)('a Page whose legacy grant is not public, under %s authority', (authority) => {
    const topPagePublicOnly = {
      ok: false,
      refusal: { status: 400, body: { error: { code: 'TOP_PAGE_GRANT_PUBLIC_ONLY', message: 'The top page is always public.' } } },
    };
    const pageAt = async (path: string, grant: number, status?: string) => readyPage(path, alice, { grant, status, head: null });

    beforeEach(async () => {
      await armOn(authority);
    });

    it('may not be renamed onto `/`, with or without its subtree; a public Page may', async () => {
      const tag = randomTag();
      const owned = await pageAt(`/mp-top-${tag}/owned`, 4);
      await pageAt(`/mp-top-${tag}/owned/child`, 1);
      expect(await plan(request(owned._id, '/'))).toEqual(topPagePublicOnly);
      expect(await plan({ ...request(owned._id, '/'), command: 'subtree-rename', includeDescendants: true })).toEqual(topPagePublicOnly);

      const open = await pageAt(`/mp-top-${tag}/open`, 1);
      expect(await plan(request(open._id, '/', 'adopt-destination'))).toMatchObject({ ok: true, plan: { rootTo: '/' } });
    });

    it('may not be restored onto `/`; a public trashed `/` may', async () => {
      const trashed = await pageAt('/trash/', 2, 'deleted');
      expect(await plan({ ...request(trashed._id, ''), command: 'restore', newPath: null })).toEqual(topPagePublicOnly);

      await collectionOf('pages').updateOne({ _id: trashed._id }, { $set: { grant: 1 } });
      expect(await plan({ ...request(trashed._id, ''), command: 'restore', newPath: null })).toMatchObject({ ok: true, plan: { rootTo: '/' } });
    });

    it('is refused by the execute as by the preview, before any operation exists', async () => {
      const tag = randomTag();
      const owned = await pageAt(`/mp-top-${tag}/owned`, 3);
      const renamed = await runHierarchyCommand({ command: 'rename', actor: alice, pageId: owned._id, newPath: '/' });
      expect(renamed).toEqual({ kind: 'refused', refusal: topPagePublicOnly.refusal });
      const trashed = await pageAt('/trash/', 4, 'deleted');
      const restored = await runHierarchyCommand({ command: 'restore', actor: alice, pageId: trashed._id });
      expect(restored).toEqual({ kind: 'refused', refusal: topPagePublicOnly.refusal });

      expect(await collectionOf('pages').findOne({ _id: owned._id })).toMatchObject({ path: `/mp-top-${tag}/owned`, grant: 3 });
      expect(await collectionOf('pages').findOne({ _id: trashed._id })).toMatchObject({ path: '/trash/', status: 'deleted' });
      expect(await collectionOf('pages').countDocuments({ path: '/' })).toBe(0);
      expect(await collectionOf('authorizationoperations').countDocuments({})).toBe(0);
    });
  });
});

describe('move preview (M) — portalizing an anchor keeps its region', () => {
  let alice: { _id: Types.ObjectId };

  beforeEach(async () => {
    alice = await makeUser(crowi);
  });

  afterEach(async () => {
    await armOff();
    await clearCollections('pages', 'authorizationoperations', 'pagehistoryoperations');
    await resetNonRootPolicies();
  });

  it('leaves a child the anchor governs under the anchor policy when /a moves to its portal /a/', async () => {
    const tag = randomTag();
    await armOn('model');
    const salary = await readyPage(`/pz-${tag}/salary`, alice);
    const own = await publishPolicy(crowi, [binding('user', alice._id, 'manage')], { kind: 'page', anchorPageId: salary._id });
    await collectionOf('pages').updateOne({ _id: salary._id }, { $set: { effectiveAccessPolicyId: own._id } });
    const child = await readyPage(`/pz-${tag}/salary/2026`, alice, { head: own });
    const request = {
      command: 'rename' as const,
      actor: alice,
      pageId: salary._id,
      oldPath: null,
      newPath: `/pz-${tag}/salary/`,
      includeDescendants: false,
      createRedirect: true,
      strategy: null,
    };
    const portalize = await planFor(request);
    expect(portalize.pages.find((page) => page.pageId.equals(child._id))?.class).not.toBe('remainder');
    // Nothing changes anyone's access, so the dialog has no review to show.
    expect(portalize.effects.every((effect) => effect.visiblePageCount === 0)).toBe(true);
    expect(portalize.confirmation.scopeEffect).toBeUndefined();
    const outcome = await runHierarchyCommand({ ...request, ...confirmationOf(portalize) });
    expect(outcome).toMatchObject({ kind: 'completed' });
    const after = await collectionOf('pages').findOne({ _id: child._id });
    expect(String(after?.effectiveAccessPolicyId)).toBe(String(own._id));
  });

  /** A real Page at `path` that holds its own page-scope policy. */
  async function anchorPage(path: string): Promise<{ page: { _id: Types.ObjectId }; own: PolicySnapshotHead }> {
    const page = await readyPage(path, alice);
    const own = await publishPolicy(crowi, [binding('user', alice._id, 'manage')], { kind: 'page', anchorPageId: page._id });
    await collectionOf('pages').updateOne({ _id: page._id }, { $set: { effectiveAccessPolicyId: own._id, authorizationPath: path } });
    return { page, own };
  }

  const rename = (pageId: Types.ObjectId, newPath: string, strategy: 'adopt-destination' | 'keep-original' | null = null) => ({
    command: 'rename' as const,
    actor: alice,
    pageId,
    oldPath: null,
    newPath,
    includeDescendants: false,
    createRedirect: true,
    strategy,
  });

  const pointerOf = async (id: Types.ObjectId): Promise<string> => String((await collectionOf('pages').findOne({ _id: id }))?.effectiveAccessPolicyId);

  async function execute(request: ReturnType<typeof rename>): Promise<MovePlan> {
    const preview = await planFor(request);
    expect(await runHierarchyCommand({ ...request, ...confirmationOf(preview) })).toMatchObject({ kind: 'completed' });
    return preview;
  }

  it('keeps the child on the anchor policy when the portal /a/ moves back to /a, over the stub the portalize left', async () => {
    const tag = randomTag();
    await armOn('model');
    const { page, own } = await anchorPage(`/pz-${tag}/salary`);
    const child = await readyPage(`/pz-${tag}/salary/2026`, alice, { head: own });
    await execute(rename(page._id, `/pz-${tag}/salary/`));
    expect(await collectionOf('pages').findOne({ path: `/pz-${tag}/salary` })).toMatchObject({ redirectTo: `/pz-${tag}/salary/` });

    const back = await execute(rename(page._id, `/pz-${tag}/salary`));
    expect(back.pages.map((p) => p.class)).not.toContain('remainder');
    expect(await collectionOf('pages').findOne({ _id: page._id })).toMatchObject({ path: `/pz-${tag}/salary` });
    expect(await pointerOf(child._id)).toBe(String(own._id));
  });

  it('keeps a page below the destination on the anchor policy, and hands one outside it to the parent, when /a moves to /a/sub', async () => {
    const tag = randomTag();
    await armOn('model');
    const root = await rootHead();
    const { page, own } = await anchorPage(`/pz-${tag}/a`);
    const outside = await readyPage(`/pz-${tag}/a/x`, alice, { head: own });
    const inside = await readyPage(`/pz-${tag}/a/sub/y`, alice, { head: own });
    const preview = await execute(rename(page._id, `/pz-${tag}/a/sub`));
    expect(preview.pages.filter((p) => p.class === 'remainder').map((p) => String(p.pageId))).toEqual([String(outside._id)]);
    expect(await pointerOf(outside._id)).toBe(String(root._id));
    expect(await pointerOf(inside._id)).toBe(String(own._id));
  });

  it('keeps the children on the anchor policy when /a/b moves up to a free /a in the same scope', async () => {
    const tag = randomTag();
    await armOn('model');
    const { page, own } = await anchorPage(`/pz-${tag}/a/b`);
    const child = await readyPage(`/pz-${tag}/a/b/x`, alice, { head: own });
    const preview = await execute(rename(page._id, `/pz-${tag}/a`));
    expect(preview.sameScope).toBe(true);
    expect(preview.pages.map((p) => p.class)).not.toContain('remainder');
    expect(await pointerOf(child._id)).toBe(String(own._id));
  });

  it('still hands a child to a source parent deeper than the destination when the move leaves its scope', async () => {
    const tag = randomTag();
    await armOn('model');
    const { own: middle } = await anchorPage(`/pz-${tag}/p/q`);
    const { page, own } = await anchorPage(`/pz-${tag}/p/q/r`);
    const child = await readyPage(`/pz-${tag}/p/q/r/x`, alice, { head: own });
    // The child sits inside the destination `/p`, but `/p/q` stays the nearest Page with its own policy above it.
    const preview = await execute(rename(page._id, `/pz-${tag}/p`, 'keep-original'));
    expect(preview.sameScope).toBe(false);
    expect(preview.pages.find((p) => p.pageId.equals(child._id))?.class).toBe('remainder');
    expect(await pointerOf(child._id)).toBe(String(middle._id));
    expect(await pointerOf(page._id)).toBe(String(own._id));
  });
});

describe('move preview (M) — landings, trashed pages and the order of a rename refusal', () => {
  let alice: { _id: Types.ObjectId };
  let mallory: { _id: Types.ObjectId };
  let root: PolicySnapshotHead;

  beforeAll(async () => {
    alice = await makeUser(crowi);
    mallory = await makeUser(crowi);
    root = await rootHead();
  });

  afterEach(async () => {
    await armOff();
    await clearCollections('pages', 'authorizationoperations', 'pagehistoryoperations');
    await resetNonRootPolicies();
  });

  const page = (path: string, status?: string) => readyPage(path, mallory, { head: root, ...(status ? { status } : {}) });

  const move = (pageId: Types.ObjectId | null, oldPath: string | null, newPath: string, includeDescendants: boolean) => ({
    command: includeDescendants ? ('subtree-rename' as const) : ('rename' as const),
    actor: mallory,
    pageId,
    oldPath,
    newPath,
    includeDescendants,
    createRedirect: false,
    strategy: null,
  });

  const restore = (pageId: Types.ObjectId) => ({ ...move(pageId, null, '', false), command: 'restore' as const, newPath: null });

  const badLandings = (...paths: string[]) => ({
    ok: false,
    refusal: {
      status: 400,
      body: {
        error: {
          code: 'PAGE_RENAME_TREE_FAILED',
          message: 'Some pages cannot be moved to the destination path.',
          conflicts: paths.map((path) => ({ path, reasons: ['PAGE_INVALID_NAME'] })),
        },
      },
    },
  });

  const NOT_FOUND = { ok: false, refusal: { status: 404 } };

  const pathsById = async (...ids: Types.ObjectId[]) => Promise.all(ids.map(async (id) => (await collectionOf('pages').findOne({ _id: id }))?.path));

  it.each(['legacy', 'model'] as const)('refuses any landing on a user home path under %s authority, allows a folder below one', async (authority) => {
    const tag = randomTag();
    const home = `/user/u-${tag}`;
    // The Page and its portal twin, which only older data holds together.
    await page(`/x-${tag}`);
    await page(`/x-${tag}/`);
    const top = await page(`/y-${tag}`);
    await page(`/y-${tag}/user/u-${tag}`);
    await page(`/d-${tag}/note`);
    await armOn(authority);

    // A legacy folder move leaves the Page `/x` where it is and moves only its portal.
    expect(await plan(move(null, `/x-${tag}`, home, true))).toEqual(badLandings(...(authority === 'model' ? [home, `${home}/`] : [`${home}/`])));
    expect(await plan(move(top._id, null, '/', true))).toEqual(badLandings(home));

    const below = move(null, `/d-${tag}`, `${home}/drafts-${tag}`, true);
    expect(await runHierarchyCommand({ ...below, ...confirmationOf(await planFor(below)) })).toMatchObject({ kind: 'completed' });
  });

  it.each(['legacy', 'model'] as const)('restores only trashed pages under %s authority', async (authority) => {
    const tag = randomTag();
    const live = [await page(`/trashy-${tag}`), await page(`/a-${tag}/trash/b`), await page(`/trash/live-${tag}`), await page(`/c-${tag}`, 'deleted')];
    const trashed = await page(`/trash/gone-${tag}`, 'deleted');
    await armOn(authority);

    for (const target of live) expect(await plan(restore(target._id))).toEqual(NOT_FOUND);
    expect(await pathsById(...live.map((target) => target._id))).toEqual(live.map((target) => target.path));

    const request = restore(trashed._id);
    expect(await runHierarchyCommand({ ...request, ...confirmationOf(await planFor(request)) })).toMatchObject({ kind: 'completed' });
    expect(await pathsById(trashed._id)).toEqual([`/gone-${tag}`]);
  });

  it.each(['legacy', 'model'] as const)('refuses to rename a trashed page under %s authority', async (authority) => {
    const tag = randomTag();
    const trashed = await page(`/trash/gone-${tag}`, 'deleted');
    await armOn(authority);

    expect(await plan(move(trashed._id, null, `/back-${tag}`, false))).toEqual(NOT_FOUND);
    expect(await plan(move(trashed._id, null, `/back-${tag}`, true))).toEqual(NOT_FOUND);
    expect(await pathsById(trashed._id)).toEqual([trashed.path]);
  });

  it('a single rename answers the same for occupied, twin and free paths in an area the caller cannot use', async () => {
    const tag = randomTag();
    const own = await page(`/own-${tag}`);
    for (const [bindings, status] of [
      [[], 404],
      [[binding('user', mallory._id, 'read')], 403],
    ] as const) {
      const area = `/area-${status}-${tag}`;
      const anchor = await page(area);
      const head = await publishPolicy(crowi, [binding('user', alice._id, 'manage'), ...bindings], { kind: 'page', anchorPageId: anchor._id });
      await collectionOf('pages').updateOne({ _id: anchor._id }, { $set: { effectiveAccessPolicyId: head._id } });
      await readyPage(`${area}/occupied`, alice, { head });
      await readyPage(`${area}/twin`, alice, { head });
      await armOn('model');
      for (const destination of [`${area}/occupied`, `${area}/twin/`, `${area}/free`]) {
        expect(await plan(move(own._id, null, destination, false))).toEqual({ ok: false, refusal: { status } });
      }
      await armOff();
    }
  });
});

describe('move preview (M) — a broken row the move would re-point is refused', () => {
  let alice: { _id: Types.ObjectId };

  beforeEach(async () => {
    alice = await makeUser(crowi);
    await armOn('model');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await armOff();
    await clearCollections('pages', 'authorizationoperations', 'pagehistoryoperations');
    await resetNonRootPolicies();
  });

  const breakRow = (pageId: Types.ObjectId) => damageRegionPage(crowi, pageId, 'a row that cannot be read');
  const gateHolder = async () => (await gateModel.readPointerOperationGate(crowi)).operationId;
  const markedPages = () => collectionOf('pages').countDocuments({ accessPolicyTransition: { $ne: null } });

  async function anchorAt(path: string): Promise<{ page: PageDocument; own: PolicySnapshotHead }> {
    const page = await readyPage(path, alice, { head: await rootHead() });
    const own = await publishPolicy(crowi, [binding('user', alice._id, 'manage')], { kind: 'page', anchorPageId: page._id });
    await collectionOf('pages').updateOne({ _id: page._id }, { $set: { effectiveAccessPolicyId: own._id } });
    return { page, own };
  }

  const move = (command: MoveCommand, pageId: Types.ObjectId, newPath: string | null) => ({
    command,
    actor: alice,
    pageId,
    oldPath: null,
    newPath,
    includeDescendants: false,
    createRedirect: command === 'trash',
    strategy: null,
  });

  /** Each way a move re-points a Page it does not move, with that Page. */
  const CASES = {
    'a rename that leaves the page behind': async (tag: string) => {
      const { page, own } = await anchorAt(`/mb-${tag}/a`);
      const touched = await readyPage(`/mb-${tag}/a/x`, alice, { head: own });
      return { request: move('rename', page._id, `/mb-${tag}/b`), touched: touched._id };
    },
    'a trash that leaves the page behind': async (tag: string) => {
      const { page, own } = await anchorAt(`/mb-${tag}/a`);
      const touched = await readyPage(`/mb-${tag}/a/x`, alice, { head: own });
      return { request: move('trash', page._id, null), touched: touched._id };
    },
    'a rename that takes the page in': async (tag: string) => {
      const { page } = await anchorAt(`/mb-${tag}/a`);
      const touched = await readyPage(`/mb-${tag}/b/x`, alice, { head: await rootHead() });
      return { request: move('rename', page._id, `/mb-${tag}/b`), touched: touched._id };
    },
    'a restore that takes the page in': async (tag: string) => {
      const { page } = await anchorAt(`/mb-${tag}/a`);
      const trashed = await planFor(move('trash', page._id, null));
      expect(await runHierarchyCommand({ ...move('trash', page._id, null), ...confirmationOf(trashed) })).toMatchObject({ kind: 'completed' });
      const touched = await readyPage(`/mb-${tag}/a/x`, alice, { head: await rootHead() });
      return { request: move('restore', page._id, null), touched: touched._id };
    },
  };

  it.each(Object.keys(CASES) as (keyof typeof CASES)[])('refuses %s whose row cannot be read, in the preview and in the execute', async (which) => {
    const { request, touched } = await CASES[which](randomTag());
    const before = await planFor(request);
    expect(before.pages.map((p) => String(p.pageId))).toContain(String(touched));
    await breakRow(touched);
    const operationsBefore = await collectionOf('authorizationoperations').countDocuments({});

    expect(await plan(request)).toEqual({ ok: false, refusal: { status: 409, code: 'POLICY_UNUSABLE' } });
    expect(await runHierarchyCommand({ ...request, ...confirmationOf(before) })).toMatchObject({
      kind: 'refused',
      refusal: { status: 409, code: 'POLICY_UNUSABLE' },
    });
    expect(await gateHolder()).toBeNull();
    expect(await markedPages()).toBe(0);
    expect(await collectionOf('authorizationoperations').countDocuments({})).toBe(operationsBefore);
  });

  it.each([
    'a rename that leaves the page behind',
    'a rename that takes the page in',
  ] as const)('ends %s unapplied, with the gate free, when the row breaks after it was accepted', async (which) => {
    const { request, touched } = await CASES[which](randomTag());
    const before = await planFor(request);
    const spy = damageOnceUnderGate(() => breakRow(touched));

    expect(await runHierarchyCommand({ ...request, ...confirmationOf(before) })).toMatchObject({ kind: 'failed', code: 'policy-unusable' });
    expect(spy).toHaveBeenCalled();
    expect(await gateHolder()).toBeNull();
    expect(await markedPages()).toBe(0);
  });
});

describe('move preview (M) — a subtree of more than one read', () => {
  afterEach(async () => {
    await armOff();
    await clearCollections('pages', 'authorizationoperations', 'pagehistoryoperations');
    await resetNonRootPolicies();
  });

  it('lists the destinations that are taken, and the redirects in them, in the order of the moved Pages', async () => {
    const alice = await makeUser(crowi);
    const root = await rootHead();
    const tag = randomTag();
    const top = await readyPage(`/mp-${tag}/a`, alice, { head: root });
    for (let i = 1; i <= 101; i++) await readyPage(`/mp-${tag}/a/m${String(i).padStart(3, '0')}`, alice, { head: root });
    await armOn('model');
    const move = {
      command: 'subtree-rename' as const,
      actor: alice,
      pageId: top._id,
      oldPath: null,
      newPath: `/mp-${tag}/b`,
      includeDescendants: true,
      createRedirect: false,
      strategy: null,
    };
    const taken = ['m101', 'm002', 'm100'].map((name) => `/mp-${tag}/b/${name}`);
    const real = [];
    for (const path of taken) real.push((await readyPage(path, alice, { head: root }))._id);

    const refused = await plan(move);
    const order = async (paths: string[]) => {
      const moved = (
        await collectionOf('pages')
          .find({ path: { $regex: `^/mp-${tag}/a` } }, { sort: { _id: 1 } })
          .toArray()
      ).map((page) => page.path);
      return [...paths].sort((a, b) => moved.indexOf(a.replace('/b', '/a')) - moved.indexOf(b.replace('/b', '/a')));
    };
    expect(refused).toMatchObject({ ok: false, refusal: { status: 400, body: { error: { code: 'PAGE_RENAME_TREE_FAILED' } } } });
    const conflicts = (refused as { refusal: { body: { error: { conflicts: { path: string }[] } } } }).refusal.body.error.conflicts;
    expect(conflicts.map((conflict) => conflict.path)).toEqual(await order(taken));

    await collectionOf('pages').deleteMany({ _id: { $in: real } });
    for (const path of taken) await rawStub(path, `/mp-${tag}/elsewhere`, { head: root, creator: alice._id });
    const built = await plan(move);
    if (!built.ok) throw new Error(JSON.stringify(built.refusal));
    expect(built.plan.pages).toHaveLength(102);
    expect(built.plan.replacedStubs.map((stub) => stub.path)).toEqual(await order(taken));
  });
});
