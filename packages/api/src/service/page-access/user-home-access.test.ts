import type { Types } from 'mongoose';
import { canonicalizeBindings, type LowercaseObjectIdHex, objectIdHex } from 'src/models/page-access-canonical';
import { readCurrentPolicyGrants } from 'src/models/page-access-grant';
import { type PolicySnapshotHead, readCurrentPolicy, readPolicyByScope, swapHead } from 'src/models/page-access-policy';
import { readEveryoneRole } from 'src/models/role';
import { isPageReadableByEveryone } from 'src/plugin/plugin-context';
import { getPageAuthorizationService } from 'src/service/page-authorization';
import {
  collectModelAuthorizationSets,
  decideByModel,
  describeModelPage,
  resolveModelAccessContext,
  revalidateModelQueryHandle,
  setRequestAuthorityForTests,
} from 'src/service/page-authorization-evaluator';
import { readViewer } from 'src/service/page-authorization-read';
import { authorizeCreateScope, userPageCreation } from 'src/service/page-authorization-write';
import { adminUser, approvalBody, approve, principal, propose, replace, review } from 'src/test/access-change-plan-helpers';
import {
  binding,
  captureQueries,
  claimPageFor,
  clearCollections,
  collectionOf,
  createConfirmedSnapshot,
  hexOf,
  joinRole,
  makeRole,
  makeUser,
  newId,
  pageUnder,
  publishPolicy,
  resetNonRootPolicies,
  withPointerGateHeld,
} from 'src/test/authorization-fixtures';
import { expireLease } from 'src/test/authorization-operation-fixtures';
import { confirmationOf, planFor, rawStub, readyPage, runHierarchyCommand } from 'src/test/hierarchy-fixtures';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';
import { newCaptureBudget } from './access-change-capture';
import { bypassPlanValidationGateForTests } from './access-change-execution';
import { evaluateAccessChangeImpact, prepareAccessChangeIntent } from './access-change-impact';
import { deriveRestoreCommand, readRestoreSource } from './access-change-restore';
import { createAdminAuthorizationDispatcher } from './admin-operations';
import { type PageAccessPolicyAction, readPageAccessPolicyState, readRemovalLanding, writePageAccessPolicyCommand } from './anchor-ops';
import { retireDisabledLinkClaimsUnder, retireRootLinkClaimsBefore } from './link-share';
import { buildMovePreview, buildTrashPreview } from './move-preview';
import { validatePageAccessBindings } from './policy-bindings';
import { beginProtectedPageWrite, revalidateProtectedPageWrite } from './protected-page-write';
import { buildRecoveryReport } from './recovery-inventory';
import { ensureUserHomeAccess, resolveUserHomeOwner } from './user-home-access';

/**
 * A user always manages `/user/<username>` and everything below it, while everyone else keeps exactly what the default
 * gives them there.
 */

type User = { _id: Types.ObjectId; username: string };

let keys = 0;
const nextKey = () => `user-home-${Date.now()}-${keys++}`;
const dispatcher = () => createAdminAuthorizationDispatcher(crowi, { invalidationPublisher: async () => undefined });
const pages = () => collectionOf('pages');

async function user(status?: number): Promise<User> {
  const { _id } = await makeUser(crowi, status === undefined ? {} : { status });
  const row = await crowi.model('User').findById(_id).select('username').lean<{ username: string }>().exec();
  return { _id, username: (row as { username: string }).username };
}

async function rootHead(): Promise<PolicySnapshotHead> {
  const root = await readPolicyByScope(crowi, { kind: 'root' });
  if (!root) throw new Error('no root policy');
  return root;
}

const everyoneId = async (): Promise<Types.ObjectId> => (await readEveryoneRole(crowi))!._id;

/** Publish the root's next head directly, as an administrator's default change does. */
async function setRoot(bindings: ReturnType<typeof binding>[]): Promise<void> {
  const root = await rootHead();
  const validated = await validatePageAccessBindings(crowi, bindings);
  if (validated.kind !== 'ok') throw new Error(JSON.stringify(validated));
  const snapshot = await createConfirmedSnapshot(crowi, {
    policyId: root._id,
    policyRevision: hexOf(newId()) as LowercaseObjectIdHex,
    ownerOperationId: newId(),
    expectedHeadRevision: root.headRevision,
    bindings: validated.bindings,
    scope: { kind: 'root' },
  });
  if (snapshot.kind !== 'complete') throw new Error(snapshot.kind);
  expect(await swapHead(crowi, root._id, root.headRevision, snapshot.ref)).toBe('ok');
}

const everyoneAt = async (level: string) => binding('role', await everyoneId(), level);

const rowOf = async (pageId: Types.ObjectId) => (await pages().findOne({ _id: pageId }))!;
const pointerOf = async (pageId: Types.ObjectId) => String((await rowOf(pageId)).effectiveAccessPolicyId);
const headOf = async (pageId: Types.ObjectId) => (await readCurrentPolicy(crowi, (await rowOf(pageId)).effectiveAccessPolicyId as Types.ObjectId))!;

async function levelOf(actor: { _id: Types.ObjectId }, pageId: Types.ObjectId): Promise<string> {
  const resolved = await resolveModelAccessContext(crowi, actor._id, { kind: 'page', pageIds: [pageId] });
  if (resolved.kind !== 'ok') return resolved.kind;
  let held = 'none';
  for (const level of ['read', 'comment', 'edit', 'manage'] as const) {
    if (decideByModel(pageId, resolved.handle, level) !== 'allow') break;
    held = level;
  }
  return held;
}

async function allowedPolicies(actor: { _id: Types.ObjectId }) {
  const resolved = await resolveModelAccessContext(crowi, actor._id, { kind: 'query' });
  if (resolved.kind !== 'ok') throw new Error(resolved.kind);
  return { handle: resolved.handle, ids: collectModelAuthorizationSets(resolved.handle, 'read').allowedPolicyIds };
}

/** A home Page with one child, both following the root, then given the owner's access. */
async function homeFor(owner: User): Promise<{ home: Types.ObjectId; child: Types.ObjectId }> {
  const root = await rootHead();
  const home = await pageUnder(root, { path: `/user/${owner.username}`, creator: owner._id });
  const child = await pageUnder(root, { path: `/user/${owner.username}/notes`, creator: owner._id });
  // A range holding a previous owner's page reports how many it left.
  expect(await ensureUserHomeAccess(crowi, owner.username)).toMatchObject({ state: 'done' });
  return { home, child };
}

const command = (actor: User, pageId: Types.ObjectId, action: PageAccessPolicyAction) =>
  writePageAccessPolicyCommand(crowi, { pageId, actorId: actor._id, idempotencyKey: nextKey(), action, dispatcher: dispatcher(), source: 'web' });

async function individualize(actor: User, pageId: Types.ObjectId, bindings: ReturnType<typeof binding>[], extra: Record<string, unknown> = {}) {
  const state = await readPageAccessPolicyState(crowi, pageId);
  if (!state || state.kind !== 'inherited') throw new Error('not inherited');
  return command(actor, pageId, {
    kind: 'put',
    bindings,
    expectedRevision: null,
    expectedInheritedSource: { policyId: hexOf(state.effective._id), headRevision: state.effective.headRevision as string },
    ...extra,
  } as PageAccessPolicyAction);
}

/** DELETE of the Page's own policy, sending the confirmation the server asked for when `confirm` is given. */
async function followParent(actor: User, pageId: Types.ObjectId, extra: Record<string, unknown> = {}) {
  const state = await readPageAccessPolicyState(crowi, pageId);
  if (!state || state.kind !== 'explicit' || !state.inherited) throw new Error('not explicit');
  const landing = (await readRemovalLanding(crowi, state.page, state.inherited))!;
  return command(actor, pageId, {
    kind: 'delete',
    expectedRevision: state.own.headRevision as string,
    expectedInheritedSource: { policyId: hexOf(landing.head._id), headRevision: landing.head.headRevision as string },
    ...extra,
  } as PageAccessPolicyAction);
}

