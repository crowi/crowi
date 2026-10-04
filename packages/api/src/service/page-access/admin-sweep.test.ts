import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Types } from 'mongoose';
import { readPolicyByScope } from 'src/models/page-access-policy';
import { enqueuePageSearchWork, readPageSearchWork } from 'src/models/page-search-work';
import { acquirePointerOperationGate, readPointerOperationGate, releasePointerOperationGate } from 'src/models/pointer-operation-gate';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { binding, clearCollections, collectionOf, hexOf, makeUser, newId, pageUnder, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import { expireLease } from 'src/test/authorization-operation-fixtures';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';
import { createAdminAuthorizationDispatcher, runRoleWrite } from './admin-operations';
import { decodeAuthorizationSweepCursor, encodeAuthorizationSweepCursor, runAdminAuthorizationSweep } from './admin-sweep';
import { readPageAccessPolicyState, writePageAccessPolicyCommand } from './anchor-ops';
import type { AuthorizationOperationResumer } from './authorization-operations';
import * as operationsModule from './authorization-operations';
import { AUTHORIZATION_OPERATION_KINDS, AuthorizationSweepCursorError, type AuthorizationSweepCursorV1 } from './authorization-operations';
import { CreationNotPublishedError } from './hierarchy-creation';
import { registerPageAccessOperationResumers } from './operation-registration';
import { setPageAccessTransition } from './page-transition';

const operations = () => collectionOf('authorizationoperations');

describe('admin sweep', () => {
  afterEach(async () => {
    await clearCollections('authorizationoperations', 'authorizationauditevents');
    await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
  });

  it('D-7 の cursor round-trip、operations ISO / hex 型維持、markers / revisions ObjectId 復元、未知version拒否', () => {
    const [operationId, pageId, revisionId] = [newId(), newId(), newId()];
    const until = new Date('2026-09-30T00:00:00.000Z').toISOString();
    const cursor: AuthorizationSweepCursorV1 = {
      version: 1,
      operations: { done: false, after: { until, id: hexOf(newId()) } },
      markers: { done: false, after: { operationId, pageId } },
      revisions: { done: false, after: { pageId, revisionId } },
    };
    const wire = encodeAuthorizationSweepCursor(cursor);
    // On the wire every id is lowercase hex and the operations stage keeps its ISO time and hex id.
    expect(wire).toEqual({
      version: 1,
      operations: { done: false, after: { until, id: cursor.operations.done ? '' : (cursor.operations.after?.id as string) } },
      markers: { done: false, after: { operationId: hexOf(operationId), pageId: hexOf(pageId) } },
      revisions: { done: false, after: { pageId: hexOf(pageId), revisionId: hexOf(revisionId) } },
    });
    const restored = decodeAuthorizationSweepCursor(JSON.parse(JSON.stringify(wire)));
    // Markers and revisions come back as ObjectIds; the operations stage stays strings.
    if (
      restored.markers.done ||
      !restored.markers.after ||
      restored.revisions.done ||
      !restored.revisions.after ||
      restored.operations.done ||
      !restored.operations.after
    ) {
      throw new Error('expected open stages');
    }
    expect(restored.markers.after.operationId).toBeInstanceOf(Types.ObjectId);
    expect(restored.markers.after.operationId.equals(operationId)).toBe(true);
    expect(restored.revisions.after.revisionId.equals(revisionId)).toBe(true);
    expect(typeof restored.operations.after.until).toBe('string');
    expect(typeof restored.operations.after.id).toBe('string');
    expect(encodeAuthorizationSweepCursor(restored)).toEqual(wire);
    // Done stages and null positions pass through.
    const fresh = { version: 1, operations: { done: true }, markers: { done: false, after: null }, revisions: { done: true } };
    expect(encodeAuthorizationSweepCursor(decodeAuthorizationSweepCursor(fresh))).toEqual(fresh);

    // Unknown versions and malformed stages are refused before anything runs.
    for (const bad of [
      { ...wire, version: 2 },
      { ...wire, extra: true },
      { ...wire, markers: { done: false, after: { operationId: 'ABC', pageId: hexOf(pageId) } } },
      { ...wire, markers: { done: false, after: { operationId: hexOf(operationId) } } },
      { ...wire, operations: { done: false, after: { until: '2026-09-30', id: hexOf(newId()) } } },
      { ...wire, revisions: { done: 'yes' } },
      null,
      'cursor',
    ]) {
      expect(() => decodeAuthorizationSweepCursor(bad)).toThrow(AuthorizationSweepCursorError);
    }
  });

  it('D-7 の4 kind の登録と残り default、recovery-required skip、既存 counts / issues / nextCursor', async () => {
    const dispatcher = createAdminAuthorizationDispatcher(crowi);
    const registered = AUTHORIZATION_OPERATION_KINDS.filter((kind) => dispatcher.isRegistered(kind));
    // The four admin kinds, plus the visibility / link-claim resumers the HTTP re-entry and the sweep share.
    // The recovery repair slot is the obligation-only driver; nothing is stubbed to succeed.
    expect(registered.sort()).toEqual(['claim-change', 'membership-change', 'page-transition', 'policy-edit', 'recovery-repair', 'role-delete', 'role-write']);

    const admin = await makeUser(crowi);
    // A role-write left pending (no invalidation port) that the sweep can resume but not finish without the port.
    const outcome = await runRoleWrite(
      crowi,
      { dispatcher, actorId: admin._id, idempotencyKey: `sweep-${hexOf(newId())}` },
      { action: 'create', values: { displayName: 'Swept' } },
    );
    expect(outcome.kind).toBe('pending');
    const pendingId = new Types.ObjectId((outcome as { operationId: string }).operationId);
    // A flagged operation and a kind without a real resumer are reported, never run.
    const flagged = newId();
    const transition = newId();
    const expired = { owner: 'w', until: new Date(Date.now() - 60_000), token: 't' };
    const base = {
      actorKey: 'a',
      command: 'c',
      requestFingerprint: 'f'.repeat(64),
      intent: {},
      result: null,
      finishedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await operations().insertMany([
      {
        ...base,
        _id: flagged,
        kind: 'role-write',
        idempotencyKey: 'f',
        state: 'pending',
        progress: { recovery: 'required', recoveryCode: 'corrupt-evidence' },
        lease: expired,
      },
      { ...base, _id: transition, kind: 'recovery-repair', idempotencyKey: 't', state: 'pending', progress: {}, lease: expired },
    ]);
    await expireLease(operations(), pendingId);

    const report = await runAdminAuthorizationSweep(crowi, dispatcher, { batchSize: 10 });
    // The recovery repair with nothing decided is reached only by its obligation driver: it stays pending, unchanged.
    expect(report.counts).toMatchObject({ resumed: 2, completed: 0, publishedRevisions: 0 });
    expect(report.issues).toEqual(expect.arrayContaining([{ code: 'port-not-registered', operationId: hexOf(pendingId) }]));
    expect(await operations().findOne({ _id: transition })).toMatchObject({ state: 'pending', progress: {} });
    expect(report.issues.some((issue) => 'operationId' in issue && issue.operationId === hexOf(flagged))).toBe(false);
    expect(await operations().findOne({ _id: flagged })).toMatchObject({ state: 'pending', lease: { token: 't' } });
    expect(report.nextCursor).toBeNull();
    // The sweep made no operation of its own.
    expect(await operations().countDocuments({})).toBe(3);

    // Out-of-range batch sizes are refused.
    await expect(runAdminAuthorizationSweep(crowi, dispatcher, { batchSize: 101 })).rejects.toBeInstanceOf(AuthorizationSweepCursorError);
  });
});

describe('admin sweep — creations, page policy operations and search work (AC-9)', () => {
  const pages = () => collectionOf('pages');
  const dispatcher = () => createAdminAuthorizationDispatcher(crowi, { invalidationPublisher: async () => undefined });

  beforeEach(async () => {
    await enableArmsForTest('page-marker-producers');
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
  });

  afterEach(async () => {
    await crowi.drainSideEffects();
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
    await clearCollections('pages', 'authorizationoperations');
    await collectionOf('pointeroperationgates' as never).deleteMany({});
    await collectionOf('pagesearchworks' as never).deleteMany({});
    await resetNonRootPolicies();
  });

  async function pendingCreation(path: string, actorId: Types.ObjectId): Promise<Types.ObjectId> {
    const holder = newId();
    const held = await acquirePointerOperationGate(crowi, { operationId: holder });
    if (held.kind !== 'acquired') throw new Error('gate busy');
    try {
      await crowi.model('Page').createPage(path, 'body', await crowi.model('User').findById(actorId), { creation: { kind: 'user', actorId } });
    } catch (err) {
      if (err instanceof CreationNotPublishedError) return err.pageId;
      throw err;
    } finally {
      await releasePointerOperationGate(crowi, { operationId: holder, epoch: held.epoch });
    }
    throw new Error('expected a pending creation');
  }

  it('publishes prepared creations in bounded batches on their own cursor, and skips them when that cursor is done', async () => {
    const actor = await makeUser(crowi);
    const first = await pendingCreation('/sweep9/a', actor._id);
    const second = await pendingCreation('/sweep9/b', actor._id);

    const skipped = await runAdminAuthorizationSweep(crowi, dispatcher(), { creationCursor: { done: true }, searchWorkCursor: { done: true } });
    expect(skipped.creations).toEqual({ published: 0, issues: [], nextCursor: { done: true } });
    expect((await pages().findOne({ _id: first }))?.creationReceipt?.state).toBe('prepared');

    const batch = await runAdminAuthorizationSweep(crowi, dispatcher(), {
      batchSize: 1,
      creationCursor: { done: false, after: null },
      searchWorkCursor: { done: true },
    });
    expect(batch.creations).toEqual({ published: 1, issues: [], nextCursor: { done: false, after: hexOf(first) } });
    const rest = await runAdminAuthorizationSweep(crowi, dispatcher(), {
      batchSize: 1,
      creationCursor: batch.creations.nextCursor,
      searchWorkCursor: { done: true },
    });
    expect(rest.creations.published).toBe(1);
    for (const pageId of [first, second]) expect((await pages().findOne({ _id: pageId }))?.creationReceipt?.state).toBe('published');
  });

  it('resumes a page policy install whose lease expired, through the page domain, to completion', async () => {
    const actor = await makeUser(crowi);
    const root = await readPolicyByScope(crowi, { kind: 'root' });
    if (!root) throw new Error('no root');
    const anchor = await pageUnder(root, { path: '/sweep9p', creator: actor._id });
    const busy = await pageUnder(root, { path: '/sweep9p/busy' });
    await pages().updateOne(
      { _id: busy },
      {
        $set: {
          accessPolicyTransition: { operationId: newId(), kind: 'visibility', fence: 'x', sourceDigestInputs: { sourceGeneration: 0 } },
          accessGeneration: 1,
        },
      },
    );
    const pending = await writePageAccessPolicyCommand(crowi, {
      pageId: anchor,
      actorId: actor._id,
      idempotencyKey: `sweep9-${Date.now()}`,
      dispatcher: dispatcher(),
      source: 'web',
      action: {
        kind: 'put',
        bindings: [binding('user', actor._id, 'manage')],
        expectedRevision: null,
        expectedInheritedSource: { policyId: hexOf(root._id), headRevision: root.headRevision as string },
      },
    });
    expect(pending).toMatchObject({ outcome: 'pending' });
    const operationId = new Types.ObjectId((pending as { operationId: string }).operationId);
    await pages().updateOne({ _id: busy }, { $set: { accessPolicyTransition: null, accessGeneration: 2 } });
    await expireLease(operations(), operationId);

    const swept = await runAdminAuthorizationSweep(crowi, dispatcher(), { creationCursor: { done: true }, searchWorkCursor: { done: true } });
    expect(swept.counts.completed).toBeGreaterThanOrEqual(1);
    expect((await operations().findOne({ _id: operationId }))?.state).toBe('succeeded');
    expect(await pages().countDocuments({ 'accessPolicyTransition.operationId': operationId })).toBe(0);
  });

  it('drains owed search work on its own cursor and never releases a held owner', async () => {
    const pageId = newId();
    await enqueuePageSearchWork(crowi, pageId);
    const report = await runAdminAuthorizationSweep(crowi, dispatcher(), { creationCursor: { done: true }, searchWorkCursor: { done: false, after: null } });
    expect(report.searchWork.nextCursor).toEqual({ done: true });
    const row = await readPageSearchWork(crowi, pageId);
    expect(row?.ownerToken ?? null).toBeNull();
  });
});

describe('admin sweep — dispatch, bounded resume and the terminal gate (AC-9)', () => {
  const pages = () => collectionOf('pages');
  const gates = () => collectionOf('pointeroperationgates' as never);
  const dispatcher = () => createAdminAuthorizationDispatcher(crowi, { invalidationPublisher: async () => undefined });
  let actor: { _id: Types.ObjectId };
  let sequence = 0;

  async function install(pageId: Types.ObjectId, key = `sweep9-install-${Date.now()}-${sequence++}`) {
    const state = await readPageAccessPolicyState(crowi, pageId);
    if (!state || state.kind !== 'inherited') throw new Error('not inherited');
    return writePageAccessPolicyCommand(crowi, {
      pageId,
      actorId: actor._id,
      idempotencyKey: key,
      dispatcher: dispatcher(),
      source: 'web',
      action: {
        kind: 'put',
        bindings: [binding('user', actor._id, 'manage')],
        expectedRevision: null,
        expectedInheritedSource: { policyId: hexOf(state.effective._id), headRevision: state.effective.headRevision as string },
      },
    });
  }

  async function rootHead() {
    const root = await readPolicyByScope(crowi, { kind: 'root' });
    if (!root) throw new Error('no root');
    return root;
  }

  beforeEach(async () => {
    actor = await makeUser(crowi);
    await enableArmsForTest('page-marker-producers');
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
    await clearCollections('pages', 'authorizationoperations');
    await gates().deleteMany({});
    await collectionOf('pagesearchworks' as never).deleteMany({});
    await resetNonRootPolicies();
  });

  it('routes the root policy, the page policy and hierarchy, and the mutation leaf operations to their own resumers, and leaves an unknown mode pending', async () => {
    const calls: string[] = [];
    const recording = (name: string): AuthorizationOperationResumer => ({
      inspectDurableIntentEvidence: async () => {
        calls.push(name);
        return { kind: 'absent' };
      },
      resume: async () => {
        calls.push(name);
        return 'completed';
      },
    });
    const routed = registerPageAccessOperationResumers({
      rootPolicyEdit: recording('root'),
      visibility: recording('visibility'),
      claimChange: recording('claim'),
    });
    const op = (kind: string, command: string, intent: Record<string, unknown>) =>
      ({ _id: newId(), kind, command, intent, progress: {}, state: 'pending' }) as never;

    await routed['policy-edit'].inspectDurableIntentEvidence(crowi, op('policy-edit', 'admin.access.root-policy.replace', {}));
    await routed['page-transition'].inspectDurableIntentEvidence(crowi, op('page-transition', 'pages.visibility.put', { mode: 'visibility' }));
    await routed['claim-change'].inspectDurableIntentEvidence(crowi, op('claim-change', 'pages.link-claim', {}));
    expect(calls).toEqual(['root', 'visibility', 'claim']);

    // A page policy install goes to the hierarchy resumer: a malformed one is judged by its own evidence, not passed on.
    const install = await routed['page-transition'].inspectDurableIntentEvidence(crowi, op('page-transition', 'pages.access.policy.put', { mode: 'install' }));
    expect(install).toEqual({ kind: 'indeterminate', code: 'corrupt-evidence' });
    // A hierarchy extension nobody registered stays pending; it never falls back to a generic resumer.
    const unknown = op('page-transition', 'pages.hierarchy.move', { mode: 'move-subtree', pointer: {} });
    expect(await routed['page-transition'].resume(crowi, unknown, 'token')).toBe('pending');
    expect(await routed['policy-edit'].resume(crowi, op('policy-edit', 'pages.unknown', {}), 'token')).toBe('pending');
    expect(calls).toEqual(['root', 'visibility', 'claim']);
  });

  it('gives a stopped gate holder one bounded resume from the next topology request, which then proceeds', async () => {
    const root = await rootHead();
    const stalled = await pageUnder(root, { path: '/sweep9r', creator: actor._id });
    const next = await pageUnder(root, { path: '/sweep9s', creator: actor._id });
    const key = `sweep9-stalled-${Date.now()}`;
    const actualAdvance = operationsModule.advanceOperationProgress;
    jest.spyOn(operationsModule, 'advanceOperationProgress').mockImplementation(async (handle, patch) => {
      const recorded = await actualAdvance(handle, patch);
      if (patch.domainApplied === true) throw new Error('process stopped');
      return recorded;
    });
    await expect(install(stalled, key)).rejects.toThrow('process stopped');
    jest.restoreAllMocks();
    const holder = await operations().findOne({ idempotencyKey: key });
    expect(String((await readPointerOperationGate(crowi)).operationId)).toBe(String(holder?._id));

    // While its lease lives the next request is busy and does not take it over.
    expect(await install(next)).toMatchObject({ outcome: 'busy', operationId: hexOf(holder?._id as Types.ObjectId) });
    await expireLease(operations(), holder?._id as Types.ObjectId);
    expect(await install(next)).toMatchObject({ outcome: 'applied' });
    expect((await operations().findOne({ _id: holder?._id }))?.state).toBe('succeeded');
  });

  it('releases a gate its succeeded holder still names once every obligation holds, and keeps one whose failed holder applied', async () => {
    const root = await rootHead();
    const anchor = await pageUnder(root, { path: '/sweep9t', creator: actor._id });
    const done = await install(anchor);
    expect(done).toMatchObject({ outcome: 'applied' });
    const succeeded = await operations().findOne({ _id: new Types.ObjectId((done as { operationId: string }).operationId) });
    if (!succeeded) throw new Error('no operation');

    // A residual gate naming the terminal-applied holder: everything it owed holds, so the sweep hands it back.
    const gate = await readPointerOperationGate(crowi);
    await gates().updateOne({ _id: 'global' } as never, { $set: { epoch: gate.epoch + 1, operationId: succeeded._id } });
    await runAdminAuthorizationSweep(crowi, dispatcher(), { creationCursor: { done: true }, searchWorkCursor: { done: true } });
    expect(await readPointerOperationGate(crowi)).toEqual({ epoch: gate.epoch + 2, operationId: null });

    // A failed holder that applied is diverged: the gate stays for the repair.
    const diverged = { ...succeeded, _id: newId(), idempotencyKey: 'diverged', state: 'failed', progress: { domainApplied: true } };
    await operations().insertOne(diverged);
    await gates().updateOne({ _id: 'global' } as never, { $set: { epoch: gate.epoch + 3, operationId: diverged._id } });
    await runAdminAuthorizationSweep(crowi, dispatcher(), { creationCursor: { done: true }, searchWorkCursor: { done: true } });
    expect(String((await readPointerOperationGate(crowi)).operationId)).toBe(hexOf(diverged._id));
  });

  it('gives back the source markers of a failed holder that never applied, then releases its gate', async () => {
    const root = await rootHead();
    const anchor = await pageUnder(root, { path: '/sweep9u', creator: actor._id });
    const member = await pageUnder(root, { path: '/sweep9u/a' });
    const done = await install(anchor);
    const template = await operations().findOne({ _id: new Types.ObjectId((done as { operationId: string }).operationId) });
    if (!template) throw new Error('no operation');
    const failed = { ...template, _id: newId(), idempotencyKey: 'never-applied', state: 'failed', progress: { applyStarted: true } };
    await operations().insertOne(failed);
    const targetDigest = (template.intent as { transition: { targetDigest: string } }).transition.targetDigest;
    expect(await setPageAccessTransition(crowi, { operationId: failed._id, kind: 'pointer', targetDigest, pageId: member })).toMatchObject({ kind: 'set' });
    const gate = await readPointerOperationGate(crowi);
    await gates().updateOne({ _id: 'global' } as never, { $set: { epoch: gate.epoch + 1, operationId: failed._id } });

    await runAdminAuthorizationSweep(crowi, dispatcher(), { creationCursor: { done: true }, searchWorkCursor: { done: true } });
    expect((await readPointerOperationGate(crowi)).operationId).toBeNull();
    expect((await pages().findOne({ _id: member }))?.accessPolicyTransition).toBeNull();
  });

  it('starts no common sweep at boot: the sweeps run only when an administrator or a request asks', () => {
    const root = join(__dirname, '..', '..');
    const boot = ['crowi/index.ts', 'crowi/boot-steps.ts'].map((file) => readFileSync(join(root, file), 'utf8')).join('\n');
    for (const sweep of [
      'sweepAuthorizationOperations',
      'runAdminAuthorizationSweep',
      'sweepHierarchyCreations',
      'drainPageSearchWork',
      'finalizeTerminalGateHolder',
      'resumeExpiredHierarchyHolder',
    ]) {
      expect(boot).not.toContain(sweep);
    }
  });
});

describe('admin sweep — recovery repair isolation (RFC-0026 §9)', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const maintenance = require('./recovery-repair-maintenance') as typeof import('./recovery-repair-maintenance');
  const repairModule = require('./recovery-repair') as typeof import('./recovery-repair');
  const transition = require('./page-transition') as typeof import('./page-transition');
  const model = require('src/models/authorization-operation') as typeof import('src/models/authorization-operation');
  const searchIndex = require('src/util/page-search-index') as typeof import('src/util/page-search-index');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const pages = () => collectionOf('pages');
  const gates = () => collectionOf('pointeroperationgates' as never);
  const dispatcher = () => createAdminAuthorizationDispatcher(crowi, { invalidationPublisher: async () => undefined });
  const capability = () => maintenance.openRecoveryMaintenance({ maintenance: true, confirmQuiesced: true });
  let admin: { _id: Types.ObjectId };

  beforeEach(async () => {
    admin = await makeUser(crowi);
    await collectionOf('users').updateOne({ _id: admin._id }, { $set: { admin: true } });
    await enableArmsForTest('page-marker-producers');
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
    await clearCollections('pages', 'authorizationoperations', 'authorizationauditevents');
    await gates().deleteMany({});
    await resetNonRootPolicies();
  });

  const rootHead = async () => {
    const root = await readPolicyByScope(crowi, { kind: 'root' });
    if (!root) throw new Error('no root');
    return root;
  };

  describe('repoint child begin後にCLI停止・replica再起動、lease失効後もsweepはPage/gate/世代不変、停止CLIが同Y/同Xで再開', () => {
    it("leaves a stopped repair's child, its marker and its gate alone in the online sweep, and the maintenance run finishes the same pair", async () => {
      const root = await rootHead();
      const pageId = await pageUnder(root, { path: `/sw-child-${hexOf(newId()).slice(-8)}`, effectiveAccessPolicyId: newId() });
      const command = { kind: 'repoint-page' as const, pageId: hexOf(pageId), targetPolicyId: hexOf(root._id) };
      const preview = await repairModule.previewRecoveryRepair(crowi, command);
      const request = { command, expected: preview.expected, confirmationDigest: preview.confirmationDigest, confirm: true as const };
      const key = `sw-${hexOf(newId())}`;
      // The CLI stops right after the child marked the Page.
      jest.spyOn(transition, 'writePageUnderAccessTransition').mockRejectedValueOnce(new Error('stopped'));
      await expect(
        maintenance.runMaintenanceRecoveryRepair(crowi, { actorId: admin._id, idempotencyKey: key, dispatcher: dispatcher() }, request, capability()),
      ).rejects.toThrow('stopped');
      jest.restoreAllMocks();
      const repair = await operations().findOne({ kind: 'recovery-repair' });
      const child = await operations().findOne({ kind: 'page-transition' });
      for (const row of [repair, child]) await expireLease(operations(), row?._id);
      const pageBefore = await pages().findOne({ _id: pageId });
      const gateBefore = await readPointerOperationGate(crowi);
      expect(gateBefore.operationId).toEqual(child?._id);

      // Replicas back up: the online sweep runs and changes nothing of the repair's domain.
      jest.spyOn(searchIndex, 'indexPageInSearchByIdStrict').mockResolvedValue({ ok: true });
      await runAdminAuthorizationSweep(crowi, dispatcher(), { batchSize: 10 });
      expect(await pages().findOne({ _id: pageId })).toEqual(pageBefore);
      expect(await readPointerOperationGate(crowi)).toEqual(gateBefore);
      expect(await operations().findOne({ _id: child?._id })).toMatchObject({ state: 'pending', progress: { repairOperationId: repair?._id } });

      // The next maintenance run finishes the same repair with the same child.
      for (const row of [repair, child]) await expireLease(operations(), row?._id);
      const resumed = await maintenance.resumeMaintenanceRecoveryRepair(crowi, { actorId: admin._id, dispatcher: dispatcher() }, repair?._id, capability());
      expect(resumed).toMatchObject({ kind: 'result', result: { operationId: hexOf(repair?._id), outcome: 'repaired', targetOperationId: hexOf(child?._id) } });
      expect(await pages().findOne({ _id: pageId })).toMatchObject({ effectiveAccessPolicyId: root._id, accessPolicyTransition: null });
      expect(await operations().countDocuments({ kind: 'page-transition' })).toBe(1);
    });
  });

  describe('相関無しterminal holderのO-6解放は従来どおり、coordinatorのterminal-applied markerは `marker-of-terminal-operation` として残る、相関付きX/Y所有のmarker/gateはsweepでclear/解放しない', () => {
    it("releases an uncorrelated finished holder's gate, reports its applied markers, and leaves everything a repair holds", async () => {
      const root = await rootHead();
      const base = `/sw-term-${hexOf(newId()).slice(-8)}`;
      const anchor = await pageUnder(root, { path: base, creator: admin._id });
      await pageUnder(root, { path: `${base}/a` });
      const strict = jest.spyOn(searchIndex, 'indexPageInSearchByIdStrict').mockResolvedValue({ ok: false, reason: 'SEARCH_INDEX_WRITE_FAILED' });
      const state = await readPageAccessPolicyState(crowi, anchor);
      const key = `sw-${hexOf(newId())}`;
      await writePageAccessPolicyCommand(crowi, {
        pageId: anchor,
        actorId: admin._id,
        idempotencyKey: key,
        dispatcher: dispatcher(),
        source: 'web',
        action: {
          kind: 'put',
          bindings: [binding('user', admin._id, 'manage')],
          expectedRevision: null,
          expectedInheritedSource: { policyId: hexOf(root._id), headRevision: (state as { effective: { headRevision: string } }).effective.headRevision },
        },
      });
      strict.mockRestore();
      const install = await operations().findOne({ idempotencyKey: key });
      if (!install?.lease) throw new Error('setup');
      await model.terminalize(crowi, { id: install._id, token: install.lease.token, result: { kind: 'applied' } });
      const report = await runAdminAuthorizationSweep(crowi, dispatcher(), { batchSize: 10 });
      expect(report.issues.filter((issue) => issue.code === 'marker-of-terminal-operation')).toHaveLength(2);
      expect(await pages().countDocuments({ 'accessPolicyTransition.operationId': install._id })).toBe(2);

      // An uncorrelated finished holder that never applied gives the gate back online, as before.
      const failedHolder = newId();
      await operations().insertOne({
        _id: failedHolder,
        kind: 'page-transition',
        state: 'failed',
        actorKey: 'a',
        command: 'pages.access.policy.put',
        idempotencyKey: `f-${hexOf(failedHolder)}`,
        requestFingerprint: 'f'.repeat(64),
        intent: (install.intent as Record<string, unknown>) ?? {},
        progress: { firstDurableStep: false },
        result: { kind: 'failed', failure: { kind: 'conflict', code: 'policy-revision-stale' } },
        lease: null,
      });
      await acquirePointerOperationGate(crowi, { operationId: failedHolder });
      await runAdminAuthorizationSweep(crowi, dispatcher(), { batchSize: 10 });
      expect((await readPointerOperationGate(crowi)).operationId).toBeNull();

      // A correlated finished holder keeps its gate and its markers, even with nothing left that O-6 would wait for.
      await operations().updateOne(
        { _id: install._id },
        { $set: { 'progress.repairOperationId': newId(), 'progress.repairMode': 'maintenance', 'progress.strictDone': true } },
      );
      const held = await acquirePointerOperationGate(crowi, { operationId: install._id });
      await runAdminAuthorizationSweep(crowi, dispatcher(), { batchSize: 10 });
      expect((await readPointerOperationGate(crowi)).operationId).toEqual(install._id);
      expect(await pages().countDocuments({ 'accessPolicyTransition.operationId': install._id })).toBe(2);
      await pages().updateMany({ 'accessPolicyTransition.operationId': install._id }, { $set: { accessPolicyTransition: null } });
      await runAdminAuthorizationSweep(crowi, dispatcher(), { batchSize: 10 });
      expect((await readPointerOperationGate(crowi)).operationId).toEqual(install._id);
      await releasePointerOperationGate(crowi, { operationId: install._id, epoch: held.kind === 'acquired' ? held.epoch : 0 });
    });
  });
});
