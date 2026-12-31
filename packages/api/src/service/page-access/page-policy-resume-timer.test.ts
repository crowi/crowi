import type { SearchDriver } from '@crowi/plugin-api';
import mongoose, { Types } from 'mongoose';
import * as planModel from 'src/models/access-change-plan';
import * as operationModel from 'src/models/authorization-operation';
import { type PolicySnapshotHead, readPolicyByScope } from 'src/models/page-access-policy';
import { claimPageSearchWork, enqueuePageSearchWork } from 'src/models/page-search-work';
import { readPointerOperationGate } from 'src/models/pointer-operation-gate';
import { readUserAuthorizationState } from 'src/models/user-authorization-state';
import * as evaluatorModule from 'src/service/page-authorization-evaluator';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { approvalBody, approve, dispatcherOf, okOf, ownedPage, plans, principal, propose, reload, replace, review } from 'src/test/access-change-plan-helpers';
import {
  binding,
  claimPageFor,
  clearCollections,
  collectionOf,
  hexOf,
  makeUser,
  newId,
  pageUnder,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { expireLease } from 'src/test/authorization-operation-fixtures';
import { confirmationOf, hierarchyKey, planFor, readyPage, runHierarchyCommand } from 'src/test/hierarchy-fixtures';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { openSearchMaintenanceContext, repairPageSearchWork } from 'src/service/page-search-work';
import { crowi } from 'src/test/setup';
import * as historyOperationModule from '../page-history/operation';
import * as eventModule from '../page-history/page-event-command';
import * as jointTransitionModule from '../page-history/transition';
import { resumeAccessChangeExecution } from './access-change-approval';
import { acquireImpactEvaluationSlot } from './access-change-impact';
import * as restoreModule from './access-change-restore';
import { createAdminAuthorizationDispatcher } from './admin-operations';
import * as anchorOps from './anchor-ops';
import { type PageAccessPolicyAction, readPageAccessPolicyState, writePageAccessPolicyCommand } from './anchor-ops';
import * as operationsModule from './authorization-operations';
import { PAGE_POLICY_RESUME_INTERVAL_MS, runPagePolicyResumeTick, startPagePolicyResumeTimer } from './page-policy-resume-timer';
import * as transitionModule from './page-transition';
import * as userHomeModule from './user-home-access';

const pages = () => collectionOf('pages');
const operations = () => collectionOf('authorizationoperations');
const events = () => mongoose.connection.collection('pagehistoryevents');

let sequence = 0;
const nextKey = () => `resume-${Date.now().toString(36)}-${sequence++}-xxxxxxxx`;
const dispatcher = () => createAdminAuthorizationDispatcher(crowi, { invalidationPublisher: async () => undefined });
const rootHead = async () => (await readPolicyByScope(crowi, { kind: 'root' })) as PolicySnapshotHead;
const sourceOf = (head: PolicySnapshotHead) => ({ policyId: hexOf(head._id), headRevision: head.headRevision as string });
const tick = () => runPagePolicyResumeTick(crowi, { dispatcher: dispatcher() });

const run = (actorId: Types.ObjectId, pageId: Types.ObjectId, action: PageAccessPolicyAction, key: string = nextKey()) =>
  writePageAccessPolicyCommand(crowi, { pageId, actorId, idempotencyKey: key, dispatcher: dispatcher(), source: 'web', action });

const installAction = async (actorId: Types.ObjectId, extra: Partial<PageAccessPolicyAction> = {}): Promise<PageAccessPolicyAction> =>
  ({
    kind: 'put',
    bindings: [binding('user', actorId, 'manage')],
    expectedRevision: null,
    expectedInheritedSource: sourceOf(await rootHead()),
    ...extra,
  }) as PageAccessPolicyAction;

/** An anchor and `count - 1` Pages under it, each with a tracked history. */
async function region(owner: Types.ObjectId, count: number): Promise<Types.ObjectId[]> {
  const root = await rootHead();
  const path = `/resume-${hexOf(newId()).slice(-8)}`;
  const tracked = () => ({ historyTracking: { state: 'ready', trackingStartedAt: new Date() }, historySequence: 0 });
  const ids = [await pageUnder(root, { path, creator: owner, ...tracked() })];
  for (let i = 1; i < count; i++) ids.push(await pageUnder(root, { path: `${path}/m${i}`, ...tracked() }));
  return ids;
}

const operationOf = async (key: string) => (await operations().findOne({ idempotencyKey: key })) as Record<string, any>;
const expire = async (key: string) => expireLease(operations(), (await operationOf(key))._id);
const boom = () => Promise.reject(new Error('process stopped'));

/** A child with its own policy under an anchor that alice manages too, so removing its policy lands somewhere managed. */
async function nestedAnchor(aliceId: Types.ObjectId) {
  const path = `/resume-inherit-${hexOf(newId()).slice(-8)}`;
  const parent = await ownedPage([binding('user', aliceId, 'manage')], path);
  const childId = newId();
  const head = await publishPolicy(crowi, [binding('user', aliceId, 'manage')], { kind: 'page', anchorPageId: childId });
  await pageUnder(head, { _id: childId, path: `${path}/child` });
  return { pageId: childId, parent };
}

/** A driver whose writes fail while `failing`; counts them. */
function failingDriver() {
  const state = { failing: true };
  const write = async () => {
    if (state.failing) throw Object.assign(new Error('backend refused'), { code: 'SEARCH_INDEX_WRITE_FAILED' });
  };
  return { driver: { index: write, remove: write } as unknown as SearchDriver, state };
}

async function withDriver<T>(driver: SearchDriver, fn: () => Promise<T>): Promise<T> {
  if (!crowi.pluginRegistries) throw new Error('pluginRegistries not initialized');
  const original = crowi.pluginRegistries.active.search;
  crowi.pluginRegistries.active.search = driver;
  try {
    return await fn();
  } finally {
    crowi.pluginRegistries.active.search = original;
  }
}

/** An operation row the tick only has to judge, expired `ago` ms ago. */
const rawOperation = (over: Record<string, unknown> = {}, ago = 1000) => ({
  _id: newId(),
  kind: 'page-transition',
  state: 'pending',
  actorKey: hexOf(newId()),
  command: 'pages.access.policy.put',
  idempotencyKey: nextKey(),
  requestFingerprint: 'f'.repeat(64),
  intent: {},
  progress: null,
  result: null,
  lease: { owner: 'gone', token: 't', until: new Date(Date.now() - ago) },
  createdAt: new Date(),
  updatedAt: new Date(),
  finishedAt: null,
  ...over,
});

/** A dispatcher that only records what it was handed. */
const recordingDispatcher = () => {
  const dispatched: string[] = [];
  return {
    dispatched,
    dispatcher: {
      ...dispatcher(),
      dispatch: async (operation: { _id: Types.ObjectId }) => {
        dispatched.push(hexOf(operation._id));
        return { kind: 'resumed' as const, operationId: operation._id, outcome: 'pending' as const };
      },
    },
  };
};

let owner: { _id: Types.ObjectId };

beforeEach(async () => {
  owner = await makeUser(crowi);
  jest.spyOn(restoreModule, 'registerPolicyRestoreSourceCheck').mockImplementation(() => undefined);
  await enableArmsForTest('page-marker-producers');
  setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
});

afterEach(async () => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  setRequestAuthorityForTests(crowi, null);
  await resetArmsForTest();
  await clearCollections(
    'pages',
    'revisions',
    'authorizationoperations',
    'pagehistoryoperations',
    'userauthorizationstates',
    'pagelinkshares',
    'accesschangeplans',
  );
  await events().deleteMany({});
  await collectionOf('pointeroperationgates' as never).deleteMany({});
  await collectionOf('pagesearchworks' as never).deleteMany({});
  await resetNonRootPolicies();
});

