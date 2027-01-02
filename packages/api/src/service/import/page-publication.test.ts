import { inspect } from 'node:util';
import { Types } from 'mongoose';
import { canonicalizeBindings } from 'src/models/page-access-canonical';
import { resolveNearestAnchor } from 'src/service/page-access/anchor-resolver';
import { inspectCutoverPending, inspectImportResumePending } from 'src/service/page-access/cutover-reconcile';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { binding, collectionOf, hexOf, makeUser, newId } from 'src/test/authorization-fixtures';
import { captureWarnings } from 'src/test/capture-warnings';
import { hexId, TestImportRun } from 'src/test/import-fixtures';
import {
  expireLeases,
  interceptWrites,
  nthWrite,
  oid,
  type PageCreationActors,
  pageCreationWorld,
  raw,
  registerPageCreationHooks,
} from 'src/test/import-page-helpers';
import { crowi } from 'src/test/setup';
import { assertImportResumeRead, assertImportStep, closeImportAuthority, type ImportAuthority } from './authority';
import {
  checkPageCreationResume,
  executePageCreationStep,
  ImportCreationTargetError,
  importCreationValuesOf,
  type PlannedPageCreation,
  readImportResumeOwnedRows,
} from './page-publication';

/** The orchestration of an imported Page's creation: who may run it, what it accepts, and what a resume observes. */

