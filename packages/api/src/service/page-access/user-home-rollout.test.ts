import { Types } from 'mongoose';
import { canonicalizeBindings, type LowercaseObjectIdHex, objectIdHex } from 'src/models/page-access-canonical';
import { readCurrentPolicyGrants } from 'src/models/page-access-grant';
import { type PolicySnapshotHead, readCurrentPolicy, readPolicyByScope, swapHead } from 'src/models/page-access-policy';
import { claimPageSearchWork, enqueuePageSearchWork } from 'src/models/page-search-work';
import * as gateModel from 'src/models/pointer-operation-gate';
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
import { drainUserActivation } from 'src/services/auth-registration';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';
import * as loggerModule from 'src/util/logger';
import { nestedAnchors, scanRegion, segmentRegex } from './anchor-resolver';
import * as operationsModule from './authorization-operations';
import * as creationModule from './hierarchy-creation';
import * as transitionModule from './page-transition';
import * as stagingModule from './revision-staging';
import { validatePageAccessBindings } from './policy-bindings';
import { ensureUserHomeAccess } from './user-home-access';
import { drainPendingActivations, nextRolloutDelayMs, runUserHomeRolloutPass, startUserHomeRollout } from './user-home-rollout';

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
    await collectionOf('pagehistoryoperations' as never).deleteMany({ operationId: { $in: ['running', 'unrelated'] } });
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
    expect(await creationsOf(alice)).not.toContain('prepared');
    expect(await UserActivation.findOne({ userId: alice._id })).toMatchObject({ status: 'done' });
    await pass();
    expect(await homeRowsOf(alice.username)).toBe(1);
  });

  /** The states of every creation asked for at the user's page, the ones that lost the path included. */
  const creationsOf = async (owner: User) =>
    (
      await pages()
        .find({ 'creationReceipt.requestedPath': `/user/${owner.username}` })
        .toArray()
    )
      .map((row) => row.creationReceipt.state)
      .sort();

  /** Lets `winner` run to its end after the next creation found the path free and before it writes its own row. */
  const overtakeNextCreation = (winner: () => Promise<unknown>) => {
    const stage = stagingModule.stageProtectedRevision;
    jest.spyOn(stagingModule, 'stageProtectedRevision').mockImplementationOnce(async (...args) => {
      await winner();
      return stage(...args);
    });
  };

  const finishMarker = async (owner: User) => {
    const UserActivation = crowi.model('UserActivation');
    await UserActivation.ensurePendingMarker(owner._id);
    await UserActivation.claimActivationLease(owner._id);
    await UserActivation.markActivationDone(owner._id);
  };

  it('withdraws its own creation when another pass created the page first', async () => {
    const alice = await user();
    await pageUnder(await rootHead(), { path: `/user/${alice.username}/notes`, creator: alice._id, revision: newId() });
    await finishMarker(alice);

    overtakeNextCreation(pass);
    await pass();
    expect(await homeRowsOf(alice.username)).toBe(1);
    expect(await creationsOf(alice)).toEqual(['cancelled', 'published']);
  });

  it('withdraws its own creation when it was answered while the pass that created the page held the gate', async () => {
    const alice = await user();
    await pageUnder(await rootHead(), { path: `/user/${alice.username}/notes`, creator: alice._id, revision: newId() });
    await finishMarker(alice);

    const acquire = gateModel.acquirePointerOperationGate;
    let signalHeld: () => void = () => undefined;
    const gateHeld = new Promise<void>((resolve) => (signalHeld = resolve));
    let releaseWinner: () => void = () => undefined;
    const loserEnded = new Promise<void>((resolve) => (releaseWinner = resolve));
    jest.spyOn(gateModel, 'acquirePointerOperationGate').mockImplementationOnce(async (...args) => {
      const taken = await acquire(...args);
      signalHeld();
      await loserEnded;
      return taken;
    });
    let winner: Promise<unknown> = Promise.resolve();
    overtakeNextCreation(async () => {
      winner = pass();
      await gateHeld;
    });

    expect(await pass()).toMatchObject({ codes: { 'gate-busy': 1 }, retry: true });
    releaseWinner();
    await winner;
    expect(await creationsOf(alice)).toEqual(['cancelled', 'published']);
  });

  it('withdraws on a later pass the creation it failed to withdraw, or an earlier version left behind', async () => {
    const alice = await user();
    await pageUnder(await rootHead(), { path: `/user/${alice.username}/notes`, creator: alice._id, revision: newId() });
    await finishMarker(alice);

    jest.spyOn(creationModule, 'cancelHierarchyCreation').mockRejectedValueOnce(new Error('db')).mockRejectedValueOnce(new Error('db'));
    overtakeNextCreation(pass);
    expect(await pass()).toMatchObject({ pending: 0, retry: true });
    expect(await creationsOf(alice)).toEqual(['prepared', 'published']);

    expect(await pass()).toMatchObject({ retry: false });
    expect(await creationsOf(alice)).toEqual(['cancelled', 'published']);
  });

  it('keeps a creation that waits while no live page holds its path', async () => {
    const alice = await user();
    await crowi.model('UserActivation').ensurePendingMarker(alice._id);
    overtakeNextCreation(() => pages().insertOne({ _id: newId(), path: `/user/${alice.username}`, status: 'deleted' } as never));
    await drainUserActivation(crowi, alice._id, { followUp: false });

    await pass();
    expect(await creationsOf(alice)).toEqual(['prepared']);
  });

  it('withdraws the creation an activation left waiting once the page exists', async () => {
    const alice = await user();
    const { home } = await legacyHome(alice);
    await pages().updateOne({ _id: home }, { $set: { path: `/user/${alice.username}-away` } });
    const UserActivation = crowi.model('UserActivation');
    await UserActivation.ensurePendingMarker(alice._id);
    overtakeNextCreation(() => pages().insertOne({ _id: newId(), path: `/user/${alice.username}`, status: 'deleted' } as never));
    expect(await drainUserActivation(crowi, alice._id, { followUp: false })).toMatchObject({ state: 'blocked' });
    expect(await creationsOf(alice)).toEqual(['prepared']);

    await pages().deleteOne({ path: `/user/${alice.username}` });
    await pages().updateOne({ _id: home }, { $set: { path: `/user/${alice.username}` } });
    expect(await drainUserActivation(crowi, alice._id, { followUp: false })).toEqual({ state: 'done' });
    expect(await creationsOf(alice)).toEqual(['cancelled']);
  });

  describe('activations whose user page could not be finished', () => {
    const UserActivation = () => crowi.model('UserActivation');
    const activate = async (people: readonly User[]) => {
      for (const { _id } of people) await UserActivation().ensurePendingMarker(_id);
      return Promise.all(people.map(({ _id }) => drainUserActivation(crowi, _id)));
    };
    const unfinishedMarkers = () => UserActivation().countDocuments({ status: { $ne: 'done' } });
    const withGateHeld = async (fn: () => Promise<void>) => {
      const held = await gateModel.acquirePointerOperationGate(crowi, { operationId: newId() });
      if (held.kind !== 'acquired') throw new Error('gate not acquired');
      await fn();
      await collectionOf('pointeroperationgates' as never).deleteMany({});
    };

    const withRollout = async (fn: () => Promise<void>) => {
      const rollout = startUserHomeRollout(crowi);
      crowi.userHomeRollout = rollout;
      try {
        await fn();
      } finally {
        await rollout.shutdown();
        crowi.userHomeRollout = null;
      }
    };
    /** Shorter than an operation's lease: nobody may be left waiting for one to lapse. */
    const untilFinished = async () => {
      const deadline = Date.now() + 15_000;
      while ((await unfinishedMarkers()) > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await unfinishedMarkers()).toBe(0);
    };

    it('finishes every one of several users activated at the same moment', async () => {
      const people = await Promise.all(Array.from({ length: 6 }, () => user()));
      await withRollout(async () => {
        await activate(people);
        await untilFinished();
      });
      await setRoot([await everyoneAt('read')]);
      for (const person of people) {
        const home = await pages().findOne({ path: `/user/${person.username}` });
        expect(await levelOf(person, home?._id as Types.ObjectId)).toBe('manage');
      }
    });

    it('finishes one that another change held up by itself, once that change is over', async () => {
      const alice = await user();
      await withRollout(async () => {
        await withGateHeld(async () => expect((await activate([alice]))[0].state).toBe('pending'));
        await untilFinished();
      });
      expect(await homeRowsOf(alice.username)).toBe(1);
    });

    it('asks for another round while something is in the way, and none once it is done', async () => {
      const alice = await user();
      await withGateHeld(async () => {
        expect((await activate([alice]))[0].state).not.toBe('done');
        expect(await drainPendingActivations(crowi)).toBe(true);
      });
      await lapseLeases();
      expect(await drainPendingActivations(crowi)).toBe(false);
      expect(await UserActivation().findOne({ userId: alice._id })).toMatchObject({ status: 'done' });
    });

    it('stops after two users while the search backend is down, so that no further page is hidden', async () => {
      const people = await Promise.all(Array.from({ length: 4 }, () => user()));
      for (const { _id } of people) await UserActivation().ensurePendingMarker(_id);
      await withSearch(async () => expect(await drainPendingActivations(crowi)).toBe(true), true);
      expect(await UserActivation().countDocuments({ homeCode: 'search-failed' })).toBe(2);
      expect(await pages().countDocuments({ path: /^\/user\// })).toBe(2);
    });

    it('warns when a pass leaves pages hidden because search could not be updated', async () => {
      await legacyHome(await user());
      const warn = jest.fn();
      const spy = jest.spyOn(loggerModule, 'createLogger').mockReturnValue({ debug: jest.fn(), info: jest.fn(), warn, error: jest.fn() });
      await withSearch(() => runUserHomeRolloutPass(crowi), true);
      spy.mockRestore();
      expect(warn).toHaveBeenCalledWith('user page access pass finished', expect.objectContaining({ codes: expect.objectContaining({ 'search-failed': 1 }) }));
    });

    it('leaves a user who is not active and a page an administrator has to free', async () => {
      const waiting = await user(1);
      const blocked = await user();
      for (const { _id } of [waiting, blocked]) await UserActivation().ensurePendingMarker(_id);
      await UserActivation().claimActivationLease(blocked._id);
      await UserActivation().releaseActivationLease(blocked._id, { state: 'blocked', code: 'HOME_PATH_OCCUPIED', creationPageId: null });
      const writes = await writesOf(async () => expect(await drainPendingActivations(crowi)).toBe(false));
      expect(writes).toEqual([]);
    });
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

  const gateHolder = async () => (await gateModel.readPointerOperationGate(crowi)).operationId;
  const markedPages = () => pages().countDocuments({ accessPolicyTransition: { $ne: null } });
  const installs = () => operations().find({ command: 'pages.access.user-home', kind: 'page-transition' }).sort({ _id: 1 }).toArray();

  /** Ways a Page of a user's range can be one no install is able to mark. */
  const BLOCKERS = {
    'a history move nobody finishes': { code: 'unusable', damage: { historyTransition: { operationId: 'gone', kind: 'rename' } } },
    'a history move whose id is not a string': { code: 'unusable', damage: { historyTransition: { operationId: {}, kind: 'rename' } } },
    'a history move without an id': { code: 'unusable', damage: { historyTransition: { kind: 'rename' } } },
    'a marker whose operation is gone': { code: 'unusable', damage: {} },
    'no pointer': { code: 'unusable', damage: { effectiveAccessPolicyId: null } },
    'a row that cannot be read': { code: 'unusable', damage: { accessGeneration: 'broken' } },
    'a history move still running': { code: 'gate-busy', damage: { historyTransition: { operationId: 'running', kind: 'rename' } } },
  } as const;

  async function block(pageId: Types.ObjectId, blocker: keyof typeof BLOCKERS): Promise<() => Promise<unknown>> {
    const before = await rowOf(pageId);
    if (blocker === 'a marker whose operation is gone') {
      const set = await transitionModule.setPageAccessTransition(crowi, { operationId: newId(), kind: 'pointer', targetDigest: 'a'.repeat(64), pageId });
      expect(set.kind).toBe('set');
    } else {
      await pages().updateOne({ _id: pageId }, { $set: BLOCKERS[blocker].damage as never });
    }
    // A running move of some other Page, which a row without an id must not be taken to mean.
    if (blocker === 'a history move without an id') {
      await collectionOf('pagehistoryoperations' as never).insertOne({ operationId: 'unrelated', command: 'pages.rename', result: null });
    }
    if (blocker === 'a history move still running') {
      await collectionOf('pagehistoryoperations' as never).insertOne({ operationId: 'running', command: 'pages.rename', result: null });
    }
    return async () => {
      await pages().replaceOne({ _id: pageId }, before as never);
      await collectionOf('pagehistoryoperations' as never).deleteMany({ operationId: 'running' });
    };
  }

  it.each(Object.keys(BLOCKERS) as (keyof typeof BLOCKERS)[])('never takes the gate for a range with %s, and applies to the next user', async (blocker) => {
    const alice = await user();
    const bob = await user();
    const { child } = await legacyHome(alice);
    const other = await legacyHome(bob);
    await block(child, blocker);
    const marked = await markedPages();
    const { code } = BLOCKERS[blocker];

    const report = await pass();
    expect(report).toMatchObject({ done: 1, codes: { [code]: 1 }, retry: code === 'gate-busy' });
    expect((await headOf(other.home)).headPrincipals).toContain('followsDefault');
    // What a registration and an activation call.
    expect(await ensureUserHomeAccess(crowi, alice.username)).toEqual({ state: 'pending', code });
    expect(await gateHolder()).toBeNull();
    expect(await markedPages()).toBe(marked);
    expect((await installs()).map((operation) => operation.actorKey)).toEqual([objectIdHex(bob._id)]);
  });

  /** Do `damage` after an install was accepted and took the gate, before it marks anything, once per arming. */
  function damageOnceUnderGate(damage: () => Promise<unknown>) {
    const acquire = gateModel.acquirePointerOperationGate;
    return jest.spyOn(gateModel, 'acquirePointerOperationGate').mockImplementationOnce(async (...args) => {
      const acquired = await acquire(...args);
      await damage();
      return acquired;
    });
  }

  /** A user page and a page below it, made in the order an install marks them. */
  async function rangeInOrder(owner: User, first: 'home' | 'child') {
    const root = await rootHead();
    const make = (path: string) => pageUnder(root, { path, creator: owner._id, revision: newId() });
    const one = await make(first === 'home' ? `/user/${owner.username}` : `/user/${owner.username}/notes`);
    const two = await make(first === 'home' ? `/user/${owner.username}/notes` : `/user/${owner.username}`);
    return first === 'home' ? { home: one, child: two } : { home: two, child: one };
  }

  it.each([
    { blocker: 'a history move nobody finishes' as const, failure: 'region-unusable' },
    { blocker: 'a marker whose operation is gone' as const, failure: 'region-unusable' },
    { blocker: 'a history move still running' as const, failure: 'region-busy' },
    { blocker: 'no pointer' as const, failure: 'region-unusable' },
    { blocker: 'a row that cannot be read' as const, failure: 'region-unusable' },
  ])('gives back its markers and the gate when $blocker slips in after the check', async ({ blocker, failure }) => {
    const alice = await user();
    const { home, child } = await rangeInOrder(alice, 'home');
    const root = String((await rootHead())._id);
    let heal: () => Promise<unknown> = async () => undefined;
    const spy = damageOnceUnderGate(async () => {
      heal = await block(child, blocker);
    });
    await pass();
    spy.mockRestore();

    expect((await installs()).map((operation) => [operation.state, (operation.result as { failure: { code: string } }).failure.code])).toEqual([
      ['failed', failure],
    ]);
    expect(await gateHolder()).toBeNull();
    expect((await rowOf(home)).accessPolicyTransition ?? null).toBeNull();
    expect(await pointerOf(home)).toBe(root);
    expect(await collectionOf('pageaccesspolicies').countDocuments({ anchorPageId: home })).toBe(0);

    // The cause is still there: nothing further is started.
    await pass();
    expect(await installs()).toHaveLength(1);

    await heal();
    expect(await pass()).toMatchObject({ done: 1, pending: 0, retry: false });
    expect((await headOf(home)).headPrincipals).toContain('followsDefault');
  });

  it('starts one install per call after failures that gave up, however many there were', async () => {
    const alice = await user();
    // The page below is marked first, so the user page is untouched and every call finds the same state.
    const { home, child } = await rangeInOrder(alice, 'child');
    for (let attempt = 1; attempt <= 12; attempt++) {
      let heal: () => Promise<unknown> = async () => undefined;
      const spy = damageOnceUnderGate(async () => {
        heal = await block(child, 'a history move nobody finishes');
      });
      await pass();
      spy.mockRestore();
      await heal();
      expect(await installs()).toHaveLength(attempt);
    }
    const began = jest.spyOn(operationsModule, 'beginAuthorizationOperation');
    expect(await pass()).toMatchObject({ done: 1, pending: 0 });
    // Every identity the call walks over asks for a policy revision of its own.
    const revisions = began.mock.calls.map(([, input]) => (input.intent as { policy: { policyRevision: string } }).policy.policyRevision);
    expect(revisions).toHaveLength(13);
    expect(new Set(revisions).size).toBe(13);
    began.mockRestore();
    expect(await installs()).toHaveLength(13);
    expect((await headOf(home)).headPrincipals).toContain('followsDefault');
  });

  /** Make the next call of `method` do part of its work (or none) and then fail, as a process stopped there would. */
  function stopIn<T extends object, K extends keyof T>(module: T, method: K, partly?: (original: (...args: any[]) => unknown, ...args: any[]) => unknown) {
    const original = module[method] as unknown as (...args: any[]) => unknown;
    return jest.spyOn(module as any, method as any).mockImplementationOnce(async (...args: any[]) => {
      await partly?.(original, ...args);
      throw new Error('stopped');
    });
  }

  it.each(['placing markers', 'taking markers off', 'recording the failure'])('is finished by a later pass after stopping while %s', async (where) => {
    const alice = await user();
    const { home, child } = await rangeInOrder(alice, 'home');
    let heal: () => Promise<unknown> = async () => undefined;
    const damage = async () => {
      heal = await block(child, 'a history move nobody finishes');
    };
    const stopped =
      where === 'placing markers'
        ? stopIn(transitionModule, 'setPageAccessTransitionsBatch', (original, db, input) => original(db, { ...input, pageIds: input.pageIds.slice(0, 1) }))
        : where === 'taking markers off'
          ? stopIn(transitionModule, 'clearPageAccessTransitionsBatch')
          : stopIn(operationsModule, 'failAuthorizationOperationAfterConflict');
    const slipped = where === 'placing markers' ? null : damageOnceUnderGate(damage);
    expect(await pass()).toMatchObject({ pending: 1, retry: true });
    expect(stopped).toHaveBeenCalled();
    stopped.mockRestore();
    slipped?.mockRestore();
    expect(await operations().countDocuments({ state: 'pending' })).toBe(1);

    await heal();
    await lapseLeases();
    expect(await pass()).toMatchObject({ pending: 0, retry: false });
    expect(await gateHolder()).toBeNull();
    expect(await markedPages()).toBe(0);
    expect((await headOf(home)).headPrincipals).toContain('followsDefault');
  });

  it('gives back its markers when the root moved before a stopped install is resumed', async () => {
    const alice = await user();
    const { home } = await rangeInOrder(alice, 'home');
    const stopped = stopIn(transitionModule, 'setPageAccessTransitionsBatch', (original, db, input) =>
      original(db, { ...input, pageIds: input.pageIds.slice(0, 1) }),
    );
    await pass();
    stopped.mockRestore();
    expect(await markedPages()).toBe(1);

    await setRoot([await everyoneAt('read')]);
    await lapseLeases();
    await pass();

    const [first] = await installs();
    expect(first).toMatchObject({ state: 'failed', result: { failure: { code: 'policy-revision-stale' } } });
    expect(await markedPages()).toBe(0);
    expect(await gateHolder()).toBeNull();

    expect(await pass()).toMatchObject({ pending: 0, retry: false });
    expect((await headOf(home)).headPrincipals).toContain('followsDefault');
  });

  it.each([
    { broken: 'the marked user page', first: 'home' as const, corrupt: 'home' as const, kept: true },
    { broken: 'a marked page below', first: 'child' as const, corrupt: 'child' as const, kept: true },
    { broken: 'the unmarked user page', first: 'child' as const, corrupt: 'home' as const, kept: false },
  ])('resumes over an unreadable Page: $broken', async ({ first, corrupt, kept }) => {
    const alice = await user();
    const range = await rangeInOrder(alice, first);
    const stopped = stopIn(transitionModule, 'setPageAccessTransitionsBatch', (original, db, input) =>
      original(db, { ...input, pageIds: input.pageIds.slice(0, 1) }),
    );
    await pass();
    stopped.mockRestore();
    await pages().updateOne({ _id: range[corrupt] }, { $set: { accessGeneration: 'broken' as never } });
    await lapseLeases();
    await pass();

    const [install] = await installs();
    if (kept) {
      // Its marker cannot be taken off, so the gate is not handed back over it.
      expect(install).toMatchObject({ state: 'pending', progress: { recovery: 'required', recoveryCode: 'marker-source-mismatch' } });
      expect(String(await gateHolder())).toBe(String(install._id));
    } else {
      expect(install).toMatchObject({ state: 'failed', result: { failure: { code: 'region-unusable' } } });
      expect(await gateHolder()).toBeNull();
      expect(await markedPages()).toBe(0);
    }
  });

  it('keeps the gate over an unreadable marked Page when a resumed install is refused before marking', async () => {
    const alice = await user();
    const { child } = await rangeInOrder(alice, 'home');
    const stopped = stopIn(transitionModule, 'setPageAccessTransitionsBatch', (original, db, input) => original(db, input));
    await pass();
    stopped.mockRestore();
    expect(await markedPages()).toBe(2);
    await pages().updateOne({ _id: child }, { $set: { accessGeneration: 'broken' as never } });

    await setRoot([await everyoneAt('read')]);
    await lapseLeases();
    await pass();

    const [install] = await installs();
    expect(install).toMatchObject({ state: 'pending', progress: { recovery: 'required', recoveryCode: 'marker-source-mismatch' } });
    expect(String(await gateHolder())).toBe(String(install._id));
  });

  it('goes on forward after stopping once the writes had begun', async () => {
    const alice = await user();
    const { home } = await rangeInOrder(alice, 'home');
    const stopped = stopIn(transitionModule, 'writePagesUnderAccessTransitionBatch');
    await pass();
    stopped.mockRestore();

    await lapseLeases();
    expect(await pass()).toMatchObject({ done: 1, pending: 0, retry: false });
    expect((await installs()).map((operation) => operation.state)).toEqual(['succeeded']);
    expect(await gateHolder()).toBeNull();
    expect((await headOf(home)).headPrincipals).toContain('followsDefault');
  });

  it.each(['ann', 'あん', 'a.n+(n)'])('reads only the index range of /user/%s', async (name) => {
    const root = await rootHead();
    const inside = [`/user/${name}`, `/user/${name}/`, `/user/${name}/x`, `/user/${name}/深い/下`];
    const outside = [`/user/${name}a`, `/user/${name}-x`, `/user/${name}0`, `/user/${name.toUpperCase()}x/y`];
    const far = Array.from({ length: 100 }, (_, i) => `/elsewhere/${i}`);
    for (const path of [...inside, ...outside, ...far]) await pageUnder(root, { path, revision: newId() });

    const captured = captureNativeCalls(['find']);
    let members: string[] = [];
    try {
      await nestedAnchors(crowi, `/user/${name}`, null);
      members = (await scanRegion(crowi, { rootPath: `/user/${name}`, after: null })).members.map((member) => member.path);
    } finally {
      captured.restore();
    }
    expect([...members].sort()).toEqual([...inside].sort());
    const queries = captured.calls.filter((call) => call.collection === 'pages');
    expect(queries).toHaveLength(2);
    for (const { args } of queries) {
      const [filter, options] = args as [Record<string, unknown>, Record<string, unknown>];
      const explained = await pages()
        .find(filter as never, options)
        .explain('executionStats');
      expect(explained.executionStats.totalKeysExamined).toBeLessThan(inside.length * 3);
    }
  });

  it('matches the same Pages as the region expression, for a user page and for the top', async () => {
    const root = await rootHead();
    const paths = ['/', '/user', '/user/ann', '/user/ann/', '/user/ann/x', '/user/anna', '/user/Ann/x'];
    for (const path of paths) await pageUnder(root, { path, revision: newId() });
    for (const rootPath of ['/', '/user/ann', '/user/ann/']) {
      const members = (await scanRegion(crowi, { rootPath, after: null })).members.map((member) => member.path);
      expect(members.sort()).toEqual(paths.filter((path) => new RegExp(segmentRegex(rootPath)).test(path)).sort());
    }
  });

  it('waits longer between passes only while nothing moves and no operation is left', () => {
    const report = (pending: string[], openOperations = 0) => ({ pendingUsers: new Set(pending), openOperations });
    const after = (delayMs: number) => ({ delayMs, pendingUsers: new Set(['a', 'b']) });
    expect(nextRolloutDelayMs(null, report(['a', 'b']))).toBe(60_000);
    expect(nextRolloutDelayMs(after(60_000), report(['a', 'b']))).toBe(120_000);
    expect(nextRolloutDelayMs(after(2_000_000), report(['a', 'b']))).toBe(3_600_000);
    expect(nextRolloutDelayMs(after(240_000), report(['a', 'b'], 1))).toBe(60_000);
    expect(nextRolloutDelayMs(after(240_000), report(['b']))).toBe(60_000);
  });

  /** An individual user page its owner has no `manage` on, so the pass edits its bindings. */
  async function lockedOutHome(owner: User, other: User) {
    return anchoredPage(`/user/${owner.username}`, owner._id, [binding('user', other._id, 'manage')]);
  }

  it('ends, and still serves the others, with user page operations held for a person', async () => {
    const other = await user();
    const edited = await user();
    const hidden = [await user(), await user()];
    await lockedOutHome(edited, other);
    // The edit stops before it publishes, so the owner still lacks `manage`.
    const stopped = stopIn(operationsModule, 'runPolicyHeadStep');
    await pass();
    stopped.mockRestore();
    for (const owner of hidden) await legacyHome(owner);
    await lapseLeases();
    const flag = () =>
      operations().updateMany({ state: 'pending' }, { $set: { 'progress.recovery': 'required', 'progress.recoveryCode': 'corrupt-evidence' } });
    await flag();
    await withSearch(pass, true);
    await flag();
    expect(await operations().countDocuments({ state: 'pending' })).toBe(3);
    await lapseLeases();
    const late = await legacyHome(await user());

    expect(await pass()).toMatchObject({ pending: 0, codes: { 'operation-failed': 3 }, retry: false });
    expect((await headOf(late.home)).headPrincipals).toContain('followsDefault');
  });

  it('skips a user whose binding edit is held for a person instead of retrying it', async () => {
    await lockedOutHome(await user(), await user());
    const stopped = stopIn(operationsModule, 'runPolicyHeadStep');
    await pass();
    stopped.mockRestore();
    await operations().updateOne({ state: 'pending' }, { $set: { 'progress.recovery': 'required', 'progress.recoveryCode': 'corrupt-evidence' } });
    await lapseLeases();

    expect(await pass()).toMatchObject({ pending: 0, codes: { 'operation-failed': 1 }, retry: false });
  });

  it('passes again for an edit that stopped right after publishing, and finishes it once its lease lapses', async () => {
    const alice = await user();
    const other = await user();
    const home = (await readyPage(`/user/${alice.username}`, alice))._id as Types.ObjectId;
    const head = await publishPolicy(crowi, [binding('user', other._id, 'manage')], { kind: 'page', anchorPageId: home });
    await pages().updateOne({ _id: home }, { $set: { effectiveAccessPolicyId: head._id, authorizationPath: `/user/${alice.username}` } });
    const publish = operationsModule.runPolicyHeadStep;
    const stopped = jest.spyOn(operationsModule, 'runPolicyHeadStep').mockImplementationOnce(async (...args) => {
      await publish(...args);
      throw new Error('stopped');
    });
    await pass();
    stopped.mockRestore();

    // Restarted while the lease still holds: the user page reads as done, and the operation is not.
    expect(await pass()).toMatchObject({ done: 2, pending: 0, openOperations: 1, retry: true });
    await lapseLeases();
    expect(await pass()).toMatchObject({ openOperations: 0, retry: false });
    expect(await operations().countDocuments({ state: 'pending' })).toBe(0);
    expect(await collectionOf('pagehistoryevents' as never).countDocuments({ page: home, kind: 'access_policy_changed' })).toBe(1);
  });

  const dropGrants = async (pageId: Types.ObjectId) => collectionOf('pageaccessgrants').deleteMany({ policyId: (await headOf(pageId))._id });

  it('reports a broken default-following user page as unusable and leaves its stubs', async () => {
    const alice = await user();
    const { home } = await legacyHome(alice);
    await pass();
    await dropGrants(home);
    const root = await rootHead();
    const stub = await stubAt(`/user/${alice.username}/old`, `/user/${alice.username}/notes`, root);

    expect(await pass()).toMatchObject({ skipped: 1, codes: { unusable: 1 }, retry: false });
    expect(await pointerOf(stub)).toBe(String(root._id));
  });

  it('finishes the other anchors and the stubs around one broken anchor below', async () => {
    const alice = await user();
    const other = await user();
    const { home } = await legacyHome(alice);
    const broken = await anchoredPage(`/user/${alice.username}/a`, alice._id, [binding('user', other._id, 'manage')]);
    const fine = await anchoredPage(`/user/${alice.username}/longer-path`, alice._id, [binding('user', other._id, 'manage')]);
    await dropGrants(broken);
    const stub = await stubAt(`/user/${alice.username}/old`, `/user/${alice.username}/notes`, await rootHead());

    expect(await pass()).toMatchObject({ skipped: 1, codes: { unusable: 1 }, retry: false });
    expect(await levelOf(alice, fine)).toBe('manage');
    expect(await pointerOf(stub)).toBe(await pointerOf(home));
  });
});