/** `count` users' "follows the default" policies, each anchoring a user page of its own, inserted in bulk. */
async function insertMarkedHomes(count: number): Promise<void> {
  const rows = Array.from({ length: count }, () => {
    const owner = newId();
    const bindings = [binding('user', owner, 'manage')];
    const canonical = canonicalizeBindings(bindings as never, { followsDefault: true });
    return { policyId: newId(), pageId: newId(), revision: hexOf(newId()), bindings, canonical };
  });
  await collectionOf('pageaccesspolicies').insertMany(
    rows.map((row) => ({
      _id: row.policyId,
      scopeKey: `page:${hexOf(row.pageId)}`,
      anchorPageId: row.pageId,
      headRevision: row.revision,
      authorizationEpoch: 1,
      headPrincipals: [...row.canonical.principalKeys],
    })),
  );
  await collectionOf('pageaccesssnapshotmanifests').insertMany(
    rows.map((row) => ({
      policyId: row.policyId,
      policyRevision: row.revision,
      digest: row.canonical.digest,
      principalKeys: [...row.canonical.principalKeys],
      bindingCount: 1,
      state: 'complete',
    })),
  );
  await collectionOf('pageaccessgrants').insertMany(rows.map((row) => ({ policyId: row.policyId, policyRevision: row.revision, ...row.bindings[0] })));
  await pages().insertMany(
    rows.map((row) => ({
      _id: row.pageId,
      path: `/user/home-${hexOf(row.pageId)}`,
      status: 'published',
      grant: 1,
      redirectTo: null,
      accessGeneration: 1,
      effectiveAccessPolicyId: row.policyId,
    })),
  );
}