describe('a change a stopped process left unfinished', () => {
  const stopPoints: [string, () => void][] = [
    [
      'while the markers were being placed',
      () => {
        const mark = transitionModule.setPageAccessTransitionsBatch;
        jest
          .spyOn(transitionModule, 'setPageAccessTransitionsBatch')
          .mockImplementationOnce((...args) => mark(...args))
          .mockImplementationOnce(boom);
      },
    ],
    [
      'while the values were being written',
      () => {
        const write = transitionModule.writePagesUnderAccessTransitionBatch;
        jest
          .spyOn(transitionModule, 'writePagesUnderAccessTransitionBatch')
          .mockImplementationOnce((...args) => write(...args))
          .mockImplementationOnce(boom);
      },
    ],
    [
      'between two releases',
      () => {
        const record = eventModule.runMarkerReleaseEventBatch;
        jest
          .spyOn(eventModule, 'runMarkerReleaseEventBatch')
          .mockImplementationOnce((...args) => record(...args))
          .mockImplementationOnce(boom);
      },
    ],
    [
      'after the releases, before the result was recorded',
      () => {
        jest.spyOn(operationsModule, 'completeOperationWithReceipt').mockImplementationOnce(boom);
      },
    ],
  ];

  it.each(stopPoints)('one tick completes it when stopped %s, with no history entry missing or twice', async (_name, stop) => {
    const ids = await region(owner._id, 101);
    stop();
    const key = nextKey();
    await expect(run(owner._id, ids[0], await installAction(owner._id), key)).rejects.toThrow('process stopped');
    jest.restoreAllMocks();
    expect((await operationOf(key)).state).toBe('pending');
    await expire(key);

    expect(await tick()).toEqual({ resumed: 1 });
    expect((await operationOf(key)).state).toBe('succeeded');
    expect(await pages().countDocuments({ accessPolicyTransition: { $ne: null } })).toBe(0);
    const stored = await events()
      .find({ page: { $in: ids } })
      .toArray();
    expect(stored).toHaveLength(ids.length);
    expect(new Set(stored.map((event) => String(event.page))).size).toBe(ids.length);
    expect(stored.every((event) => event.sequence === 1)).toBe(true);
  });

  it('completes the plan of an approved change', async () => {
    const alice = await makeUser(crowi);
    const { pageId } = await nestedAnchor(alice._id);
    const who = principal(alice._id);
    const plan = await propose(who, { kind: 'page-policy.inherit', pageId: hexOf(pageId) } as never);
    const reviewed = await review(who, plan);
    jest.spyOn(operationsModule, 'completeOperationWithReceipt').mockImplementationOnce(boom);
    await expect(approve(who, plan, approvalBody(plan, reviewed))).rejects.toThrow('process stopped');
    expect((await reload(plan)).state).toBe('executing');
    const operation = (await operations().findOne({ command: 'pages.access.policy.delete' })) as Record<string, any>;
    await expireLease(operations(), operation._id);

    expect(await tick()).toEqual({ resumed: 1 });
    expect((await reload(plan)).state).toBe('completed');
    expect((await plans().findOne({ _id: plan._id }))?.execution?.operationId).toBeDefined();
  });

  it('settles the plan left executing when the process stopped right after its operation ended', async () => {
    const alice = await makeUser(crowi);
    const { pageId } = await nestedAnchor(alice._id);
    const who = principal(alice._id);
    const plan = await propose(who, { kind: 'page-policy.inherit', pageId: hexOf(pageId) } as never);
    const reviewed = await review(who, plan);
    okOf(await approve(who, plan, approvalBody(plan, reviewed)));
    // The operation has its result; the write that settles the plan never happened.
    await plans().updateOne({ _id: plan._id }, { $set: { state: 'executing' } });

    expect(await tick()).toEqual({ resumed: 0 });
    expect((await reload(plan)).state).toBe('completed');
  });

  it('settles an ended plan that lies past more than 100 plans still executing', async () => {
    const waiting = Array.from({ length: 105 }, () => ({ _id: newId(), proposerId: newId(), creationKey: nextKey(), state: 'executing', execution: null }));
    await plans().insertMany(waiting);
    const alice = await makeUser(crowi);
    const { pageId } = await nestedAnchor(alice._id);
    const who = principal(alice._id);
    const plan = await propose(who, { kind: 'page-policy.inherit', pageId: hexOf(pageId) } as never);
    const reviewed = await review(who, plan);
    okOf(await approve(who, plan, approvalBody(plan, reviewed)));
    await plans().updateOne({ _id: plan._id }, { $set: { state: 'executing' } });

    await tick();
    expect((await reload(plan)).state).toBe('completed');
  });

  it('leaves a plan whose impact could not be evaluated for its approver to retry, who still can', async () => {
    const alice = await makeUser(crowi);
    const { pageId } = await nestedAnchor(alice._id);
    const who = principal(alice._id);
    const plan = await propose(who, { kind: 'page-policy.inherit', pageId: hexOf(pageId) } as never);
    const reviewed = await review(who, plan);
    // The approval's own evaluation runs; the one the accepted operation makes finds no evaluation slot free.
    const write = anchorOps.writePageAccessPolicyCommand;
    let held: (() => void) | null = null;
    jest.spyOn(anchorOps, 'writePageAccessPolicyCommand').mockImplementationOnce((...args) => {
      held = acquireImpactEvaluationSlot() as () => void;
      return write(...args);
    });
    okOf(await approve(who, plan, approvalBody(plan, reviewed)));
    (held as unknown as () => void)();
    const operation = (await operations().findOne({ command: 'pages.access.policy.delete' })) as Record<string, any>;
    expect(operation.progress.planValidation.code).toBe('evaluation-unavailable');
    await expireLease(operations(), operation._id);

    expect(await tick()).toEqual({ resumed: 0 });
    expect((await reload(plan)).state).toBe('executing');
    okOf(await resumeAccessChangeExecution(crowi, who, await reload(plan), dispatcherOf()));
    expect((await reload(plan)).state).toBe('completed');
  });
});

