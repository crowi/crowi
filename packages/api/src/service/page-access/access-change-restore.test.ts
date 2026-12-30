import type { AccessChangeCommand, AccessChangePlan } from '@crowi/api-contract';
import { Types } from 'mongoose';
import { readAccessChangePlan } from 'src/models/access-change-plan';
import { readAuthorizationOperationPrimary } from 'src/models/authorization-operation';
import { readPointerOperationGate } from 'src/models/pointer-operation-gate';
import { expireLease } from 'src/test/authorization-operation-fixtures';
import { readCurrentPolicy, readPolicyByScope, type PolicySnapshotHead } from 'src/models/page-access-policy';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import * as pageAuthorizationRead from 'src/service/page-authorization-read';
import {
  adminUser,
  approvalBody,
  approve,
  dispatcherOf,
  nextPlanKey,
  operations,
  okOf,
  principal,
  propose,
  refusalOf,
  reload,
  review,
} from 'src/test/access-change-plan-helpers';
import {
  binding,
  captureNativeCalls,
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
import { newCaptureBudget } from './access-change-capture';
import { newRestoreCheckBudget, resetRestoreSourceCheckForTests } from './access-change-execution';
import { acquireImpactEvaluationSlot } from './access-change-impact';
import { type AccessChangePrincipal, AccessChangeRefusal } from './access-change-plans';
import { createPolicyRestorePlan, previewPolicyRestore, resolvePolicyRestoreReplay } from './access-change-restore-plans';
import * as anchorResolver from './anchor-resolver';
import {
  compareRestoreReceipt,
  deriveRestoreCommand,
  readRestoreSource,
  registerPolicyRestoreSourceCheck,
  restoreSourceCheck,
  restoreUnavailableReason,
  type RestoreSource,
} from './access-change-restore';
import type { RestoreReceipt } from './authorization-operations';
import { registerRestoreSourceCheck } from './access-change-execution';
import { resumeAccessChangeExecution } from './access-change-approval';
import * as transitionModule from './page-transition';
import * as logSink from 'src/util/logger-sink';
import * as restoreModule from './access-change-restore';

/**
 * Restoring a page-policy change a plan completed, against the real plan execution: each case starts from the rows a real
 * plan run left, so the operation carries the receipt the execution wrote, then changes the world and asks to restore.
 * The run for each kind of change happens once per file; every case gets its own copy of the rows.
 */

let seq = 0;

describe('restore of a plan-completed page-policy change (service)', () => {
  const switchOn = async () => {
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    await enableArmsForTest('page-marker-producers');
    resetRestoreSourceCheckForTests();
    registerPolicyRestoreSourceCheck();
  };

  const CLEARED = ['accesschangeplans', 'authorizationoperations', 'userauthorizationstates', 'rolememberships', 'pages', 'pagesearchworks' as never] as const;

  const clearRows = async () => {
    await clearCollections(...CLEARED);
    await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
    await resetNonRootPolicies();
  };

  const switchOff = async () => {
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
    await clearRows();
  };

  type Prepared<T> = () => Promise<T & { source: RestoreSource }>;

  /** Run `make` on a clean database and keep the rows it left; the result puts a copy of them back and reads the source again. */
  async function prepare<T extends { operationId: string }>(make: () => Promise<T>): Promise<Prepared<T>> {
    const made = await make();
    const rootId = (await rootHead())._id;
    const rows = new Map<Parameters<typeof collectionOf>[0], Record<string, unknown>[]>();
    for (const name of CLEARED) rows.set(name, await collectionOf(name).find({}).toArray());
    rows.set(
      'pageaccesspolicies',
      await collectionOf('pageaccesspolicies')
        .find({ _id: { $ne: rootId } })
        .toArray(),
    );
    for (const name of ['pageaccesssnapshotmanifests', 'pageaccessgrants'] as const) {
      rows.set(
        name,
        await collectionOf(name)
          .find({ policyId: { $ne: rootId } })
          .toArray(),
      );
    }
    await clearRows();
    return async () => {
      await Promise.all([...rows].filter(([, docs]) => docs.length > 0).map(([name, docs]) => collectionOf(name).insertMany(docs)));
      return { ...made, source: await sourceOf(made.operationId) };
    };
  }

  let installed: Prepared<Awaited<ReturnType<typeof runInstall>>>;
  let replaced: Prepared<Awaited<ReturnType<typeof runReplace>>>;
  let inherited: Prepared<Awaited<ReturnType<typeof runInherit>>>;

  beforeAll(async () => {
    await switchOn();
    installed = await prepare(runInstall);
    replaced = await prepare(runReplace);
    inherited = await prepare(runInherit);
    await switchOff();
  });

  beforeEach(switchOn);

  afterEach(async () => {
    jest.restoreAllMocks();
    await switchOff();
  });

  const rootHead = async () => (await readPolicyByScope(crowi, { kind: 'root' })) as PolicySnapshotHead;

  const operationIdOf = async (plan: Awaited<ReturnType<typeof propose>>): Promise<string> =>
    hexOf((await reload(plan)).execution?.operationId as Types.ObjectId);

  /** Propose, review and approve `command`; the id of the operation that ran it. */
  async function run(who: AccessChangePrincipal, command: AccessChangeCommand): Promise<string> {
    const plan = await propose(who, command);
    const reviewed = await review(who, plan);
    const done = okOf(await approve(who, plan, approvalBody(plan, reviewed)));
    expect(done).toMatchObject({ state: 'completed' });
    return operationIdOf(plan);
  }

  const sourceOf = async (operationId: string): Promise<RestoreSource> => {
    const source = await readRestoreSource(crowi, operationId);
    if (!source) throw new Error('not a restore source');
    return source;
  };

  /** An install on /x/a (inherited) with children /x/a/b and /x/a/c. */
  async function runInstall() {
    const admin = await adminUser();
    const who = principal(admin._id, { admin: true });
    const base = `/authz-restore-${seq++}`;
    const root = await rootHead();
    const anchor = await pageUnder(root, { path: `${base}/a`, creator: admin._id });
    const b = await pageUnder(root, { path: `${base}/a/b` });
    const c = await pageUnder(root, { path: `${base}/a/c` });
    const operationId = await run(who, { kind: 'page-policy.replace', pageId: hexOf(anchor), bindings: [binding('user', admin._id, 'manage')] as never });
    return { admin, who, base, root, anchor, b, c, operationId };
  }

  /** A page-policy replace on an anchored page. */
  async function runReplace() {
    const alice = await makeUser(crowi);
    const bob = await makeUser(crowi);
    const anchor = newId();
    const head = await publishPolicy(crowi, [binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')], { kind: 'page', anchorPageId: anchor });
    await pageUnder(head, { _id: anchor, path: `/authz-restore-${seq++}` });
    const who = principal(alice._id);
    const operationId = await run(who, { kind: 'page-policy.replace', pageId: hexOf(anchor), bindings: [binding('user', alice._id, 'manage')] as never });
    return { alice, bob, who, anchor, head, operationId };
  }

  /** An inherit of an anchored child under an anchored parent. */
  async function runInherit() {
    const alice = await makeUser(crowi);
    const carol = await makeUser(crowi);
    const base = `/authz-restore-${seq++}`;
    const parentId = newId();
    const parentHead = await publishPolicy(crowi, [binding('user', alice._id, 'manage')], { kind: 'page', anchorPageId: parentId });
    await pageUnder(parentHead, { _id: parentId, path: base });
    const childId = newId();
    const childHead = await publishPolicy(crowi, [binding('user', alice._id, 'manage'), binding('user', carol._id, 'read')], {
      kind: 'page',
      anchorPageId: childId,
    });
    await pageUnder(childHead, { _id: childId, path: `${base}/child` });
    const who = principal(alice._id);
    const operationId = await run(who, { kind: 'page-policy.inherit', pageId: hexOf(childId) });
    return { alice, carol, who, base, parentId, parentHead, childId, childHead, operationId };
  }

  const restorePlans = () => collectionOf('accesschangeplans').countDocuments({ restoreOfOperationId: { $ne: null } });
  const budget = () => newRestoreCheckBudget();
  const conflictOf = (result: Awaited<ReturnType<typeof compareRestoreReceipt>>) => {
    if (result.kind !== 'conflict') throw new Error(`expected a conflict, got ${JSON.stringify(result)}`);
    return result.blockers;
  };
  const pageById = (id: Types.ObjectId) => collectionOf('pages').findOne({ _id: id });
  const setPage = (id: Types.ObjectId, set: Record<string, unknown>) => collectionOf('pages').updateOne({ _id: id }, { $set: set });

  describe('the operation as a source (AC-02)', () => {
    it('reads the receipt of a replace, an install and an inherit operation', async () => {
      const r = await replaced();
      expect(r.source.receipt).toMatchObject({ kind: 'replace', anchorPageId: hexOf(r.anchor) });
      const i = await installed();
      expect(i.source.receipt).toMatchObject({ kind: 'install', headRevisionBefore: null, anchorPageId: hexOf(i.anchor) });
      expect(i.source.receipt.pages.map((p) => p.pageId).sort()).toEqual([hexOf(i.anchor), hexOf(i.b), hexOf(i.c)].sort());
      const h = await inherited();
      expect(h.source.receipt).toMatchObject({ kind: 'inherit', policyId: hexOf(h.childHead._id), headRevisionBefore: h.childHead.headRevision });
    });

    it('is null for an unknown id, an operation without a plan, an unfinished one and a failed one', async () => {
      const { operationId } = await replaced();
      expect(await readRestoreSource(crowi, hexOf(newId()))).toBeNull();
      expect(await readRestoreSource(crowi, 'not-an-id')).toBeNull();
      const id = new Types.ObjectId(operationId);
      await collectionOf('authorizationoperations').updateOne({ _id: id }, { $set: { state: 'pending' } });
      expect(await readRestoreSource(crowi, operationId)).toBeNull();
      await collectionOf('authorizationoperations').updateOne({ _id: id }, { $set: { state: 'failed' } });
      expect(await readRestoreSource(crowi, operationId)).toBeNull();
      await collectionOf('authorizationoperations').updateOne({ _id: id }, { $set: { state: 'succeeded' }, $unset: { 'intent.planContext': 1 } });
      expect(await readRestoreSource(crowi, operationId)).toBeNull();
    });

    it('is null when the stored receipt cannot be read', async () => {
      const { operationId } = await replaced();
      await collectionOf('authorizationoperations').updateOne({ _id: new Types.ObjectId(operationId) }, { $set: { 'result.restoreReceipt.version': 2 } });
      expect(await readRestoreSource(crowi, operationId)).toBeNull();
    });

    it('names why a receipt can never be restored', () => {
      const id = hexOf(newId());
      const rev = hexOf(newId());
      const base: RestoreReceipt = {
        version: 1,
        kind: 'replace',
        planId: id,
        anchorPageId: id,
        policyId: id,
        headRevisionBefore: rev,
        headRevisionAfter: rev,
        inheritedSource: null,
        repointedStatus: 'complete',
        unavailableReason: null,
        pages: [],
      };
      const source = { policyId: hexOf(newId()), headRevision: rev };
      expect(restoreUnavailableReason(base)).toBeNull();
      expect(restoreUnavailableReason({ ...base, repointedStatus: 'unavailable', unavailableReason: 'bound-exceeded' })).toBe('receipt-unavailable');
      expect(restoreUnavailableReason({ ...base, headRevisionBefore: null })).toBe('receipt-unusable');
      const install: RestoreReceipt = {
        ...base,
        kind: 'install',
        headRevisionBefore: null,
        inheritedSource: source,
        pages: [{ pageId: id, before: source.policyId }],
      };
      expect(restoreUnavailableReason(install)).toBeNull();
      expect(restoreUnavailableReason({ ...install, headRevisionBefore: rev })).toBe('retained-policy-reused');
      expect(restoreUnavailableReason({ ...install, pages: [{ pageId: id, before: hexOf(newId()) }] })).toBe('receipt-unusable');
      const inherit: RestoreReceipt = { ...base, kind: 'inherit', headRevisionAfter: null, inheritedSource: source, pages: [{ pageId: id, before: id }] };
      expect(restoreUnavailableReason(inherit)).toBeNull();
      expect(restoreUnavailableReason({ ...inherit, pages: [{ pageId: id, before: source.policyId }] })).toBe('receipt-unusable');
    });
  });

  describe('the anchor, the head and the source (AC-02)', () => {
    it('is ok straight after the change, for all three kinds', async () => {
      for (const make of [replaced, installed, inherited]) {
        const { source } = await make();
        expect(await compareRestoreReceipt(crowi, source.receipt, budget())).toEqual({ kind: 'ok' });
      }
    });

    it('anchor-changed when the anchor is trashed, or no longer an anchor', async () => {
      const i = await installed();
      await setPage(i.anchor, { status: 'deleted' });
      expect(conflictOf(await compareRestoreReceipt(crowi, i.source.receipt, budget()))).toEqual([{ reason: 'anchor-changed' }]);
      await setPage(i.anchor, { status: 'published', effectiveAccessPolicyId: i.root._id });
      expect(conflictOf(await compareRestoreReceipt(crowi, i.source.receipt, budget()))).toEqual([{ reason: 'anchor-changed' }]);
      const h = await inherited();
      // The child is an anchor again: a restore of an inherit would clobber it.
      await setPage(h.childId, { effectiveAccessPolicyId: h.childHead._id });
      expect(conflictOf(await compareRestoreReceipt(crowi, h.source.receipt, budget()))).toEqual([{ reason: 'anchor-changed' }]);
    });

    it('head-changed when the policy head moved; an applied-then-superseded replace is that case', async () => {
      const r = await replaced();
      await collectionOf('pageaccesspolicies').updateOne({ scopeKey: `page:${hexOf(r.anchor)}` }, { $set: { headRevision: hexOf(newId()) } });
      expect(conflictOf(await compareRestoreReceipt(crowi, r.source.receipt, budget()))).toEqual([{ reason: 'head-changed' }]);
      const i = await installed();
      await collectionOf('pageaccesspolicies').updateOne({ scopeKey: `page:${hexOf(i.anchor)}` }, { $set: { headRevision: hexOf(newId()) } });
      expect(conflictOf(await compareRestoreReceipt(crowi, i.source.receipt, budget()))).toEqual([{ reason: 'head-changed' }]);
      const h = await inherited();
      await collectionOf('pageaccesspolicies').updateOne({ _id: h.childHead._id }, { $set: { headRevision: hexOf(newId()) } });
      expect(conflictOf(await compareRestoreReceipt(crowi, h.source.receipt, budget()))).toEqual([{ reason: 'head-changed' }]);
    });

    it('source-changed when another anchor now sits above the restored page', async () => {
      const i = await installed();
      const otherHead = await publishPolicy(crowi, [binding('user', i.admin._id, 'manage')], { kind: 'page', anchorPageId: newId() });
      await pageUnder(otherHead, { _id: otherHead.anchorPageId as Types.ObjectId, path: i.base });
      expect(conflictOf(await compareRestoreReceipt(crowi, i.source.receipt, budget()))).toEqual([{ reason: 'source-changed' }]);
    });

    it('stays possible after the parent policy only had its bindings edited (the source is compared by id)', async () => {
      const h = await inherited();
      await run(h.who, {
        kind: 'page-policy.replace',
        pageId: hexOf(h.parentId),
        bindings: [binding('user', h.alice._id, 'manage'), binding('user', h.carol._id, 'read')] as never,
      });
      expect(await compareRestoreReceipt(crowi, h.source.receipt, budget())).toEqual({ kind: 'ok' });
    });
  });

  describe('the pages the change re-pointed (AC-03)', () => {
    it('pages-repointed when a page got another policy since', async () => {
      const i = await installed();
      const q = await publishPolicy(crowi, [binding('user', i.admin._id, 'manage')], { kind: 'page', anchorPageId: i.b });
      await setPage(i.b, { effectiveAccessPolicyId: q._id });
      expect(conflictOf(await compareRestoreReceipt(crowi, i.source.receipt, budget(), { actorId: i.admin._id }))).toEqual([
        { reason: 'pages-repointed', count: 1 },
      ]);
    });

    it('pages-trashed and pages-moved; a rename inside the region is not a conflict', async () => {
      const i = await installed();
      await setPage(i.b, { status: 'deleted' });
      expect(conflictOf(await compareRestoreReceipt(crowi, i.source.receipt, budget(), { actorId: i.admin._id }))).toEqual([
        { reason: 'pages-trashed', count: 1 },
      ]);
      await setPage(i.b, { status: 'published', path: `${i.base}/a/renamed` });
      expect(await compareRestoreReceipt(crowi, i.source.receipt, budget(), { actorId: i.admin._id })).toEqual({ kind: 'ok' });
      await setPage(i.c, { path: `${i.base}/elsewhere/c` });
      expect(conflictOf(await compareRestoreReceipt(crowi, i.source.receipt, budget(), { actorId: i.admin._id }))).toEqual([
        { reason: 'pages-moved', count: 1 },
      ]);
    });

    it('a trash that was there before the change, a hard-deleted page and a stub are not conflicts', async () => {
      const admin = await adminUser();
      const who = principal(admin._id, { admin: true });
      const base = `/authz-restore-${seq++}`;
      const root = await rootHead();
      const anchor = await pageUnder(root, { path: `${base}/a`, creator: admin._id });
      const old = await pageUnder(root, { path: `${base}/a/old`, status: 'deleted' });
      const gone = await pageUnder(root, { path: `${base}/a/gone` });
      const operationId = await run(who, { kind: 'page-policy.replace', pageId: hexOf(anchor), bindings: [binding('user', admin._id, 'manage')] as never });
      const { receipt } = await sourceOf(operationId);
      expect(receipt.pages.map((p) => p.pageId)).not.toContain(hexOf(old));
      await collectionOf('pages').deleteOne({ _id: gone });
      expect(await compareRestoreReceipt(crowi, receipt, budget(), { actorId: admin._id })).toEqual({ kind: 'ok' });
    });

    it('pages added to the region after the change follow the anchor and are not conflicts', async () => {
      const i = await installed();
      await pageUnder(await readCurrentPolicy(crowi, i.source.receipt.policyId as never), { path: `${i.base}/a/late` });
      expect(await compareRestoreReceipt(crowi, i.source.receipt, budget(), { actorId: i.admin._id })).toEqual({ kind: 'ok' });
    });

    it('hides a conflicting page the viewer cannot read behind pages-hidden, without a count', async () => {
      const i = await installed();
      const stranger = await makeUser(crowi);
      const q = await publishPolicy(crowi, [binding('user', i.admin._id, 'manage')], { kind: 'page', anchorPageId: i.b });
      await setPage(i.b, { effectiveAccessPolicyId: q._id });
      const own = await publishPolicy(crowi, [binding('user', stranger._id, 'read')], { kind: 'page', anchorPageId: i.c });
      await setPage(i.c, { effectiveAccessPolicyId: own._id });
      const blockers = conflictOf(await compareRestoreReceipt(crowi, i.source.receipt, budget(), { actorId: stranger._id }));
      expect(blockers).toEqual([{ reason: 'pages-repointed', count: 1 }, { reason: 'pages-hidden' }]);
      expect(JSON.stringify(blockers)).not.toContain(hexOf(i.b));
    });

    it('does not ask the authorization reader when there is no viewer, and reports reasons only', async () => {
      const i = await installed();
      await setPage(i.b, { status: 'deleted' });
      const spy = jest.spyOn(pageAuthorizationRead, 'authorizePagesRead');
      expect(conflictOf(await compareRestoreReceipt(crowi, i.source.receipt, budget()))).toEqual([{ reason: 'pages-trashed' }]);
      expect(spy).not.toHaveBeenCalled();
    });

    it('cannot judge a page whose row is unreadable', async () => {
      const i = await installed();
      await setPage(i.b, { status: 'not-a-status' });
      expect(await compareRestoreReceipt(crowi, i.source.receipt, budget())).toEqual({ kind: 'incomplete', limit: 'unstable' });
    });
  });

  describe('the reverse command (AC-05)', () => {
    it('replace restores the bindings of the replaced snapshot', async () => {
      const r = await replaced();
      const derived = await deriveRestoreCommand(crowi, r.source, budget());
      expect(derived).toMatchObject({ kind: 'command', command: { kind: 'page-policy.replace', pageId: hexOf(r.anchor) } });
      const command = (derived as { command: Extract<AccessChangeCommand, { kind: 'page-policy.replace' }> }).command;
      expect(command.bindings.map((b) => `${b.principalType}:${b.principalId}:${b.level}`).sort()).toEqual(
        [`user:${hexOf(r.alice._id)}:manage`, `user:${hexOf(r.bob._id)}:read`].sort(),
      );
    });

    it('install is undone by inherit, and inherit by a replace with the retained bindings', async () => {
      const i = await installed();
      expect(await deriveRestoreCommand(crowi, i.source, budget())).toEqual({
        kind: 'command',
        command: { kind: 'page-policy.inherit', pageId: hexOf(i.anchor) },
      });
      const h = await inherited();
      const derived = await deriveRestoreCommand(crowi, h.source, budget());
      expect(derived).toMatchObject({ kind: 'command', command: { kind: 'page-policy.replace', pageId: hexOf(h.childId) } });
    });

    it('reports a snapshot that is gone, and a budget that cannot hold the bindings', async () => {
      const r = await replaced();
      const past = newCaptureBudget({ deadline: Date.now() - 1, maxTimeMS: 1000, remainingBytes: 1 << 20, remainingRows: 100 });
      expect(await deriveRestoreCommand(crowi, r.source, past)).toEqual({ kind: 'incomplete', limit: 'deadline' });
      const tiny = newCaptureBudget({ deadline: Date.now() + 5000, maxTimeMS: 1000, remainingBytes: 1, remainingRows: 100 });
      expect(await deriveRestoreCommand(crowi, r.source, tiny)).toEqual({ kind: 'incomplete', limit: 'evidenceBytes' });
      const few = newCaptureBudget({ deadline: Date.now() + 5000, maxTimeMS: 1000, remainingBytes: 1 << 20, remainingRows: 1 });
      expect(await deriveRestoreCommand(crowi, r.source, few)).toEqual({ kind: 'incomplete', limit: 'pages' });
      await collectionOf('pageaccesssnapshotmanifests').deleteMany({
        policyId: new Types.ObjectId(r.source.receipt.policyId),
        policyRevision: r.source.receipt.headRevisionBefore,
      });
      expect(await deriveRestoreCommand(crowi, r.source, budget())).toEqual({ kind: 'snapshot-missing' });
    });
  });

  describe('previewing and storing a restore plan (AC-02, AC-05, AC-07, AC-08)', () => {
    it('previews without storing and stores a plan owned by the caller with its own key', async () => {
      const r = await replaced();
      const preview = okOf(await previewPolicyRestore(crowi, r.who, r.source));
      expect(preview.diff).toBeDefined();
      expect(await restorePlans()).toBe(0);
      const key = nextPlanKey();
      const plan = okOf(await createPolicyRestorePlan(crowi, r.who, r.source, key)) as AccessChangePlan;
      expect(plan).toMatchObject({ restoreOfOperationId: r.operationId, creationKey: key, proposerId: hexOf(r.alice._id), replay: false });
      expect(await restorePlans()).toBe(1);
    });

    it('refuses with the blockers of a conflict, or of an unavailable receipt', async () => {
      const i = await installed();
      await setPage(i.b, { status: 'deleted' });
      const conflict = refusalOf(await createPolicyRestorePlan(crowi, i.who, i.source, nextPlanKey()));
      expect(conflict).toMatchObject({ code: 'RESTORE_CONFLICT', status: 409, details: { blockers: [{ reason: 'pages-trashed', count: 1 }] } });
      const unavailable = refusalOf(
        await previewPolicyRestore(crowi, i.who, {
          ...i.source,
          receipt: { ...i.source.receipt, repointedStatus: 'unavailable', unavailableReason: 'bound-exceeded' },
        }),
      );
      expect(unavailable).toMatchObject({ code: 'RESTORE_UNAVAILABLE', details: { blockers: [{ reason: 'receipt-unavailable' }] } });
      expect(await restorePlans()).toBe(0);
    });

    it('refuses with RESTORE_UNAVAILABLE when the snapshot is gone', async () => {
      const r = await replaced();
      await collectionOf('pageaccesssnapshotmanifests').deleteMany({
        policyId: new Types.ObjectId(r.source.receipt.policyId),
        policyRevision: r.source.receipt.headRevisionBefore,
      });
      expect(refusalOf(await previewPolicyRestore(crowi, r.who, r.source))).toMatchObject({
        code: 'RESTORE_UNAVAILABLE',
        details: { blockers: [{ reason: 'snapshot-missing' }] },
      });
    });

    it('answers IMPACT_BUSY while the evaluation slot is held, and IMPACT_INCOMPLETE when the deadline passed', async () => {
      const r = await replaced();
      const release = acquireImpactEvaluationSlot();
      expect(release).not.toBeNull();
      try {
        expect(refusalOf(await previewPolicyRestore(crowi, r.who, r.source)).code).toBe('IMPACT_BUSY');
      } finally {
        release?.();
      }
      const i = await installed();
      const past = jest
        .spyOn(await import('./access-change-execution'), 'newRestoreCheckBudget')
        .mockReturnValue(newCaptureBudget({ deadline: Date.now() - 1, maxTimeMS: 1000, remainingBytes: 1 << 20, remainingRows: 4256 }));
      expect(refusalOf(await previewPolicyRestore(crowi, i.who, i.source))).toMatchObject({
        code: 'IMPACT_INCOMPLETE',
        details: { blockers: [{ code: 'IMPACT_INCOMPLETE', limit: 'deadline' }] },
      });
      past.mockRestore();
    });

    it('reads a 4,000-page receipt in batches of 100 and never scans a region', async () => {
      const i = await installed();
      const pages = Array.from({ length: 4000 }, () => ({ pageId: hexOf(newId()), before: i.source.receipt.inheritedSource?.policyId ?? null }));
      const receipt = { ...i.source.receipt, pages };
      const scan = jest.spyOn(anchorResolver, 'scanRegion');
      const nested = jest.spyOn(anchorResolver, 'nestedAnchors');
      const native = captureNativeCalls(['find']);
      try {
        expect(await compareRestoreReceipt(crowi, receipt, budget())).toEqual({ kind: 'ok' });
        expect(native.calls.filter((call) => call.collection === 'pages' && JSON.stringify(call.args[0]).startsWith('{"_id":{"$in"')).length).toBe(40);
      } finally {
        native.restore();
      }
      expect(scan).not.toHaveBeenCalled();
      expect(nested).not.toHaveBeenCalled();
      const late = newCaptureBudget({ deadline: Date.now() - 1, maxTimeMS: 1000, remainingBytes: 1 << 20, remainingRows: 4256 });
      expect(await compareRestoreReceipt(crowi, receipt, late)).toEqual({ kind: 'incomplete', limit: 'deadline' });
      const short = newCaptureBudget({ deadline: Date.now() + 5000, maxTimeMS: 1000, remainingBytes: 1 << 20, remainingRows: 2 });
      expect(await compareRestoreReceipt(crowi, i.source.receipt, short)).toEqual({ kind: 'incomplete', limit: 'pages' });
    });

    it('stores the plan once per key: a resend replays it, another operation or a plain plan on the key conflicts', async () => {
      const r = await replaced();
      const key = nextPlanKey();
      expect(await resolvePolicyRestoreReplay(crowi, r.who, r.operationId, key)).toEqual({ kind: 'continue' });
      okOf(await createPolicyRestorePlan(crowi, r.who, r.source, key));
      const replay = await resolvePolicyRestoreReplay(crowi, r.who, r.operationId, key);
      expect(replay).toMatchObject({ kind: 'replay', plan: { replay: true, restoreOfOperationId: r.operationId } });
      expect(refusalOf(await resolvePolicyRestoreReplay(crowi, r.who, hexOf(newId()), key)).code).toBe('IDEMPOTENCY_KEY_CONFLICT');
      const plain = nextPlanKey();
      await collectionOf('accesschangeplans').updateOne({ creationKey: key }, { $set: { creationKey: plain, restoreOfOperationId: null } });
      expect(refusalOf(await resolvePolicyRestoreReplay(crowi, r.who, r.operationId, plain)).code).toBe('IDEMPOTENCY_KEY_CONFLICT');
    });

    it('does not read the operation or the present when the key replays', async () => {
      const r = await replaced();
      const key = nextPlanKey();
      okOf(await createPolicyRestorePlan(crowi, r.who, r.source, key));
      await collectionOf('pageaccesspolicies').updateOne({ scopeKey: `page:${hexOf(r.anchor)}` }, { $set: { headRevision: hexOf(newId()) } });
      const replay = await resolvePolicyRestoreReplay(crowi, r.who, r.operationId, key);
      expect(replay).toMatchObject({ kind: 'replay' });
    });
  });

  describe('the registered check (AC-04)', () => {
    it('registers once, and the same function again is a no-op', () => {
      registerPolicyRestoreSourceCheck();
      registerPolicyRestoreSourceCheck();
      expect(() => registerRestoreSourceCheck(restoreSourceCheck)).not.toThrow();
    });

    it('answers conflict for a source that is gone, and the comparison kind otherwise', async () => {
      const i = await installed();
      expect(await restoreSourceCheck(crowi, hexOf(newId()), budget())).toEqual({ kind: 'conflict' });
      expect(await restoreSourceCheck(crowi, i.operationId, budget())).toEqual({ kind: 'ok' });
      await setPage(i.b, { status: 'deleted' });
      expect(await restoreSourceCheck(crowi, i.operationId, budget())).toEqual({ kind: 'conflict' });
      await setPage(i.b, { status: 'not-a-status' });
      expect(await restoreSourceCheck(crowi, i.operationId, budget())).toEqual({ kind: 'incomplete' });
    });

    it('makes a review stale when a re-pointed page was trashed after the plan was stored', async () => {
      const i = await installed();
      const plan = okOf(await createPolicyRestorePlan(crowi, i.who, i.source, nextPlanKey())) as AccessChangePlan;
      await setPage(i.b, { status: 'deleted' });
      const stored = (await readAccessChangePlan(crowi, new Types.ObjectId(plan.planId))) as NonNullable<Awaited<ReturnType<typeof readAccessChangePlan>>>;
      const { reviewAccessChange } = await import('./access-change-approval');
      expect(refusalOf(await reviewAccessChange(crowi, i.who, stored)).code).toBe('PLAN_STALE');
      expect(await readAccessChangePlan(crowi, stored._id)).toMatchObject({ state: 'stale', staleReason: 'restore-source-conflict' });
    });

    it('does not run an approved plan when a re-pointed page left the region between the review and the approval', async () => {
      const i = await installed();
      const plan = okOf(await createPolicyRestorePlan(crowi, i.who, i.source, nextPlanKey())) as AccessChangePlan;
      const row = (await readAccessChangePlan(crowi, new Types.ObjectId(plan.planId))) as NonNullable<Awaited<ReturnType<typeof readAccessChangePlan>>>;
      const reviewed = await review(i.who, row);
      await setPage(i.c, { path: `${i.base}/elsewhere/c` });
      // The region lost a Page, so the approval no longer matches its review; reviewing again finds the source conflict.
      expect(refusalOf(await approve(i.who, row, approvalBody(row, reviewed))).code).toBe('REVIEW_STALE');
      const { reviewAccessChange } = await import('./access-change-approval');
      expect(refusalOf(await reviewAccessChange(crowi, i.who, await reload(row))).code).toBe('PLAN_STALE');
      expect(await reload(row)).toMatchObject({ state: 'stale', staleReason: 'restore-source-conflict' });
      const anchorHead = await readPolicyByScope(crowi, { kind: 'page', anchorPageId: i.anchor });
      expect((await pageById(i.anchor))?.effectiveAccessPolicyId).toEqual(anchorHead?._id);
    });

    it('restores an install end to end, records the gate check, and the restore cannot be restored again', async () => {
      const i = await installed();
      const plan = okOf(await createPolicyRestorePlan(crowi, i.who, i.source, nextPlanKey())) as AccessChangePlan;
      const row = (await readAccessChangePlan(crowi, new Types.ObjectId(plan.planId))) as NonNullable<Awaited<ReturnType<typeof readAccessChangePlan>>>;
      const reviewed = await review(i.who, row);
      expect(okOf(await approve(i.who, row, approvalBody(row, reviewed)))).toMatchObject({ state: 'completed' });
      for (const page of [i.anchor, i.b, i.c]) expect((await pageById(page))?.effectiveAccessPolicyId).toEqual(i.root._id);
      const restoreOperation = await readAuthorizationOperationPrimary(crowi, (await reload(row)).execution?.operationId as Types.ObjectId);
      expect(restoreOperation?.progress).toMatchObject({ restoreGateCheck: 'passed' });
      // The inherit that undid the install keeps the retained policy: restoring it again would need that policy's head.
      const again = await readRestoreSource(crowi, hexOf(restoreOperation?._id as Types.ObjectId));
      expect(again).not.toBeNull();
      expect(restoreUnavailableReason((again as RestoreSource).receipt)).toBeNull();
    });

    it('restores a replace end to end and the result can be restored once more', async () => {
      const r = await replaced();
      const plan = okOf(await createPolicyRestorePlan(crowi, r.who, r.source, nextPlanKey())) as AccessChangePlan;
      const row = (await readAccessChangePlan(crowi, new Types.ObjectId(plan.planId))) as NonNullable<Awaited<ReturnType<typeof readAccessChangePlan>>>;
      const reviewed = await review(r.who, row);
      expect(okOf(await approve(r.who, row, approvalBody(row, reviewed)))).toMatchObject({ state: 'completed' });
      const head = await readPolicyByScope(crowi, { kind: 'page', anchorPageId: r.anchor });
      expect(head?.headRevision).not.toBe(r.source.receipt.headRevisionAfter);
      const second = await readRestoreSource(crowi, hexOf((await reload(row)).execution?.operationId as Types.ObjectId));
      expect(second?.receipt.kind).toBe('replace');
    });

    it('an inherit restore is a retained-policy install and cannot be restored', async () => {
      const h = await inherited();
      const plan = okOf(await createPolicyRestorePlan(crowi, h.who, h.source, nextPlanKey())) as AccessChangePlan;
      const row = (await readAccessChangePlan(crowi, new Types.ObjectId(plan.planId))) as NonNullable<Awaited<ReturnType<typeof readAccessChangePlan>>>;
      const reviewed = await review(h.who, row);
      expect(okOf(await approve(h.who, row, approvalBody(row, reviewed)))).toMatchObject({ state: 'completed' });
      const second = await readRestoreSource(crowi, hexOf((await reload(row)).execution?.operationId as Types.ObjectId));
      expect(second).not.toBeNull();
      expect(restoreUnavailableReason((second as RestoreSource).receipt)).toBe('retained-policy-reused');
    });
  });

  describe('rechecks under approval (AC-04)', () => {
    type Verdict = Awaited<ReturnType<typeof restoreSourceCheck>>;

    /**
     * Register a check that counts its calls from now on (after the review: 1 is the validation, 2 the gate) and lets a
     * case change the world, or answer for the real check, at call `n`.
     */
    function watchCheck(at: (n: number) => Promise<Verdict | undefined> = async () => undefined) {
      jest.spyOn(restoreModule, 'registerPolicyRestoreSourceCheck').mockImplementation(() => undefined);
      resetRestoreSourceCheckForTests();
      const state = { calls: 0, override: undefined as Verdict | undefined };
      registerRestoreSourceCheck(async (c, id, b) => {
        state.calls += 1;
        const changed = await at(state.calls);
        return state.override ?? changed ?? restoreSourceCheck(c, id, b);
      });
      return state;
    }

    async function storedRestore(h: { who: AccessChangePrincipal; source: RestoreSource }) {
      const plan = okOf(await createPolicyRestorePlan(crowi, h.who, h.source, nextPlanKey())) as AccessChangePlan;
      return (await readAccessChangePlan(crowi, new Types.ObjectId(plan.planId))) as NonNullable<Awaited<ReturnType<typeof readAccessChangePlan>>>;
    }

    const operationOf = async (row: { _id: Types.ObjectId }) =>
      (await operations().findOne({ idempotencyKey: `accessplan_${hexOf(row._id)}` })) as unknown as {
        _id: Types.ObjectId;
        state: string;
        progress: Record<string, unknown> | null;
      };
    const markers = () => collectionOf('pages').countDocuments({ accessPolicyTransition: { $ne: null }, 'accessPolicyTransition.kind': { $ne: 'creation' } });
    const stillOnPolicy = async (i: Awaited<ReturnType<typeof installed>>) => {
      const head = await readPolicyByScope(crowi, { kind: 'page', anchorPageId: i.anchor });
      for (const page of [i.anchor, i.b, i.c]) expect((await pageById(page))?.effectiveAccessPolicyId).toEqual(head?._id);
    };

    it('fails a trash that completes between the validation and the gate as plan-stale, without re-pointing a page', async () => {
      const i = await installed();
      const row = await storedRestore(i);
      const reviewed = await review(i.who, row);
      const check = watchCheck(async (n) => {
        if (n === 2) await setPage(i.b, { status: 'deleted' });
        return undefined;
      });
      const done = okOf(await approve(i.who, row, approvalBody(row, reviewed)));
      expect(check.calls).toBe(2);
      expect(done).toMatchObject({ state: 'failed', execution: { outcome: 'failed', failureCode: 'plan-stale' } });
      expect(await markers()).toBe(0);
      expect((await readPointerOperationGate(crowi)).operationId).toBeNull();
      await stillOnPolicy(i);
    });

    it('hands the gate back and fails as evaluation-unavailable when the check under the gate cannot judge', async () => {
      const i = await installed();
      const row = await storedRestore(i);
      const reviewed = await review(i.who, row);
      watchCheck(async (n) => (n === 2 ? { kind: 'incomplete' } : undefined));
      const done = okOf(await approve(i.who, row, approvalBody(row, reviewed)));
      expect(done).toMatchObject({ state: 'failed', execution: { outcome: 'failed', failureCode: 'evaluation-unavailable' } });
      expect(await markers()).toBe(0);
      expect((await readPointerOperationGate(crowi)).operationId).toBeNull();
      await stillOnPolicy(i);
    });

    it('does not check again on a resume after some markers were placed, even if the check would now be incomplete', async () => {
      const i = await installed();
      const row = await storedRestore(i);
      const reviewed = await review(i.who, row);
      const check = watchCheck();
      // The second marker finds its page busy: the operation keeps the first marker and waits.
      const real = transitionModule.setPageAccessTransitionsBatch;
      jest.spyOn(transitionModule, 'setPageAccessTransitionsBatch').mockImplementation(async (c, input) => {
        await real(c, { ...input, pageIds: input.pageIds.slice(0, 1) });
        return { kind: 'busy' };
      });
      const waiting = okOf(await approve(i.who, row, approvalBody(row, reviewed)));
      expect(waiting.state).not.toBe('completed');
      expect(waiting.state).not.toBe('failed');
      expect(check.calls).toBe(2);
      expect(await markers()).toBe(1);
      const operation = await operationOf(row);
      expect(operation.progress).toMatchObject({ restoreGateCheck: 'passed' });

      jest.restoreAllMocks();
      jest.spyOn(restoreModule, 'registerPolicyRestoreSourceCheck').mockImplementation(() => undefined);
      check.override = { kind: 'incomplete' };
      await expireLease(operations(), operation._id);
      const resumed = okOf(await resumeAccessChangeExecution(crowi, i.who, await reload(row), dispatcherOf()));
      expect(resumed).toMatchObject({ state: 'completed' });
      expect(check.calls).toBe(2);
      expect(await markers()).toBe(0);
      for (const page of [i.anchor, i.b, i.c]) expect((await pageById(page))?.effectiveAccessPolicyId).toEqual(i.root._id);
    });

    it('fails a replace restore through the head CAS alone when the policy head moved past the receipt', async () => {
      const r = await replaced();
      const row = await storedRestore(r);
      const reviewed = await review(r.who, row);
      const check = watchCheck(async (n) => {
        const verdict = await restoreSourceCheck(crowi, r.operationId, newRestoreCheckBudget());
        // The validation passed; the head moves right after it.
        if (n === 1) await collectionOf('pageaccesspolicies').updateOne({ scopeKey: `page:${hexOf(r.anchor)}` }, { $set: { headRevision: hexOf(newId()) } });
        return verdict;
      });
      const done = okOf(await approve(r.who, row, approvalBody(row, reviewed)));
      expect(check.calls).toBe(1);
      expect(done).toMatchObject({ state: 'failed' });
      expect((await operationOf(row)).progress).not.toHaveProperty('restoreGateCheck');
    });

    it('is stale in the review when a receipt page was trashed and another page was created, though the counts are the same', async () => {
      const i = await installed();
      const row = await storedRestore(i);
      await setPage(i.b, { status: 'deleted' });
      await pageUnder(await readCurrentPolicy(crowi, i.source.receipt.policyId as never), { path: `${i.base}/a/late` });
      const { reviewAccessChange } = await import('./access-change-approval');
      expect(refusalOf(await reviewAccessChange(crowi, i.who, row)).code).toBe('PLAN_STALE');
      expect(await readAccessChangePlan(crowi, row._id)).toMatchObject({ state: 'stale', staleReason: 'restore-source-conflict' });
    });

    it('leaves the approval pending as evaluation-unavailable when the check runs out of budget', async () => {
      const i = await installed();
      const row = await storedRestore(i);
      const reviewed = await review(i.who, row);
      watchCheck(async () => {
        const past = newCaptureBudget({ deadline: Date.now() - 1, maxTimeMS: 1000, remainingBytes: 1 << 20, remainingRows: 4256 });
        return restoreSourceCheck(crowi, i.operationId, past);
      });
      const result = okOf(await approve(i.who, row, approvalBody(row, reviewed)));
      expect(result.state).not.toBe('completed');
      expect(result.state).not.toBe('failed');
      expect((await operationOf(row)).progress).toMatchObject({ planValidation: { code: 'evaluation-unavailable' } });
      expect(await markers()).toBe(0);
      await stillOnPolicy(i);
    });

    it('is a conflict when the operation can no longer be read as a source', async () => {
      const i = await installed();
      await collectionOf('authorizationoperations').updateOne({ _id: new Types.ObjectId(i.operationId) }, { $set: { state: 'failed' } });
      expect(await restoreSourceCheck(crowi, i.operationId, budget())).toEqual({ kind: 'conflict' });
    });
  });

  describe('what the restore reads (AC-08)', () => {
    it('never scans a region or lists policy references, never counts documents, and logs no path or bindings', async () => {
      const i = await installed();
      await setPage(i.b, { status: 'deleted' });
      const scan = jest.spyOn(anchorResolver, 'scanRegion');
      const nested = jest.spyOn(anchorResolver, 'nestedAnchors');
      const references = jest.spyOn(anchorResolver, 'listPolicyReferences');
      const sink = jest.spyOn(logSink, 'write');
      const native = captureNativeCalls(['countDocuments', 'estimatedDocumentCount']);
      try {
        await compareRestoreReceipt(crowi, i.source.receipt, budget(), { actorId: i.admin._id });
        await restoreSourceCheck(crowi, i.operationId, budget());
        await deriveRestoreCommand(crowi, i.source, budget());
        expect(refusalOf(await createPolicyRestorePlan(crowi, i.who, i.source, nextPlanKey())).code).toBe('RESTORE_CONFLICT');
      } finally {
        native.restore();
      }
      expect(scan).not.toHaveBeenCalled();
      expect(nested).not.toHaveBeenCalled();
      expect(references).not.toHaveBeenCalled();
      expect(native.calls.filter((c) => c.collection === 'pages')).toEqual([]);
      const logged = JSON.stringify(sink.mock.calls);
      expect(logged).not.toContain(i.base);
      expect(logged).not.toContain('bindings');
    });
  });

  it('refuses nothing by throwing: a refusal is a value', async () => {
    const r = await replaced();
    expect(
      refusalOf(await createPolicyRestorePlan(crowi, r.who, { ...r.source, receipt: { ...r.source.receipt, headRevisionBefore: null } }, nextPlanKey())),
    ).toBeInstanceOf(AccessChangeRefusal);
  });
});