describe('a user always manages their user page and below', () => {
  let alice: User;
  let bob: User;

  beforeAll(() => {
    crowi.authorizationInvalidation = { publish: async () => undefined } as never;
  });

  beforeEach(async () => {
    alice = await user();
    bob = await user();
    await enableArmsForTest('page-marker-producers');
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
  });

  afterEach(async () => {
    await setRoot([await everyoneAt('manage')]);
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
    await clearCollections('pages', 'authorizationoperations', 'pagelinkclaims', 'pagelinkshares', 'userauthorizationstates');
    await collectionOf('pagehistoryevents' as never).deleteMany({});
    await collectionOf('pointeroperationgates' as never).deleteMany({});
    await resetNonRootPolicies();
  });

  it('gives the home and the pages below a policy storing the owner alone, without touching the search of the root', async () => {
    const { home, child } = await homeFor(alice);
    const head = await headOf(home);
    expect(head.headPrincipals).toEqual(['followsDefault', `user:${objectIdHex(alice._id)}`]);
    expect(await pointerOf(child)).toBe(String(head._id));
    expect(await readCurrentPolicyGrants(crowi, head)).toEqual([{ principalType: 'user', principalId: hexOf(alice._id), level: 'manage' }]);
    expect(await ensureUserHomeAccess(crowi, alice.username)).toEqual({ state: 'done' });
    expect(await collectionOf('authorizationoperations').countDocuments({ command: 'pages.access.user-home' })).toBe(1);
  });

  it('keeps the owner managing whatever the default says, and everyone else on exactly what it says, from the next read', async () => {
    const { home, child } = await homeFor(alice);
    const onRoot = await pageUnder(await rootHead(), { path: '/elsewhere', creator: bob._id });
    const cachedBefore = await allowedPolicies(bob);
    expect(cachedBefore.ids).toContain(await pointerOf(home));
    const generation = (await rowOf(child)).accessGeneration;
    const vectorBefore = await resolveModelAccessContext(crowi, alice._id, { kind: 'page', pageIds: [child] });
    const epochBefore = vectorBefore.kind === 'ok' ? describeModelPage(vectorBefore.handle, child) : null;

    for (const narrowed of [[await everyoneAt('read')], [await everyoneAt('manage'), binding('user', alice._id, 'none')], [binding('user', bob._id, 'read')]]) {
      await setRoot(narrowed);
      expect([await levelOf(alice, home), await levelOf(alice, child)]).toEqual(['manage', 'manage']);
      expect(await levelOf(bob, child)).toBe(await levelOf(bob, onRoot));
    }
    // The last default lets alice nothing on the root's pages; bob reads there only by name.
    expect(await levelOf(alice, onRoot)).toBe('none');
    expect((await allowedPolicies(alice)).ids).toContain(await pointerOf(home));

    await setRoot([binding('user', alice._id, 'read')]);
    expect(await levelOf(bob, child)).toBe('none');
    expect((await allowedPolicies(bob)).ids).not.toContain(await pointerOf(home));
    // Nothing was rewritten, and a write accepted before the change no longer matches.
    expect((await rowOf(child)).accessGeneration).toBe(generation);
    const vectorAfter = await resolveModelAccessContext(crowi, alice._id, { kind: 'page', pageIds: [child] });
    const epochAfter = vectorAfter.kind === 'ok' ? describeModelPage(vectorAfter.handle, child) : null;
    expect(epochAfter).not.toMatchObject({ policyAuthorizationEpoch: (epochBefore as { policyAuthorizationEpoch: number }).policyAuthorizationEpoch });
  });

  it('notices a default change between a query handle and its revalidation', async () => {
    await homeFor(alice);
    const { handle } = await allowedPolicies(bob);
    expect(await revalidateModelQueryHandle(crowi, handle)).toBe('current');
    await setRoot([await everyoneAt('read')]);
    expect(await revalidateModelQueryHandle(crowi, handle)).toBe('moved');
  });

  it('counts a Role, a named user and a link holder below the home as on the root', async () => {
    const role = await makeRole(crowi);
    const carol = await user();
    await joinRole(crowi, role, carol._id);
    const { child } = await homeFor(alice);
    await setRoot([await everyoneAt('read'), binding('role', role, 'edit'), binding('user', bob._id, 'none'), binding('linkClaimant', '*', 'comment')]);
    const dave = await user();
    await claimPageFor(crowi, dave._id, child);
    expect([await levelOf(carol, child), await levelOf(bob, child), await levelOf(dave, child)]).toEqual(['edit', 'none', 'comment']);
    expect(await isPageReadableByEveryone(crowi, hexOf(child))).toBe(false);
    await setRoot([await everyoneAt('read')]);
    expect(await isPageReadableByEveryone(crowi, hexOf(child))).toBe(true);
  });

  it('lists exactly what one page at a time allows, for a Role-only reader and a link holder too', async () => {
    const role = await makeRole(crowi);
    const carol = await user();
    const dave = await user();
    await joinRole(crowi, role, carol._id);
    const { home, child } = await homeFor(alice);
    const onRoot = await pageUnder(await rootHead(), { path: '/elsewhere', creator: bob._id });
    await setRoot([binding('role', role, 'read'), binding('user', bob._id, 'manage'), binding('linkClaimant', '*', 'read')]);
    await claimPageFor(crowi, dave._id, child);

    const ids = [home, child, onRoot];
    const listed = async (actor: User) => {
      const viewer = await readViewer(crowi, actor._id);
      const rows = await crowi
        .model('Page')
        .find({ $and: [viewer.readFilter, { _id: { $in: ids } }] })
        .select('_id')
        .lean();
      return rows.map((row) => String(row._id)).sort();
    };
    const pointRead = async (actor: User) => {
      const allowed = [];
      for (const id of ids) if ((await levelOf(actor, id)) !== 'none') allowed.push(String(id));
      return allowed.sort();
    };

    expect(await listed(carol)).toEqual(ids.map(String).sort());
    expect(await listed(dave)).toEqual([String(child)]);
    for (const actor of [carol, dave]) expect(await listed(actor)).toEqual(await pointRead(actor));
  });

  it('owns by user id: a later account with the same username gets nothing from the old home', async () => {
    const { home } = await homeFor(alice);
    const username = alice.username;
    await collectionOf('users' as never).updateOne({ _id: alice._id }, { $set: { username: `gone-${username}`, status: 4 } });
    const successor = await user();
    await collectionOf('users' as never).updateOne({ _id: successor._id }, { $set: { username } });

    expect(await resolveUserHomeOwner(crowi, `/user/${username}`)).toBeNull();
    await setRoot([await everyoneAt('read')]);
    expect(await levelOf(successor, home)).toBe('read');
    expect(await ensureUserHomeAccess(crowi, username)).toEqual({ state: 'done' });
  });

  /** Alice is deleted and a new account takes her username. */
  async function succeedAlice(): Promise<User> {
    const { username } = alice;
    await collectionOf('users' as never).updateOne({ _id: alice._id }, { $set: { username: `gone-${username}`, status: 4 } });
    const successor = await user();
    await collectionOf('users' as never).updateOne({ _id: successor._id }, { $set: { username } });
    return { _id: successor._id, username };
  }

  /** An individual policy anchored on a page of its own at `path`. */
  async function anchorAt(path: string, bindings: ReturnType<typeof binding>[], creator?: Types.ObjectId) {
    const head = await publishPolicy(crowi, bindings, { kind: 'page', anchorPageId: newId() });
    const id = head.anchorPageId as Types.ObjectId;
    await pageUnder(head, { _id: id, path, ...(creator ? { creator } : {}) });
    return { id, head };
  }

  /** A page with a revision (it can be moved or trashed) holding an individual policy of its own. */
  async function readyAnchor(path: string, creator: User, bindings: ReturnType<typeof binding>[]) {
    const published = await publishPolicy(crowi, bindings, { kind: 'page', anchorPageId: newId() });
    const id = (await readyPage(path, creator, { head: published }))._id as Types.ObjectId;
    await collectionOf('pageaccesspolicies').updateOne({ _id: published._id }, { $set: { anchorPageId: id, scopeKey: `page:${hexOf(id)}` } });
    return { id, head: await headOf(id) };
  }

  const storedOn = async (pageId: Types.ObjectId) => readCurrentPolicyGrants(crowi, await headOf(pageId));

  it.each([
    ['the deleted user created it and no user page is left', 'alice', false],
    ['it has no creator', 'none', false],
    ['someone else created it and the deleted user is bound on it', 'bob', true],
  ] as const)("adds nothing to a previous owner's page: %s", async (_label, creator, deletedBound) => {
    const bindings = [binding('user', bob._id, 'manage'), ...(deletedBound ? [binding('user', alice._id, 'edit')] : [])];
    const path = `/user/${alice.username}/secret`;
    const secret = await anchorAt(path, bindings, creator === 'alice' ? alice._id : creator === 'bob' ? bob._id : undefined);
    const before = await storedOn(secret.id);
    const successor = await succeedAlice();
    const { home } = await homeFor(successor);

    expect(await levelOf(successor, home)).toBe('manage');
    expect(await levelOf(successor, secret.id)).toBe('none');
    expect(await storedOn(secret.id)).toEqual(before);
  });

  it('still adds the owner to a page they created themselves, whoever else is bound on it', async () => {
    const gone = await user();
    await homeFor(alice);
    const own = await anchorAt(`/user/${alice.username}/mine`, [binding('user', bob._id, 'manage'), binding('user', gone._id, 'read')], alice._id);
    await collectionOf('users' as never).updateOne({ _id: gone._id }, { $set: { status: 4 } });

    expect(await ensureUserHomeAccess(crowi, alice.username)).toEqual({ state: 'done' });
    expect(await levelOf(alice, own.id)).toBe('manage');
  });

  it('keeps the new owner out after the previous one is no longer named anywhere on the page or above a later one', async () => {
    const secret = await readyAnchor(`/user/${alice.username}/secret`, bob, [binding('user', bob._id, 'manage'), binding('user', alice._id, 'edit')]);
    const successor = await succeedAlice();
    await homeFor(successor);
    const save = async (pageId: Types.ObjectId) =>
      command(bob, pageId, {
        kind: 'put',
        bindings: [binding('user', bob._id, 'manage')],
        expectedRevision: (await headOf(pageId)).headRevision as string,
      } as PageAccessPolicyAction);

    for (let i = 0; i < 2; i++) {
      expect(await save(secret.id)).toMatchObject({ outcome: 'applied' });
      expect(await levelOf(successor, secret.id)).toBe('none');
    }

    const later = await pageUnder(await headOf(secret.id), { path: `/user/${successor.username}/secret/later`, creator: bob._id, createdAt: new Date() });
    expect(await individualize(bob, later, [binding('user', bob._id, 'manage')])).toMatchObject({ outcome: 'applied' });
    expect(await save(later)).toMatchObject({ outcome: 'applied' });
    expect(await ensureUserHomeAccess(crowi, successor.username)).toEqual({ state: 'done', heldBack: 2 });
    expect(await levelOf(successor, later)).toBe('none');
  });

  it('keeps the owner of a page that follows their default when someone else gives it its own permissions', async () => {
    const gone = await user();
    const { home } = await homeFor(alice);
    const notes = await pageUnder(await headOf(home), { path: `/user/${alice.username}/shared`, creator: gone._id, createdAt: new Date(0) });
    await collectionOf('users' as never).updateOne({ _id: gone._id }, { $set: { status: 4 } });

    expect(await individualize(bob, notes, [binding('user', bob._id, 'manage')])).toMatchObject({ outcome: 'applied' });
    expect(await levelOf(alice, notes)).toBe('manage');
  });

  it('keeps the owner of a page inheriting individual permissions that hold their manage when it gets its own', async () => {
    await homeFor(alice);
    const dir = await anchorAt(`/user/${alice.username}/dir`, [binding('user', bob._id, 'manage'), binding('user', alice._id, 'manage')], alice._id);
    const notes = await pageUnder(dir.head, { path: `/user/${alice.username}/dir/notes`, createdAt: new Date(0) });

    expect(await individualize(bob, notes, [binding('user', bob._id, 'manage')])).toMatchObject({ outcome: 'applied' });
    expect(await levelOf(alice, notes)).toBe('manage');
  });

  it('has no owner for a range whose only user page is a stub the deleted user created', async () => {
    await rawStub(`/user/${alice.username}`, '/elsewhere', { head: await rootHead(), creator: alice._id });
    const successor = await succeedAlice();
    expect(await resolveUserHomeOwner(crowi, `/user/${successor.username}/secret`)).toBeNull();
  });

  it("keeps the new owner out of a previous owner's page through a request, at the level a request names", async () => {
    const secret = await anchorAt(`/user/${alice.username}/secret`, [binding('user', bob._id, 'manage')], alice._id);
    const successor = await succeedAlice();
    const put = async (bindings: ReturnType<typeof binding>[]) =>
      command(bob, secret.id, {
        kind: 'put',
        bindings,
        expectedRevision: (await headOf(secret.id)).headRevision as string,
      } as PageAccessPolicyAction);

    expect(await put([binding('user', bob._id, 'manage')])).toMatchObject({ outcome: 'applied' });
    expect(await levelOf(successor, secret.id)).toBe('none');
    expect(await put([binding('user', bob._id, 'manage'), binding('user', successor._id, 'read')])).toMatchObject({ outcome: 'applied' });
    expect(await levelOf(successor, secret.id)).toBe('read');
  });

  it("keeps the new owner out of a previous owner's page through a proposal", async () => {
    const secret = await anchorAt(`/user/${alice.username}/secret`, [binding('user', bob._id, 'manage')], alice._id);
    const successor = await succeedAlice();
    bypassPlanValidationGateForTests(true);
    try {
      const plan = await propose(principal(bob._id), replace(secret.id, [binding('user', bob._id, 'manage'), binding('role', await everyoneId(), 'read')]));
      const reviewed = await review(principal(bob._id), plan);
      await approve(principal(bob._id), plan, approvalBody(plan, reviewed), dispatcher());
    } finally {
      bypassPlanValidationGateForTests(false);
      await clearCollections('accesschangeplans' as never);
    }
    expect(await storedOn(secret.id)).toHaveLength(2);
    expect(await levelOf(successor, secret.id)).toBe('read');
  });

  it("keeps the new owner out when a page inheriting a previous owner's permissions gets its own", async () => {
    const dir = await anchorAt(`/user/${alice.username}/dir`, [binding('user', bob._id, 'manage'), binding('user', alice._id, 'manage')], alice._id);
    const secret = await pageUnder(dir.head, { path: `/user/${alice.username}/dir/secret`, creator: bob._id });
    const successor = await succeedAlice();
    await homeFor(successor);

    expect(await individualize(bob, secret, [binding('user', bob._id, 'manage')])).toMatchObject({ outcome: 'applied' });
    expect(await levelOf(successor, secret)).toBe('none');
  });

  it('keeps the owner in an individual policy whatever the request says, and returns to following the default', async () => {
    const { home, child } = await homeFor(alice);
    const policy = await pointerOf(home);

    const put = await individualize(alice, home, [binding('user', bob._id, 'manage'), binding('user', alice._id, 'none')]);
    expect(put).toMatchObject({ outcome: 'applied', action: 'put', policyId: policy });
    expect(await pointerOf(child)).toBe(policy);
    expect((await headOf(home)).headPrincipals).not.toContain('followsDefault');
    await setRoot([await everyoneAt('read')]);
    expect([await levelOf(alice, child), await levelOf(bob, child)]).toEqual(['manage', 'manage']);

    const removed = await followParent(alice, home);
    const root = await rootHead();
    expect(removed).toMatchObject({ outcome: 'applied', action: 'delete', policyId: hexOf(root._id), policyRevision: root.headRevision });
    expect(await pointerOf(home)).toBe(policy);
    expect((await headOf(home)).headPrincipals).toContain('followsDefault');
    expect([await levelOf(alice, child), await levelOf(bob, child)]).toEqual(['manage', 'read']);
  });

  it('is stale when the default changed since the caller read it', async () => {
    const { home } = await homeFor(alice);
    const before = await readPageAccessPolicyState(crowi, home);
    if (before?.kind !== 'inherited') throw new Error('expected inherited');
    await setRoot([await everyoneAt('edit')]);
    const outcome = await command(alice, home, {
      kind: 'put',
      bindings: [binding('user', alice._id, 'manage')],
      expectedRevision: null,
      expectedInheritedSource: { policyId: hexOf(before.effective._id), headRevision: before.effective.headRevision as string },
    } as PageAccessPolicyAction);
    expect(outcome).toMatchObject({ outcome: 'failed', code: 'policy-revision-stale' });
  });

  it('asks once, on the composed bindings, when an administrator returns a suspended owner home to the default', async () => {
    const { home } = await homeFor(alice);
    expect(await individualize(alice, home, [binding('user', alice._id, 'manage'), binding('user', bob._id, 'manage')])).toMatchObject({ outcome: 'applied' });
    await collectionOf('users' as never).updateOne({ _id: alice._id }, { $set: { status: 3 } });
    await setRoot([await everyoneAt('read')]);

    const asked = await followParent(bob, home);
    expect(asked).toMatchObject({ outcome: 'failed', code: 'destructive-confirmation-required', reason: 'no-actionable-manager' });
    const { digest, reason } = asked as { digest: string; reason: string };
    expect(await followParent(bob, home, { confirmDestructive: true, confirmationDigest: digest, confirmationReason: reason })).toMatchObject({
      outcome: 'applied',
    });
  });

  it('applies to a suspended owner without asking, and they manage when they return', async () => {
    const suspended = await user();
    await collectionOf('users' as never).updateOne({ _id: suspended._id }, { $set: { status: 3 } });
    await setRoot([await everyoneAt('read')]);
    const { home } = await homeFor(suspended);
    await collectionOf('users' as never).updateOne({ _id: suspended._id }, { $set: { status: 2 } });
    expect(await levelOf(suspended, home)).toBe('manage');
  });

  it('adds the owner to individual policies below, keeping every other binding', async () => {
    const root = await rootHead();
    const home = await pageUnder(root, { path: `/user/${alice.username}`, creator: alice._id });
    const inner = await publishPolicy(crowi, [binding('user', bob._id, 'manage'), binding('user', alice._id, 'read')], {
      kind: 'page',
      anchorPageId: newId(),
    });
    const anchorId = inner.anchorPageId as Types.ObjectId;
    await pageUnder(inner, { _id: anchorId, path: `/user/${alice.username}/secret`, creator: alice._id });
    expect(await ensureUserHomeAccess(crowi, alice.username)).toEqual({ state: 'done' });
    expect(await levelOf(alice, anchorId)).toBe('manage');
    expect(await levelOf(bob, anchorId)).toBe('manage');
    expect(await levelOf(alice, home)).toBe('manage');
  });

  it('finishes its own interrupted install rather than starting another', async () => {
    const root = await rootHead();
    const home = await pageUnder(root, { path: `/user/${alice.username}`, creator: alice._id });
    expect(await withPointerGateHeld(crowi, () => ensureUserHomeAccess(crowi, alice.username))).toEqual({ state: 'pending', code: 'gate-busy' });
    expect(await ensureUserHomeAccess(crowi, alice.username)).toEqual({ state: 'done' });
    expect((await headOf(home)).headPrincipals).toContain('followsDefault');
    expect(await collectionOf('authorizationoperations').countDocuments({ command: 'pages.access.user-home' })).toBe(1);
  });

  it('lets a user with no user page create exactly their own, whatever the parent says', async () => {
    await setRoot([await everyoneAt('read')]);
    expect(await authorizeCreateScope(crowi, `/user/${alice.username}`, alice._id)).toBe('allow');
    expect(await authorizeCreateScope(crowi, `/user/${bob.username}`, alice._id)).not.toBe('allow');
    expect(await authorizeCreateScope(crowi, `/user/${alice.username}/x`, alice._id)).not.toBe('allow');
    await pageUnder(await rootHead(), { path: `/user/${alice.username}`, creator: alice._id });
    expect(await authorizeCreateScope(crowi, `/user/${alice.username}`, alice._id)).not.toBe('allow');
  });

  it('creates their own user page under a default that lets them create nothing, and reads it at once', async () => {
    await setRoot([await everyoneAt('read')]);
    const account = (await crowi.model('User').findById(alice._id).exec())!;
    const create = (path: string) => crowi.model('Page').createPage(path, 'home', account as never, { creation: userPageCreation(alice._id) });

    await expect(create(`/user/${bob.username}`)).rejects.toThrow();
    await expect(create(`/user/${alice.username}/x`)).rejects.toThrow();
    const created = await create(`/user/${alice.username}`);
    await crowi.drainSideEffects();

    const home = created._id as Types.ObjectId;
    expect(await levelOf(alice, home)).toBe('manage');
    expect((await headOf(home)).headPrincipals).toContain('followsDefault');
  });

  it('takes over its own accepted install after a failure, however often it is retried', async () => {
    const home = await pageUnder(await rootHead(), { path: `/user/${alice.username}`, creator: alice._id });
    const installs = () => collectionOf('authorizationoperations').countDocuments({ command: 'pages.access.user-home' });
    const accepting = crowi.authorizationInvalidation;
    crowi.authorizationInvalidation = {
      publish: async () => {
        throw new Error('invalidation is down');
      },
    } as never;
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(await ensureUserHomeAccess(crowi, alice.username)).toEqual({ state: 'pending', code: 'obligation-pending' });
        expect(await installs()).toBe(1);
      }
    } finally {
      crowi.authorizationInvalidation = accepting;
    }
    const install = await collectionOf('authorizationoperations').findOne({ command: 'pages.access.user-home' });
    await expireLease(collectionOf('authorizationoperations'), install!._id as Types.ObjectId);
    expect(await ensureUserHomeAccess(crowi, alice.username)).toEqual({ state: 'done' });
    expect(await installs()).toBe(1);
    expect(await collectionOf('authorizationoperations').countDocuments({ command: 'pages.access.user-home', state: 'succeeded' })).toBe(1);
    expect((await headOf(home)).headPrincipals).toContain('followsDefault');
  });

  it('keeps link claims through the automatic install', async () => {
    await setRoot([await everyoneAt('manage'), binding('linkClaimant', '*', 'read')]);
    const root = await rootHead();
    const home = await pageUnder(root, { path: `/user/${alice.username}`, creator: alice._id });
    const dave = await user();
    await claimPageFor(crowi, dave._id, home);

    expect(await ensureUserHomeAccess(crowi, alice.username)).toEqual({ state: 'done' });
    expect(await collectionOf('userauthorizationstates').countDocuments({ userId: dave._id, 'claims.pageId': home })).toBe(1);
  });

  it('asks before an individual policy drops the link sharing the default gave, and keeps the claims until it is confirmed', async () => {
    await setRoot([await everyoneAt('manage'), binding('linkClaimant', '*', 'read')]);
    const { home, child } = await homeFor(alice);
    const dave = await user();
    await claimPageFor(crowi, dave._id, child);
    const claims = () => collectionOf('userauthorizationstates').countDocuments({ userId: dave._id, 'claims.pageId': child });

    const bindings = [binding('user', alice._id, 'manage')];
    const asked = await individualize(alice, home, bindings);
    expect(asked).toMatchObject({ outcome: 'link-claim-confirmation-required' });
    expect(await claims()).toBe(1);
    const { digest } = (asked as { details: { digest: string } }).details;
    const extra = { confirmDestructive: true, confirmationDigest: digest, confirmationReason: 'link-claims-retired' };
    expect(await individualize(alice, home, bindings, extra)).toMatchObject({ outcome: 'applied' });
    expect(await claims()).toBe(0);
  });

  it('retires claims an earlier disable left below a user page when the default starts sharing by link again', async () => {
    const { child } = await homeFor(alice);
    const dave = await user();
    await claimPageFor(crowi, dave._id, child);
    const validated = await validatePageAccessBindings(crowi, [await everyoneAt('manage'), binding('linkClaimant', '*', 'read')]);
    if (validated.kind !== 'ok') throw new Error('bindings');

    expect(await retireRootLinkClaimsBefore(crowi, { policyId: (await rootHead())._id, bindings: validated.bindings, actorId: bob._id })).toEqual({
      kind: 'complete',
    });
    expect(await collectionOf('userauthorizationstates').countDocuments({ userId: dave._id, 'claims.pageId': child })).toBe(0);
    await setRoot([await everyoneAt('manage'), binding('linkClaimant', '*', 'read')]);
    await claimPageFor(crowi, dave._id, child);
    await setRoot([binding('user', bob._id, 'manage'), binding('linkClaimant', '*', 'read')]);
    expect(await levelOf(dave, child)).toBe('read');
  });

  it('writes nothing under legacy authority', async () => {
    const root = await rootHead();
    const home = await pageUnder(root, { path: `/user/${alice.username}`, creator: alice._id });
    setRequestAuthorityForTests(crowi, { mode: 'legacy', version: 1 });
    expect(await ensureUserHomeAccess(crowi, alice.username)).toEqual({ state: 'done' });
    expect(await pointerOf(home)).toBe(String(root._id));
    expect(await collectionOf('authorizationoperations').countDocuments({})).toBe(0);
  });

  it('takes link access away only with a confirmation, when returning to a default that shares no link', async () => {
    const { home, child } = await homeFor(alice);
    expect(await individualize(alice, home, [binding('user', alice._id, 'manage'), binding('linkClaimant', '*', 'read')], {})).toMatchObject({
      outcome: 'applied',
    });
    const dave = await user();
    await claimPageFor(crowi, dave._id, child);

    const asked = await followParent(alice, home);
    expect(asked).toMatchObject({ outcome: 'link-claim-confirmation-required' });
    const { digest } = (asked as { details: { digest: string } }).details;
    expect(await followParent(alice, home, { confirmDestructive: true, confirmationDigest: digest, confirmationReason: 'link-claims-retired' })).toMatchObject({
      outcome: 'applied',
    });
    // Sharing again on the default does not bring the old claim back.
    await setRoot([await everyoneAt('manage'), binding('linkClaimant', '*', 'read')]);
    await setRoot([binding('user', bob._id, 'manage'), binding('linkClaimant', '*', 'read')]);
    expect(await levelOf(dave, child)).toBe('none');
  });

  it('keeps claims when the default still shares by link, and retires them on the pages below when the default stops', async () => {
    await setRoot([await everyoneAt('manage'), binding('linkClaimant', '*', 'read')]);
    const { home, child } = await homeFor(alice);
    const dave = await user();
    await claimPageFor(crowi, dave._id, child);
    expect(await individualize(alice, home, [binding('user', alice._id, 'manage'), binding('linkClaimant', '*', 'read')])).toMatchObject({
      outcome: 'applied',
    });
    expect(await followParent(alice, home)).toMatchObject({ outcome: 'applied' });
    expect(await collectionOf('userauthorizationstates').countDocuments({ userId: dave._id, 'claims.pageId': child })).toBe(1);

    await setRoot([await everyoneAt('manage')]);
    expect(await retireDisabledLinkClaimsUnder(crowi, { policyId: (await rootHead())._id, actorId: bob._id })).toEqual({ kind: 'complete' });
    expect(await collectionOf('userauthorizationstates').countDocuments({ userId: dave._id, 'claims.pageId': child })).toBe(0);
  });

  it('records the composed bindings, never the stored owner alone, on a history entry', async () => {
    const home = (await readyPage(`/user/${alice.username}`, alice, { head: await rootHead() }))._id as Types.ObjectId;
    expect(await ensureUserHomeAccess(crowi, alice.username)).toEqual({ state: 'done' });
    await setRoot([await everyoneAt('read')]);
    expect(await individualize(alice, home, [binding('user', alice._id, 'manage')])).toMatchObject({ outcome: 'applied' });
    const events = await collectionOf('pagehistoryevents' as never)
      .find({ page: home, kind: 'access_policy_changed' })
      .toArray();
    const replaced = events
      .map((event) => event.payload as { action: string; before?: { source: string; bindings: unknown[] } })
      .find((payload) => payload.action === 'replace');
    expect(replaced?.before?.source).toBe('root');
    expect(replaced?.before?.bindings).toHaveLength(2);
  });

  it('treats a marked head naming no or several users as broken, for every reader', async () => {
    const { home } = await homeFor(alice);
    const head = await headOf(home);
    const broken = ['followsDefault', `user:${hexOf(alice._id)}`, `user:${hexOf(bob._id)}`];
    await collectionOf('pageaccesspolicies').updateOne({ _id: head._id }, { $set: { headPrincipals: broken } });
    await collectionOf('pageaccesssnapshotmanifests').updateOne({ policyRevision: head.headRevision }, { $set: { principalKeys: broken } });
    await expect(resolveModelAccessContext(crowi, bob._id, { kind: 'query' })).rejects.toMatchObject({ code: 'authority-unavailable' });
    expect(await levelOf(alice, home)).toBe('none');
  });

  it('refuses a write accepted before the default was narrowed', async () => {
    const { child } = await homeFor(alice);
    const begun = await beginProtectedPageWrite(crowi, { pageId: child, actorId: bob._id, requiredLevel: 'edit' });
    if (begun.kind !== 'ok') throw new Error(begun.kind);
    const service = getPageAuthorizationService(crowi);
    const probe = service.createCollabAuthorizationProbe();
    // The default is narrowed after the decision was built and before the owners it rested on are read again.
    const spy = jest.spyOn(service, 'createCollabAuthorizationProbe').mockImplementationOnce(() => async (page, actorId) => {
      const probed = await probe(page, actorId);
      await setRoot([await everyoneAt('read')]);
      return probed;
    });
    const validated = await revalidateProtectedPageWrite(crowi, {
      pageId: child,
      actorId: bob._id,
      requiredLevel: 'edit',
      expectedVector: begun.expectedVector,
      base: begun.base,
    });
    spy.mockRestore();
    expect(validated).toMatchObject({ kind: 'denied' });
  });

  it('resolves 300 user pages with one head discovery, and reads no grant a second time', async () => {
    const root = await rootHead();
    await insertMarkedHomes(300);
    expect((await allowedPolicies(bob)).ids).toHaveLength(301);
    const captured = captureQueries();
    try {
      expect((await allowedPolicies(bob)).ids).toContain(hexOf(root._id));
    } finally {
      captured.restore();
    }
    expect(captured.records.filter((record) => record.model === 'PageAccessGrant')).toHaveLength(0);
    // Two passes, one head discovery each.
    expect(captured.records.filter((record) => record.model === 'PageAccessPolicy' && 'headPrincipals' in record.filter)).toHaveLength(2);
  });

  it('copies an ancestor anchor, with the owner added, instead of following the default when that is where a removal lands', async () => {
    const ancestor = await publishPolicy(crowi, [binding('role', await everyoneId(), 'read'), binding('user', bob._id, 'manage')], {
      kind: 'page',
      anchorPageId: newId(),
    });
    await pageUnder(ancestor, { _id: ancestor.anchorPageId as Types.ObjectId, path: '/user' });
    try {
      const home = await pageUnder(ancestor, { path: `/user/${alice.username}`, creator: alice._id });
      expect(await ensureUserHomeAccess(crowi, alice.username)).toEqual({ state: 'done' });
      expect((await headOf(home)).headPrincipals).not.toContain('followsDefault');
      expect([await levelOf(alice, home), await levelOf(bob, home)]).toEqual(['manage', 'manage']);

      expect(await followParent(alice, home)).toMatchObject({ outcome: 'applied', action: 'delete' });
      expect((await headOf(home)).headPrincipals).not.toContain('followsDefault');
      expect(await levelOf(alice, home)).toBe('manage');
    } finally {
      await pages().deleteMany({ path: '/user' });
    }
  });

  it('lists a broken marked snapshot among the broken policies', async () => {
    const { home } = await homeFor(alice);
    const head = await headOf(home);
    await collectionOf('pageaccessgrants').deleteMany({ policyId: head._id });
    const report = await buildRecoveryReport(crowi);
    expect(report.healthIssues.items.map((item) => item.policyId)).toContain(hexOf(head._id));
  });

  describe('moves', () => {
    const preview = async (actor: User, pageId: Types.ObjectId, oldPath: string, newPath: string, strategy: 'keep-original' | 'adopt-destination') => {
      const account = (await crowi.model('User').findById(actor._id).exec())!;
      const built = await buildMovePreview(crowi, {
        actor: account as never,
        pageId,
        oldPath,
        newPath,
        includeDescendants: false,
        createRedirect: false,
        strategy,
      });
      if (!built.ok) throw new Error(JSON.stringify(built.refusal));
      return built.plan;
    };

    it('adds the owner to the copy kept on the way in, and keeps the composed copy on the way out', async () => {
      const { child } = await homeFor(alice);
      await setRoot([await everyoneAt('manage'), binding('user', bob._id, 'read')]);
      const outside = await pageUnder(await rootHead(), { path: '/outside', creator: alice._id });
      const inward = await preview(alice, outside, '/outside', `/user/${alice.username}/inside`, 'keep-original');
      expect(inward.publish?.bindings).toContainEqual({ principalType: 'user', principalId: hexOf(alice._id), level: 'manage' });
      expect(inward.publish?.bindings).toContainEqual({ principalType: 'user', principalId: hexOf(bob._id), level: 'read' });

      const outward = await preview(alice, child, `/user/${alice.username}/notes`, '/taken-out', 'keep-original');
      expect(outward.publish?.bindings).toContainEqual({ principalType: 'user', principalId: hexOf(alice._id), level: 'manage' });
      expect(outward.publish?.bindings).toHaveLength(3);
    });

    function moveRequest(
      command: 'rename' | 'subtree-rename',
      pageId: Types.ObjectId,
      oldPath: string,
      newPath: string,
      strategy: 'keep-original' | 'adopt-destination' = 'keep-original',
    ) {
      return { command, pageId, oldPath, newPath, includeDescendants: command === 'subtree-rename', createRedirect: false, strategy };
    }

    async function move(command: 'rename' | 'subtree-rename', actor: User, pageId: Types.ObjectId, oldPath: string, newPath: string) {
      const request = moveRequest(command, pageId, oldPath, newPath);
      const plan = await planFor({ ...request, actor });
      return runHierarchyCommand({ ...request, actor, ...confirmationOf(plan) });
    }

    /** A user page of alice's, given her access, with one ready page below it. */
    async function readyHome() {
      const home = (await readyPage(`/user/${alice.username}`, alice, { head: await rootHead() }))._id as Types.ObjectId;
      expect(await ensureUserHomeAccess(crowi, alice.username)).toEqual({ state: 'done' });
      const from = `/user/${alice.username}/notes`;
      const child = (await readyPage(from, alice, { head: await headOf(home) }))._id as Types.ObjectId;
      return { home, child, from };
    }

    it('leaves only the destination policy on a page moved out to follow it', async () => {
      const { child, from } = await readyHome();
      await setRoot([await everyoneAt('edit')]);
      const request = moveRequest('rename', child, from, `/taken-out-${hexOf(newId())}`, 'adopt-destination');
      const plan = await planFor({ ...request, actor: alice });

      expect(await runHierarchyCommand({ ...request, actor: alice, ...confirmationOf(plan) })).toMatchObject({ kind: 'completed' });
      expect(await pointerOf(child)).toBe(String((await rootHead())._id));
      expect([await levelOf(alice, child), await levelOf(bob, child)]).toEqual(['edit', 'edit']);
    });

    it('refuses to run a move previewed before the default changed', async () => {
      const { child, from } = await readyHome();
      const request = moveRequest('rename', child, from, `/taken-out-${hexOf(newId())}`);
      const plan = await planFor({ ...request, actor: alice });
      await setRoot([await everyoneAt('edit')]);

      expect(await runHierarchyCommand({ ...request, actor: alice, ...confirmationOf(plan) })).toMatchObject({
        kind: 'confirmation',
        code: 'PREVIEW_STALE',
      });
      expect((await rowOf(child)).path).toBe(from);
    });

    it("moves a page out of a suspended owner's individual user page, keeping their manage on the copy", async () => {
      const home = (await readyPage(`/user/${alice.username}`, alice, { head: await rootHead() }))._id as Types.ObjectId;
      expect(await ensureUserHomeAccess(crowi, alice.username)).toEqual({ state: 'done' });
      expect(await individualize(alice, home, [binding('user', alice._id, 'manage'), binding('user', bob._id, 'manage')])).toMatchObject({
        outcome: 'applied',
      });
      const from = `/user/${alice.username}/notes`;
      const child = (await readyPage(from, alice, { head: await headOf(home) }))._id as Types.ObjectId;
      await collectionOf('users' as never).updateOne({ _id: alice._id }, { $set: { status: 3 } });

      const to = `/taken-out-${hexOf(newId())}`;
      expect(await move('rename', bob, child, from, to)).toMatchObject({ kind: 'completed' });
      expect((await rowOf(child)).path).toBe(to);
      expect((await headOf(child)).anchorPageId?.equals(child)).toBe(true);
      expect(await readCurrentPolicyGrants(crowi, await headOf(child))).toContainEqual({
        principalType: 'user',
        principalId: hexOf(alice._id),
        level: 'manage',
      });
    });

    it("keeps the new owner out of the copy a previous owner's page takes within the range", async () => {
      const dirPath = `/user/${alice.username}/dir`;
      const dirId = newId();
      const inner = await publishPolicy(crowi, [binding('user', bob._id, 'manage'), binding('user', alice._id, 'manage')], {
        kind: 'page',
        anchorPageId: dirId,
      });
      const dir = (await readyPage(dirPath, alice, { head: inner }))._id as Types.ObjectId;
      await collectionOf('pageaccesspolicies').updateOne({ _id: inner._id }, { $set: { anchorPageId: dir, scopeKey: `page:${hexOf(dir)}` } });
      const from = `${dirPath}/notes`;
      const child = (await readyPage(from, alice, { head: inner }))._id as Types.ObjectId;
      const successor = await succeedAlice();
      await homeFor(successor);

      expect(await move('rename', bob, child, from, `/user/${successor.username}/moved`)).toMatchObject({ kind: 'completed' });
      expect((await headOf(child)).anchorPageId?.equals(child)).toBe(true);
      expect(await levelOf(successor, child)).toBe('none');
    });

    it("keeps the new owner out of a previous owner's own permissions moved within the range or restored", async () => {
      const secret = await readyAnchor(`/user/${alice.username}/secret`, bob, [binding('user', bob._id, 'manage'), binding('user', alice._id, 'edit')]);
      const successor = await succeedAlice();
      await homeFor(successor);
      const from = `/user/${successor.username}/secret`;
      const to = `/user/${successor.username}/kept`;

      expect(await move('rename', bob, secret.id, from, to)).toMatchObject({ kind: 'completed' });
      expect(await levelOf(successor, secret.id)).toBe('none');

      for (const input of [{ command: 'trash' as const }, { command: 'restore' as const }]) {
        const request = { ...input, pageId: secret.id, createRedirect: input.command === 'trash' };
        const plan = await planFor({ ...request, actor: bob, oldPath: null, newPath: null, includeDescendants: false, strategy: null });
        expect(await runHierarchyCommand({ ...request, actor: bob, ...confirmationOf(plan) })).toMatchObject({ kind: 'completed' });
      }
      expect((await rowOf(secret.id)).path).toBe(to);
      expect(await levelOf(successor, secret.id)).toBe('none');
    });

    it("keeps the new owner out of the copy of a previous owner's permissions a later page inherited", async () => {
      const dir = await readyAnchor(`/user/${alice.username}/dir`, alice, [binding('user', bob._id, 'manage'), binding('user', alice._id, 'edit')]);
      const successor = await succeedAlice();
      await homeFor(successor);
      const from = `/user/${successor.username}/dir/later`;
      const later = (await readyPage(from, bob, { head: dir.head }))._id as Types.ObjectId;

      expect(await move('rename', bob, later, from, `/user/${successor.username}/other`)).toMatchObject({ kind: 'completed' });
      expect((await headOf(later)).anchorPageId?.equals(later)).toBe(true);
      expect(await levelOf(successor, later)).toBe('none');
    });

    it('gives the owner manage on a page keeping its own permissions into the range, whoever created it', async () => {
      await homeFor(alice);
      const gone = await user();
      const from = `/elsewhere-${hexOf(newId())}`;
      const own = await readyAnchor(from, gone, [binding('user', bob._id, 'manage')]);
      await collectionOf('users' as never).updateOne({ _id: gone._id }, { $set: { status: 4 } });
      const to = `/user/${alice.username}/in`;

      const plan = await planFor({ ...moveRequest('rename', own.id, from, to), actor: bob });
      expect(plan.publish?.bindings).toContainEqual({ principalType: 'user', principalId: hexOf(alice._id), level: 'manage' });
      expect(await runHierarchyCommand({ ...moveRequest('rename', own.id, from, to), actor: bob, ...confirmationOf(plan) })).toMatchObject({
        kind: 'completed',
      });
      expect([await levelOf(alice, own.id), await levelOf(bob, own.id)]).toEqual(['manage', 'manage']);
      const events = await collectionOf('pagehistoryevents' as never)
        .find({ page: own.id, kind: 'access_policy_changed' })
        .toArray();
      expect(events.map((event) => (event.payload as { action: string }).action)).toEqual(['replace']);
    });

    it('records what a child left behind followed before the move rewrote the permissions', async () => {
      await homeFor(alice);
      const from = `/elsewhere-${hexOf(newId())}`;
      const own = await readyAnchor(from, bob, [binding('user', bob._id, 'manage')]);
      const child = (await readyPage(`${from}/child`, bob, { head: own.head }))._id as Types.ObjectId;

      expect(await move('rename', bob, own.id, from, `/user/${alice.username}/in`)).toMatchObject({ kind: 'completed' });
      const event = await collectionOf('pagehistoryevents' as never).findOne({ page: child, kind: 'access_policy_changed' });
      expect((event?.payload as { before: { bindings: unknown[] } }).before.bindings).toHaveLength(1);
    });

    it('copies a suspended user and an inactive Role on the default when a page is moved out keeping its permissions', async () => {
      const carol = await user();
      const role = await makeRole(crowi);
      const { child, from } = await readyHome();
      await setRoot([await everyoneAt('edit'), binding('user', carol._id, 'manage'), binding('role', role, 'edit')]);
      await collectionOf('users' as never).updateOne({ _id: carol._id }, { $set: { status: 3 } });
      await collectionOf('roles' as never).updateOne({ _id: role }, { $set: { status: 'inactive' } });

      expect(await move('rename', alice, child, from, `/taken-out-${hexOf(newId())}`)).toMatchObject({ kind: 'completed' });
      expect(await readCurrentPolicyGrants(crowi, await headOf(child))).toHaveLength(4);
      await collectionOf('users' as never).updateOne({ _id: carol._id }, { $set: { status: 2 } });
      expect(await levelOf(carol, child)).toBe('manage');
    });

    it('adds the owner to an inner anchor a move within the user page kept', async () => {
      const home = (await readyPage(`/user/${alice.username}`, alice, { head: await rootHead() }))._id as Types.ObjectId;
      expect(await ensureUserHomeAccess(crowi, alice.username)).toEqual({ state: 'done' });
      const from = `/user/${alice.username}/dir`;
      const dir = (await readyPage(from, alice, { head: await headOf(home) }))._id as Types.ObjectId;
      const secretId = newId();
      const inner = await publishPolicy(crowi, [binding('user', bob._id, 'manage')], { kind: 'page', anchorPageId: secretId });
      const secret = (await readyPage(`${from}/secret`, alice, { head: inner }))._id as Types.ObjectId;
      await collectionOf('pageaccesspolicies').updateOne({ _id: inner._id }, { $set: { anchorPageId: secret, scopeKey: `page:${hexOf(secret)}` } });
      expect(await levelOf(alice, secret)).toBe('none');

      const to = `/user/${alice.username}/dir2`;
      expect(await move('subtree-rename', bob, dir, from, to)).toMatchObject({ kind: 'completed' });
      expect((await rowOf(secret)).path).toBe(`${to}/secret`);
      expect([await levelOf(alice, secret), await levelOf(bob, secret)]).toEqual(['manage', 'manage']);
    });
  });

  it("trashes a deleted user's page as an individual policy holding what it decided", async () => {
    const home = (await readyPage(`/user/${alice.username}`, alice, { head: await rootHead() }))._id as Types.ObjectId;
    expect(await ensureUserHomeAccess(crowi, alice.username)).toEqual({ state: 'done' });
    const policy = await pointerOf(home);
    await collectionOf('users' as never).updateOne({ _id: alice._id }, { $set: { username: `gone-${alice.username}`, status: 4 } });
    await collectionOf('users' as never).updateOne({ _id: bob._id }, { $set: { admin: true } });
    const account = (await crowi.model('User').findById(bob._id).exec())!;
    const built = await buildTrashPreview(crowi, { actor: account as never, pageId: home });
    if (!built.ok) throw new Error(JSON.stringify(built.refusal));
    expect(built.plan.publish).toMatchObject({ rewritesOwn: true });
    expect(built.plan.rule.movedTarget).toBeNull();

    const request = { command: 'trash' as const, pageId: home, createRedirect: true, actor: bob, ...confirmationOf(built.plan) };
    expect(await runHierarchyCommand(request)).toMatchObject({ kind: 'completed' });
    expect(await pointerOf(home)).toBe(policy);
    expect((await headOf(home)).headPrincipals).not.toContain('followsDefault');
    expect(await readCurrentPolicyGrants(crowi, await headOf(home))).toHaveLength(2);
  });

  it("records a child left behind by the trash of a deleted user's page as having followed the default", async () => {
    const home = (await readyPage(`/user/${alice.username}`, alice, { head: await rootHead() }))._id as Types.ObjectId;
    expect(await ensureUserHomeAccess(crowi, alice.username)).toEqual({ state: 'done' });
    const child = (await readyPage(`/user/${alice.username}/notes`, alice, { head: await headOf(home) }))._id as Types.ObjectId;
    await collectionOf('users' as never).updateOne({ _id: alice._id }, { $set: { username: `gone-${alice.username}`, status: 4 } });
    await collectionOf('users' as never).updateOne({ _id: bob._id }, { $set: { admin: true } });

    const request = { command: 'trash' as const, pageId: home, createRedirect: true };
    const plan = await planFor({ ...request, actor: bob, oldPath: null, newPath: null, includeDescendants: false, strategy: null });
    expect(await runHierarchyCommand({ ...request, actor: bob, ...confirmationOf(plan) })).toMatchObject({ kind: 'completed' });
    const event = await collectionOf('pagehistoryevents' as never).findOne({ page: child, kind: 'access_policy_changed' });
    expect((event?.payload as { before: { source: string } }).before.source).toBe('root');
  });

  describe('permission change plans', () => {
    afterEach(async () => {
      await clearCollections('accesschangeplans' as never);
    });

    it('shows the owner in the proposal and runs it on the home without re-pointing anything', async () => {
      bypassPlanValidationGateForTests(true);
      try {
        const { home, child } = await homeFor(alice);
        const policy = await pointerOf(home);
        const plan = await propose(principal(alice._id), replace(home, [binding('user', bob._id, 'manage')]));
        expect((plan.diff as { bindings: { after: unknown[] } }).bindings.after).toContainEqual({
          principalType: 'user',
          principalId: hexOf(alice._id),
          level: 'manage',
        });
        const reviewed = await review(principal(alice._id), plan);
        await approve(principal(alice._id), plan, approvalBody(plan, reviewed), dispatcher());
        expect((await headOf(home)).headPrincipals).not.toContain('followsDefault');
        expect([await pointerOf(home), await pointerOf(child)]).toEqual([policy, policy]);
      } finally {
        bypassPlanValidationGateForTests(false);
      }
    });

    it('undoes an individualization by returning to following the default', async () => {
      bypassPlanValidationGateForTests(true);
      try {
        const { home } = await homeFor(alice);
        const plan = await propose(principal(alice._id), replace(home, [binding('user', alice._id, 'manage')]));
        const reviewed = await review(principal(alice._id), plan);
        await approve(principal(alice._id), plan, approvalBody(plan, reviewed), dispatcher());
        const operation = await collectionOf('authorizationoperations').findOne({ command: 'pages.access.policy.put', state: 'succeeded' });
        const source = await readRestoreSource(crowi, hexOf(operation!._id as Types.ObjectId));
        const derived = await deriveRestoreCommand(
          crowi,
          source!,
          newCaptureBudget({ deadline: Date.now() + 10_000, maxTimeMS: 5000, remainingBytes: 1 << 20, remainingRows: 100 }),
        );
        expect(derived).toEqual({ kind: 'command', command: { kind: 'page-policy.inherit', pageId: hexOf(home) } });
      } finally {
        bypassPlanValidationGateForTests(false);
      }
    });

    it('runs a proposal to return an individual user page to following the default', async () => {
      bypassPlanValidationGateForTests(true);
      try {
        const { home, child } = await homeFor(alice);
        const policy = await pointerOf(home);
        expect(await individualize(alice, home, [binding('user', alice._id, 'manage'), binding('user', bob._id, 'edit')])).toMatchObject({
          outcome: 'applied',
        });
        await setRoot([await everyoneAt('read')]);

        const plan = await propose(principal(alice._id), { kind: 'page-policy.inherit', pageId: hexOf(home) });
        const reviewed = await review(principal(alice._id), plan);
        await approve(principal(alice._id), plan, approvalBody(plan, reviewed), dispatcher());

        expect((await headOf(home)).headPrincipals).toContain('followsDefault');
        expect([await pointerOf(home), await pointerOf(child)]).toEqual([policy, policy]);
        expect([await levelOf(alice, child), await levelOf(bob, child)]).toEqual(['manage', 'read']);
      } finally {
        bypassPlanValidationGateForTests(false);
      }
    });

    it('answers a stored proposal whose diff lacks the owner as stale', async () => {
      const { home } = await homeFor(alice);
      const plan = await propose(principal(alice._id), replace(home, [binding('user', bob._id, 'manage')]));
      // What a proposal stored before the range had an owner holds: evidence that names none.
      await collectionOf('accesschangeplans' as never).updateOne(
        { _id: plan._id },
        { $unset: { 'before.evidence.target.homeOwnerId': '', 'before.evidence.pages.$[].homeOwnerId': '' } },
      );

      await expect(review(principal(alice._id), plan)).rejects.toThrow('PLAN_STALE');
      expect(await collectionOf('accesschangeplans' as never).findOne({ _id: plan._id })).toMatchObject({ state: 'stale', staleReason: 'evidence-changed' });
    });

    it('counts, for a membership removal with 300 other user pages, exactly the pages the user then cannot read', async () => {
      const role = await makeRole(crowi);
      const admin = await adminUser();
      await joinRole(crowi, role, alice._id);
      const onRoot = await pageUnder(await rootHead(), { path: '/elsewhere', creator: bob._id });
      const { home, child } = await homeFor(alice);
      await setRoot([binding('role', role, 'edit'), binding('user', admin._id, 'manage')]);
      await insertMarkedHomes(300);
      const others = (
        await pages()
          .find({ path: { $regex: '^/user/home-' } })
          .toArray()
      ).map((page) => page._id as Types.ObjectId);
      const readable = async () => {
        const held = [];
        for (const pageId of [onRoot, home, child, ...others.slice(0, 3)]) held.push((await levelOf(alice, pageId)) !== 'none');
        return held;
      };
      expect(await readable()).toEqual([true, true, true, true, true, true]);

      bypassPlanValidationGateForTests(true);
      try {
        const who = principal(admin._id, { admin: true });
        const plan = await propose(who, { kind: 'membership.remove', roleId: hexOf(role), userId: hexOf(alice._id) });
        // The one root page and the 300 other homes; never her own two.
        expect((plan.impact as { counts: Record<string, unknown> }).counts).toMatchObject({ usersLosingRead: 1, pageUserPairsLosingRead: 301 });
        const reviewed = await review(who, plan);
        await approve(who, plan, approvalBody(plan, reviewed), dispatcher());
      } finally {
        bypassPlanValidationGateForTests(false);
      }
      expect(await readable()).toEqual([false, true, true, false, false, false]);
    });

    it('does not count the owner as losing their own pages when a Role on the root is removed', async () => {
      const role = await makeRole(crowi);
      await joinRole(crowi, role, alice._id);
      await joinRole(crowi, role, bob._id);
      await homeFor(alice);
      await setRoot([await everyoneAt('read'), binding('role', role, 'edit')]);
      const prepared = prepareAccessChangeIntent({ kind: 'role.delete', roleId: hexOf(role) });
      if (prepared.kind !== 'ok') throw new Error('intent');
      const outcome = await evaluateAccessChangeImpact(crowi, { intent: prepared.intent, proposerId: alice._id, witnessRule: 'any' });
      if (outcome.kind !== 'evaluated') throw new Error(outcome.kind);
      expect(outcome.evidence.pages.filter((page) => page.homeOwnerId === hexOf(alice._id))).toHaveLength(2);
      expect(outcome.evidence.policies.some((policy) => policy.followsDefault)).toBe(false);
      expect(outcome.evaluation.impact.counts.pageUserPairsLosingRead).toBe(0);
    });
  });
});
