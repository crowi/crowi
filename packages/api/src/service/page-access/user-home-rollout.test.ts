import { Types } from 'mongoose';
import { canonicalizeBindings, type LowercaseObjectIdHex, objectIdHex } from 'src/models/page-access-canonical';
import { readCurrentPolicyGrants } from 'src/models/page-access-grant';
import { type PolicySnapshotHead, readCurrentPolicy, readPolicyByScope, swapHead } from 'src/models/page-access-policy';
import { claimPageSearchWork, enqueuePageSearchWork } from 'src/models/page-search-work';
import { readEveryoneRole } from 'src/models/role';
import { decideByModel, resolveModelAccessContext, setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import {
  binding,
  captureNativeCalls,
  clearCollections,
  collectionOf,
  createConfirmedSnapshot,
  hexOf,
  makeRole,
  makeUser,
  newId,
  pageUnder,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { expireLease } from 'src/test/authorization-operation-fixtures';
import { rawStub, readyPage } from 'src/test/hierarchy-fixtures';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';
import * as loggerModule from 'src/util/logger';
import { validatePageAccessBindings } from './policy-bindings';
import { runUserHomeRolloutPass } from './user-home-rollout';

/** The user pages that existed before are brought up to "the owner always manages", in passes that can stop anywhere. */

type User = { _id: Types.ObjectId; username: string };

const pages = () => collectionOf('pages');
const operations = () => collectionOf('authorizationoperations');
const invalidation = { publish: async () => undefined } as never;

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

const everyoneAt = async (level: string) => binding('role', (await readEveryoneRole(crowi))!._id, level);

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

const rowOf = async (pageId: Types.ObjectId) => (await pages().findOne({ _id: pageId }))!;
const pointerOf = async (pageId: Types.ObjectId) => String((await rowOf(pageId)).effectiveAccessPolicyId);
const headOf = async (pageId: Types.ObjectId) => (await readCurrentPolicy(crowi, (await rowOf(pageId)).effectiveAccessPolicyId as Types.ObjectId))!;
const bindingsOf = async (pageId: Types.ObjectId) => readCurrentPolicyGrants(crowi, await headOf(pageId));

/** A redirect stub is judged together with its target, as following an old address does. */
async function levelOf(actor: { _id: Types.ObjectId }, pageId: Types.ObjectId): Promise<string> {
  const resolved = await resolveModelAccessContext(crowi, actor._id, { kind: 'page', pageIds: [pageId] });
  if (resolved.kind !== 'ok') return resolved.kind;
  let held = 'none';
  for (const level of ['read', 'comment', 'edit', 'manage'] as const) {
    if (decideByModel(pageId, resolved.handle, level, { redirect: 'pair' }) !== 'allow') break;
    held = level;
  }
  return held;
}

/** A user page and one page below it as they were before the upgrade: both follow the root. */
async function legacyHome(owner: User): Promise<{ home: Types.ObjectId; child: Types.ObjectId }> {
  const root = await rootHead();
  const home = await pageUnder(root, { path: `/user/${owner.username}`, creator: owner._id, revision: newId() });
  const child = await pageUnder(root, { path: `/user/${owner.username}/notes`, creator: owner._id, revision: newId() });
  return { home, child };
}

/** A redirect stub as a rename leaves it, with the generation a model read judges it at. */
async function stubAt(path: string, redirectTo: string, head: PolicySnapshotHead): Promise<Types.ObjectId> {
  const stubId = await rawStub(path, redirectTo, { head });
  await pages().updateOne({ _id: stubId }, { $set: { accessGeneration: 1 } });
  return stubId;
}

/** A Page holding its own individual policy. */
async function anchoredPage(path: string, creator: Types.ObjectId, bindings: ReturnType<typeof binding>[]): Promise<Types.ObjectId> {
  const pageId = newId();
  const head = await publishPolicy(crowi, bindings, { kind: 'page', anchorPageId: pageId });
  await pageUnder(head, { _id: pageId, path, creator, revision: newId() });
  return pageId;
}

const pass = () => runUserHomeRolloutPass(crowi);

/** Let every unfinished operation be taken over, as its lease lapsing would. */
async function lapseLeases(): Promise<void> {
  for (const operation of await operations().find({ state: 'pending' }).toArray()) await expireLease(operations(), operation._id as Types.ObjectId);
}

/** Run `fn` with a search backend that is up, or stopped. */
async function withSearch<T>(fn: () => Promise<T>, down = false): Promise<T> {
  if (!crowi.pluginRegistries) throw new Error('pluginRegistries not initialized');
  const original = crowi.pluginRegistries.active.search;
  crowi.pluginRegistries.active.search = {
    // A backend that is stopped is found out before any write, so no search work is left owned.
    async isIndexingAvailable() {
      if (down) throw new Error('down');
      return true;
    },
    async index() {},
    async remove() {},
    async query() {
      return { total: 0, hits: [] };
    },
  };
  try {
    return await fn();
  } finally {
    crowi.pluginRegistries.active.search = original;
  }
}

/** Run `fn` while another owner holds the Page's search update, as a process stopped in the middle of one leaves it. */
async function withSearchWorkHeld<T>(pageId: Types.ObjectId, fn: () => Promise<T>): Promise<T> {
  await enqueuePageSearchWork(crowi, pageId);
  if (!(await claimPageSearchWork(crowi, pageId))) throw new Error('search work not claimed');
  return withSearch(fn);
}

/** The documents every write method of the driver was called with while `fn` ran. */
async function writesOf(fn: () => Promise<unknown>): Promise<string[]> {
  const captured = captureNativeCalls([
    'insertOne',
    'insertMany',
    'updateOne',
    'updateMany',
    'replaceOne',
    'findOneAndUpdate',
    'findOneAndDelete',
    'deleteOne',
    'deleteMany',
    'bulkWrite',
  ]);
  try {
    await fn();
  } finally {
    captured.restore();
  }
  return captured.calls.map((call) => `${call.collection}.${call.method}`);
}

const homeRowsOf = (username: string) => pages().countDocuments({ path: `/user/${username}` });

/** Publish the next head of an anchor directly, for binding sets no command would produce. */
async function replaceBindings(head: PolicySnapshotHead, anchorPageId: Types.ObjectId, bindings: ReturnType<typeof binding>[]): Promise<void> {
  const revision = hexOf(newId()) as LowercaseObjectIdHex;
  const snapshot = await createConfirmedSnapshot(crowi, {
    policyId: head._id,
    policyRevision: revision,
    ownerOperationId: newId(),
    expectedHeadRevision: head.headRevision,
    bindings: canonicalizeBindings(bindings as never).sorted as never,
    scope: { kind: 'page', anchorPageId, publisher: 'system' },
  });
  if (snapshot.kind !== 'complete') throw new Error(snapshot.kind);
  expect(await swapHead(crowi, head._id, head.headRevision, snapshot.ref)).toBe('ok');
}

describe('existing user pages are brought up to "the owner always manages"', () => {
  beforeAll(() => {
    crowi.authorizationInvalidation = invalidation;
  });

  beforeEach(async () => {
    crowi.authorizationInvalidation = invalidation;
    await collectionOf('users' as never).deleteMany({});
    await enableArmsForTest('page-marker-producers');
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
  });

  afterEach(async () => {
    await crowi.drainSideEffects();
    await setRoot([await everyoneAt('manage')]);
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
    await clearCollections('pages', 'authorizationoperations', 'pagelinkclaims', 'pagelinkshares', 'userauthorizationstates');
    await collectionOf('user_activations' as never).deleteMany({});
    await collectionOf('pagehistoryevents' as never).deleteMany({});
    await collectionOf('pointeroperationgates' as never).deleteMany({});
    await collectionOf('pagesearchworks' as never).deleteMany({});
    await resetNonRootPolicies();
  });

  it('keeps the owner managing after the default is narrowed, everyone else following it, and writes nothing again', async () => {
    const alice = await user();
    const bob = await user();
    const { home, child } = await legacyHome(alice);

    expect(await pass()).toMatchObject({ done: 2, skipped: 0, pending: 0, retry: false });
    await setRoot([await everyoneAt('read')]);
    expect([await levelOf(alice, home), await levelOf(alice, child)]).toEqual(['manage', 'manage']);
    expect([await levelOf(bob, home), await levelOf(bob, child)]).toEqual(['read', 'read']);

    let second: Awaited<ReturnType<typeof pass>> | undefined;
    const writes = await writesOf(async () => {
      second = await pass();
    });
    expect(second).toMatchObject({ done: 2, pending: 0, retry: false });
    expect(writes).toEqual([]);
  });

  it('keeps every binding of an individual policy and adds only the owner, on the user page and below', async () => {
    const alice = await user();
    const suspended = await user();
    const role = await makeRole(crowi);
    const home = await anchoredPage(`/user/${alice.username}`, alice._id, [
      binding('user', alice._id, 'read'),
      binding('user', suspended._id, 'edit'),
      binding('role', role, 'comment'),
    ]);
    const inner = await anchoredPage(`/user/${alice.username}/secret`, alice._id, [binding('user', alice._id, 'none'), binding('user', suspended._id, 'read')]);
    await collectionOf('users' as never).updateOne({ _id: suspended._id }, { $set: { status: crowi.model('User').STATUS_SUSPENDED } });
    await collectionOf('roles' as never).updateOne({ _id: role }, { $set: { status: 'inactive' } });

    expect(await pass()).toMatchObject({ pending: 0, retry: false });
    const sorted = (rows: readonly { principalId: string; level: string }[]) => rows.map((row) => `${row.principalId}:${row.level}`).sort();
    expect(sorted(await bindingsOf(home))).toEqual(
      sorted([
        { principalId: objectIdHex(alice._id), level: 'manage' },
        { principalId: objectIdHex(suspended._id), level: 'edit' },
        { principalId: hexOf(role), level: 'comment' },
      ]),
    );
    expect(sorted(await bindingsOf(inner))).toEqual(
      sorted([
        { principalId: objectIdHex(alice._id), level: 'manage' },
        { principalId: objectIdHex(suspended._id), level: 'read' },
      ]),
    );
  });

  it("copies an ancestor's anchor with the owner added instead of following the default", async () => {
    const alice = await user();
    const bob = await user();
    await anchoredPage('/user', bob._id, [binding('user', bob._id, 'manage')]);
    const above = await headOf((await pages().findOne({ path: '/user' }))!._id as Types.ObjectId);
    const home = await pageUnder(above, { path: `/user/${alice.username}`, creator: alice._id, revision: newId() });

    await pass();
    const head = await headOf(home);
    expect(head.headPrincipals).not.toContain('followsDefault');
    expect([await levelOf(alice, home), await levelOf(bob, home)]).toEqual(['manage', 'manage']);
    expect(await levelOf(await user(), home)).toBe('none');
  });

  it('takes over an install a stopped process left behind instead of starting another', async () => {
    const alice = await user();
    const { child } = await legacyHome(alice);
    // Publishing cannot be completed: the install stays pending as it would if the process had stopped.
    crowi.authorizationInvalidation = null;
    expect(await pass()).toMatchObject({ pending: 1, retry: true });
    expect(await operations().countDocuments({ state: 'pending' })).toBe(1);

    crowi.authorizationInvalidation = invalidation;
    await lapseLeases();
    expect(await pass()).toMatchObject({ done: 1, pending: 0, retry: false });
    expect(await operations().countDocuments({ command: 'pages.access.user-home' })).toBe(1);
    expect((await rowOf(child)).accessPolicyTransition ?? null).toBeNull();
    await setRoot([await everyoneAt('read')]);
    expect(await levelOf(alice, child)).toBe('manage');
  });

  it('leaves an operation flagged for a person alone and ends instead of retrying', async () => {
    const alice = await user();
    await legacyHome(alice);
    crowi.authorizationInvalidation = null;
    await pass();
    await operations().updateOne({ state: 'pending' }, { $set: { 'progress.recovery': 'required', 'progress.recoveryCode': 'corrupt-evidence' } });
    crowi.authorizationInvalidation = invalidation;
    await lapseLeases();

    let report: Awaited<ReturnType<typeof pass>> | undefined;
    const writes = await writesOf(async () => {
      report = await pass();
    });
    expect(report).toMatchObject({ skipped: 1, pending: 0, codes: { 'operation-failed': 1 }, retry: false });
    expect(writes).toEqual([]);
  });

  it('does not report a pass cut short by shutdown as finished', async () => {
    await legacyHome(await user());
    await legacyHome(await user());
    const info = jest.fn();
    const spy = jest.spyOn(loggerModule, 'createLogger').mockReturnValue({ debug: jest.fn(), info, warn: jest.fn(), error: jest.fn() });
    let asked = 0;
    const report = await runUserHomeRolloutPass(crowi, { stopped: () => asked++ > 0 });
    spy.mockRestore();
    const messages = info.mock.calls.map(([message]) => message);

    expect(report).toMatchObject({ done: 1, retry: true });
    expect(messages).toContain('user page access pass stopped');
    expect(messages).not.toContain('user page access pass finished');
  });

  it('gives a user one policy and no duplicate history entry when two processes run a pass at once', async () => {
    const alice = await user();
    const root = await rootHead();
    const home = (await readyPage(`/user/${alice.username}`, alice, { head: root }))._id as Types.ObjectId;
    const child = (await readyPage(`/user/${alice.username}/notes`, alice, { head: root }))._id as Types.ObjectId;

    await Promise.all([pass(), pass()]);
    await lapseLeases();
    expect(await pass()).toMatchObject({ pending: 0 });

    expect(await collectionOf('pageaccesspolicies').countDocuments({ anchorPageId: home })).toBe(1);
    for (const pageId of [home, child]) {
      expect(await collectionOf('pagehistoryevents' as never).countDocuments({ page: pageId, kind: 'access_policy_changed' })).toBe(1);
    }
  });

  it('starts no further user after two search failures, hides no more over repeated passes, and finishes once search is back', async () => {
    const owners = [await user(), await user(), await user()];
    const homes = [];
    for (const owner of owners) homes.push(await legacyHome(owner));
    const root = String((await rootHead())._id);
    const hidden = () => pages().countDocuments({ accessPolicyTransition: { $ne: null } });

    await withSearch(async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        await lapseLeases();
        expect(await pass()).toMatchObject({ retry: true });
        expect(await hidden()).toBe(4);
        expect(await pointerOf(homes[2].home)).toBe(root);
      }
    }, true);

    await lapseLeases();
    expect(await pass()).toMatchObject({ pending: 0, retry: false });
    expect(await hidden()).toBe(0);
    for (const [index, { child }] of homes.entries()) expect(await levelOf(owners[index], child)).toBe('manage');
    expect(await pointerOf(homes[2].home)).not.toBe(root);
  });

  it('still applies to the users after one whose search update is held by its owner', async () => {
    const owners = [await user(), await user(), await user()];
    const homes = [];
    for (const owner of owners) homes.push(await legacyHome(owner));
    const root = String((await rootHead())._id);

    await withSearchWorkHeld(homes[0].child, async () => {
      expect(await pass()).toMatchObject({ done: 2, pending: 1 });
    });
    for (const { home } of homes.slice(1)) expect(await pointerOf(home)).not.toBe(root);
  });

  it('moves the stubs that follow the root to a user page that follows the default, and no others', async () => {
    const alice = await user();
    const bob = await user();
    const root = await rootHead();
    await legacyHome(alice);
    const followed = await stubAt(`/user/${alice.username}/old`, `/user/${alice.username}/notes`, root);
    await anchoredPage(`/user/${bob.username}`, bob._id, [binding('user', bob._id, 'manage')]);
    const kept = await stubAt(`/user/${bob.username}/old`, `/user/${bob.username}`, root);

    await pass();
    const homeRow = (await pages().findOne({ path: `/user/${alice.username}` }))!;
    expect(await pointerOf(followed)).toBe(String(homeRow.effectiveAccessPolicyId));
    expect(await pointerOf(kept)).toBe(String(root._id));
    await setRoot([await everyoneAt('read')]);
    expect(await levelOf(alice, followed)).toBe('manage');
  });

  it('creates the missing user page only for an active user with pages below it', async () => {
    const alice = await user();
    const bob = await user();
    const root = await rootHead();
    const child = await pageUnder(root, { path: `/user/${alice.username}/notes`, creator: alice._id, revision: newId() });
    const stub = await stubAt(`/user/${alice.username}/old`, `/user/${alice.username}/notes`, root);

    await pass();
    expect([await homeRowsOf(alice.username), await homeRowsOf(bob.username)]).toEqual([1, 0]);
    await setRoot([await everyoneAt('read')]);
    expect(await levelOf(alice, child)).toBe('manage');
    expect(await levelOf(alice, stub)).toBe('manage');
  });

  it('creates it under a finished activation marker without reopening it, and only once', async () => {
    const alice = await user();
    await pageUnder(await rootHead(), { path: `/user/${alice.username}/notes`, creator: alice._id, revision: newId() });
    const UserActivation = crowi.model('UserActivation');
    await UserActivation.ensurePendingMarker(alice._id);
    await UserActivation.claimActivationLease(alice._id);
    await UserActivation.markActivationDone(alice._id);

    await Promise.all([pass(), pass()]);
    await lapseLeases();
    await pass();
    expect(await homeRowsOf(alice.username)).toBe(1);
    expect(await pages().countDocuments({ 'creationReceipt.requestedPath': `/user/${alice.username}` })).toBe(1);
    expect(await UserActivation.findOne({ userId: alice._id })).toMatchObject({ status: 'done' });
    await pass();
    expect(await homeRowsOf(alice.username)).toBe(1);
  });

  /** A new account under a deleted user's username. */
  async function succeed(former: User): Promise<User> {
    await collectionOf('users' as never).updateOne({ _id: former._id }, { $set: { username: `gone-${former.username}`, status: 4 } });
    const successor = await user();
    await collectionOf('users' as never).updateOne({ _id: successor._id }, { $set: { username: former.username } });
    return { _id: successor._id, username: former.username };
  }

  it("leaves a deleted user's page alone for a new account with the same username", async () => {
    const alice = await user();
    const { home, child } = await legacyHome(alice);
    const successor = await succeed(alice);

    let report: Awaited<ReturnType<typeof pass>> | undefined;
    const writes = await writesOf(async () => {
      report = await pass();
    });
    expect(report).toMatchObject({ codes: { 'home-not-owned': 1 }, retry: false });
    expect(writes).toEqual([]);
    await setRoot([await everyoneAt('read')]);
    expect([await levelOf(successor, home), await levelOf(successor, child)]).toEqual(['read', 'read']);
  });

  it("creates the new account's user page without giving it the deleted user's individual page below", async () => {
    const alice = await user();
    const secret = await anchoredPage(`/user/${alice.username}/secret`, alice._id, [binding('user', alice._id, 'manage')]);
    const before = await headOf(secret);
    const successor = await succeed(alice);

    expect(await pass()).toMatchObject({ done: 1, pending: 0, retry: false });
    expect(await homeRowsOf(successor.username)).toBe(1);
    expect(await headOf(secret)).toEqual(before);
    expect(await levelOf(successor, secret)).toBe('none');

    let second: Awaited<ReturnType<typeof pass>> | undefined;
    const writes = await writesOf(async () => {
      second = await pass();
    });
    expect(second).toMatchObject({ retry: false });
    expect(writes).toEqual([]);
  });

  it.each([
    { portal: 'follows the root', individual: false },
    { portal: 'has its own policy', individual: true },
  ])('creates the user page for a user who only has a portal that $portal', async ({ individual }) => {
    const alice = await user();
    const reader = await user();
    const outsider = await user();
    const path = `/user/${alice.username}/`;
    const portal = individual
      ? await anchoredPage(path, alice._id, [binding('user', reader._id, 'read')])
      : await pageUnder(await rootHead(), { path, creator: alice._id, revision: newId() });

    expect(await pass()).toMatchObject({ pending: 0, retry: false });
    expect(await homeRowsOf(alice.username)).toBe(1);
    const home = (await pages().findOne({ path: `/user/${alice.username}` }))!._id as Types.ObjectId;

    await setRoot([await everyoneAt('read')]);
    const others = individual ? ['read', 'none'] : ['read', 'read'];
    for (const pageId of [home, portal]) {
      expect(await levelOf(alice, pageId)).toBe('manage');
      expect([await levelOf(reader, pageId), await levelOf(outsider, pageId)]).toEqual(others);
    }

    let second: Awaited<ReturnType<typeof pass>> | undefined;
    const writes = await writesOf(async () => {
      second = await pass();
    });
    expect(second).toMatchObject({ pending: 0, retry: false });
    expect(writes).toEqual([]);
  });

  it('writes nothing under legacy authority, and applies after the switch', async () => {
    const alice = await user();
    const { home } = await legacyHome(alice);
    setRequestAuthorityForTests(crowi, null);
    expect(await writesOf(pass)).toEqual([]);

    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    await pass();
    expect((await headOf(home)).headPrincipals).toContain('followsDefault');
  });

  it('finishes around a user whose operation fails for good and one whose snapshot is broken', async () => {
    const full = await user();
    const broken = await user();
    const carol = await user();
    const crowded = Array.from({ length: 256 }, () => binding('user', newId(), 'read'));
    const fullId = newId();
    const snapshotHead = await publishPolicy(crowi, [binding('user', carol._id, 'read')], { kind: 'page', anchorPageId: fullId });
    await pageUnder(snapshotHead, { _id: fullId, path: `/user/${full.username}`, creator: full._id, revision: newId() });
    await replaceBindings(snapshotHead, fullId, crowded);
    const brokenHome = await anchoredPage(`/user/${broken.username}`, broken._id, [binding('user', carol._id, 'read')]);
    await collectionOf('pageaccessgrants').deleteMany({ policyId: (await headOf(brokenHome))._id });
    const { home } = await legacyHome(carol);

    const report = await pass();
    expect(report).toMatchObject({ done: 1, skipped: 2, pending: 0, retry: false, codes: { 'operation-failed': 1, unusable: 1 } });
    expect((await headOf(home)).headPrincipals).toContain('followsDefault');
    await lapseLeases();
    expect(await pass()).toMatchObject({ retry: false });
  });

  it('applies to a suspended owner with nobody else managing, who manages on return', async () => {
    const alice = await user();
    const bob = await user();
    const home = await anchoredPage(`/user/${alice.username}`, alice._id, [binding('user', bob._id, 'read')]);
    await collectionOf('users' as never).updateOne({ _id: alice._id }, { $set: { status: crowi.model('User').STATUS_SUSPENDED } });

    expect(await pass()).toMatchObject({ pending: 0, retry: false });
    await collectionOf('users' as never).updateOne({ _id: alice._id }, { $set: { status: crowi.model('User').STATUS_ACTIVE } });
    expect(await levelOf(alice, home)).toBe('manage');
  });

  it('skips a user whose user page is a stub, writes nothing for them and carries on', async () => {
    const alice = await user();
    const bob = await user();
    const root = await rootHead();
    const stub = await rawStub(`/user/${alice.username}`, '/moved', { head: root });
    await pageUnder(root, { path: `/user/${alice.username}/notes`, creator: alice._id, revision: newId() });
    const { home } = await legacyHome(bob);

    expect(await pass()).toMatchObject({ done: 1, skipped: 1, codes: { 'home-stub': 1 }, retry: false });
    expect(await pointerOf(stub)).toBe(String(root._id));
    expect((await headOf(home)).headPrincipals).toContain('followsDefault');
  });
});