describe('a path operation a stopped process left unfinished', () => {
  const pageOf = async (id: Types.ObjectId) => (await pages().findOne({ _id: id })) as Record<string, any>;
  const openChildren = () => collectionOf('pagehistoryoperations' as never).countDocuments({ result: null });
  const gateHolder = async () => (await readPointerOperationGate(crowi)).operationId;

  /** A Page with a tracked history under the root policy, and `count - 1` beside it under its path. */
  async function movable(count: number) {
    const root = await rootHead();
    const path = `/resume-move-${hexOf(newId()).slice(-8)}`;
    const first = await readyPage(path, owner, { head: root });
    const ids = [first._id as Types.ObjectId];
    const tracked = () => ({ historyTracking: { state: 'ready', trackingStartedAt: new Date() }, historySequence: 0 });
    for (let i = 1; i < count; i++) ids.push(await pageUnder(root, { path: `${path}/m${i}`, creator: owner._id, ...tracked() }));
    return { path, ids };
  }

  async function renameOf(path: string, to: string) {
    const move = {
      command: 'subtree-rename' as const,
      actor: owner,
      pageId: null,
      oldPath: path,
      newPath: to,
      includeDescendants: true,
      createRedirect: true,
      strategy: null,
    };
    return { ...move, ...confirmationOf(await planFor(move)), idempotencyKey: hierarchyKey() };
  }

  const stopPoints: [string, () => void][] = [
    [
      'while the markers were being placed',
      () => {
        const mark = transitionModule.setPageAccessTransitionsBatch;
        jest
          .spyOn(transitionModule, 'setPageAccessTransitionsBatch')
          .mockImplementationOnce((...args) => mark(...args))
          .mockImplementationOnce(boom);
      },
    ],
    [
      'while the paths were being written',
      () => {
        // Every try: a single failed path write is retried within the run.
        jest.spyOn(jointTransitionModule, 'enterJointTransitionsBatch').mockImplementation(boom);
      },
    ],
    [
      'between two releases',
      () => {
        const record = eventModule.runMarkerReleaseEventBatch;
        jest
          .spyOn(eventModule, 'runMarkerReleaseEventBatch')
          .mockImplementationOnce((...args) => record(...args))
          .mockImplementationOnce(boom);
      },
    ],
    [
      'after the releases, before the result was recorded',
      () => {
        jest.spyOn(operationsModule, 'completeOperationWithReceipt').mockImplementationOnce(boom);
      },
    ],
  ];

  it.each(stopPoints)('one tick completes a folder move stopped %s, ends its children and frees the gate', async (_name, stop) => {
    const { path, ids } = await movable(101);
    const request = await renameOf(path, `${path}-to`);
    stop();
    const stopped = await runHierarchyCommand(request).then(
      (outcome) => outcome.kind,
      () => 'stopped',
    );
    expect(['stopped', 'pending']).toContain(stopped);
    jest.restoreAllMocks();
    jest.spyOn(restoreModule, 'registerPolicyRestoreSourceCheck').mockImplementation(() => undefined);
    await expire(request.idempotencyKey);

    expect(await tick()).toEqual({ resumed: 1 });
    expect((await operationOf(request.idempotencyKey)).state).toBe('succeeded');
    expect(await pages().countDocuments({ accessPolicyTransition: { $ne: null } })).toBe(0);
    expect(await pages().countDocuments({ _id: { $in: ids }, path: { $regex: `^${path}-to(/|$)` } })).toBe(ids.length);
    expect(await openChildren()).toBe(0);
    expect(await gateHolder()).toBeNull();
    await expect(readyPage(`${path}-new`, owner)).resolves.toBeDefined();
  });

  it.each(['trash', 'restore', 'hard-delete'] as const)('one tick completes a %s stopped before its result was recorded', async (command) => {
    const { path, ids } = await movable(1);
    const run = async (name: 'trash' | 'restore' | 'hard-delete') => {
      const plan =
        name === 'hard-delete'
          ? null
          : await planFor({
              command: name,
              actor: owner,
              pageId: ids[0],
              oldPath: null,
              newPath: null,
              includeDescendants: false,
              createRedirect: name === 'trash',
              strategy: null,
            });
      return { command: name, actor: owner, pageId: ids[0], idempotencyKey: hierarchyKey(), ...(plan ? confirmationOf(plan) : {}) };
    };
    if (command !== 'trash') expect((await runHierarchyCommand(await run('trash'))).kind).toBe('completed');
    const request = await run(command);
    jest.spyOn(operationsModule, 'completeOperationWithReceipt').mockImplementationOnce(boom);
    await expect(runHierarchyCommand(request)).rejects.toThrow('process stopped');
    jest.restoreAllMocks();
    await expire(request.idempotencyKey);

    expect(await tick()).toEqual({ resumed: 1 });
    expect((await operationOf(request.idempotencyKey)).state).toBe('succeeded');
    expect(await openChildren()).toBe(0);
    expect(await gateHolder()).toBeNull();
    const row = await pageOf(ids[0]);
    if (command === 'hard-delete') expect(row).toBeNull();
    else expect(row.path).toBe(command === 'trash' ? `/trash${path}` : path);
  });

  it('gives the owner of a user page access to what a tick moved into it', async () => {
    const { path, ids } = await movable(1);
    const username = ((await collectionOf('users').findOne({ _id: owner._id })) as { username: string }).username;
    const move = {
      command: 'rename' as const,
      actor: owner,
      pageId: ids[0],
      oldPath: null,
      newPath: `/user/${username}${path}`,
      includeDescendants: false,
      createRedirect: false,
      strategy: null,
    };
    const request = { ...move, ...confirmationOf(await planFor(move)), idempotencyKey: hierarchyKey() };
    jest.spyOn(operationsModule, 'completeOperationWithReceipt').mockImplementationOnce(boom);
    await expect(runHierarchyCommand(request)).rejects.toThrow('process stopped');
    jest.restoreAllMocks();
    const ensure = jest.spyOn(userHomeModule, 'ensureUserHomeAccessQuietly');
    await expire(request.idempotencyKey);

    expect(await tick()).toEqual({ resumed: 1 });
    expect(ensure).toHaveBeenCalledWith(crowi, username);
    expect(await openChildren()).toBe(0);
  });

  it('ends the children of a move that the tick could only refuse, and leaves the Pages where they were', async () => {
    const { path, ids } = await movable(101);
    const request = await renameOf(path, `${path}-to`);
    // Some of the children exist, the sources are not sealed: the resume rebuilds the plan.
    const create = historyOperationModule.createSealedJointChildOperations;
    jest.spyOn(historyOperationModule, 'createSealedJointChildOperations').mockImplementationOnce(async (c, inputs) => {
      await create(c, inputs.slice(0, 2));
      throw new Error('process stopped');
    });
    await expect(runHierarchyCommand(request)).rejects.toThrow('process stopped');
    jest.restoreAllMocks();
    expect(await openChildren()).toBeGreaterThan(0);
    // What the move was accepted on no longer holds: a Page stands where one of its Pages would land.
    await readyPage(`${path}-to/m1`, owner);
    await expire(request.idempotencyKey);

    await tick();
    expect((await operationOf(request.idempotencyKey)).state).toBe('failed');
    expect(await pages().countDocuments({ accessPolicyTransition: { $ne: null } })).toBe(0);
    expect(await pages().countDocuments({ _id: { $in: ids }, path: { $regex: `^${path}(/|$)` } })).toBe(ids.length);
    expect(await openChildren()).toBe(0);
    expect(await gateHolder()).toBeNull();
  });

  it('cannot end a move by itself while a killed server still owns the search work of one of its Pages', async () => {
    const { path, ids } = await movable(2);
    const request = await renameOf(path, `${path}-to`);
    // Stopped before any Page was reindexed: every try to write the paths fails.
    jest.spyOn(jointTransitionModule, 'enterJointTransitionsBatch').mockImplementation(boom);
    await runHierarchyCommand(request).catch(() => undefined);
    jest.restoreAllMocks();
    jest.spyOn(restoreModule, 'registerPolicyRestoreSourceCheck').mockImplementation(() => undefined);
    // What a server killed in the middle of a backend write leaves: an owner that recorded nothing.
    await enqueuePageSearchWork(crowi, ids[0]);
    expect(await claimPageSearchWork(crowi, ids[0])).toBeTruthy();

    const { driver, state } = failingDriver();
    state.failing = false;
    await withDriver(driver, async () => {
      for (let i = 0; i < 2; i++) {
        await expire(request.idempotencyKey);
        await tick();
        expect((await operationOf(request.idempotencyKey)).state).toBe('pending');
        // The Page stays hidden; only its search update holds it.
        expect(await pages().countDocuments({ accessPolicyTransition: { $ne: null } })).toBeGreaterThan(0);
      }

      expect((await repairPageSearchWork(crowi, { context: openSearchMaintenanceContext({ isolation: 'drained' }) })).kind).toBe('repaired');
      await expire(request.idempotencyKey);
      await tick();
    });
    expect((await operationOf(request.idempotencyKey)).state).toBe('succeeded');
    expect(await openChildren()).toBe(0);
    expect(await gateHolder()).toBeNull();
  });

  it('leaves a move alone while its holder is alive', async () => {
    const { path, ids } = await movable(2);
    const request = await renameOf(path, `${path}-to`);
    jest.spyOn(historyOperationModule, 'recordJointChildProgressMany').mockImplementationOnce(boom);
    await expect(runHierarchyCommand(request)).rejects.toThrow('process stopped');
    jest.restoreAllMocks();

    expect(await tick()).toEqual({ resumed: 0 });
    expect((await operationOf(request.idempotencyKey)).state).toBe('pending');
  });
});

