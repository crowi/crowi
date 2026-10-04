import type { SearchDriver } from '@crowi/plugin-api';
import type { Types } from 'mongoose';
import { validateEnvelopeField } from 'src/models/authorization-operation';
import { type PolicySnapshotHead, readPolicyByScope } from 'src/models/page-access-policy';
import * as gateModule from 'src/models/pointer-operation-gate';
import { acquirePointerOperationGate, readPointerOperationGate, releasePointerOperationGate } from 'src/models/pointer-operation-gate';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { openSearchMaintenanceContext, repairPageSearchWork } from 'src/service/page-search-work';
import {
  binding,
  clearCollections,
  collectionOf,
  hexOf,
  makeUser,
  newId,
  pageUnder,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';
import * as searchIndexModule from 'src/util/page-search-index';
import { createAdminAuthorizationDispatcher } from './admin-operations';
import { type PageAccessPolicyAction, type PageAccessPolicyCommandOutcome, readPageAccessPolicyState, writePageAccessPolicyCommand } from './anchor-ops';
import * as operationsModule from './authorization-operations';
import { CreationNotPublishedError, finishHierarchyCreation } from './hierarchy-creation';
import * as transitionModule from './page-transition';

/**
 * O (pointer operations): an install or removal marks every member of the anchor's region in `_id` batches, writes
 * the fixed final pointer under the global gate, hands the gate back once the domain is closed, reindexes every
 * changed Page strictly and only then releases the markers. A strict failure keeps the markers; a refusal before the
 * first marker writes nothing.
 */

const actualAcquire = gateModule.acquirePointerOperationGate;
const pages = () => collectionOf('pages');
const operations = () => collectionOf('authorizationoperations');
const gates = () => collectionOf('pointeroperationgates' as never);

let keySequence = 0;
const nextKey = () => `pointer-op-key-${Date.now()}-${keySequence++}`;

const dispatcher = () => createAdminAuthorizationDispatcher(crowi, { invalidationPublisher: async () => undefined });

async function rootHead(): Promise<PolicySnapshotHead> {
  const root = await readPolicyByScope(crowi, { kind: 'root' });
  if (!root) throw new Error('no root policy');
  return root;
}

/** The install request as first sent; a resend under the same key reuses it exactly. */
const sentActions = new Map<string, PageAccessPolicyAction>();

async function install(actorId: Types.ObjectId, pageId: Types.ObjectId, key = nextKey()): Promise<PageAccessPolicyCommandOutcome> {
  let action = sentActions.get(key);
  if (!action) {
    const state = await readPageAccessPolicyState(crowi, pageId);
    if (!state || state.kind !== 'inherited') throw new Error('not inherited');
    action = {
      kind: 'put',
      bindings: [binding('user', actorId, 'manage')],
      expectedRevision: null,
      expectedInheritedSource: { policyId: hexOf(state.effective._id), headRevision: state.effective.headRevision as string },
    };
    sentActions.set(key, action);
  }
  return writePageAccessPolicyCommand(crowi, { pageId, actorId, idempotencyKey: key, dispatcher: dispatcher(), source: 'web', action });
}

const markerCount = () => pages().countDocuments({ accessPolicyTransition: { $ne: null }, 'accessPolicyTransition.kind': { $ne: 'creation' } });

type FailingDriver = SearchDriver & { fail: boolean; secret: string };
const failingDriver = (secret: string): FailingDriver => {
  const driver: FailingDriver = {
    fail: true,
    secret,
    async index() {
      if (driver.fail) throw Object.assign(new Error(`connect failed: password=${secret}`), { code: 'SEARCH_INDEX_WRITE_FAILED' });
    },
    async remove() {
      if (driver.fail) throw Object.assign(new Error(`connect failed: password=${secret}`), { code: 'SEARCH_INDEX_REMOVE_FAILED' });
    },
    async query() {
      return { total: 0, hits: [] };
    },
  };
  return driver;
};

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

describe('pointer operations (O)', () => {
  let alice: { _id: Types.ObjectId };
  let root: PolicySnapshotHead;

  beforeEach(async () => {
    alice = await makeUser(crowi);
    await enableArmsForTest('page-marker-producers');
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    root = await rootHead();
  });

  afterEach(async () => {
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
    await clearCollections('pages', 'authorizationoperations');
    await gates().deleteMany({});
    await collectionOf('pagesearchworks' as never).deleteMany({});
    await resetNonRootPolicies();
  });

  describe('AC-8: the region in batches, nested anchors, and the gate', () => {
    it('re-points a region larger than one batch, leaves a nested anchor subtree and a prefix sibling alone, and releases the gate', async () => {
      const anchor = await pageUnder(root, { path: '/o8', creator: alice._id });
      const members: Types.ObjectId[] = [];
      for (let i = 0; i < 130; i++) members.push(await pageUnder(root, { path: `/o8/m${i}` }));
      const nestedId = newId();
      const nestedHead = await publishPolicy(crowi, [binding('user', alice._id, 'manage')], { kind: 'page', anchorPageId: nestedId });
      await pageUnder(nestedHead, { _id: nestedId, path: '/o8/nested' });
      const nestedChild = await pageUnder(nestedHead, { path: '/o8/nested/child' });
      const sibling = await pageUnder(root, { path: '/o8x' });
      const gateBefore = await readPointerOperationGate(crowi);

      const put = await install(alice._id, anchor);
      expect(put).toMatchObject({ outcome: 'applied' });
      const policyId = (put as { policyId: string }).policyId;

      expect(await pages().countDocuments({ _id: { $in: [anchor, ...members] }, effectiveAccessPolicyId: { $ne: (await rootHead())._id } })).toBe(131);
      expect(String((await pages().findOne({ _id: members[129] }))?.effectiveAccessPolicyId)).toBe(policyId);
      expect(String((await pages().findOne({ _id: nestedId }))?.effectiveAccessPolicyId)).toBe(hexOf(nestedHead._id));
      expect(String((await pages().findOne({ _id: nestedChild }))?.effectiveAccessPolicyId)).toBe(hexOf(nestedHead._id));
      expect(String((await pages().findOne({ _id: sibling }))?.effectiveAccessPolicyId)).toBe(hexOf(root._id));
      expect(await markerCount()).toBe(0);
      expect(await readPointerOperationGate(crowi)).toEqual({ epoch: gateBefore.epoch + 2, operationId: null });
    });

    it('fences a prepared creation in the region: it is not moved, and its author is told the scope changed', async () => {
      const anchor = await pageUnder(root, { path: '/o8c', creator: alice._id });
      const user = await crowi.model('User').findById(alice._id);
      const holder = newId();
      const held = await acquirePointerOperationGate(crowi, { operationId: holder });
      if (held.kind !== 'acquired') throw new Error('gate busy');
      let creationId: Types.ObjectId | null = null;
      try {
        await crowi.model('Page').createPage('/o8c/new', 'body', user, { creation: { kind: 'user', actorId: alice._id } });
      } catch (err) {
        if (!(err instanceof CreationNotPublishedError)) throw err;
        creationId = err.pageId;
      } finally {
        await releasePointerOperationGate(crowi, { operationId: holder, epoch: held.epoch });
      }
      if (!creationId) throw new Error('no pending creation');
      const before = await pages().findOne({ _id: creationId });

      const put = await install(alice._id, anchor);
      expect(put).toMatchObject({ outcome: 'applied' });
      const operationId = (put as { operationId: string }).operationId;
      const after = await pages().findOne({ _id: creationId });
      expect({ path: after?.path, fencedBy: String(after?.creationReceipt?.lastFencedBy), state: after?.creationReceipt?.state }).toEqual({
        path: before?.path,
        fencedBy: operationId,
        state: 'prepared',
      });
      expect(await finishHierarchyCreation(crowi, { pageId: creationId, requester: { kind: 'author', actorId: alice._id } })).toEqual({
        kind: 'scope-changed',
        pageId: creationId,
      });
    });
  });

  describe('AC-8: generations, the closed domain and every phase resumed', () => {
    const generations = async (ids: Types.ObjectId[]) =>
      (
        await pages()
          .find({ _id: { $in: ids } }, { projection: { accessGeneration: 1 } })
          .toArray()
      ).map((row) => row.accessGeneration);

    it('moves every member N to N+1 at its mark and to N+2 at its release, and strictly reindexes each one', async () => {
      const anchor = await pageUnder(root, { path: '/o8g', creator: alice._id });
      const members = [await pageUnder(root, { path: '/o8g/a' }), await pageUnder(root, { path: '/o8g/b/c' })];
      const all = [anchor, ...members];
      expect(await generations(all)).toEqual([1, 1, 1]);
      const key = nextKey();
      const pending = await withDriver(failingDriver('s'), () => install(alice._id, anchor, key));
      expect(pending).toMatchObject({ outcome: 'pending' });
      // Marked and final, held at N+1 by the strict barrier.
      expect(await generations(all)).toEqual([2, 2, 2]);

      const strict = jest.spyOn(searchIndexModule, 'indexPageInSearchByIdStrict');
      await repairPageSearchWork(crowi, { context: openSearchMaintenanceContext({ isolation: 'drained' }) });
      await operations().updateOne({ idempotencyKey: key }, { $set: { 'lease.until': new Date(0) } });
      expect(await install(alice._id, anchor, key)).toMatchObject({ outcome: 'applied' });
      expect(new Set(strict.mock.calls.map(([, id]) => String(id)))).toEqual(new Set(all.map(hexOf)));
      strict.mockRestore();
      expect(await generations(all)).toEqual([3, 3, 3]);
      expect(await markerCount()).toBe(0);
    });

    it('after the domain closed, a resume only reindexes and releases: it never writes a pointer again', async () => {
      const anchor = await pageUnder(root, { path: '/o8d', creator: alice._id });
      await pageUnder(root, { path: '/o8d/a' });
      const key = nextKey();
      expect(await withDriver(failingDriver('s'), () => install(alice._id, anchor, key))).toMatchObject({ outcome: 'pending' });
      const operation = await operations().findOne({ idempotencyKey: key });
      expect((operation?.progress as { domainClosed?: boolean }).domainClosed).toBe(true);

      const writes = jest.spyOn(transitionModule, 'writePageUnderAccessTransition');
      await repairPageSearchWork(crowi, { context: openSearchMaintenanceContext({ isolation: 'drained' }) });
      await operations().updateOne({ idempotencyKey: key }, { $set: { 'lease.until': new Date(0) } });
      expect(await install(alice._id, anchor, key)).toMatchObject({ outcome: 'applied' });
      expect(writes).not.toHaveBeenCalled();
      writes.mockRestore();
    });

    it('while one topology waits on its strict barrier, a disjoint topology and a creation proceed and an overlapping topology is busy', async () => {
      // The overlapping request is on an ancestor: its region contains the pending one's, though none of its own
      // Pages is marked (a marked Page would already read as hidden).
      const ancestor = await pageUnder(root, { path: '/o8w', creator: alice._id });
      const first = await pageUnder(root, { path: '/o8w/sub', creator: alice._id });
      const disjoint = await pageUnder(root, { path: '/o8z', creator: alice._id });
      const pending = await withDriver(failingDriver('s'), () => install(alice._id, first));
      expect(pending).toMatchObject({ outcome: 'pending' });
      const pendingId = (pending as { operationId: string }).operationId;
      const before = await operations().countDocuments({});

      expect(await install(alice._id, ancestor)).toEqual({ outcome: 'busy', operationId: pendingId });
      expect(await operations().countDocuments({})).toBe(before);

      expect(await install(alice._id, disjoint)).toMatchObject({ outcome: 'applied' });
      const user = await crowi.model('User').findById(alice._id);
      const created = await crowi.model('Page').createPage('/o8w/sub/new', 'body', user, { creation: { kind: 'user', actorId: alice._id } });
      const anchorPointer = (await pages().findOne({ _id: first }))?.effectiveAccessPolicyId;
      expect(String((await pages().findOne({ _id: created._id }))?.effectiveAccessPolicyId)).toBe(String(anchorPointer));
    });

    it.each([
      'applyStarted',
      'domainApplied',
      'domainClosed',
      'strictDone',
    ] as const)('a run stopped right after it records %s is finished by the same key', async (phase) => {
      const anchor = await pageUnder(root, { path: `/o8f-${phase}`, creator: alice._id });
      const members = [await pageUnder(root, { path: `/o8f-${phase}/a` }), await pageUnder(root, { path: `/o8f-${phase}/b` })];
      const key = nextKey();
      const actualAdvance = operationsModule.advanceOperationProgress;
      let stopped = false;
      jest.spyOn(operationsModule, 'advanceOperationProgress').mockImplementation(async (handle, patch) => {
        const recorded = await actualAdvance(handle, patch);
        if (!stopped && patch[phase] === true) {
          stopped = true;
          throw new Error('process stopped');
        }
        return recorded;
      });
      try {
        await expect(install(alice._id, anchor, key)).rejects.toThrow('process stopped');
      } finally {
        jest.restoreAllMocks();
      }
      await operations().updateOne({ idempotencyKey: key }, { $set: { 'lease.until': new Date(0) } });
      const put = await install(alice._id, anchor, key);
      expect(put).toMatchObject({ outcome: 'applied' });
      const policyId = (put as { policyId: string }).policyId;
      for (const id of [anchor, ...members]) {
        const row = await pages().findOne({ _id: id });
        expect({ pointer: String(row?.effectiveAccessPolicyId), generation: row?.accessGeneration, marker: row?.accessPolicyTransition }).toEqual({
          pointer: policyId,
          generation: 3,
          marker: null,
        });
      }
      expect((await readPointerOperationGate(crowi)).operationId).toBeNull();
    });
  });

  describe('AC-7: the gate at the command', () => {
    it('answers busy with no operation while another topology holds the gate, and the same key proceeds once it is free', async () => {
      const anchor = await pageUnder(root, { path: '/o7', creator: alice._id });
      const holder = newId();
      const held = await acquirePointerOperationGate(crowi, { operationId: holder });
      if (held.kind !== 'acquired') throw new Error('gate busy');
      const key = nextKey();
      const busy = await install(alice._id, anchor, key);
      expect(busy).toMatchObject({ outcome: 'busy', operationId: hexOf(holder) });
      expect(await operations().countDocuments({})).toBe(0);
      expect(await markerCount()).toBe(0);

      expect(await releasePointerOperationGate(crowi, { operationId: holder, epoch: held.epoch })).toMatchObject({ kind: 'released' });
      expect(await install(alice._id, anchor, key)).toMatchObject({ outcome: 'applied' });
    });

    it('a gate taken after the operation began leaves it pending with no marker, and the same key resumes it', async () => {
      const anchor = await pageUnder(root, { path: '/o7b', creator: alice._id });
      await pageUnder(root, { path: '/o7b/child' });
      const holder = newId();
      let taken: Awaited<ReturnType<typeof acquirePointerOperationGate>> | null = null;
      // Another topology takes the gate between the command's check and the operation's own compare-and-set.
      const spy = jest.spyOn(gateModule, 'acquirePointerOperationGate').mockImplementationOnce(async (c, input) => {
        taken = await actualAcquire(c, { operationId: holder });
        return actualAcquire(c, input);
      });
      const key = nextKey();
      try {
        expect(await install(alice._id, anchor, key)).toMatchObject({ outcome: 'pending' });
      } finally {
        spy.mockRestore();
      }
      expect(await operations().countDocuments({ idempotencyKey: key })).toBe(1);
      expect(await markerCount()).toBe(0);
      const held = taken as Awaited<ReturnType<typeof acquirePointerOperationGate>> | null;
      if (!held || held.kind !== 'acquired') throw new Error('holder did not take the gate');
      await releasePointerOperationGate(crowi, { operationId: holder, epoch: held.epoch });
      await operations().updateOne({ idempotencyKey: key }, { $set: { 'lease.until': new Date(0) } });
      expect(await install(alice._id, anchor, key)).toMatchObject({ outcome: 'applied' });
    });
  });

  describe('AC-14 / AC-23: the strict barrier and what a failure records', () => {
    it('keeps every marker when a strict reindex fails, records only a fixed code, and finishes on the same key once the search work is repaired', async () => {
      const anchor = await pageUnder(root, { path: '/o14', creator: alice._id });
      await pageUnder(root, { path: '/o14/a' });
      await pageUnder(root, { path: '/o14/b' });
      const key = nextKey();
      const secret = 'hunter2-search-secret';
      const driver = failingDriver(secret);

      const pending = await withDriver(driver, () => install(alice._id, anchor, key));
      expect(pending).toMatchObject({ outcome: 'pending' });
      expect(await markerCount()).toBe(3);
      // The domain closed before the barrier: the gate is free for the next topology.
      expect((await readPointerOperationGate(crowi)).operationId).toBeNull();
      const operation = await operations().findOne({ idempotencyKey: key });
      expect((operation?.progress as { strictFailure?: unknown })?.strictFailure).toEqual({
        pageId: expect.stringMatching(/^[0-9a-f]{24}$/),
        reason: expect.stringMatching(/^SEARCH_INDEX_(WRITE|REMOVE)_FAILED$/),
      });
      expect(JSON.stringify(operation)).not.toContain(secret);

      // The failed write holds its search work until an operator repairs it; the same key then completes.
      driver.fail = false;
      await withDriver(driver, async () => {
        const repaired = await repairPageSearchWork(crowi, { context: openSearchMaintenanceContext({ isolation: 'drained' }) });
        expect(repaired.kind).toBe('repaired');
        await operations().updateOne({ idempotencyKey: key }, { $set: { 'lease.until': new Date(0) } });
        expect(await install(alice._id, anchor, key)).toMatchObject({ outcome: 'applied' });
      });
      expect(await markerCount()).toBe(0);
    });

    it('refuses an envelope deeper than four levels, an array over 4096 items or over 1 MiB by rule name, never by value', () => {
      expect(validateEnvelopeField({ a: { b: { c: { d: 1 } } } })).toBeNull();
      expect(validateEnvelopeField({ a: { b: { c: { d: { e: 'secret-depth' } } } } })).toBe('envelope-depth');
      expect(validateEnvelopeField({ list: Array.from({ length: 4097 }, () => 1) })).toBe('envelope-array-size');
      expect(validateEnvelopeField({ blob: 'x'.repeat(1024 * 1024 + 1) })).toBe('envelope-size');
    });

    it('answers a hidden actor with no count or id of anything it cannot see', async () => {
      const bob = await makeUser(crowi);
      const restricted = await publishPolicy(crowi, [binding('user', alice._id, 'manage')]);
      const page = await pageUnder(restricted, { path: '/o23' });
      for (let i = 0; i < 3; i++) await pageUnder(restricted, { path: `/o23/${i}` });
      const refused = await writePageAccessPolicyCommand(crowi, {
        pageId: page,
        actorId: bob._id,
        idempotencyKey: nextKey(),
        dispatcher: dispatcher(),
        source: 'web',
        action: {
          kind: 'put',
          bindings: [binding('user', bob._id, 'manage')],
          expectedRevision: null,
          expectedInheritedSource: { policyId: hexOf(restricted._id), headRevision: restricted.headRevision as string },
        },
      });
      expect(refused).toEqual({ outcome: 'hidden' });
    });
  });
});

// ---------------------------------------------------------------------------------------------
// J-7: the coordinator driving an extension mode
// ---------------------------------------------------------------------------------------------

describe('the coordinator in extension mode (J-7) — AC-5', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const pointer = require('./pointer-operation') as typeof import('./pointer-operation');
  const fixtures = require('src/test/authorization-fixtures') as typeof import('src/test/authorization-fixtures');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const { clearCollections, collectionOf, hexOf, makeUser, newId } = fixtures;
  const MODE = 'test-extension';
  const DIGEST = 'test-extension-digest';
  const calls: string[] = [];
  let refuseAfterMark = false;
  let targetStatus = 'published';

  const extension: import('./pointer-operation').HierarchyOperationExtension = {
    mode: MODE,
    markerKind: 'hierarchy',
    validate: async () => ({ ok: true }),
    recheck: async (_crowi, _operation, phase) => {
      calls.push(`recheck:${phase}`);
      return phase === 'after-mark' && refuseAfterMark ? { ok: false, code: 'preview-stale' } : { ok: true };
    },
    scan: async (c, operation, after) => {
      if (after) return { members: [], next: null };
      const prefix = (operation.intent as { transition: { region: { prefix: string } } }).transition.region.prefix;
      const rows = await collectionOf('pages')
        .find({ path: { $regex: `^${prefix}/` } })
        .toArray();
      return {
        members: rows.map((row) => ({ _id: row._id, kind: 'page' as const, path: row.path, governingPath: row.path, effectiveAccessPolicyId: null })),
        next: null,
      };
    },
    prepare: async () => null,
    finalOf: async (_crowi, _operation, page) => {
      calls.push(`finalOf:${page.marker.sourceDigestInputs.path}`);
      return { path: page.marker.sourceDigestInputs.path, status: targetStatus };
    },
    apply: async (c, _operation, member) => {
      calls.push('apply');
      const written = await transitionModule.writePageUnderAccessTransition(c, {
        pageId: member.pageId,
        marker: member.marker,
        targetDigest: DIGEST,
        kind: 'hierarchy',
        final: member.final,
        renew: member.renew,
      });
      return written.kind === 'written' ? 'written' : written.kind === 'lease-lost' ? 'lease-lost' : 'conflict';
    },
    settled: async () => true,
    beforeClear: async () => 'ok',
    release: async (c, _operation, page) => {
      calls.push('release');
      const cleared = await transitionModule.clearPageAccessTransition(c, {
        pageId: page.pageId,
        marker: page.marker,
        targetDigest: DIGEST,
        kind: 'hierarchy',
        mode: 'applied',
        final: page.final,
        renew: page.renew,
      });
      return cleared.kind === 'cleared' ? 'released' : 'conflict';
    },
    abandon: async (c, _operation, page, renew) => {
      calls.push('abandon');
      const cleared = await transitionModule.clearPageAccessTransition(c, {
        pageId: page.pageId,
        marker: page.marker,
        targetDigest: DIGEST,
        kind: 'hierarchy',
        mode: 'never-applied',
        renew,
      });
      return cleared.kind === 'cleared' ? 'cleared' : 'mismatch';
    },
    cleanup: async () => 'done',
    result: (operation) => ({ kind: 'applied', operationId: hexOf(operation._id), extension: MODE }),
  };

  const begin = async (prefix: string, actorId: Types.ObjectId) => {
    const begun = await operationsModule.beginAuthorizationOperation(crowi, {
      kind: 'page-transition',
      actorKey: hexOf(actorId),
      command: 'pages.hierarchy.test',
      idempotencyKey: `ext-${newId().toHexString()}`,
      requestFingerprint: 'a'.repeat(64),
      intent: {
        version: 1,
        mode: MODE,
        transition: { kind: 'hierarchy', targetDigest: DIGEST, region: { kind: 'path-prefix', prefix } },
        pointer: { anchorPageId: null, actorId: hexOf(actorId), source: 'web' },
        confirmation: { destructive: false },
        audit: null,
        invalidation: { kind: 'page-transition-operation', operationId: hexOf(newId()) },
      },
      owner: 'ext-test',
    });
    if (begun.kind !== 'created') throw new Error(`not created: ${begun.kind}`);
    return begun;
  };
  const context = () => ({
    ports: { ...operationsModule.createDefaultAuthorizationPorts(), invalidationPublisher: async () => undefined },
    portNotRegistered: () => undefined,
  });

  beforeAll(() => {
    pointer.registerHierarchyOperationExtension(extension);
  });

  afterAll(() => {
    pointer.unregisterHierarchyOperationExtensionForTests(MODE);
  });

  beforeEach(() => {
    calls.length = 0;
    refuseAfterMark = false;
    targetStatus = 'published';
  });

  afterEach(async () => {
    await clearCollections('pages', 'authorizationoperations');
    await gates().deleteMany({});
  });

  it('marks with the extension kind, writes and latches each final the extension gives, releases through it and ends with its result', async () => {
    const alice = await makeUser(crowi);
    const prefix = `/ext-${newId().toHexString()}`;
    for (const name of ['a', 'b'])
      await collectionOf('pages').insertOne({ path: `${prefix}/${name}`, status: 'wip', grant: 1, redirectTo: null, creator: alice._id });
    targetStatus = 'published';
    const begun = await begin(prefix, alice._id);
    const executed = await pointer.beginPointerOperation(crowi, begun.operation, begun.token, begun.freshStartPermit, context());
    expect(executed.outcome).toBe('completed');
    expect(calls.filter((call) => call === 'apply')).toHaveLength(2);
    expect(calls.filter((call) => call === 'release')).toHaveLength(2);
    expect(calls.indexOf('recheck:before-mark')).toBeLessThan(calls.indexOf('recheck:after-mark'));
    expect(calls.indexOf('recheck:after-mark')).toBeLessThan(calls.indexOf('apply'));
    const rows = await collectionOf('pages')
      .find({ path: { $regex: `^${prefix}/` } })
      .toArray();
    for (const row of rows) expect(row).toMatchObject({ status: 'published', accessPolicyTransition: null, accessGeneration: 2 });
    const stored = await collectionOf('authorizationoperations').findOne({ _id: begun.operation._id });
    expect(stored).toMatchObject({ state: 'succeeded', result: { kind: 'applied', extension: MODE } });
    expect((await readPointerOperationGate(crowi)).operationId).toBeNull();
  });

  it('gives back only its own markers when the after-mark recheck refuses, and leaves another operation marker alone', async () => {
    const alice = await makeUser(crowi);
    const prefix = `/ext-${newId().toHexString()}`;
    await collectionOf('pages').insertOne({ path: `${prefix}/mine`, status: 'wip', grant: 1, redirectTo: null, creator: alice._id });
    const foreignOperation = newId();
    const foreignMarker = { operationId: foreignOperation, kind: 'pointer', fence: 'x', sourceDigestInputs: { sourceGeneration: 0 } };
    const foreign = await collectionOf('pages').insertOne({
      path: `/elsewhere-${newId().toHexString()}`,
      status: 'wip',
      grant: 1,
      redirectTo: null,
      accessPolicyTransition: foreignMarker,
      accessGeneration: 1,
    });
    refuseAfterMark = true;
    const begun = await begin(prefix, alice._id);
    const executed = await pointer.beginPointerOperation(crowi, begun.operation, begun.token, begun.freshStartPermit, context());
    expect(executed.outcome).toBe('failed');
    expect(calls).toContain('abandon');
    expect(calls).not.toContain('apply');
    expect(await collectionOf('pages').findOne({ path: `${prefix}/mine` })).toMatchObject({ accessPolicyTransition: null, accessGeneration: 2, status: 'wip' });
    expect(await collectionOf('pages').findOne({ _id: foreign.insertedId })).toMatchObject({ accessPolicyTransition: { operationId: foreignOperation } });
    expect(await collectionOf('authorizationoperations').findOne({ _id: begun.operation._id })).toMatchObject({
      state: 'failed',
      result: { failure: { code: 'preview-stale' } },
    });
    expect((await readPointerOperationGate(crowi)).operationId).toBeNull();
  });

  it('reads its evidence through the extension final, and hands back the gate of a terminal holder through the extension', async () => {
    const alice = await makeUser(crowi);
    const prefix = `/ext-${newId().toHexString()}`;
    await collectionOf('pages').insertOne({ path: `${prefix}/x`, status: 'wip', grant: 1, redirectTo: null, creator: alice._id });
    const begun = await begin(prefix, alice._id);
    // Stop right after the first marker: the operation holds the gate and one marker at its source.
    const set = jest.spyOn(transitionModule, 'setPageAccessTransition');
    const real = transitionModule.writePageUnderAccessTransition;
    const write = jest.spyOn(transitionModule, 'writePageUnderAccessTransition').mockRejectedValueOnce(new Error('stopped'));
    await expect(pointer.beginPointerOperation(crowi, begun.operation, begun.token, begun.freshStartPermit, context())).rejects.toThrow('stopped');
    expect(set).toHaveBeenCalled();
    write.mockImplementation(real);
    const pending = await collectionOf('authorizationoperations').findOne({ _id: begun.operation._id });
    expect(await pointer.inspectPointerOperationEvidence(crowi, pending as never)).toEqual({ kind: 'prepared-only' });

    // Marked as failed before anything applied: the finalizer gives the marker back through the extension, then the gate.
    await collectionOf('authorizationoperations').updateOne(
      { _id: begun.operation._id },
      { $set: { state: 'failed', 'progress.applyStarted': false, 'progress.domainApplied': false } },
    );
    calls.length = 0;
    expect(await pointer.finalizeTerminalGateHolder(crowi)).toBe('released');
    expect(calls).toEqual(['abandon']);
    expect(await collectionOf('pages').findOne({ path: `${prefix}/x` })).toMatchObject({ accessPolicyTransition: null });
  });
});