describe('imported page publication', () => {
  const actors = {} as PageCreationActors;
  const { plan, planOf, counts, resume, stopBefore, clear } = pageCreationWorld(actors);
  registerPageCreationHooks(actors);

  const own = () => [binding('user', actors.reader._id, 'manage')];
  const pageOf = (step: PlannedPageCreation) => raw('pages').findOne({ _id: oid(step.page.pageId) }) as Promise<Record<string, any> | null>;
  const nothingWritten = async () => expect(await counts()).toMatchObject({ pages: 0, revisions: 0, policies: 0, operations: 0, audits: 0 });

  describe('the authority (AC-1)', () => {
    it('writes only for the live, writable step of this run', async () => {
      const { run, step } = await plan();
      const other = new TestImportRun(crowi);
      const closed = run.open();
      closeImportAuthority(closed);
      const authorities: ImportAuthority[] = [{} as ImportAuthority, closed, other.open()];
      for (const authority of authorities) {
        await expect(executePageCreationStep(step, authority, 'apply')).resolves.toMatchObject({ kind: 'conflict', code: 'authority-invalid' });
      }
      run.verifyOnly = true;
      await expect(run.execute(step)).resolves.toMatchObject({ kind: 'recovery-required' });
      run.verifyOnly = false;
      await expect(run.execute(step, 'verify')).resolves.toMatchObject({ kind: 'recovery-required' });
      run.claimLost = true;
      await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'authority-invalid' });
      run.claimLost = false;
      await expect(run.execute({ ...step, index: 5 })).resolves.toMatchObject({ kind: 'conflict', code: 'authority-invalid' });
      await expect(assertImportStep(run.open(), { ...step, runId: hexId() }, 'apply')).rejects.toThrow();
      await nothingWritten();
    });

    it('refuses a later step than the run is at', async () => {
      const run = new TestImportRun(crowi);
      await run.page({ path: '/import/one', creatorId: actors.creator._id, own: own() });
      const second = await run.page({ path: '/import/two', creatorId: actors.creator._id, own: own() });
      await expect(run.execute(second)).resolves.toMatchObject({ kind: 'conflict', code: 'authority-invalid' });
      await nothingWritten();
    });
  });

  describe('the target check (AC-2)', () => {
    const rejecting = (from: number, code: ImportCreationTargetError['code']) => {
      let calls = 0;
      return async () => {
        if (++calls >= from) throw new ImportCreationTargetError(code);
      };
    };

    it('stops before the first write under its own code', async () => {
      const { run, step } = await plan();
      run.targetCheck = rejecting(1, 'page-permission-model-required');
      await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'page-permission-model-required' });
      await nothingWritten();
    });

    it('stops every later write once it refuses, and the run completes when it accepts again', async () => {
      const { run, step } = await plan();
      for (const [call, code] of [
        [2, 'operation-busy'],
        [3, 'target-changed'],
        [4, 'page-path-conflict'],
      ] as const) {
        run.targetCheck = rejecting(call - 1, code);
        await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code });
        const writes = interceptWrites();
        run.targetCheck = rejecting(1, code);
        await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code });
        writes.restore();
        expect(writes.written).toEqual([]);
      }
      run.targetCheck = async () => undefined;
      await resume(run, step);
    });

    it('publishes under a synthetic Role the earlier steps create and add the person to', async () => {
      const run = new TestImportRun(crowi);
      const user = (await crowi.model('User').findById(actors.reader._id))!;
      const person = run.mapPerson({
        userId: hexOf(actors.reader._id),
        username: user.username,
        name: user.name,
        email: user.email,
        status: user.status as number,
        admin: false,
      });
      const role = run.role();
      const membership = run.membership(hexOf(actors.reader._id), role);
      for (const step of [person, role, membership]) expect((await run.run(step)).kind).toMatch(/applied/);
      const roleId = (role as { roleId: string }).roleId;
      const step = await run.page({ path: '/import/by-role', creatorId: actors.creator._id, own: [binding('role', oid(roleId), 'manage')] });
      expect((await run.execute(step)).kind).toBe('applied');
    });

    it('leaves the completed Page verified and excludes exactly the rows of the interrupted one from the pending inventory', async () => {
      const run = new TestImportRun(crowi);
      const first = await run.page({ path: '/import/a', creatorId: actors.creator._id, own: own() });
      expect((await run.run(first)).kind).toBe('applied');
      const second = await run.page({ path: '/import/b', creatorId: actors.creator._id, own: own() });
      const stops: [string, string, number][] = [
        ['R-3', 'authorizationoperations', 1],
        ['R-4', 'pageaccesssnapshotmanifests', 1],
        ['R-5', 'pages', 2],
        ['R-6', 'pages', 3],
        ['R-7', 'authorizationauditevents', 1],
      ];
      for (const [name, collection, nth] of stops) {
        const full = new TestImportRun(crowi);
        const probe = await full.page({ path: `/probe/${name}`, creatorId: actors.creator._id, own: own() });
        const trace = interceptWrites();
        await full.execute(probe);
        trace.restore();
        const stopped = interceptWrites({ at: nthWrite(collection, nth)(trace.written), when: 'before' });
        await run.execute(second).finally(stopped.restore);
        await expireLeases();
        await raw('pages').deleteMany({ path: probe.page.path });

        await expect(run.execute(first, 'verify')).resolves.toMatchObject({ kind: 'already-applied' });
        const owned = await readImportResumeOwnedRows(second, run.open());
        if (owned.kind !== 'owned') throw new Error(`${name}: ${owned.kind}`);
        const context = await assertImportResumeRead(run.open());
        const excluded = await inspectImportResumePending(crowi, context, owned.owned);
        const total = await inspectCutoverPending(crowi);
        // The interrupted Page's own rows are the only pending ones; without the exclusion they are counted.
        expect([name, excluded.total]).toEqual([name, 0]);
        expect([name, total.total > 0]).toEqual([name, true]);
        await resume(run, second);
        await raw('pages').deleteMany({ _id: oid(second.page.pageId) });
        await raw('revisions').deleteMany({ _id: oid(second.seed.revisionId) });
        await collectionOf('authorizationoperations').deleteMany({
          _id: oid((second.policy as { allocation: { operationId: string } }).allocation.operationId),
        });
        await collectionOf('authorizationauditevents').deleteMany({
          operationId: (second.policy as { allocation: { operationId: string } }).allocation.operationId,
        });
        await collectionOf('pageaccesspolicies').deleteMany({ scopeKey: `page:${second.page.pageId}` });
        await collectionOf('pageaccesssnapshotmanifests').deleteMany({
          policyId: oid((second.policy as { allocation: { policyId: string } }).allocation.policyId),
        });
        await collectionOf('pageaccessgrants').deleteMany({ policyId: oid((second.policy as { allocation: { policyId: string } }).allocation.policyId) });
      }
    });

    it('counts every foreign pending row, also past the listing limit', async () => {
      const { run, step } = await plan();
      await stopBefore(run, step, nthWrite('authorizationoperations'));
      const foreign = Array.from({ length: 201 }, () => ({
        _id: newId(),
        path: `/_crowi-internal/creation/${hexId()}`,
        creationReceipt: { command: 'import.page.create', state: 'prepared' },
      }));
      await raw('pages').insertMany(foreign);
      const owned = await readImportResumeOwnedRows(step, run.open());
      if (owned.kind !== 'owned') throw new Error(owned.kind);
      expect(owned.owned.pageIds).toEqual([step.page.pageId]);
      const report = await inspectImportResumePending(crowi, await assertImportResumeRead(run.open()), owned.owned);
      expect(report.counts['pending-creation']).toBe(201);
    });
  });

  describe('the accepted values (AC-3)', () => {
    const refuses = async (edit: (run: TestImportRun, step: PlannedPageCreation) => PlannedPageCreation | void, code = 'plan-value-invalid') => {
      const { run, step } = await plan();
      const changed = edit(run, step) ?? step;
      run.plan[0] = changed;
      await expect(run.execute(changed)).resolves.toMatchObject({ kind: 'conflict', code });
      await nothingWritten();
    };
    const link = { ref: 'link:1', revision: 'revision:1', location: {}, classification: 'source', targetRef: null, disposition: 'rewrite' } as never;

    it.each([
      ['an extra accepted link', (run: TestImportRun, step: PlannedPageCreation) => void run.links.set(step.seed.ref, [link])],
      [
        'a missing accepted link',
        (run: TestImportRun, step: PlannedPageCreation) => void run.prepared.set(step.seed.ref, { ...run.prepared.get(step.seed.ref)!, links: [link] }),
      ],
      [
        'a prepared path',
        (run: TestImportRun, step: PlannedPageCreation) => void run.prepared.set(step.seed.ref, { ...run.prepared.get(step.seed.ref)!, path: '/other' }),
      ],
      [
        'a prepared date',
        (run: TestImportRun, step: PlannedPageCreation) =>
          void run.prepared.set(step.seed.ref, { ...run.prepared.get(step.seed.ref)!, createdAt: '2000-01-01T00:00:00.000Z' }),
      ],
      [
        'an empty body',
        (run: TestImportRun, step: PlannedPageCreation) => void run.prepared.set(step.seed.ref, { ...run.prepared.get(step.seed.ref)!, body: '' }),
      ],
      ['a parent revision', (_run: TestImportRun, step: PlannedPageCreation) => ({ ...step, seed: { ...step.seed, parentRevisionId: hexId() } })],
      ['a later ordinal', (_run: TestImportRun, step: PlannedPageCreation) => ({ ...step, seed: { ...step.seed, sequence: 2 } })],
      ['another internal path', (_run: TestImportRun, step: PlannedPageCreation) => ({ ...step, page: { ...step.page, internalPath: '/x' } })],
      [
        'an allocation for another Page',
        (_run: TestImportRun, step: PlannedPageCreation) => ({
          ...step,
          policy: { ...(step.policy as any), allocation: { ...(step.policy as any).allocation, pageRef: 'page:other' } },
        }),
      ],
      ['a policy digest', (_run: TestImportRun, step: PlannedPageCreation) => ({ ...step, policy: { ...(step.policy as any), digest: 'a'.repeat(64) } })],
      [
        'a path that cannot be created',
        (run: TestImportRun, step: PlannedPageCreation) => {
          run.prepared.set(step.seed.ref, { ...run.prepared.get(step.seed.ref)!, path: '/_hidden' });
          return { ...step, page: { ...step.page, path: '/_hidden' } };
        },
      ],
    ] as const)('refuses %s before any write', async (_name, edit) => {
      await refuses(edit as never);
    });

    it('compares the accepted links with the prepared ones by every value and by their order', async () => {
      const other = { ...(link as object), ref: 'link:2' } as never;
      const links = (prepared: never[], accepted: never[]) => (run: TestImportRun, step: PlannedPageCreation) => {
        run.prepared.set(step.seed.ref, { ...run.prepared.get(step.seed.ref)!, links: prepared });
        run.links.set(step.seed.ref, accepted);
      };
      await refuses(links([link], [{ ...(link as object), targetRef: 'page:other' } as never]));
      await clear();
      await refuses(links([link, other], [other, link]));
      await clear();
      const { run, step } = await plan();
      links([link, other], [link, other])(run, step);
      await expect(run.execute(step)).resolves.toMatchObject({ kind: 'applied' });
    });

    it('refuses a coverage of another digest, a duplicated principal and an inherit scope that is not the parent scope', async () => {
      await refuses((run, step) => void run.coverage.set(step.page.pageId, { policyDigest: 'b'.repeat(64) as never, principals: [], everyoneLevel: 'none' }));
      await clear();
      await refuses((run, step) => {
        const principal = {
          userId: hexOf(actors.reader._id),
          expectedGeneration: 0,
          expectedRoleIds: [],
          expectedLevel: 'manage' as const,
          mode: 'active' as const,
        };
        run.coverage.set(step.page.pageId, {
          policyDigest: (step.policy as { digest: never }).digest,
          principals: [principal, principal],
          everyoneLevel: 'none',
        });
      });
      await clear();
      const { run, step } = await planOf('inherited policy');
      const scope = { ...step.parentScope, headRevision: hexId() };
      const changed: PlannedPageCreation = { ...step, policy: { kind: 'inherit', scope } };
      run.plan[0] = changed;
      await expect(run.execute(changed)).resolves.toMatchObject({ kind: 'conflict', code: 'plan-value-invalid' });
    });

    it('refuses an active user missing from the coverage, and an inherited head holding a binding the plan never named', async () => {
      const outsider = await makeUser(crowi);
      const { run, step } = await planOf('inherited policy');
      const coverage = await run.coverageOf(step.page.pageId);
      run.coverage.set(step.page.pageId, { ...coverage, principals: coverage.principals.filter((p) => p.userId !== hexOf(outsider._id)) });
      await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'page-access-mismatch' });
      await nothingWritten();

      await clear();
      const parent = new TestImportRun(crowi);
      const root = await parent.page({
        path: '/import/held',
        creatorId: actors.creator._id,
        own: [binding('user', actors.reader._id, 'manage'), binding('user', outsider._id, 'read')],
      });
      await parent.run(root);
      const child = await parent.page({ path: '/import/held/child', creatorId: actors.creator._id });
      // The digest the plan projected lacks the binding the head actually holds.
      const projected = canonicalizeBindings([{ principalType: 'user', principalId: hexOf(actors.reader._id), level: 'manage' }] as never).digest;
      const scope = { ...child.parentScope, manifestDigest: projected };
      const stale: PlannedPageCreation = { ...child, parentScope: scope, policy: { kind: 'inherit', scope } };
      parent.plan[1] = stale;
      await expect(parent.execute(stale)).resolves.toMatchObject({ kind: 'conflict', code: 'creation-scope-changed' });
      expect(await raw('pages').countDocuments({})).toBe(1);
    });

    it('keeps a suspended author, and copies only the declared values deterministically', async () => {
      const suspended = await makeUser(crowi, { status: crowi.model('User').STATUS_SUSPENDED });
      const { run, step } = await plan({ authorId: suspended._id });
      expect((await run.execute(step)).kind).toBe('applied');
      expect(hexOf((await pageOf(step))!.lastUpdateUser)).toBe(hexOf(suspended._id));

      const noisy = { ...step, extra: 'ignored', policy: { ...(step.policy as object), extra: 1 } } as unknown as PlannedPageCreation;
      expect(importCreationValuesOf(noisy, run.planDigest)).toEqual(importCreationValuesOf(step, run.planDigest));
      expect(Object.keys(importCreationValuesOf(noisy, run.planDigest).policy)).not.toContain('extra');
    });
  });

  describe('inheritance and twins (AC-10)', () => {
    it('inherits from an existing and a planned ancestor with a missing level between them', async () => {
      const run = new TestImportRun(crowi);
      const parent = await run.page({ path: '/import/parent', creatorId: actors.creator._id, own: own() });
      expect((await run.run(parent)).kind).toBe('applied');
      const child = await run.page({ path: '/import/parent/missing/child', creatorId: actors.creator._id });
      expect((await run.run(child)).kind).toBe('applied');
      const parentPolicy = (parent.policy as { allocation: { policyId: string } }).allocation.policyId;
      expect(hexOf((await pageOf(child))!.effectiveAccessPolicyId)).toBe(parentPolicy);
      expect(await raw('pages').countDocuments({ path: '/import/parent/missing' })).toBe(0);
      expect(await collectionOf('pageaccesspolicies').countDocuments({ scopeKey: { $ne: 'root' } })).toBe(1);
      expect(await collectionOf('authorizationoperations').countDocuments({})).toBe(1);
    });

    it('gives each of the two twins its own pointer, and a descendant the portal', async () => {
      const run = new TestImportRun(crowi);
      const portal = await run.page({ path: '/import/twin/', creatorId: actors.creator._id, own: [binding('user', actors.reader._id, 'manage')] });
      expect((await run.run(portal)).kind).toBe('applied');
      const ordinary = await run.page({ path: '/import/twin', creatorId: actors.creator._id, own: [binding('user', actors.creator._id, 'manage')] });
      expect((await run.run(ordinary)).kind).toBe('applied');
      const pointers = [hexOf((await pageOf(portal))!.effectiveAccessPolicyId), hexOf((await pageOf(ordinary))!.effectiveAccessPolicyId)];
      expect(new Set(pointers).size).toBe(2);
      const resolved = await resolveNearestAnchor(crowi, '/import/twin/child');
      expect(resolved.kind === 'ok' && hexOf(resolved.anchor.policy._id)).toBe(pointers[0]);
      await expect(run.execute(portal, 'verify')).resolves.toMatchObject({ kind: 'already-applied' });
    });
  });

  describe('the region (AC-11)', () => {
    const occupants: [string, (path: string) => Record<string, unknown>][] = [
      ['a draft', (path) => ({ path, status: 'draft' })],
      ['a trashed page', (path) => ({ path, status: 'deleted' })],
      ['a redirect', (path) => ({ path, redirectTo: '/elsewhere' })],
    ];

    it.each(occupants)('refuses %s at the path and leaves every ancestor as it was', async (_name, row) => {
      const ancestor = await raw('pages').insertOne({ path: '/imports', status: 'published', grant: 1 });
      const before = await raw('pages').findOne({ _id: ancestor.insertedId });
      const { run, step } = await plan();
      await raw('pages').insertOne(row(step.page.path));
      await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'page-path-conflict' });
      expect(await raw('revisions').countDocuments({})).toBe(0);
      expect(await raw('pages').findOne({ _id: ancestor.insertedId })).toEqual(before);
    });

    it('refuses another creation holding the internal path, or the creation id between two writes', async () => {
      for (const [at, patch] of [
        [1, (step: PlannedPageCreation) => ({ path: step.page.internalPath })],
        [2, (step: PlannedPageCreation) => ({ path: '/x', creationReceipt: { creationId: oid(step.page.creationId), state: 'prepared' } })],
      ] as const) {
        await clear();
        const { run, step } = await plan();
        let calls = 0;
        run.targetCheck = async () => {
          if (++calls === at) await raw('pages').insertOne(patch(step));
        };
        await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'page-path-conflict' });
        expect(await collectionOf('pageaccesspolicies').countDocuments({ scopeKey: { $ne: 'root' } })).toBeLessThanOrEqual(1);
        expect(await raw('pages').countDocuments({ 'creationReceipt.state': 'published' })).toBe(0);
      }
    });
  });

  describe('completed, current and future steps (AC-17)', () => {
    it('calls the scope changed only when its values differ, not when it cannot be judged', async () => {
      const legacy = await plan();
      setRequestAuthorityForTests(crowi, { mode: 'legacy', version: 1 });
      await expect(legacy.run.execute(legacy.step)).resolves.toMatchObject({ kind: 'conflict', code: 'page-permission-model-required' });
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      await nothingWritten();

      const unreadable = await plan();
      // An ancestor carrying no policy pointer cannot be stepped past under the model.
      await raw('pages').insertOne({ path: '/import', status: 'published', grant: 1 });
      await expect(unreadable.run.execute(unreadable.step)).resolves.toMatchObject({ kind: 'recovery-required', code: 'policy-snapshot-conflict' });
      await expect(checkPageCreationResume(unreadable.step, unreadable.run.open())).resolves.toMatchObject({
        kind: 'recovery-required',
        code: 'policy-snapshot-conflict',
      });
      expect(await raw('revisions').countDocuments({})).toBe(0);
    });

    it('says what stands in the way of a step the run has not reached', async () => {
      const { run, step } = await plan();
      run.completedSteps = -1;
      await raw('pages').insertOne({ path: step.page.path, status: 'published', grant: 1 });
      await expect(checkPageCreationResume(step, run.open())).resolves.toMatchObject({ kind: 'conflict', code: 'page-path-conflict' });
    });

    it.each(['own policy', 'inherited policy'] as const)('answers every observed state by the index (%s)', async (kind) => {
      const { run, step } = await planOf(kind);
      const check = () => checkPageCreationResume(step, run.open());
      await expect(check()).resolves.toEqual({ kind: 'untouched' });
      // A step the run has not reached: every reserved value must be absent.
      run.completedSteps = -1;
      await expect(check()).resolves.toEqual({ kind: 'untouched' });
      run.completedSteps = 0;

      await stopBefore(run, step, nthWrite('authorizationauditevents'));
      await expect(check()).resolves.toEqual({ kind: 'resumable' });
      await expect(run.execute(step, 'verify')).resolves.toMatchObject({ kind: 'recovery-required' });
      run.completedSteps = -1;
      await expect(check()).resolves.toMatchObject({ kind: 'conflict' });
      run.completedSteps = 1;
      await expect(check()).resolves.toMatchObject({ kind: 'conflict' });
      await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'receipt-conflict' });
      run.completedSteps = 0;

      await resume(run, step);
      const writes = interceptWrites();
      for (const completed of [0, 1]) {
        run.completedSteps = completed;
        await expect(check()).resolves.toEqual({ kind: 'complete' });
        for (const mode of ['apply', 'verify'] as const) await expect(run.execute(step, mode)).resolves.toMatchObject({ kind: 'already-applied' });
      }
      run.verifyOnly = true;
      await expect(run.execute(step)).resolves.toMatchObject({ kind: 'already-applied' });
      writes.restore();
      expect(writes.written).toEqual([]);

      await raw('pages').deleteOne({ _id: oid(step.page.pageId) });
      await expect(run.execute(step, 'verify')).resolves.toMatchObject({ kind: 'conflict' });
    });
  });

  describe('later versions (AC-18)', () => {
    /** A later planned version applied by hand: the next history ordinal on the same Page. */
    const appendVersion = async (step: PlannedPageCreation, sequence: number, seed: PlannedPageCreation['seed']) => {
      const next = { ...seed, revisionId: hexId(), sequence, authorId: hexOf(actors.reader._id), createdAt: `2019-04-0${sequence}T00:00:00.000Z` };
      await raw('revisions').insertOne({
        _id: oid(next.revisionId),
        page: oid(step.page.pageId),
        historySequence: sequence,
        createdAt: new Date(next.createdAt),
      });
      await raw('pages').updateOne(
        { _id: oid(step.page.pageId) },
        { $set: { revision: oid(next.revisionId), lastUpdateUser: oid(next.authorId), updatedAt: new Date(next.createdAt), historySequence: sequence } },
      );
      return next;
    };

    it('accepts the planned later versions, applied or in flight, and refuses a missing or unplanned one', async () => {
      const { run, step } = await plan();
      expect((await run.run(step)).kind).toBe('applied');
      const second = await appendVersion(step, 2, step.seed);
      const verify = () => run.execute(step, 'verify');
      // Not yet announced as a later version.
      await expect(verify()).resolves.toMatchObject({ kind: 'conflict', code: 'target-changed' });
      run.progress.set(step.page.pageId, { latestCompleted: second, nextInFlight: null });
      await expect(verify()).resolves.toMatchObject({ kind: 'already-applied' });
      run.progress.set(step.page.pageId, { latestCompleted: step.seed, nextInFlight: second });
      await expect(verify()).resolves.toMatchObject({ kind: 'already-applied' });
      run.progress.set(step.page.pageId, { latestCompleted: second, nextInFlight: { ...second, revisionId: hexId(), sequence: 3 } });
      await expect(verify()).resolves.toMatchObject({ kind: 'already-applied' });

      await raw('pages').updateOne({ _id: oid(step.page.pageId) }, { $set: { updatedAt: new Date() } });
      await expect(verify()).resolves.toMatchObject({ kind: 'conflict' });
      await raw('pages').updateOne({ _id: oid(step.page.pageId) }, { $set: { updatedAt: new Date(second.createdAt), historySequence: 4 } });
      await expect(verify()).resolves.toMatchObject({ kind: 'conflict' });
      await raw('pages').updateOne({ _id: oid(step.page.pageId) }, { $set: { historySequence: 2 } });
      run.progress.set(step.page.pageId, { latestCompleted: second, nextInFlight: null });
      await expect(verify()).resolves.toMatchObject({ kind: 'already-applied' });
      await raw('revisions').deleteOne({ _id: oid(second.revisionId) });
      await expect(verify()).resolves.toMatchObject({ kind: 'conflict' });
      await raw('revisions').deleteOne({ _id: oid(step.seed.revisionId) });
      await expect(verify()).resolves.toMatchObject({ kind: 'conflict' });
    });
  });

  describe('reports and limits (AC-27)', () => {
    it('reports only fixed codes and ids: no body, path, binding or driver message', async () => {
      const { run, step } = await plan();
      const warnings = captureWarnings();
      run.targetCheck = async () => {
        throw new Error(`driver said ${step.page.path} ${run.prepared.get(step.seed.ref)?.body}`);
      };
      const result = await run.execute(step);
      jest.restoreAllMocks();
      expect(result).toEqual({
        kind: 'recovery-required',
        code: 'storage-error',
        targetId: step.page.pageId,
        operationId: (step.policy as { allocation: { operationId: string } }).allocation.operationId,
      });
      const logged = inspect(warnings, { depth: 8 });
      for (const secret of [step.page.path, run.prepared.get(step.seed.ref)!.body, hexOf(actors.reader._id)]) expect(logged).not.toContain(secret);
    });

    it('refuses a snapshot above 256 bindings', async () => {
      const { run, step } = await plan();
      const many = Array.from({ length: 257 }, () => ({
        principalType: 'user' as const,
        principalId: new Types.ObjectId().toHexString(),
        level: 'read' as const,
      }));
      const changed = { ...step, policy: { ...(step.policy as object), bindings: many } } as unknown as PlannedPageCreation;
      run.plan[0] = changed;
      await expect(run.execute(changed)).resolves.toMatchObject({ kind: 'conflict', code: 'plan-value-invalid' });
      await nothingWritten();
    });
  });
});