describe('what a tick takes up', () => {
  it('takes only an expired, unheld page policy change, and nothing under legacy authority', async () => {
    const target = rawOperation();
    const skipped = [
      rawOperation({ lease: { owner: 'live', token: 't', until: new Date(Date.now() + 60_000) } }),
      rawOperation({ progress: { recovery: 'required' } }),
      rawOperation({ progress: { repairOperationId: newId(), repairMode: 'maintenance' } }),
      rawOperation({ command: 'pages.hierarchy.rename', lease: { owner: 'live', token: 't', until: new Date(Date.now() + 60_000) } }),
      rawOperation({ command: 'pages.hierarchy.rename', progress: { recovery: 'required' } }),
      rawOperation({ command: 'pages.hierarchy.trash', progress: { repairOperationId: newId(), repairMode: 'maintenance' } }),
      rawOperation({ command: 'pages.access.user-home' }),
      rawOperation({ kind: 'membership-change' }),
      rawOperation({ progress: { planValidation: { code: 'evaluation-unavailable' } } }),
      rawOperation({ state: 'succeeded' }),
    ];
    await operations().insertMany([target, ...skipped]);
    const recording = recordingDispatcher();

    setRequestAuthorityForTests(crowi, null);
    jest.spyOn(evaluatorModule, 'readRequestAuthority').mockReturnValueOnce({ mode: 'legacy' } as never);
    expect(await runPagePolicyResumeTick(crowi, { dispatcher: recording.dispatcher })).toEqual({ resumed: 0 });
    jest.restoreAllMocks();
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });

    expect(await runPagePolicyResumeTick(crowi, { dispatcher: recording.dispatcher })).toEqual({ resumed: 1 });
    expect(recording.dispatched).toEqual([hexOf(target._id)]);
  });

  it('reaches its operation past more than 100 expired operations of other kinds', async () => {
    const others = Array.from({ length: 105 }, () => rawOperation({ kind: 'membership-change' }, 60_000));
    const target = rawOperation();
    await operations().insertMany([...others, target]);
    const recording = recordingDispatcher();
    await runPagePolicyResumeTick(crowi, { dispatcher: recording.dispatcher });
    expect(recording.dispatched).toEqual([hexOf(target._id)]);
  });

  it('runs an operation once when two ticks and a resend meet', async () => {
    const ids = await region(owner._id, 5);
    jest.spyOn(operationsModule, 'completeOperationWithReceipt').mockImplementationOnce(boom);
    const key = nextKey();
    const action = await installAction(owner._id);
    await expect(run(owner._id, ids[0], action, key)).rejects.toThrow('process stopped');
    jest.restoreAllMocks();
    await expire(key);
    const complete = jest.spyOn(operationsModule, 'completeOperationWithReceipt');

    const [first, second, resent] = await Promise.all([tick(), tick(), run(owner._id, ids[0], action, key)]);
    expect(first.resumed + second.resumed).toBeLessThanOrEqual(1);
    expect(['applied', 'busy']).toContain(resent.outcome);
    expect(complete).toHaveBeenCalledTimes(1);
    expect((await operationOf(key)).state).toBe('succeeded');
    expect(await events().countDocuments({ page: { $in: ids } })).toBe(ids.length);
  });

  it('keeps the held search rows of a change over a dead backend within its concurrency, however often it is retried', async () => {
    const ids = await region(owner._id, 101);
    const broken = failingDriver();
    await withDriver(broken.driver, async () => {
      const key = nextKey();
      expect((await run(owner._id, ids[0], await installAction(owner._id), key)).outcome).toBe('pending');
      for (let i = 0; i < 3; i++) {
        await expire(key);
        expect(await tick()).toEqual({ resumed: 1 });
      }
    });
    const held = await collectionOf('pagesearchworks' as never).countDocuments({});
    expect(held).toBeGreaterThan(0);
    expect(held).toBeLessThanOrEqual(8);
  });
});

