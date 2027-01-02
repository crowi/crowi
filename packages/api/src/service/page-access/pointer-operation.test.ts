import type { SearchDriver } from '@crowi/plugin-api';
import type { Types } from 'mongoose';
import * as authorizationOperation from 'src/models/authorization-operation';
import { validateEnvelopeField } from 'src/models/authorization-operation';
import { type PolicySnapshotHead, readPolicyByScope } from 'src/models/page-access-policy';
import * as gateModule from 'src/models/pointer-operation-gate';
import { acquirePointerOperationGate, readPointerOperationGate, releasePointerOperationGate } from 'src/models/pointer-operation-gate';
import { readUserAuthorizationState } from 'src/models/user-authorization-state';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import * as eventCommandModule from 'src/service/page-history/page-event-command';
import { openSearchMaintenanceContext, repairPageSearchWork } from 'src/service/page-search-work';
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
  withPointerGateHeld,
} from 'src/test/authorization-fixtures';
import { armOff, armOn, randomTag, readyPage, runHierarchyCommand } from 'src/test/hierarchy-fixtures';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';
import { resumeAccessChangeExecution } from './access-change-approval';
import { bypassPlanValidationGateForTests, registerRestoreSourceCheck, resetRestoreSourceCheckForTests } from './access-change-execution';
import * as impactModule from './access-change-impact';
import * as restoreModule from './access-change-restore';
import { acquireImpactEvaluationSlot } from './access-change-impact';
import * as anchorOps from './anchor-ops';
import * as anchorResolver from './anchor-resolver';
import * as pointerOperations from './pointer-operation';
import { adminUser, approvalBody, approve, okOf, plans, principal, propose, reload, replace, review } from 'src/test/access-change-plan-helpers';
import * as searchIndexModule from 'src/util/page-search-index';
import { expireLease } from 'src/test/authorization-operation-fixtures';
import { createAdminAuthorizationDispatcher } from './admin-operations';
import { type PageAccessPolicyAction, type PageAccessPolicyCommandOutcome, readPageAccessPolicyState, writePageAccessPolicyCommand } from './anchor-ops';
import * as operationsModule from './authorization-operations';
import type { BeginAuthorizationOperationInput } from './authorization-operations';
import { CreationNotPublishedError, finishHierarchyCreation } from './hierarchy-creation';
import * as transitionModule from './page-transition';
import { previewRecoveryRepair } from './recovery-repair';
import { openRecoveryMaintenance, runMaintenanceRecoveryRepair } from './recovery-repair-maintenance';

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

  describe('the marked count of a change', () => {
    it('is recorded once the structural re-check passed, and never for a change it refused', async () => {
      const anchor = await pageUnder(root, { path: '/mc', creator: alice._id });
      await pageUnder(root, { path: '/mc/a' });
      const resolve = anchorResolver.authorizeStructuralPolicy;
      // Only the re-check over what was marked names the Pages' legacy visibility; it refuses here.
      const decide = jest
        .spyOn(anchorResolver, 'authorizeStructuralPolicy')
        .mockImplementation(async (...args) =>
          args[1].targets.some((target) => 'legacy' in target) ? { kind: 'deny', decision: 'deny-forbidden' } : resolve(...args),
        );

      expect(await install(alice._id, anchor)).toMatchObject({ outcome: 'failed', code: 'structural-forbidden' });
      expect((await collectionOf('authorizationoperations').findOne({}))?.progress?.markedCount).toBeUndefined();

      decide.mockRestore();
      await clearCollections('authorizationoperations');
      expect(await install(alice._id, anchor)).toMatchObject({ outcome: 'applied' });
      expect((await collectionOf('authorizationoperations').findOne({}))?.progress?.markedCount).toBe(2);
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

      const writes = jest.spyOn(transitionModule, 'writePagesUnderAccessTransitionBatch');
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
    it('keeps a removal that widens who can read behind its markers until the reindex succeeds', async () => {
      const anchor = await pageUnder(root, { path: '/o14w', creator: alice._id });
      await pageUnder(root, { path: '/o14w/a' });
      expect(await install(alice._id, anchor)).toMatchObject({ outcome: 'applied' });
      const state = await readPageAccessPolicyState(crowi, anchor);
      if (!state || state.kind !== 'explicit') throw new Error('not explicit');
      const current = await rootHead();
      const action: PageAccessPolicyAction = {
        kind: 'delete',
        expectedRevision: state.own.headRevision as string,
        expectedInheritedSource: { policyId: hexOf(current._id), headRevision: current.headRevision as string },
      };
      const removed = await withDriver(failingDriver('s'), () =>
        writePageAccessPolicyCommand(crowi, { pageId: anchor, actorId: alice._id, idempotencyKey: nextKey(), dispatcher: dispatcher(), source: 'web', action }),
      );
      expect(removed).toMatchObject({ outcome: 'pending' });
      expect(await markerCount()).toBe(2);
    });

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

  const reclaim = async (operationId: Types.ObjectId) => {
    const reclaimed = await operationsModule.reclaimAuthorizationOperation(crowi, operationId, 'ext-resume');
    if (reclaimed.kind !== 'ok') throw new Error(`not reclaimed: ${reclaimed.kind}`);
    return reclaimed;
  };
  const pagesUnder = async (prefix: string, creator: Types.ObjectId) => {
    for (const name of ['a', 'b']) await collectionOf('pages').insertOne({ path: `${prefix}/${name}`, status: 'wip', grant: 1, redirectTo: null, creator });
  };

  it('stops at the deadline between Pages with its lease given back, so it is taken over at once and finishes', async () => {
    const alice = await makeUser(crowi);
    const prefix = `/ext-${newId().toHexString()}`;
    await pagesUnder(prefix, alice._id);
    const begun = await begin(prefix, alice._id);
    const executed = await pointer.beginPointerOperation(crowi, begun.operation, begun.token, begun.freshStartPermit, {
      ...context(),
      deadline: Date.now() - 1,
    });
    expect(executed.outcome).toBe('pending');
    expect(calls).toEqual(['recheck:before-mark']);
    expect(await collectionOf('pages').countDocuments({ 'accessPolicyTransition.operationId': begun.operation._id })).toBe(0);
    const stored = await collectionOf('authorizationoperations').findOne({ _id: begun.operation._id });
    expect(stored).toMatchObject({ state: 'pending', progress: { extensionSealed: true } });

    const reclaimed = await reclaim(begun.operation._id);
    calls.length = 0;
    expect((await pointer.reconcilePointerOperation(crowi, reclaimed.operation, reclaimed.token, context())).outcome).toBe('completed');
    expect(calls).not.toContain('recheck:before-mark');
  });

  it('gives the lease back on any pending stop past the deadline, and keeps it before', async () => {
    const alice = await makeUser(crowi);
    const recheck = jest.spyOn(extension, 'recheck').mockResolvedValue({ ok: 'wait' });
    try {
      for (const [deadline, takeover] of [
        [Date.now() - 1, 'ok'],
        [Date.now() + 60_000, 'live'],
      ] as const) {
        const begun = await begin(`/ext-${newId().toHexString()}`, alice._id);
        const executed = await pointer.beginPointerOperation(crowi, begun.operation, begun.token, begun.freshStartPermit, { ...context(), deadline });
        expect(executed.outcome).toBe('pending');
        expect((await operationsModule.reclaimAuthorizationOperation(crowi, begun.operation._id, 'ext-resume')).kind === 'ok').toBe(takeover === 'ok');
        await gates().deleteMany({});
      }
    } finally {
      recheck.mockRestore();
    }
  });

  it('records the strict barrier per Page and resumes after the last one it indexed', async () => {
    const alice = await makeUser(crowi);
    const prefix = `/ext-${newId().toHexString()}`;
    await pagesUnder(prefix, alice._id);
    const begun = await begin(prefix, alice._id);
    const strict = jest
      .spyOn(searchIndexModule, 'indexPageInSearchByIdStrict')
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, reason: 'SEARCH_INDEX_WRITE_FAILED' });
    try {
      expect((await pointer.beginPointerOperation(crowi, begun.operation, begun.token, begun.freshStartPermit, context())).outcome).toBe('pending');
      const first = strict.mock.calls[0][1];
      const second = strict.mock.calls[1][1];
      const stored = await collectionOf('authorizationoperations').findOne({ _id: begun.operation._id });
      expect(stored?.progress).toMatchObject({ strictCursor: first });
      expect(await collectionOf('pages').countDocuments({ 'accessPolicyTransition.operationId': begun.operation._id })).toBe(2);

      await collectionOf('authorizationoperations').updateOne({ _id: begun.operation._id }, { $set: { 'lease.until': new Date(0) } });
      const reclaimed = await reclaim(begun.operation._id);
      strict.mockClear();
      strict.mockResolvedValue({ ok: true });
      expect((await pointer.reconcilePointerOperation(crowi, reclaimed.operation, reclaimed.token, context())).outcome).toBe('completed');
      expect(strict.mock.calls.map((call) => call[1])).toEqual([second]);
    } finally {
      strict.mockRestore();
    }
  });

  it('judges overlap against every prefix a region records, and against the one prefix when it records none', async () => {
    const insert = (region: Record<string, unknown>) =>
      collectionOf('authorizationoperations').insertOne({
        state: 'pending',
        actorKey: newId().toHexString(),
        command: 'pages.hierarchy.test',
        idempotencyKey: newId().toHexString(),
        intent: { transition: { region: { kind: 'path-prefix', ...region } } },
      });
    const many = await insert({ prefix: '/one', prefixes: ['/one', '/two/deep'] });
    const single = await insert({ prefix: '/solo' });

    expect(hexOf((await pointer.findOverlappingPendingTopology(crowi, '/two'))!)).toBe(hexOf(many.insertedId));
    expect(hexOf((await pointer.findOverlappingPendingTopology(crowi, ['/nowhere', '/solo/child']))!)).toBe(hexOf(single.insertedId));
    expect(await pointer.findOverlappingPendingTopology(crowi, ['/nowhere', '/solo-not'])).toBeNull();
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

describe('D-5: the maintenance finalizer of a finished coordinator operation', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const pointer = require('./pointer-operation') as typeof import('./pointer-operation');
  const model = require('src/models/authorization-operation') as typeof import('src/models/authorization-operation');
  const fixtures = require('src/test/authorization-fixtures') as typeof import('src/test/authorization-fixtures');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const { clearCollections, collectionOf, hexOf, makeUser, newId, pageUnder, resetNonRootPolicies } = fixtures;
  const pagesOf = () => collectionOf('pages');
  const operationsOf = () => collectionOf('authorizationoperations');
  let alice: { _id: Types.ObjectId };

  beforeEach(async () => {
    alice = await makeUser(crowi);
    await enableArmsForTest('page-marker-producers');
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
    await clearCollections('pages', 'authorizationoperations');
    await gates().deleteMany({});
    await resetNonRootPolicies();
  });

  /** An install whose strict barrier failed, then finished anyway: markers left at their finals on every member. */
  async function finishedWithMarkers(state: 'succeeded' | 'failed-applied', options: { strictDone?: boolean; holdGate?: boolean } = {}) {
    const root = await readPolicyByScope(crowi, { kind: 'root' });
    if (!root) throw new Error('no root');
    const anchor = await pageUnder(root, { path: `/fin-${hexOf(newId()).slice(-8)}`, creator: alice._id });
    const anchorPath = (await pagesOf().findOne({ _id: anchor }))?.path as string;
    const members = [await pageUnder(root, { path: `${anchorPath}/a` }), await pageUnder(root, { path: `${anchorPath}/b` })];
    const strict = jest.spyOn(searchIndexModule, 'indexPageInSearchByIdStrict').mockResolvedValue({ ok: false, reason: 'SEARCH_INDEX_WRITE_FAILED' });
    const key = nextKey();
    const state0 = await readPageAccessPolicyState(crowi, anchor);
    if (!state0 || state0.kind !== 'inherited') throw new Error('not inherited');
    await writePageAccessPolicyCommand(crowi, {
      pageId: anchor,
      actorId: alice._id,
      idempotencyKey: key,
      dispatcher: dispatcher(),
      source: 'web',
      action: {
        kind: 'put',
        bindings: [binding('user', alice._id, 'manage')],
        expectedRevision: null,
        expectedInheritedSource: { policyId: hexOf(state0.effective._id), headRevision: state0.effective.headRevision as string },
      },
    });
    strict.mockRestore();
    const row = await operationsOf().findOne({ idempotencyKey: key });
    if (!row?.lease) throw new Error('setup: the install must be pending');
    if (options.strictDone) await operationsOf().updateOne({ _id: row._id }, { $set: { 'progress.strictDone': true } });
    const result = state === 'succeeded' ? { kind: 'applied' } : { kind: 'failed', failure: { kind: 'conflict', code: 'marker-contention' } };
    expect(await model.terminalize(crowi, { id: row._id, token: row.lease.token, result })).toBe('terminalized');
    let epoch: number | null = null;
    if (options.holdGate !== false) {
      const held = await acquirePointerOperationGate(crowi, { operationId: row._id });
      if (held.kind !== 'acquired') throw new Error('setup: gate');
      epoch = held.epoch;
    }
    const operation = await model.readAuthorizationOperationPrimary(crowi, row._id);
    return { operation: operation as NonNullable<typeof operation>, anchor, members, epoch };
  }

  /** A recovery repair operation the finalizer renews and records its steps on. */
  async function repairHandle() {
    const begun = await operationsModule.beginAuthorizationOperation(crowi, {
      kind: 'recovery-repair',
      actorKey: hexOf(alice._id),
      command: 'recovery.repair-marker',
      idempotencyKey: `fin-${hexOf(newId())}`,
      requestFingerprint: 'b'.repeat(64),
      intent: { repair: {}, audit: null, invalidation: { kind: 'page', pageId: hexOf(newId()) } },
      owner: 'fin-test',
    });
    if (begun.kind !== 'created') throw new Error('setup: repair');
    return operationsModule.createOperationHandle(crowi, begun.operation, begun.token);
  }

  const capability = () => model.mintRecoveryMaintenanceCapability();
  const markersOf = (operationId: Types.ObjectId) => pagesOf().countDocuments({ 'accessPolicyTransition.operationId': operationId });

  describe('succeeded/failed-appliedのterminal Xに残るmarkerを `finalizePointerOperationRepair` で収束、strict未完は再実行してYへ記録、最後のmarker前後/gate ACK喪失、X自身に `strictDone` があるsucceededはO-6で解放、O-6が `kept` を返すsucceeded（strict証拠がYのみ）とfailed-appliedは捕捉epochで解放、別epoch holder保護、後続command成功', () => {
    it("keeps every marker while the strict reindex fails, records the repair's own acknowledgement, then releases the markers and the gate at the captured epoch", async () => {
      const { operation, epoch } = await finishedWithMarkers('succeeded');
      const repair = await repairHandle();
      const before = await operationsOf().findOne({ _id: operation._id });
      const failing = jest.spyOn(searchIndexModule, 'indexPageInSearchByIdStrict').mockResolvedValue({ ok: false, reason: 'SEARCH_INDEX_WRITE_FAILED' });
      expect(await pointer.finalizePointerOperationRepair(crowi, { operation, repair, capability: capability() })).toEqual({
        kind: 'pending',
        code: 'strict-pending',
      });
      expect(await markersOf(operation._id)).toBe(3);
      failing.mockRestore();
      const ok = jest.spyOn(searchIndexModule, 'indexPageInSearchByIdStrict').mockResolvedValue({ ok: true });
      // O-6 keeps the gate (the strict evidence is the repair's, not the holder's): released at the captured epoch.
      expect(await pointer.finalizePointerOperationRepair(crowi, { operation, repair, capability: capability() })).toEqual({
        kind: 'finalized',
        gate: 'released',
      });
      expect(ok).toHaveBeenCalledTimes(3);
      expect(await markersOf(operation._id)).toBe(0);
      expect(repair.progress).toMatchObject({ repairFinalize: { operationId: hexOf(operation._id), strictDone: true } });
      expect(await readPointerOperationGate(crowi)).toMatchObject({ operationId: null, epoch: (epoch as number) + 1 });
      // The finished operation itself is never claimed or written.
      expect(await operationsOf().findOne({ _id: operation._id })).toEqual(before);

      // The next topology proceeds.
      const next = await pageUnder((await readPolicyByScope(crowi, { kind: 'root' })) as PolicySnapshotHead, {
        path: `/fin-next-${hexOf(newId()).slice(-6)}`,
        creator: alice._id,
      });
      expect(await install(alice._id, next)).toMatchObject({ outcome: 'applied' });
    });

    it('lets O-6 release the gate of a holder that has its own strict acknowledgement', async () => {
      const { operation } = await finishedWithMarkers('succeeded', { strictDone: true });
      const release = jest.spyOn(gateModule, 'releasePointerOperationGate');
      expect(await pointer.finalizePointerOperationRepair(crowi, { operation, repair: await repairHandle(), capability: capability() })).toEqual({
        kind: 'finalized',
        gate: 'released',
      });
      // O-6 released it; the finalizer's own epoch release was never needed.
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('releases a failed holder that applied at its captured epoch, never another holder, and survives a lost release answer', async () => {
      const { operation, epoch } = await finishedWithMarkers('failed-applied');
      await operationsOf().updateOne({ _id: operation._id }, { $set: { 'progress.domainApplied': true } });
      const fresh = (await model.readAuthorizationOperationPrimary(crowi, operation._id)) as typeof operation;
      // The release lands and its answer is lost: the finalizer reads the gate again.
      const realRelease = gateModule.releasePointerOperationGate;
      jest.spyOn(gateModule, 'releasePointerOperationGate').mockImplementation(async (c, input) => {
        await realRelease(c, input);
        return { kind: 'not-held' };
      });
      expect(await pointer.finalizePointerOperationRepair(crowi, { operation: fresh, repair: await repairHandle(), capability: capability() })).toEqual({
        kind: 'finalized',
        gate: 'released',
      });
      expect(await readPointerOperationGate(crowi)).toMatchObject({ operationId: null, epoch: (epoch as number) + 1 });
      jest.restoreAllMocks();

      // Another operation holding the gate is never released by a finalizer of a different one.
      const other = await finishedWithMarkers('succeeded', { holdGate: false });
      const holder = newId();
      const held = await acquirePointerOperationGate(crowi, { operationId: holder });
      expect(
        await pointer.finalizePointerOperationRepair(crowi, { operation: other.operation, repair: await repairHandle(), capability: capability() }),
      ).toEqual({
        kind: 'finalized',
        gate: 'none',
      });
      expect(await readPointerOperationGate(crowi)).toMatchObject({ operationId: holder, epoch: held.kind === 'acquired' ? held.epoch : -1 });
    });

    it('answers diverged, not history-pending, for a Page whose release no longer matches because it diverged', async () => {
      const { operation, members } = await finishedWithMarkers('succeeded');
      const repair = await repairHandle();
      const diverged = members[0];
      const real = eventCommandModule.runPageEventCommand;
      // The Page moves away from its sealed source between the finalizer's check and its release write.
      jest.spyOn(eventCommandModule, 'runPageEventCommand').mockImplementation(async (c, input) => {
        if (input.pageId.equals(diverged)) await pagesOf().updateOne({ _id: diverged }, { $set: { creator: newId() } });
        return real(c, input);
      });
      expect(await pointer.finalizePointerOperationRepair(crowi, { operation, repair, capability: capability() })).toEqual({
        kind: 'not-repairable',
        code: 'diverged',
      });
      expect((await pagesOf().findOne({ _id: diverged }))?.accessPolicyTransition).toBeTruthy();
    });

    it('converges when it stops around the last marker, and refuses without the maintenance capability', async () => {
      const { operation, members } = await finishedWithMarkers('succeeded');
      const repair = await repairHandle();
      expect(await pointer.finalizePointerOperationRepair(crowi, { operation, repair, capability: {} as never })).toEqual({
        kind: 'not-repairable',
        code: 'intent-invalid',
      });
      // A re-pointed Page is released by the write that also records its history entry.
      const realRelease = eventCommandModule.runPageEventCommand;
      const last = members[members.length - 1];
      jest.spyOn(eventCommandModule, 'runPageEventCommand').mockImplementation(async (c, input) => {
        if (input.pageId.equals(last)) throw new Error('stopped');
        return realRelease(c, input);
      });
      await expect(pointer.finalizePointerOperationRepair(crowi, { operation, repair, capability: capability() })).rejects.toThrow('stopped');
      expect(await markersOf(operation._id)).toBe(1);
      jest.restoreAllMocks();
      expect(await pointer.finalizePointerOperationRepair(crowi, { operation, repair, capability: capability() })).toEqual({
        kind: 'finalized',
        gate: 'released',
      });
      expect(await markersOf(operation._id)).toBe(0);
    });
  });

  describe('D-6: the recovery pointer variant leaves the MANAGE variant as it was', () => {
    it('reads a recovery pointer intent only for a repoint-one with its repair and observed pointer, and keeps every other intent on MANAGE', () => {
      const intent = pointer.buildRecoveryPointerIntent({
        pageId: newId(),
        path: '/variant',
        observedPointer: null,
        expectedGeneration: 3,
        target: { policyId: newId(), headRevision: hexOf(newId()) },
        actorId: alice._id,
        repairOperationId: newId(),
      });
      const read = pointer.readPointerOperationIntent({ intent, command: 'recovery.repoint-page.child' });
      expect(read).toMatchObject({
        mode: 'repoint-one',
        authorization: pointer.RECOVERY_POINTER_AUTHORIZATION,
        recovery: { observedPointer: null, expectedGeneration: 3 },
      });
      // The variant on another mode is not a recovery pointer at all.
      expect(pointer.readPointerOperationIntent({ intent: { ...intent, mode: 'install' }, command: 'x' })).toBeNull();
      // An ordinary intent stays on MANAGE.
      const ordinary = { ...intent, pointer: { ...(intent.pointer as Record<string, unknown>), authorization: undefined, recovery: undefined } };
      expect(pointer.readPointerOperationIntent({ intent: ordinary, command: 'pages.access.policy.put' })).toMatchObject({
        authorization: 'manage',
        recovery: null,
      });
    });
  });
});

describe('the coordinator refuses an install anchored at `/`', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const pointer = require('./pointer-operation') as typeof import('./pointer-operation');
  /* eslint-enable @typescript-eslint/no-require-imports */

  afterEach(async () => {
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
    await clearCollections('pages', 'authorizationoperations');
    await gates().deleteMany({});
    await resetNonRootPolicies();
  });

  it('fails a stored install of a `/` anchor before any snapshot or marker and leaves every pointer as it was', async () => {
    const alice = await makeUser(crowi);
    await enableArmsForTest('page-marker-producers');
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    const root = await rootHead();
    const top = await pageUnder(root, { path: '/', authorizationPath: '/', creator: alice._id });
    const other = await pageUnder(root, { path: '/coordinator-other', creator: alice._id });
    const policyId = newId();
    const policyRevision = hexOf(newId());
    // An install intent for `/` written by a caller other than the page policy command.
    const begun = await operationsModule.beginAuthorizationOperation(crowi, {
      kind: 'page-transition',
      actorKey: hexOf(alice._id),
      command: 'pages.access.policy.put',
      idempotencyKey: `top-${newId().toHexString()}`,
      requestFingerprint: 'b'.repeat(64),
      intent: {
        version: 1,
        mode: 'install',
        transition: {
          kind: 'pointer',
          targetDigest: pointer.pointerTargetDigest({ mode: 'install', anchorPageId: top, anchorPath: '/', targetPolicyId: policyId }),
          region: { kind: 'path-prefix', prefix: '/' },
        },
        pointer: {
          anchorPageId: hexOf(top),
          anchorPath: '/',
          targetPolicyId: hexOf(policyId),
          targetHeadRevision: policyRevision,
          newPolicy: true,
          expected: { anchorPolicyId: null, anchorHeadRevision: null, inheritedPolicyId: hexOf(root._id), inheritedHeadRevision: root.headRevision },
          removalDigest: null,
          actorId: hexOf(alice._id),
          source: 'web',
          historyAction: 'install',
        },
        policy: { policyId: hexOf(policyId), policyRevision, expectedHeadRevision: null },
        bindings: [binding('user', alice._id, 'manage')],
        confirmation: { destructive: false },
        audit: null,
        invalidation: { kind: 'policy', policyId: hexOf(policyId) },
      },
      owner: 'top-test',
    });
    if (begun.kind !== 'created') throw new Error(`not created: ${begun.kind}`);
    const context = {
      ports: { ...operationsModule.createDefaultAuthorizationPorts(), invalidationPublisher: async () => undefined },
      portNotRegistered: () => undefined,
    };

    const executed = await pointer.beginPointerOperation(crowi, begun.operation, begun.token, begun.freshStartPermit, context);
    expect(executed.outcome).toBe('failed');
    expect(await operations().findOne({ _id: begun.operation._id })).toMatchObject({
      state: 'failed',
      result: { failure: { code: 'root-page-follows-default' } },
    });
    expect(await markerCount()).toBe(0);
    expect(await collectionOf('pageaccesssnapshotmanifests').countDocuments({ policyId })).toBe(0);
    expect(await collectionOf('pageaccesspolicies').countDocuments({ _id: policyId })).toBe(0);
    expect(String((await pages().findOne({ _id: top }))?.effectiveAccessPolicyId)).toBe(hexOf(root._id));
    expect(String((await pages().findOne({ _id: other }))?.effectiveAccessPolicyId)).toBe(hexOf(root._id));
    expect((await readPointerOperationGate(crowi)).operationId).toBeNull();
  });
});

describe('R-10: the restore receipt a plan install records before it releases the markers', () => {
  let alice: { _id: Types.ObjectId };
  let root: PolicySnapshotHead;

  beforeEach(async () => {
    // These cases exercise the command after the validation gate; the gate itself is covered with the approval service.
    bypassPlanValidationGateForTests(true);
    alice = await makeUser(crowi);
    await collectionOf('users').updateOne({ _id: alice._id }, { $set: { admin: true } });
    await enableArmsForTest('page-marker-producers');
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    root = await rootHead();
  });

  afterEach(async () => {
    bypassPlanValidationGateForTests(false);
    jest.restoreAllMocks();
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
    await clearCollections('pages', 'authorizationoperations');
    await gates().deleteMany({});
    await collectionOf('pagesearchworks' as never).deleteMany({});
    await resetNonRootPolicies();
  });

  const planContext = () => ({ planId: hexOf(newId()), digest: 'c'.repeat(64), executionId: hexOf(newId()), restoreOfOperationId: null });
  const hex = /^[0-9a-f]{24}$/;
  const byPage = (a: { pageId: string }, b: { pageId: string }) => (a.pageId < b.pageId ? -1 : 1);

  async function installAction(anchor: Types.ObjectId): Promise<PageAccessPolicyAction> {
    const state = await readPageAccessPolicyState(crowi, anchor);
    if (!state || state.kind !== 'inherited') throw new Error('not inherited');
    return {
      kind: 'put',
      bindings: [binding('user', alice._id, 'manage')],
      expectedRevision: null,
      expectedInheritedSource: { policyId: hexOf(state.effective._id), headRevision: state.effective.headRevision as string },
    };
  }

  /** The intent and fingerprint a raw install would be accepted with, taken without creating the operation. */
  async function accept(anchor: Types.ObjectId, action: PageAccessPolicyAction): Promise<BeginAuthorizationOperationInput> {
    let captured: BeginAuthorizationOperationInput | null = null;
    const spy = jest.spyOn(operationsModule, 'beginAuthorizationOperation').mockImplementationOnce(async (_crowi, input) => {
      captured = input;
      return { kind: 'invalid-envelope', code: 'captured' };
    });
    await writePageAccessPolicyCommand(crowi, {
      pageId: anchor,
      actorId: alice._id,
      idempotencyKey: nextKey(),
      dispatcher: dispatcher(),
      source: 'web',
      action,
    });
    spy.mockRestore();
    if (!captured) throw new Error('nothing was accepted');
    return captured;
  }

  const runPlan = (
    anchor: Types.ObjectId,
    action: PageAccessPolicyAction,
    accepted: BeginAuthorizationOperationInput,
    context: ReturnType<typeof planContext>,
    key: string,
  ) =>
    writePageAccessPolicyCommand(crowi, {
      pageId: anchor,
      actorId: alice._id,
      idempotencyKey: key,
      action,
      dispatcher: dispatcher(),
      source: 'web',
      planContext: {
        kind: accepted.kind as 'policy-edit' | 'page-transition',
        intent: { ...accepted.intent, planContext: context },
        fingerprint: accepted.requestFingerprint,
      },
    });

  const rowOf = (key: string) => operations().findOne({ idempotencyKey: key });

  async function setup(path: string, withChild = true) {
    const anchor = await pageUnder(root, { path, creator: alice._id });
    const child = withChild ? await pageUnder(root, { path: `${path}/b` }) : null;
    const action = await installAction(anchor);
    return { anchor, child, action, accepted: await accept(anchor, action) };
  }

  it('lists both pages of /a and /a/b with the previous pointer as lowercase hex, and the receipt passes the envelope checks in progress and result', async () => {
    const { anchor, child, action, accepted } = await setup('/r10a');
    const context = planContext();
    const key = `accessplan_${hexOf(newId())}`;
    expect(await runPlan(anchor, action, accepted, context, key)).toMatchObject({ outcome: 'applied' });
    const row = await rowOf(key);
    const receipt = row?.result.restoreReceipt;
    expect(receipt).toMatchObject({ version: 1, kind: 'install', planId: context.planId, repointedStatus: 'complete', unavailableReason: null });
    expect([...receipt.pages].sort(byPage)).toEqual(
      [
        { pageId: hexOf(anchor), before: hexOf(root._id) },
        { pageId: hexOf(child as Types.ObjectId), before: hexOf(root._id) },
      ].sort(byPage),
    );
    for (const page of receipt.pages) expect(page.pageId).toMatch(hex);
    expect(row?.progress.restoreReceipt).toEqual(receipt);
    expect(validateEnvelopeField(row?.progress)).toBeNull();
    expect(validateEnvelopeField(row?.result)).toBeNull();
  });

  it('builds the receipt from real markers that a strict failure kept, and a resume after the receipt was recorded releases them with that same receipt', async () => {
    const { anchor, action, accepted } = await setup('/r10b');
    const context = planContext();
    const key = `accessplan_${hexOf(newId())}`;
    const real = operationsModule.advanceOperationProgress;
    jest.spyOn(operationsModule, 'advanceOperationProgress').mockImplementation(async (handle, patch) => {
      const recorded = await real(handle, patch);
      if ('restoreReceipt' in patch) throw new Error('stopped after the receipt');
      return recorded;
    });
    await expect(runPlan(anchor, action, accepted, context, key)).rejects.toThrow('stopped after the receipt');
    jest.restoreAllMocks();
    const stopped = await rowOf(key);
    const recorded = stopped?.progress.restoreReceipt;
    expect(recorded.pages).toHaveLength(2);
    expect(await markerCount()).toBe(2);
    expect(validateEnvelopeField(stopped?.progress)).toBeNull();
    for (const page of recorded.pages) expect(page.before).toBe(hexOf(root._id));
    await expireLease(operations(), stopped?._id);
    expect(await runPlan(anchor, action, accepted, context, key)).toMatchObject({ outcome: 'applied' });
    expect((await rowOf(key))?.result.restoreReceipt).toEqual(recorded);
    expect(await markerCount()).toBe(0);
  });

  it('records the receipt of a region over one batch before the first release, and keeps it across a stop partway', async () => {
    const anchor = await pageUnder(root, { path: '/r10big', creator: alice._id });
    for (let i = 0; i < 100; i++) await pageUnder(root, { path: `/r10big/m${i}` });
    const action = await installAction(anchor);
    const accepted = await accept(anchor, action);
    const context = planContext();
    const key = `accessplan_${hexOf(newId())}`;
    const real = transitionModule.clearPageAccessTransitionsBatch;
    let calls = 0;
    jest.spyOn(transitionModule, 'clearPageAccessTransitionsBatch').mockImplementation(async (c, input) => {
      if (++calls === 2) throw new Error('stopped');
      return real(c, input);
    });
    await expect(runPlan(anchor, action, accepted, context, key)).rejects.toThrow('stopped');
    jest.restoreAllMocks();
    const stopped = await rowOf(key);
    expect(stopped?.progress.restoreReceipt.pages).toHaveLength(101);
    expect(await markerCount()).toBe(1);
    await expireLease(operations(), stopped?._id);
    expect(await runPlan(anchor, action, accepted, context, key)).toMatchObject({ outcome: 'applied' });
    expect((await rowOf(key))?.result.restoreReceipt).toEqual(stopped?.progress.restoreReceipt);
    expect(await markerCount()).toBe(0);
  });

  it('recomputes the same receipt from the markers when it stopped before recording it', async () => {
    const { anchor, action, accepted } = await setup('/r10c');
    const context = planContext();
    const key = `accessplan_${hexOf(newId())}`;
    const real = operationsModule.advanceOperationProgress;
    jest.spyOn(operationsModule, 'advanceOperationProgress').mockImplementation(async (handle, patch) => {
      if ('restoreReceipt' in patch) throw new Error('stopped before the receipt');
      return real(handle, patch);
    });
    await expect(runPlan(anchor, action, accepted, context, key)).rejects.toThrow('stopped before the receipt');
    jest.restoreAllMocks();
    const stopped = await rowOf(key);
    expect(stopped?.progress.restoreReceipt).toBeUndefined();
    await expireLease(operations(), stopped?._id);
    expect(await runPlan(anchor, action, accepted, context, key)).toMatchObject({ outcome: 'applied' });
    const receipt = (await rowOf(key))?.result.restoreReceipt;
    expect(receipt).toMatchObject({ kind: 'install', repointedStatus: 'complete' });
    expect(receipt.pages).toHaveLength(2);
  });

  it('records bound-exceeded with no pages when the re-pointed Pages pass the bound', async () => {
    const { anchor, action, accepted } = await setup('/r10d');
    jest.replaceProperty(operationsModule, 'RESTORE_RECEIPT_MAX_PAGES', 1);
    const key = `accessplan_${hexOf(newId())}`;
    expect(await runPlan(anchor, action, accepted, planContext(), key)).toMatchObject({ outcome: 'applied' });
    expect((await rowOf(key))?.result.restoreReceipt).toMatchObject({ repointedStatus: 'unavailable', unavailableReason: 'bound-exceeded', pages: [] });
  });

  it.each([
    'after',
    'before',
  ] as const)('ends an install a maintenance repair completed (receipt %s the repair) with no receipt in the candidate and an unavailable repair-completed receipt in the result', async (when) => {
    const { anchor, action, accepted } = await setup(`/r10e-${when}`);
    const key = `accessplan_${hexOf(newId())}`;
    const real = operationsModule.advanceOperationProgress;
    jest.spyOn(operationsModule, 'advanceOperationProgress').mockImplementation(async (handle, patch) => {
      if (when === 'before' && 'restoreReceipt' in patch) throw new Error('stopped');
      const recorded = await real(handle, patch);
      if (when === 'after' && 'restoreReceipt' in patch) throw new Error('stopped');
      return recorded;
    });
    await expect(runPlan(anchor, action, accepted, planContext(), key)).rejects.toThrow('stopped');
    jest.restoreAllMocks();
    const stopped = await rowOf(key);
    expect(Boolean(stopped?.progress.restoreReceipt)).toBe(when === 'after');
    await expireLease(operations(), stopped?._id);

    const command = { kind: 'resume-operation', operationId: hexOf(stopped?._id) } as const;
    const preview = await previewRecoveryRepair(crowi, command);
    const capability = openRecoveryMaintenance({ maintenance: true, confirmQuiesced: true });
    if (!capability) throw new Error('capability');
    const outcome = await runMaintenanceRecoveryRepair(
      crowi,
      { actorId: alice._id, idempotencyKey: nextKey(), dispatcher: dispatcher() },
      { command, expected: preview.expected, confirmationDigest: preview.confirmationDigest, confirm: true },
      capability,
    );
    expect(outcome).toMatchObject({ kind: 'result', result: { outcome: 'repaired' } });
    const done = await rowOf(key);
    expect(done?.state).toBe('succeeded');
    expect(done?.progress.repairObligationCandidate.result).not.toHaveProperty('restoreReceipt');
    expect(done?.result.restoreReceipt).toMatchObject({ kind: 'install', repointedStatus: 'unavailable', unavailableReason: 'repair-completed', pages: [] });
  });

  it('writes no receipt for a raw install', async () => {
    const anchor = await pageUnder(root, { path: '/r10f', creator: alice._id });
    await pageUnder(root, { path: '/r10f/b' });
    const key = nextKey();
    expect(await install(alice._id, anchor, key)).toMatchObject({ outcome: 'applied' });
    const row = await operations().findOne({ idempotencyKey: key });
    expect(Object.hasOwn(row?.result ?? {}, 'restoreReceipt')).toBe(false);
    expect(Object.hasOwn(row?.progress ?? {}, 'restoreReceipt')).toBe(false);
  });
});

describe('plan install: the validation gate and the restore source (AC-07, AC-08, AC-13)', () => {
  let alice: { _id: Types.ObjectId };
  let pageId: Types.ObjectId;

  beforeEach(async () => {
    jest.spyOn(restoreModule, 'registerPolicyRestoreSourceCheck').mockImplementation(() => undefined);
    alice = await adminUser();
    await enableArmsForTest('page-marker-producers');
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    pageId = newId();
    await pageUnder(await rootHead(), { _id: pageId, path: '/authz-plan-gate' });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    resetRestoreSourceCheckForTests();
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
    await clearCollections('pages', 'authorizationoperations', 'accesschangeplans');
    await gates().deleteMany({});
    await collectionOf('pagesearchworks' as never).deleteMany({});
    await resetNonRootPolicies();
  });

  /** A reviewed install plan whose execution was fixed but whose operation was never created, as a crash after the approval leaves it. */
  async function approvedButNotAccepted() {
    const who = principal(alice._id, { admin: true });
    const plan = await propose(who, replace(pageId, [binding('user', alice._id, 'manage')]));
    const reviewed = await review(who, plan);
    jest.spyOn(anchorOps, 'writePageAccessPolicyCommand').mockResolvedValueOnce({ outcome: 'busy' });
    expect(okOf(await approve(who, plan, approvalBody(plan, reviewed)))).toMatchObject({ state: 'executing' });
    jest.restoreAllMocks();
    return { who, plan };
  }

  const operationOf = async (plan: { _id: Types.ObjectId }) => {
    const row = await operations().findOne({ idempotencyKey: `accessplan_${hexOf(plan._id)}` });
    return row as unknown as { _id: Types.ObjectId; progress: Record<string, unknown> | null; state: string; result: Record<string, any> | null };
  };

  it('keeps the gate, a snapshot and every marker untaken while the validation cannot finish, and installs from the latch once it can', async () => {
    const { who, plan } = await approvedButNotAccepted();
    const manifestsBefore = await collectionOf('pageaccesssnapshotmanifests').countDocuments({});

    const held = acquireImpactEvaluationSlot() as () => void;
    const waiting = okOf(await resumeAccessChangeExecution(crowi, who, await reload(plan), dispatcher()));
    held();
    expect(waiting).toMatchObject({ state: 'executing', execution: { outcome: 'pending', pendingReason: 'evaluation-unavailable' } });
    const waitingOperation = await operationOf(plan);
    expect(waitingOperation.progress).toMatchObject({ planValidation: { code: 'evaluation-unavailable', reason: 'busy' } });
    expect(waitingOperation.progress).not.toHaveProperty('gate');
    expect(waitingOperation.progress).not.toHaveProperty('snapshot');
    expect((await readPointerOperationGate(crowi)).operationId).toBeNull();
    expect(await collectionOf('pageaccesssnapshotmanifests').countDocuments({})).toBe(manifestsBefore);
    expect(await markerCount()).toBe(0);

    await expireLease(operations(), waitingOperation._id);
    const done = okOf(await resumeAccessChangeExecution(crowi, who, await reload(plan), dispatcher()));
    expect(done).toMatchObject({ state: 'completed', execution: { outcome: 'applied' } });
    expect((await operationOf(plan)).progress).toMatchObject({ planValidation: { code: 'passed' } });
    expect((await readPointerOperationGate(crowi)).operationId).toBeNull();
  });

  it('waits as topology-busy while another operation holds the gate, without resuming that holder, then runs once the gate is free', async () => {
    const { who, plan } = await approvedButNotAccepted();
    const resumeHolder = jest.spyOn(pointerOperations, 'resumeExpiredHierarchyHolder');

    const waiting = await withPointerGateHeld(crowi, async () => okOf(await resumeAccessChangeExecution(crowi, who, await reload(plan), dispatcher())));
    expect(waiting).toMatchObject({ state: 'executing', execution: { outcome: 'pending', pendingReason: 'evaluation-unavailable' } });
    const operation = await operationOf(plan);
    expect(operation.progress).toMatchObject({ planValidation: { code: 'evaluation-unavailable', reason: 'topology-busy' } });
    expect(operation.progress).not.toHaveProperty('gate');
    expect(resumeHolder).not.toHaveBeenCalled();

    await expireLease(operations(), operation._id);
    expect(okOf(await resumeAccessChangeExecution(crowi, who, await reload(plan), dispatcher()))).toMatchObject({ state: 'completed' });
  });

  it('does not validate again when a resume finds the latch passed, and continues from the first step', async () => {
    const { who, plan } = await approvedButNotAccepted();
    jest.spyOn(gateModule, 'acquirePointerOperationGate').mockResolvedValueOnce({ kind: 'busy' } as never);
    const stopped = okOf(await resumeAccessChangeExecution(crowi, who, await reload(plan), dispatcher()));
    expect(stopped).toMatchObject({ state: 'executing', execution: { outcome: 'pending', pendingReason: 'in-progress' } });
    const operation = await operationOf(plan);
    expect(operation.progress).toMatchObject({ planValidation: { code: 'passed' } });

    const evaluate = jest.spyOn(impactModule, 'evaluateAccessChangeImpactInSlot');
    await expireLease(operations(), operation._id);
    expect(okOf(await resumeAccessChangeExecution(crowi, who, await reload(plan), dispatcher()))).toMatchObject({ state: 'completed' });
    expect(evaluate).not.toHaveBeenCalled();
  });

  it('ends a restore install with its gate handed back and no marker when the source conflicts or cannot be read under the gate', async () => {
    for (const verdict of ['conflict', 'incomplete'] as const) {
      const calls: Array<{ restoreOf: string; budget: object }> = [];
      let call = 0;
      resetRestoreSourceCheckForTests();
      registerRestoreSourceCheck(async (_crowi, restoreOf, budget) => {
        calls.push({ restoreOf, budget });
        call += 1;
        return call === 3 ? { kind: verdict } : { kind: 'ok' };
      });
      const who = principal(alice._id, { admin: true });
      const plan = await propose(who, replace(pageId, [binding('user', alice._id, 'manage')]));
      const restoreOf = hexOf(newId());
      await plans().updateOne({ _id: plan._id }, { $set: { restoreOfOperationId: restoreOf } });
      const reviewed = await review(who, plan);
      const failed = okOf(await approve(who, plan, approvalBody(plan, reviewed)));

      expect(failed).toMatchObject({
        state: 'failed',
        execution: { outcome: 'failed', failureCode: verdict === 'conflict' ? 'plan-stale' : 'evaluation-unavailable' },
      });
      // Review, validation and the gate each checked once, with the same limits and a budget object of their own.
      expect(calls.map((c) => c.restoreOf)).toEqual([restoreOf, restoreOf, restoreOf]);
      for (const { budget } of calls) expect(budget).toMatchObject({ batchSize: 100, remainingRows: 4256, remainingBytes: 2 * 1024 * 1024 });
      expect(new Set(calls.map((c) => c.budget)).size).toBe(3);
      expect(await markerCount()).toBe(0);
      expect((await readPointerOperationGate(crowi)).operationId).toBeNull();
      expect((await operationOf(plan)).progress).not.toHaveProperty('restoreGateCheck');

      // The gate is free: a raw install on another page takes it.
      const other = newId();
      await pageUnder(await rootHead(), { _id: other, path: `/authz-plan-gate-other-${verdict}` });
      expect(await install(alice._id, other)).toMatchObject({ outcome: 'applied' });
      await clearCollections('accesschangeplans', 'authorizationoperations');
      await resetNonRootPolicies();
    }
  });

  it('records the passed source check before the first marker and never checks again on a resume, nor for an install that restores nothing', async () => {
    let verdict: 'ok' | 'conflict' = 'ok';
    const check = jest.fn(async () => ({ kind: verdict }));
    registerRestoreSourceCheck(check as never);
    const who = principal(alice._id, { admin: true });
    const plan = await propose(who, replace(pageId, [binding('user', alice._id, 'manage')]));
    await plans().updateOne({ _id: plan._id }, { $set: { restoreOfOperationId: hexOf(newId()) } });
    const reviewed = await review(who, plan);

    // The process stops right after the gate step recorded its pass, before the first marker.
    const real = operationsModule.advanceOperationProgress;
    jest.spyOn(operationsModule, 'advanceOperationProgress').mockImplementation(async (handle, patch) => {
      const recorded = await real(handle, patch);
      if ('restoreGateCheck' in patch) throw new Error('stopped after the gate check');
      return recorded;
    });
    await expect(approve(who, plan, approvalBody(plan, reviewed))).rejects.toThrow('stopped after the gate check');
    jest.restoreAllMocks();
    jest.spyOn(restoreModule, 'registerPolicyRestoreSourceCheck').mockImplementation(() => undefined);
    expect(check).toHaveBeenCalledTimes(3);
    const operation = await operationOf(plan);
    expect(operation.progress).toMatchObject({ restoreGateCheck: 'passed', planValidation: { code: 'passed' } });
    expect(await markerCount()).toBe(0);

    verdict = 'conflict';
    await expireLease(operations(), operation._id);
    expect(okOf(await resumeAccessChangeExecution(crowi, who, await reload(plan), dispatcher()))).toMatchObject({ state: 'completed' });
    expect(check).toHaveBeenCalledTimes(3);

    // An ordinary plan and a raw install never reach the check.
    check.mockClear();
    const other = newId();
    await pageUnder(await rootHead(), { _id: other, path: '/authz-plan-gate-raw' });
    expect(await install(alice._id, other)).toMatchObject({ outcome: 'applied' });
    expect(check).not.toHaveBeenCalled();
  });
});

describe('pointer operations accepted before the link-claim rule was recorded (AC-07)', () => {
  let alice: { _id: Types.ObjectId };

  beforeEach(async () => {
    alice = await makeUser(crowi);
    await enableArmsForTest('page-marker-producers');
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
    await clearCollections('pages', 'authorizationoperations', 'userauthorizationstates', 'pagelinkshares');
    await gates().deleteMany({});
    await resetNonRootPolicies();
  });

  const sharing = () => [binding('user', alice._id, 'manage'), binding('linkClaimant', '*', 'read')];
  const anchorAt = async (path: string) => {
    const pageId = newId();
    const head = await publishPolicy(crowi, sharing(), { kind: 'page', anchorPageId: pageId });
    await pageUnder(head, { _id: pageId, path });
    return { pageId, head };
  };

  /** An install or a removal onto a sharing source, confirmed and stopped at the strict barrier with markers standing. */
  async function stopped(mode: 'install' | 'remove', recorded: boolean) {
    const tag = hexOf(newId()).slice(-8);
    const parent = await anchorAt(`/old-${tag}/`);
    const top = mode === 'remove' ? await anchorAt(`/old-${tag}/top/`) : null;
    const pageId = top ? top.pageId : await pageUnder(parent.head, { path: `/old-${tag}/top/` });
    const doc = await pageUnder(top ? top.head : parent.head, { path: `/old-${tag}/top/doc` });
    const holder = await makeUser(crowi);
    await claimPageFor(crowi, holder._id, doc);
    const inherited = { policyId: hexOf(parent.head._id), headRevision: parent.head.headRevision as string };
    const action: PageAccessPolicyAction = top
      ? { kind: 'delete', expectedRevision: top.head.headRevision as string, expectedInheritedSource: inherited }
      : { kind: 'put', bindings: sharing(), expectedRevision: null, expectedInheritedSource: inherited };
    const run = (extra: PageAccessPolicyAction, key: string) =>
      writePageAccessPolicyCommand(crowi, { pageId, actorId: alice._id, idempotencyKey: key, dispatcher: dispatcher(), source: 'web', action: extra });
    const warned = await run(action, nextKey());
    if (warned.outcome !== 'link-claim-confirmation-required') throw new Error(`no warning: ${warned.outcome}`);
    const confirmed: PageAccessPolicyAction = {
      ...action,
      confirmDestructive: true,
      confirmationReason: 'link-claims-retired',
      confirmationDigest: warned.details.digest,
    };
    const strict = jest.spyOn(searchIndexModule, 'indexPageInSearchByIdStrict').mockResolvedValue({ ok: false, reason: 'SEARCH_INDEX_WRITE_FAILED' });
    const key = nextKey();
    expect(await run(confirmed, key)).toMatchObject({ outcome: 'pending' });
    strict.mockRestore();
    const row = await operations().findOne({ idempotencyKey: key });
    if (!row?.lease) throw new Error('setup: pending operation');
    if (!recorded) await operations().updateOne({ _id: row._id }, { $unset: { 'intent.pointer.linkClaimRetirement': '' } });
    const held = async () => (await readUserAuthorizationState(crowi, holder._id)).claims.some((claim) => claim.pageId.equals(doc));
    const markers = () => pages().countDocuments({ 'accessPolicyTransition.operationId': row._id });
    return { row, key, held, markers, resend: () => run(confirmed, key) };
  }

  it.each(['install', 'remove'] as const)('releases a %s without the recorded rule keeping the claims, and retires them with it', async (mode) => {
    for (const recorded of [false, true]) {
      const op = await stopped(mode, recorded);
      await expireLease(operations(), op.row._id as Types.ObjectId);
      expect(await op.resend()).toMatchObject({ outcome: 'applied' });
      expect({ recorded, markers: await op.markers(), held: await op.held() }).toEqual({ recorded, markers: 0, held: !recorded });
    }
  });

  it.each(['install', 'remove'] as const)('finalizing the markers of a finished %s follows the same rule', async (mode) => {
    for (const recorded of [false, true]) {
      const op = await stopped(mode, recorded);
      const lease = op.row.lease as { token: string };
      expect(await authorizationOperation.terminalize(crowi, { id: op.row._id as Types.ObjectId, token: lease.token, result: { kind: 'applied' } })).toBe(
        'terminalized',
      );
      const operation = await authorizationOperation.readAuthorizationOperationPrimary(crowi, op.row._id as Types.ObjectId);
      const begun = await operationsModule.beginAuthorizationOperation(crowi, {
        kind: 'recovery-repair',
        actorKey: hexOf(alice._id),
        command: 'recovery.repair-marker',
        idempotencyKey: `old-fin-${hexOf(newId())}`,
        requestFingerprint: 'b'.repeat(64),
        intent: { repair: {}, audit: null, invalidation: { kind: 'page', pageId: hexOf(newId()) } },
        owner: 'old-fin-test',
      });
      if (begun.kind !== 'created') throw new Error('setup: repair');
      const repair = operationsModule.createOperationHandle(crowi, begun.operation, begun.token);
      jest.spyOn(searchIndexModule, 'indexPageInSearchByIdStrict').mockResolvedValue({ ok: true });
      await pointerOperations.finalizePointerOperationRepair(crowi, {
        operation: operation as NonNullable<typeof operation>,
        repair,
        capability: authorizationOperation.mintRecoveryMaintenanceCapability(),
      });
      jest.restoreAllMocks();
      expect({ recorded, markers: await op.markers(), held: await op.held() }).toEqual({ recorded, markers: 0, held: !recorded });
    }
  });
});

describe('a path move that meets a busy Page (J-7) — AC-14', () => {
  afterEach(async () => {
    jest.restoreAllMocks();
    await armOff();
    await clearCollections('pages', 'authorizationoperations', 'pagehistoryoperations');
    await gates().deleteMany({});
  });

  it('keeps the markers it placed and stays pending', async () => {
    const actor = await makeUser(crowi);
    const tag = `/pm-${randomTag()}`;
    const top = await readyPage(tag, actor);
    const child = await readyPage(`${tag}/child`, actor);
    await armOn('legacy');
    const real = transitionModule.setPageAccessTransitionsBatch;
    jest.spyOn(transitionModule, 'setPageAccessTransitionsBatch').mockImplementation(async (c, input) => {
      await pages().updateOne(
        { _id: child._id },
        { $set: { accessPolicyTransition: { operationId: newId(), kind: 'pointer', fence: 'held', sourceDigestInputs: {} } } },
      );
      return real(c, input);
    });

    const outcome = await runHierarchyCommand({
      command: 'subtree-rename',
      actor,
      pageId: top._id,
      newPath: `${tag}-to`,
      includeDescendants: true,
    });

    expect(outcome.kind).toBe('pending');
    const operation = await operations().findOne({ state: 'pending' });
    expect((await pages().findOne({ _id: top._id }))?.accessPolicyTransition?.operationId).toEqual(operation?._id);
    expect((await pages().findOne({ _id: child._id }))?.path).toBe(`${tag}/child`);
  });
});
