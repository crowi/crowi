import type { SearchDriver } from '@crowi/plugin-api';
import mongoose, { type Types } from 'mongoose';
import type { LowercaseObjectIdHex } from 'src/models/page-access-canonical';
import { readCurrentPolicyGrants } from 'src/models/page-access-grant';
import { type PolicySnapshotHead, readPolicyByScope, swapHead } from 'src/models/page-access-policy';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { materializePendingEntry, materializePendingPageEvents } from 'src/service/page-history/materialize';
import * as eventModule from 'src/service/page-history/page-event-command';
import { openSearchMaintenanceContext, repairPageSearchWork } from 'src/service/page-search-work';
import {
  accessKeyFor,
  binding,
  claimPageFor,
  clearCollections,
  collectionOf,
  countDatabaseCalls,
  createConfirmedSnapshot,
  hexOf,
  makeUser,
  newId,
  pageUnder,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { expireLease } from 'src/test/authorization-operation-fixtures';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';
import { createAdminAuthorizationDispatcher } from './admin-operations';
import { type PageAccessPolicyAction, type PageAccessPolicyCommandOutcome, readPageAccessPolicyState, writePageAccessPolicyCommand } from './anchor-ops';
import * as resolverModule from './anchor-resolver';
import * as operationsModule from './authorization-operations';
import * as mutationOperations from './mutation-operations';
import * as transitionModule from './page-transition';
import { releaseMarkerWithHistory } from './pointer-operation';
import { createThrottledRenewer } from './throttled-renew';
import { readUserAuthorizationState } from 'src/models/user-authorization-state';
import { readPageLinkShare } from 'src/models/page-link-share';

/**
 * The batched install and removal: a region is marked, written and released 100 Pages at a time, with the same
 * conditions per Page as the single writes, and converges from a partial or unknown write.
 */

const pages = () => collectionOf('pages');
const operations = () => collectionOf('authorizationoperations');
const events = () => mongoose.connection.collection('pagehistoryevents');
const gates = () => collectionOf('pointeroperationgates' as never);

let sequence = 0;
const nextKey = () => `batch-${Date.now().toString(36)}-${sequence++}-xxxxxxxx`;
const dispatcher = () => createAdminAuthorizationDispatcher(crowi, { invalidationPublisher: async () => undefined });
const rootHead = async () => (await readPolicyByScope(crowi, { kind: 'root' })) as PolicySnapshotHead;
const tracked = () => ({ historyTracking: { state: 'ready', trackingStartedAt: new Date() }, historySequence: 0 });
const markerCount = () => pages().countDocuments({ accessPolicyTransition: { $ne: null } });

const sourceOf = (head: PolicySnapshotHead) => ({ policyId: hexOf(head._id), headRevision: head.headRevision as string });

const run = (actorId: Types.ObjectId, pageId: Types.ObjectId, action: PageAccessPolicyAction, key: string = nextKey()) =>
  writePageAccessPolicyCommand(crowi, { pageId, actorId, idempotencyKey: key, dispatcher: dispatcher(), source: 'web', action });

async function putAction(actorId: Types.ObjectId): Promise<PageAccessPolicyAction> {
  return { kind: 'put', bindings: [binding('user', actorId, 'manage')], expectedRevision: null, expectedInheritedSource: sourceOf(await rootHead()) };
}

async function removeAction(pageId: Types.ObjectId): Promise<PageAccessPolicyAction> {
  const state = await readPageAccessPolicyState(crowi, pageId);
  if (!state || state.kind !== 'explicit') throw new Error('not explicit');
  return { kind: 'delete', expectedRevision: state.own.headRevision as string, expectedInheritedSource: sourceOf(await rootHead()) };
}

/** An anchor and `count - 1` Pages under it, in `_id` order, following `head` (the root policy by default). */
async function region(
  owner: Types.ObjectId,
  count: number,
  fields: () => Record<string, unknown> = () => ({}),
  head?: PolicySnapshotHead,
): Promise<Types.ObjectId[]> {
  const root = head ?? (await rootHead());
  const path = `/batch-${hexOf(newId()).slice(-8)}`;
  const ids = [await pageUnder(root, { path, creator: owner, ...fields() })];
  for (let i = 1; i < count; i++) ids.push(await pageUnder(root, { path: `${path}/m${i}`, ...fields() }));
  return ids;
}

const rowsOf = (ids: Types.ObjectId[]) =>
  pages()
    .find({ _id: { $in: ids } }, { sort: { _id: 1 } })
    .toArray();

/** Every Page follows `policyId`, at its own path, two generations on, unmarked. */
async function expectMoved(ids: Types.ObjectId[], policyId: string): Promise<void> {
  const rows = await rowsOf(ids);
  const wrong = rows.filter(
    (row) =>
      String(row.effectiveAccessPolicyId) !== policyId ||
      row.authorizationPath !== row.path ||
      row.accessGeneration % 2 !== 1 ||
      row.accessPolicyTransition !== null,
  );
  expect({ rows: rows.length, wrong: wrong.map((row) => row.path) }).toEqual({ rows: ids.length, wrong: [] });
}

/** A driver that records how many writes run at once; `failing` names Pages whose write throws. */
function recordingDriver(failing: Set<string> = new Set()) {
  const state = { inFlight: 0, most: 0, calls: [] as string[] };
  const write = async (id: string) => {
    state.calls.push(id);
    state.most = Math.max(state.most, ++state.inFlight);
    await new Promise((resolve) => setImmediate(resolve));
    state.inFlight -= 1;
    if (failing.has(id)) throw Object.assign(new Error('backend refused'), { code: 'SEARCH_INDEX_WRITE_FAILED' });
  };
  // `index` / `remove` only: what a third-party driver must provide.
  const driver = { index: async (doc: { _id?: unknown; id?: unknown }) => write(String(doc.id ?? doc._id)), remove: write } as unknown as SearchDriver;
  return { driver, state, failing };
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

const expire = async (key: string) => expireLease(operations(), (await operations().findOne({ idempotencyKey: key }))?._id);

const policyIdOf = (outcome: PageAccessPolicyCommandOutcome) => (outcome as { policyId: string }).policyId;

let owner: { _id: Types.ObjectId };

const setUp = async () => {
  owner = await makeUser(crowi);
  await enableArmsForTest('page-marker-producers');
  setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
};

/** Publish the default again with the bindings it already has: a new head revision, the same judgements. */
async function republishRoot(root: PolicySnapshotHead): Promise<void> {
  const snapshot = await createConfirmedSnapshot(crowi, {
    policyId: root._id,
    policyRevision: hexOf(newId()) as LowercaseObjectIdHex,
    ownerOperationId: newId(),
    expectedHeadRevision: root.headRevision,
    bindings: (await readCurrentPolicyGrants(crowi, root)) as never,
    scope: { kind: 'root' },
  });
  if (snapshot.kind !== 'complete') throw new Error(snapshot.kind);
  expect(await swapHead(crowi, root._id, root.headRevision, snapshot.ref)).toBe('ok');
}

const tearDown = async () => {
  jest.restoreAllMocks();
  setRequestAuthorityForTests(crowi, null);
  await resetArmsForTest();
  await clearCollections('pages', 'authorizationoperations', 'userauthorizationstates', 'pagelinkshares');
  await events().deleteMany({});
  await gates().deleteMany({});
  await collectionOf('pagesearchworks' as never).deleteMany({});
  await resetNonRootPolicies();
};

describe('a large region (101 and 250 Pages)', () => {
  let small: Types.ObjectId[];
  let large: Types.ObjectId[];

  beforeAll(async () => {
    await setUp();
    small = await region(owner._id, 101);
    large = await region(owner._id, 250);
  });
  afterAll(tearDown);

  it('installs both with a driver that only indexes and removes, with 2 to 8 writes at once and calls that grow by the Page', async () => {
    const recording = recordingDriver();
    const counts: number[] = [];
    await withDriver(recording.driver, async () => {
      for (const ids of [small, large]) {
        const action = await putAction(owner._id);
        const { result, count } = await countDatabaseCalls(() => run(owner._id, ids[0], action));
        expect(result).toMatchObject({ outcome: 'applied' });
        await expectMoved(ids, policyIdOf(result));
        counts.push(count);
      }
    });
    expect(recording.state.calls).toHaveLength(351);
    expect(recording.state.most).toBeGreaterThanOrEqual(2);
    expect(recording.state.most).toBeLessThanOrEqual(8);
    expect(counts[1] - counts[0]).toBeLessThanOrEqual(7 * 149 + 30);
    expect(await markerCount()).toBe(0);
  });

  it('removes both without a driver with calls that barely grow with the region', async () => {
    const root = await rootHead();
    const counts: number[] = [];
    await withDriver(undefined as unknown as SearchDriver, async () => {
      for (const ids of [small, large]) {
        const action = await removeAction(ids[0]);
        const { result, count } = await countDatabaseCalls(() => run(owner._id, ids[0], action));
        expect(result).toMatchObject({ outcome: 'applied' });
        await expectMoved(ids, hexOf(root._id));
        counts.push(count);
      }
    });
    expect(counts[1] - counts[0]).toBeLessThanOrEqual(30);
  });

  it('keeps the failed Page and the later batches marked after a reindex failure in the second batch, and finishes after the repair', async () => {
    const sorted = [...large].sort((a, b) => hexOf(a).localeCompare(hexOf(b)));
    const recording = recordingDriver(new Set([hexOf(sorted[100])]));
    const key = nextKey();
    const action = await putAction(owner._id);
    await withDriver(recording.driver, async () => {
      expect(await run(owner._id, large[0], action, key)).toMatchObject({ outcome: 'pending' });
      const marked = new Set(
        (
          await pages()
            .find({ accessPolicyTransition: { $ne: null } })
            .toArray()
        ).map((row) => String(row._id)),
      );
      const markedIn = (from: number, to: number) => sorted.slice(from, to).filter((id) => marked.has(String(id))).length;
      // No new write starts once the failure is known: the second batch is cut short and the third never starts.
      expect(recording.state.calls.length).toBeLessThan(140);
      expect([markedIn(0, 100), markedIn(100, 101), markedIn(200, 250)]).toEqual([0, 1, 50]);
      expect(markedIn(100, 200)).toBe(100 - (recording.state.calls.length - 100 - 1));
      expect((await operations().findOne({ idempotencyKey: key }))?.progress.strictFailure).toEqual({
        pageId: hexOf(sorted[100]),
        // A Page without content is removed from the index rather than written.
        reason: 'SEARCH_INDEX_REMOVE_FAILED',
      });

      recording.failing.clear();
      expect((await repairPageSearchWork(crowi, { context: openSearchMaintenanceContext({ isolation: 'drained' }) })).kind).toBe('repaired');
      await expire(key);
      expect(await run(owner._id, large[0], action, key)).toMatchObject({ outcome: 'applied' });
    });
    expect(await markerCount()).toBe(0);
  });
});

describe('the batch path', () => {
  beforeEach(setUp);
  afterEach(tearDown);

  /** Each tracked Page holds exactly one entry, at the next sequence, once its outbox is finished. */
  async function expectOneEntryEach(ids: Types.ObjectId[]): Promise<void> {
    for (const id of ids) await materializePendingEntry(crowi, id);
    const stored = await events()
      .find({ page: { $in: ids } })
      .toArray();
    expect(stored).toHaveLength(ids.length);
    expect(new Set(stored.map((event) => String(event.page))).size).toBe(ids.length);
    expect(stored.every((event) => event.sequence === 1)).toBe(true);
    expect((await rowsOf(ids)).every((row) => row.historySequence === 1)).toBe(true);
  }

  it('marks only the Pages before a busy one, inside and across batches, and takes those markers off again', async () => {
    for (const { count, busyAt } of [
      { count: 102, busyAt: 100 },
      { count: 20, busyAt: 11 },
    ]) {
      const ids = await region(owner._id, count);
      await pages().updateOne({ _id: ids[busyAt] }, { $set: { historyTransition: { operationId: newId() } } });
      const before = await markerCount();
      const cleared = jest.spyOn(transitionModule, 'clearPageAccessTransitionsBatch');
      expect(await run(owner._id, ids[0], await putAction(owner._id))).toMatchObject({ outcome: 'failed', code: 'region-unusable' });
      expect(cleared.mock.calls.reduce((sum, [, input]) => sum + input.pages.length, 0)).toBe(busyAt);
      cleared.mockRestore();
      expect(await markerCount()).toBe(before);
      expect((await gates().findOne({}))?.operationId ?? null).toBeNull();
    }
  });

  it('stops between batches once the deadline has passed, with its lease given back, and finishes on the next drive', async () => {
    const takeOver = async (operationId: Types.ObjectId) => {
      const reclaimed = await operationsModule.reclaimAuthorizationOperation(crowi, operationId, 'batch-deadline');
      if (reclaimed.kind !== 'ok') throw new Error(`not reclaimed: ${reclaimed.kind}`);
      return reclaimed;
    };
    const hour = 60 * 60 * 1000;
    /** Runs `then` once the first call of `name` has done its work. */
    const after =
      <M extends object>(module: M, name: keyof M) =>
      (then: () => void): jest.SpyInstance => {
        const original = module[name] as (...args: unknown[]) => Promise<unknown>;
        const spy = jest.spyOn(module as Record<string, (...args: unknown[]) => Promise<unknown>>, name as string);
        return spy.mockImplementation(async (...args) => {
          const result = await original(...args);
          then();
          return result;
        });
      };
    const stages = [
      { passingTheDeadlineAfter: after(transitionModule, 'setPageAccessTransitionsBatch'), marked: 100 },
      { passingTheDeadlineAfter: after(transitionModule, 'writePagesUnderAccessTransitionBatch'), marked: 102 },
      { passingTheDeadlineAfter: after(eventModule, 'runMarkerReleaseEventBatch'), marked: 2 },
    ];
    for (const { passingTheDeadlineAfter, marked } of stages) {
      const ids = await region(owner._id, 102);
      const key = nextKey();
      // The request itself dies before it marks anything, which leaves its operation to the drives below.
      const died = jest.spyOn(transitionModule, 'setPageAccessTransitionsBatch').mockRejectedValueOnce(new Error('died'));
      await expect(run(owner._id, ids[0], await putAction(owner._id), key)).rejects.toThrow('died');
      died.mockRestore();
      expect(await markerCount()).toBe(0);
      await expire(key);
      const operationId = (await operations().findOne({ idempotencyKey: key }))?._id as Types.ObjectId;

      const first = await takeOver(operationId);
      const realNow = Date.now;
      const clock = jest.spyOn(Date, 'now');
      const batch = passingTheDeadlineAfter(() => clock.mockImplementation(() => realNow() + 2 * hour));
      try {
        await dispatcher().dispatch(first.operation, first.token, { deadline: Date.now() + hour });
      } finally {
        clock.mockRestore();
        batch.mockRestore();
      }
      expect(await markerCount()).toBe(marked);

      const second = await takeOver(operationId);
      await dispatcher().dispatch(second.operation, second.token);
      expect(await markerCount()).toBe(0);
      expect(await operations().findOne({ _id: operationId })).toMatchObject({ state: 'succeeded' });
    }
  });

  it('releases a Page the same way one at a time and as a batch, and leaves a Page whose tracking state moved', async () => {
    const root = await rootHead();
    const operationId = newId();
    const head = await publishPolicy(crowi, [binding('user', owner._id, 'manage')]);
    const states: Record<string, unknown>[] = [tracked(), { historyTracking: { state: 'untracked' } }, {}, { historyTracking: { state: 'migrating' } }];
    const releases = [];
    for (const [i, fields] of states.entries()) {
      const pageId = await pageUnder(root, { path: `/eq-${i}`, ...fields });
      const set = await transitionModule.setPageAccessTransition(crowi, { operationId, kind: 'pointer', targetDigest: 'f'.repeat(64), pageId });
      if (set.kind !== 'set') throw new Error('setup: marker');
      const marker = { operationId, kind: 'pointer' as const, fence: set.fence.fence, sourceDigestInputs: set.fence.sourceDigestInputs };
      const final = { effectiveAccessPolicyId: head._id, authorizationPath: `/eq-${i}` };
      await pages().updateOne({ _id: pageId }, { $set: final });
      releases.push({
        pageId,
        marker,
        final,
        event: { kind: 'access_policy_changed' as const, payload: { action: 'follow' as const, operationId: hexOf(operationId), cause: 'recovery' as const } },
      });
    }
    const ids = releases.map((release) => release.pageId);
    const prepared = await rowsOf(ids);
    const snapshot = async () => ({
      pages: await rowsOf(ids),
      events: await events()
        .find({ page: { $in: ids } }, { sort: { page: 1 }, projection: { _id: 0, occurredAt: 0 } })
        .toArray(),
    });
    const renew = async () => 'ok' as const;

    for (const release of releases) {
      await releaseMarkerWithHistory(crowi, { ...release, kind: 'pointer', targetDigest: 'f'.repeat(64), renew, actor: owner._id, source: 'web', operationId });
    }
    const single = await snapshot();
    expect(single.events).toHaveLength(1);

    for (const row of prepared) await pages().replaceOne({ _id: row._id }, row);
    await events().deleteMany({});
    const items = releases.map(({ pageId, marker, final, event }) => ({
      pageId,
      marker: {
        'accessPolicyTransition.operationId': operationId,
        'accessPolicyTransition.fence': marker.fence,
        'accessPolicyTransition.kind': 'pointer',
        accessGeneration: marker.sourceDigestInputs.sourceGeneration + 1,
      },
      expected: transitionModule.appliedReleaseExpected(pageId, marker, 'pointer', final),
      event,
    }));
    const batch = (over: { renew?: () => Promise<'ok'> } = {}) =>
      eventModule.runMarkerReleaseEventBatch(crowi, { actor: owner._id, source: 'web', operationId: hexOf(operationId), items, renew, ...over });
    // The untracked Page turns ready between the read and the write: its no-event release no longer matches.
    const moved = await batch({
      renew: async () => {
        await pages().updateOne({ _id: ids[1] }, { $set: { historyTracking: { state: 'ready' } } });
        return 'ok';
      },
    });
    expect(moved).toEqual({ kind: 'attempted', complete: false, threw: false });
    expect((await pages().findOne({ _id: ids[1] }))?.accessPolicyTransition).not.toBeNull();
    await pages().updateOne({ _id: ids[1] }, { $set: { historyTracking: prepared.find((row) => row._id.equals(ids[1]))?.historyTracking } });

    await batch();
    await materializePendingPageEvents(crowi, ids);
    expect(await snapshot()).toEqual(single);

    // A lease lost after the first of the two writes: the second is never sent.
    for (const row of prepared) await pages().replaceOne({ _id: row._id }, row);
    let renewals = 0;
    expect(
      await eventModule.runMarkerReleaseEventBatch(crowi, {
        actor: owner._id,
        source: 'web',
        operationId: hexOf(operationId),
        items,
        renew: async () => (++renewals === 1 ? 'ok' : 'lease-lost'),
      }),
    ).toEqual({ kind: 'lease-lost' });
    expect((await rowsOf(ids.slice(1, 3))).every((row) => row.accessPolicyTransition !== null)).toBe(true);
    expect((await pages().findOne({ _id: ids[0] }))?.accessPolicyTransition ?? null).toBeNull();
  });

  const sharing = () => [binding('user', owner._id, 'manage'), binding('linkClaimant', '*', 'read')];

  /** A region under a policy that shares by link, and the install that moves it off, confirmed as ending claims. */
  async function claimedRegion(count: number, claimedAt: number[]) {
    const source = await publishPolicy(crowi, sharing());
    const ids = await region(owner._id, count, () => ({}), source);
    const holder = await makeUser(crowi);
    for (const index of claimedAt) {
      await claimPageFor(crowi, holder._id, ids[index]);
      await accessKeyFor(crowi, ids[index]);
    }
    const action: PageAccessPolicyAction = { kind: 'put', bindings: sharing(), expectedRevision: null, expectedInheritedSource: sourceOf(source) };
    const warned = await run(owner._id, ids[0], action);
    if (warned.outcome !== 'link-claim-confirmation-required') throw new Error(`no warning: ${warned.outcome}`);
    const confirmed: PageAccessPolicyAction = {
      ...action,
      confirmDestructive: true,
      confirmationReason: 'link-claims-retired',
      confirmationDigest: warned.details.digest,
    };
    const held = async () => (await readUserAuthorizationState(crowi, holder._id)).claims.map((claim) => String(claim.pageId));
    return { ids, confirmed, held };
  }

  it('keeps the claims and the share of a resumed operation accepted before the link-claim rule was recorded', async () => {
    const { ids, confirmed, held } = await claimedRegion(3, [1]);
    const recording = recordingDriver(new Set(ids.map(hexOf)));
    const key = nextKey();
    await withDriver(recording.driver, async () => {
      expect(await run(owner._id, ids[0], confirmed, key)).toMatchObject({ outcome: 'pending' });
      await operations().updateOne({ idempotencyKey: key }, { $unset: { 'intent.pointer.linkClaimRetirement': '' } });
      recording.failing.clear();
      await repairPageSearchWork(crowi, { context: openSearchMaintenanceContext({ isolation: 'drained' }) });
      await expire(key);
      expect(await run(owner._id, ids[0], confirmed, key)).toMatchObject({ outcome: 'applied' });
    });
    expect(await markerCount()).toBe(0);
    expect(await held()).toHaveLength(1);
    expect(await readPageLinkShare(crowi, ids[1])).not.toBeNull();
  });

  it('keeps every marker of a claimed Page until its claim is gone, in every batch', async () => {
    const { ids, confirmed, held } = await claimedRegion(102, [1, 101]);
    const claimed = [hexOf(ids[1]), hexOf(ids[101])];
    const released: string[] = [];
    const releasedEarly: string[] = [];
    // Every Page of this region changes its pointer, so its release is the one that carries a history entry.
    const real = eventModule.runMarkerReleaseEventBatch;
    jest.spyOn(eventModule, 'runMarkerReleaseEventBatch').mockImplementation(async (c, input) => {
      const claims = await held();
      const sent = input.items.map((item) => String(item.pageId));
      released.push(...sent.filter((id) => claimed.includes(id)));
      releasedEarly.push(...sent.filter((id) => claims.includes(id)));
      return real(c, input);
    });
    expect(await run(owner._id, ids[0], confirmed)).toMatchObject({ outcome: 'applied' });
    expect(released).toEqual(claimed);
    expect(releasedEarly).toEqual([]);
    expect(await held()).toEqual([]);
    expect(await markerCount()).toBe(0);
  });

  it('keeps only the Page whose claim could not be removed marked, and releases it on a resume', async () => {
    const { ids, confirmed, held } = await claimedRegion(102, [1, 101]);
    const real = mutationOperations.runClaimChangeOperation;
    jest
      .spyOn(mutationOperations, 'runClaimChangeOperation')
      .mockImplementation(async (c, input, options) => (input.pageId.equals(ids[1]) ? { kind: 'not-found' } : real(c, input, options)));
    const key = nextKey();
    expect(await run(owner._id, ids[0], confirmed, key)).toMatchObject({ outcome: 'pending' });
    expect(
      (
        await pages()
          .find({ accessPolicyTransition: { $ne: null } })
          .toArray()
      ).map((row) => String(row._id)),
    ).toEqual([hexOf(ids[1])]);
    expect(await held()).toEqual([hexOf(ids[1])]);

    jest.restoreAllMocks();
    await expire(key);
    expect(await run(owner._id, ids[0], confirmed, key)).toMatchObject({ outcome: 'applied' });
    expect(await held()).toEqual([]);
    expect(await markerCount()).toBe(0);
  });

  it('leaves a Page whose bulk history write failed to the single materializer, one entry each', async () => {
    const ids = await region(owner._id, 4, tracked);
    const PageHistoryEvent = crowi.model('PageHistoryEvent');
    const real = PageHistoryEvent.bulkWrite.bind(PageHistoryEvent);
    const spy = jest.spyOn(PageHistoryEvent, 'bulkWrite').mockImplementation((async (ops: unknown[], options: never) => {
      await real(ops.slice(1) as never, options);
      throw new Error('partial bulk failure');
    }) as never);
    expect(await run(owner._id, ids[0], await putAction(owner._id))).toMatchObject({ outcome: 'applied' });
    expect(spy).toHaveBeenCalled();
    expect((await rowsOf(ids)).every((row) => row.pendingHistoryEntry == null)).toBe(true);
    await expectOneEntryEach(ids);
  });

  /** Fail the first `pages` bulk write that `matches`, after applying it or without applying it. */
  const failFirstBulkWrite = (matches: (set: Record<string, unknown>) => boolean, applied: boolean) => {
    const proto = mongoose.mongo.Collection.prototype as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const original = proto.bulkWrite;
    const state = { failed: false };
    jest.spyOn(proto, 'bulkWrite').mockImplementation(async function (this: { collectionName: string }, ...args: unknown[]) {
      const ops = args[0] as { updateOne: { update: { $set?: Record<string, unknown> } } }[];
      if (!state.failed && this.collectionName === 'pages' && ops[0].updateOne.update.$set && matches(ops[0].updateOne.update.$set)) {
        state.failed = true;
        if (applied) await original.apply(this, args);
        throw new Error('password=hunter2-bulk-secret');
      }
      return original.apply(this, args);
    } as never);
    return state;
  };

  const sites = {
    install: (set: Record<string, unknown>) => !!set.accessPolicyTransition,
    write: (set: Record<string, unknown>) => 'effectiveAccessPolicyId' in set,
    release: (set: Record<string, unknown>) => set.accessPolicyTransition === null,
  };

  it.each(
    (['install', 'write', 'release'] as const).flatMap((site) => [true, false].map((applied) => ({ site, applied }))),
  )('converges when the $site write throws (applied: $applied), and says nothing of the failure', async ({ site, applied }) => {
    const ids = await region(owner._id, 3, tracked);
    const output: string[] = [];
    for (const stream of [process.stdout, process.stderr]) {
      const write = stream.write.bind(stream);
      jest.spyOn(stream, 'write').mockImplementation(((chunk: unknown, ...rest: never[]) => {
        output.push(String(chunk));
        return write(chunk as string, ...rest);
      }) as never);
    }
    const state = failFirstBulkWrite(sites[site], applied);
    const key = nextKey();
    const result = await run(owner._id, ids[0], await putAction(owner._id), key);
    jest.restoreAllMocks();
    expect(state.failed).toBe(true);
    expect(result).toMatchObject({ outcome: 'applied' });
    await expectMoved(ids, policyIdOf(result));
    await expectOneEntryEach(ids);
    const said = `${JSON.stringify(result)} ${JSON.stringify(await operations().findOne({ idempotencyKey: key }))} ${output.join('')}`;
    expect(said).not.toContain('hunter2-bulk-secret');
  });

  const stopped = () => new Error('process stopped');
  const stopAtProgress = (flag: 'applyStarted' | 'domainApplied' | 'strictDone', when: 'before' | 'after') => () => {
    const real = operationsModule.advanceOperationProgress;
    jest.spyOn(operationsModule, 'advanceOperationProgress').mockImplementation(async (handle, patch) => {
      if (patch[flag] !== true) return real(handle, patch);
      if (when === 'before') throw stopped();
      await real(handle, patch);
      throw stopped();
    });
  };

  const stops: [string, number, () => void][] = [
    [
      'S-1: part of the markers',
      3,
      () => {
        const real = transitionModule.setPageAccessTransitionsBatch;
        jest.spyOn(transitionModule, 'setPageAccessTransitionsBatch').mockImplementation(async (c, input) => {
          await real(c, { ...input, pageIds: input.pageIds.slice(0, 2) });
          throw stopped();
        });
      },
    ],
    ['S-2: every marker', 3, stopAtProgress('applyStarted', 'before')],
    [
      'S-3: part of the values',
      3,
      () => {
        const real = transitionModule.writePagesUnderAccessTransitionBatch;
        jest.spyOn(transitionModule, 'writePagesUnderAccessTransitionBatch').mockImplementation(async (c, input) => {
          await real(c, { ...input, pages: input.pages.slice(0, 2) });
          throw stopped();
        });
      },
    ],
    ['S-4: the latch', 3, stopAtProgress('domainApplied', 'after')],
    [
      'S-7: part of the releases',
      3,
      () => {
        const real = eventModule.runMarkerReleaseEventBatch;
        jest.spyOn(eventModule, 'runMarkerReleaseEventBatch').mockImplementation(async (c, input) => {
          await real(c, { ...input, items: input.items.slice(0, 1) });
          throw stopped();
        });
      },
    ],
    [
      'S-9: between two batches',
      102,
      () => {
        const real = eventModule.runMarkerReleaseEventBatch;
        let calls = 0;
        jest.spyOn(eventModule, 'runMarkerReleaseEventBatch').mockImplementation(async (c, input) => {
          if (++calls === 2) throw stopped();
          return real(c, input);
        });
      },
    ],
    ['S-10: every release', 3, stopAtProgress('strictDone', 'before')],
  ];

  it.each(stops)('finishes on the same key after a stop at %s, each Page recorded once', async (_label, count, arm) => {
    const ids = await region(owner._id, count, tracked);
    const action = await putAction(owner._id);
    const key = nextKey();
    arm();
    await expect(run(owner._id, ids[0], action, key)).rejects.toThrow('process stopped');
    jest.restoreAllMocks();
    await expire(key);
    const result = await run(owner._id, ids[0], action, key);
    expect(result).toMatchObject({ outcome: 'applied' });
    await expectMoved(ids, policyIdOf(result));
    await expectOneEntryEach(ids);
  });

  it('flags a Page that diverged under its marker for recovery, without the latch and without taking back the others', async () => {
    const ids = await region(owner._id, 3);
    const real = transitionModule.writePagesUnderAccessTransitionBatch;
    jest.spyOn(transitionModule, 'writePagesUnderAccessTransitionBatch').mockImplementation(async (c, input) => {
      await pages().updateOne({ _id: ids[1] }, { $set: { creator: newId() } });
      return real(c, input);
    });
    const key = nextKey();
    expect(await run(owner._id, ids[0], await putAction(owner._id), key)).toMatchObject({ outcome: 'pending' });
    const progress = (await operations().findOne({ idempotencyKey: key }))?.progress;
    expect(progress).toMatchObject({ recovery: 'required', recoveryCode: 'marker-source-mismatch', recoveryPageId: hexOf(ids[1]) });
    expect(progress.domainApplied).not.toBe(true);
    const root = await rootHead();
    expect((await rowsOf(ids)).map((row) => String(row.effectiveAccessPolicyId) !== hexOf(root._id))).toEqual([true, false, true]);
  });

  it('gives back a marker of its own that appeared while it was giving markers back', async () => {
    const ids = await region(owner._id, 3);
    const late = await pageUnder(await rootHead(), { path: '/late-marker' });
    let marking = false;
    const realSet = transitionModule.setPageAccessTransitionsBatch;
    let operationId: Types.ObjectId | null = null;
    let targetDigest = '';
    jest.spyOn(transitionModule, 'setPageAccessTransitionsBatch').mockImplementation(async (c, input) => {
      marking = true;
      operationId = input.operationId;
      targetDigest = input.targetDigest;
      return realSet(c, input);
    });
    const realDecide = resolverModule.authorizeStructuralPolicy;
    jest
      .spyOn(resolverModule, 'authorizeStructuralPolicy')
      .mockImplementation(async (c, input) => (marking ? { kind: 'deny', decision: 'deny-forbidden' } : realDecide(c, input)));
    const realClear = transitionModule.clearPageAccessTransitionsBatch;
    let added = false;
    jest.spyOn(transitionModule, 'clearPageAccessTransitionsBatch').mockImplementation(async (c, input) => {
      if (!added) {
        added = true;
        await transitionModule.setPageAccessTransition(c, { operationId: operationId as Types.ObjectId, kind: 'pointer', targetDigest, pageId: late });
      }
      return realClear(c, input);
    });
    expect(await run(owner._id, ids[0], await putAction(owner._id))).toMatchObject({ outcome: expect.stringMatching(/forbidden|failed/) });
    expect(added).toBe(true);
    expect(await markerCount()).toBe(0);
  });

  it.each(['put', 'delete'] as const)('AC-36: a resumed %s refused because the default moved takes its markers off and hands the gate back', async (kind) => {
    const ids = await region(owner._id, 3);
    if (kind === 'delete') expect(await run(owner._id, ids[0], await putAction(owner._id))).toMatchObject({ outcome: 'applied' });
    const action = kind === 'put' ? await putAction(owner._id) : await removeAction(ids[0]);
    const key = nextKey();
    const real = transitionModule.setPageAccessTransitionsBatch;
    jest.spyOn(transitionModule, 'setPageAccessTransitionsBatch').mockImplementation(async (c, input) => {
      await real(c, { ...input, pageIds: input.pageIds.slice(0, 2) });
      throw stopped();
    });
    await expect(run(owner._id, ids[0], action, key)).rejects.toThrow('process stopped');
    jest.restoreAllMocks();
    expect(await markerCount()).toBe(2);

    const root = await rootHead();
    await republishRoot(root);
    try {
      await expire(key);
      expect(await run(owner._id, ids[0], action, key)).toMatchObject({ outcome: 'failed', code: 'policy-revision-stale' });
      expect(await markerCount()).toBe(0);
      expect((await gates().findOne({}))?.operationId ?? null).toBeNull();
    } finally {
      await republishRoot(await rootHead());
    }
  });

  it('renews the lease only once a third of it has passed, and sends nothing after losing it', async () => {
    let now = 0;
    let result: 'ok' | 'lease-lost' = 'ok';
    const renew = jest.fn(async () => result);
    const throttled = createThrottledRenewer(renew, () => now);
    await throttled();
    now = 9_999;
    await throttled();
    expect(renew).toHaveBeenCalledTimes(1);
    now = 10_000;
    result = 'lease-lost';
    expect(await throttled()).toBe('lease-lost');
    expect(renew).toHaveBeenCalledTimes(2);

    const pageId = await pageUnder(await rootHead(), { path: '/lost-lease' });
    const sent = await transitionModule.setPageAccessTransitionsBatch(crowi, {
      operationId: newId(),
      kind: 'pointer',
      targetDigest: 'f'.repeat(64),
      pageIds: [pageId],
      renew: throttled,
    });
    expect(sent).toEqual({ kind: 'lease-lost' });
    expect(await markerCount()).toBe(0);
  });
});