describe('the link claims of an applied policy', () => {
  const claimsOf = async (userId: Types.ObjectId) => (await readUserAuthorizationState(crowi, userId)).claims;

  /** A claim on a Page that follows `head` and lies outside what the change marks. */
  const claimant = async (pageId: Types.ObjectId) => {
    const user = await makeUser(crowi);
    await claimPageFor(crowi, user._id, pageId);
    return user._id;
  };

  const ways = ['the request that started it', 'a resend of the same key', 'a tick'] as const;

  it.each(ways)('are retired by %s, for an install and for a removal', async (way) => {
    const finish = async (pageId: Types.ObjectId, action: PageAccessPolicyAction) => {
      const key = nextKey();
      if (way === 'the request that started it') {
        expect((await run(owner._id, pageId, action, key)).outcome).toBe('applied');
        return;
      }
      jest.spyOn(operationsModule, 'completeOperationWithReceipt').mockImplementationOnce(boom);
      await expect(run(owner._id, pageId, action, key)).rejects.toThrow('process stopped');
      jest.restoreAllMocks();
      // Seeded after the stop, so only the completion can retire it.
      await claimPageFor(crowi, late, lateClaimPage);
      await expire(key);
      if (way === 'a tick') await tick();
      else expect((await run(owner._id, pageId, action, key)).outcome).toBe('applied');
      expect((await operationOf(key)).state).toBe('succeeded');
    };
    let late: Types.ObjectId;
    let lateClaimPage: Types.ObjectId;

    // Install: the retained policy of the Page is still followed by a Page outside its region.
    const pageId = await pageUnder(await rootHead(), { path: `/claims-${hexOf(newId()).slice(-6)}`, creator: owner._id });
    const retained = await publishPolicy(crowi, [binding('user', owner._id, 'manage')], { kind: 'page', anchorPageId: pageId });
    const outside = await pageUnder(retained, { path: `/claims-out-${hexOf(newId()).slice(-6)}` });
    const early = await claimant(outside);
    late = (await makeUser(crowi))._id;
    lateClaimPage = outside;
    await finish(pageId, await installAction(owner._id));
    expect(await claimsOf(early)).toEqual([]);
    expect(await claimsOf(late)).toEqual([]);

    // Removal: a Page below already follows the landing policy, so no pointer of its moves.
    const root = await rootHead();
    const anchorId = newId();
    const own = await publishPolicy(crowi, [binding('user', owner._id, 'manage')], { kind: 'page', anchorPageId: anchorId });
    const anchorPath = `/claims-rm-${hexOf(newId()).slice(-6)}`;
    await pageUnder(own, { _id: anchorId, path: anchorPath, creator: owner._id });
    const below = await pageUnder(root, { path: `${anchorPath}/below`, creator: owner._id });
    const belowUser = await claimant(below);
    late = (await makeUser(crowi))._id;
    lateClaimPage = below;
    const state = await readPageAccessPolicyState(crowi, anchorId);
    if (!state || state.kind !== 'explicit') throw new Error('not explicit');
    await finish(anchorId, {
      kind: 'delete',
      expectedRevision: state.own.headRevision as string,
      expectedInheritedSource: sourceOf(root),
    });
    expect(await claimsOf(belowUser)).toEqual([]);
    expect(await claimsOf(late)).toEqual([]);
  });
});

