import { sha256Hex } from 'src/models/authorization-model-support';
import { canonicalizeBindings } from 'src/models/page-access-canonical';
import { checkPageCreationResume, type PlannedPageCreation, readImportResumeOwnedRows } from 'src/service/import/page-publication';
import { hexOf } from 'src/test/authorization-fixtures';
import { hexId, type TestImportRun } from 'src/test/import-fixtures';
import {
  INHERIT,
  interceptWrites,
  nthWrite,
  OWN,
  type PageCreationActors,
  pageCreationWorld,
  registerPageCreationHooks,
  type Written,
} from 'src/test/import-page-helpers';

/** The resume table of an imported Page's creation: every stop point, and every value that differs from preparation. */

describe('imported page creation: resume table', () => {
  const actors = {} as PageCreationActors;
  const world = pageCreationWorld(actors);
  const { plan, planOf, counts, expectDone, resume, stopBefore, clear } = world;
  registerPageCreationHooks(actors);

  it.each([OWN, INHERIT])('publishes once and answers already-applied to a second run (%s)', async (kind) => {
    const { run, step } = await planOf(kind);
    expect(await run.execute(step)).toEqual({
      kind: 'applied',
      targetId: step.page.pageId,
      operationId: step.policy.kind === 'own' ? step.policy.allocation.operationId : step.page.creationId,
    });
    await expectDone(run, step);
    const writes = interceptWrites();
    expect((await run.execute(step)).kind).toBe('already-applied');
    expect((await run.execute(step, 'verify')).kind).toBe('already-applied');
    run.completedSteps = 1;
    expect((await run.execute(step, 'verify')).kind).toBe('already-applied');
    writes.restore();
    expect(writes.written).toEqual([]);
  });

  it.each([OWN, INHERIT])('resumes from a failure just before and just after every write (%s)', async (kind) => {
    const first = await planOf(kind);
    const trace = interceptWrites();
    expect((await first.run.execute(first.step)).kind).toBe('applied');
    trace.restore();
    const total = trace.written.length;
    expect(total).toBeGreaterThanOrEqual(kind === OWN ? 12 : 6);

    for (let at = 1; at <= total; at++) {
      for (const when of ['before', 'after', 'lost-ack'] as const) {
        await clear();
        const { run, step } = await planOf(kind);
        const failure = interceptWrites({ at, when });
        await run.execute(step).finally(failure.restore);
        const point = `${when} write ${at} (${failure.written[at - 1]?.collection}.${failure.written[at - 1]?.method})`;
        await resume(run, step).catch((err) => {
          throw new Error(`${point}: ${(err as Error).message}`);
        });
        await expectDone(run, step).catch((err) => {
          throw new Error(`${point}: ${(err as Error).message}`);
        });
        expect([point, (await run.execute(step)).kind]).toEqual([point, 'already-applied']);
      }
    }
  });

  /** One value of the accepted plan differs from what preparation fixed. */
  const changes: [string, (run: TestImportRun, step: PlannedPageCreation) => PlannedPageCreation | { planDigest: string }][] = [
    [
      'the permission',
      (_run, step) => {
        const bindings = [{ principalType: 'user' as const, principalId: hexOf(actors.reader._id), level: 'read' as const }];
        const canonical = canonicalizeBindings(bindings as never);
        return { ...step, policy: { ...(step.policy as any), bindings: canonical.sorted, digest: canonical.digest } };
      },
    ],
    ['the page date', (_run, step) => ({ ...step, page: { ...step.page, createdAt: '2019-03-04T05:06:07.009Z' } })],
    [
      'the version date',
      (run, step) => {
        const seed = { ...step.seed, createdAt: '2019-03-05T06:07:08.010Z' };
        run.prepared.set(seed.ref, { ...run.prepared.get(seed.ref)!, createdAt: seed.createdAt });
        return { ...step, seed };
      },
    ],
    [
      'the author',
      (run, step) => {
        const seed = { ...step.seed, authorId: hexOf(actors.reader._id) };
        run.prepared.set(seed.ref, { ...run.prepared.get(seed.ref)!, authorId: seed.authorId });
        return { ...step, seed };
      },
    ],
    ['the creator', (_run, step) => ({ ...step, page: { ...step.page, creatorId: hexOf(actors.reader._id) } })],
    [
      'the path',
      (run, step) => {
        const page = { ...step.page, path: '/import/elsewhere' };
        run.prepared.set(step.seed.ref, { ...run.prepared.get(step.seed.ref)!, path: page.path });
        return { ...step, page };
      },
    ],
    [
      'the body',
      (run, step) => {
        const body = 'a different body';
        const contribution = { ...step.body, bodySha256: sha256Hex(body), bodyBytes: Buffer.byteLength(body) };
        run.prepared.set(step.seed.ref, { ...run.prepared.get(step.seed.ref)!, body, contribution });
        return { ...step, body: contribution };
      },
    ],
    ['the plan digest', () => ({ planDigest: 'c'.repeat(64) })],
  ];

  const stops: [string, (written: Written[]) => number][] = [
    ['prepared (R-3)', nthWrite('authorizationoperations')],
    ['headed (R-5)', (written) => written.map((w) => w.collection).lastIndexOf('pageaccesspolicies') + 2],
    ['published, not yet numbered (R-6)', (written) => nthWrite('pages', 3)(written)],
    ['numbered, not yet audited (R-7)', nthWrite('authorizationauditevents')],
  ];

  describe.each(stops)('a run stopped %s', (_stopName, stop) => {
    it.each(changes)('is refused when %s differs, writes nothing, and completes with the accepted plan', async (_name, change) => {
      const { run, step } = await plan();
      await stopBefore(run, step, stop);
      const before = await counts();
      const prepared = run.prepared.get(step.seed.ref)!;

      const changed = change(run, step);
      let attempt: PlannedPageCreation = step;
      if ('planDigest' in changed) Object.assign(run, { planDigest: changed.planDigest });
      else {
        attempt = changed;
        run.plan[0] = attempt;
      }
      const writes = interceptWrites();
      const refused = await run.execute(attempt);
      const resumeCheck = await checkPageCreationResume(attempt, run.open());
      const ownedRows = await readImportResumeOwnedRows(attempt, run.open());
      writes.restore();
      for (const answer of [refused, resumeCheck, ownedRows]) expect(answer).toMatchObject({ kind: 'conflict', code: 'receipt-conflict' });
      expect(writes.written).toEqual([]);
      expect(await counts()).toEqual(before);

      Object.assign(run, { planDigest: 'b'.repeat(64) });
      run.plan[0] = step;
      run.prepared.set(step.seed.ref, prepared);
      await resume(run, step);
      await expectDone(run, step);
    });
  });
});