describe('the timer', () => {
  it('runs one tick at a time and starts none after shutdown', async () => {
    jest.spyOn(evaluatorModule, 'readRequestAuthority').mockReturnValue({ mode: 'model' } as never);
    let release: () => void = () => undefined;
    const read = jest.spyOn(operationModel, 'readPrimaryServerTime').mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve(new Date(0));
        }),
    );
    jest.spyOn(operationModel, 'findExpiredPendingOperations').mockResolvedValue({ items: [], next: null });
    jest.spyOn(planModel, 'readExecutingAccessChangePlans').mockResolvedValue([]);
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });

    const timer = startPagePolicyResumeTimer(crowi);
    expect(read).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(PAGE_POLICY_RESUME_INTERVAL_MS * 3);
    expect(read).toHaveBeenCalledTimes(1);
    release();
    await jest.advanceTimersByTimeAsync(PAGE_POLICY_RESUME_INTERVAL_MS);
    expect(read).toHaveBeenCalledTimes(2);

    await timer.shutdown();
    release();
    await jest.advanceTimersByTimeAsync(PAGE_POLICY_RESUME_INTERVAL_MS * 3);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('takes no further operation once stopped', async () => {
    await operations().insertMany([rawOperation({}, 2000), rawOperation()]);
    const recording = recordingDispatcher();
    await runPagePolicyResumeTick(crowi, { dispatcher: recording.dispatcher, stopped: () => recording.dispatched.length > 0 });
    expect(recording.dispatched).toHaveLength(1);
  });
});
