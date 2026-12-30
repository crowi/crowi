import { buildImportRunBound, importRunIdentityOf } from './import-run-bound';
import { buildImportSteps } from './plan-allocation';
import type { ImportPlan, StepKind } from './plan-types';

const DIGEST = 'a'.repeat(64);

/** Only what the two functions read: one of every step kind, two of them about a name that looks like an address. */
function mixedPlan(): ImportPlan {
  const person = (ref: string, userId: string, name: string, kind: 'person.create' | 'person.map') => ({
    ref,
    step: kind === 'person.create' ? { kind, userId, name } : { kind, expected: { userId, name } },
  });
  const revision = (ref: string, pageRef: string, sequence: number) => ({ ref, pageRef, sequence, selected: true, revisionId: ref });
  const plan = {
    runId: 'run-1',
    prefix: '/imported',
    adapter: { name: 'api', version: '1' },
    sourceIdentityDigest: 'b'.repeat(64),
    bundleDigest: 'c'.repeat(64),
    people: [person('person/a', 'u1', 'Alice', 'person.create'), person('person/b', 'u2', 'bob@example.invalid', 'person.map')],
    roles: [
      { ref: 'role/a', step: { kind: 'role.create', roleId: 'r1', displayName: 'Editors' } },
      { ref: 'role/b', step: { kind: 'role.map', expected: { roleId: 'r2', displayName: 'ops@example.invalid' } } },
    ],
    memberships: [{ ref: 'roleMembership/a', step: { userId: 'u1', roleId: 'r1', role: { displayName: 'Editors' } } }],
    pages: [
      { ref: 'page/a', pageId: 'p1', path: '/imported/a', parent: null },
      { ref: 'page/b', pageId: 'p2', path: '/imported/b', parent: null },
    ],
    revisions: [revision('revision/a1', 'page/a', 1), revision('revision/b1', 'page/b', 1), revision('revision/b2', 'page/b', 2)],
    attachments: [{ ref: 'attachment/a', pageRef: 'page/a', attachmentId: 'f1' }],
  } as unknown as ImportPlan;
  return { ...plan, steps: buildImportSteps(plan) };
}

const plan = mixedPlan();
const row = (completedSteps: number) => ({ runId: plan.runId, planDigest: DIGEST, completedSteps });
const boundAt = (completedSteps: number, stepIndex: number | null = null) => buildImportRunBound(plan, DIGEST, row(completedSteps), stepIndex);
const stepOf = (kind: StepKind, ref: string) => plan.steps.findIndex((step) => step.kind === kind && step.ref === ref);
const ZERO = { people: 0, roles: 0, memberships: 0, pages: 0, revisions: 0, files: 0 };

describe('import run bound (AC-3)', () => {
  it('gives the identity and summary of the plan', () => {
    expect(importRunIdentityOf(plan, DIGEST, 'build-1')).toEqual({
      runId: plan.runId,
      sourceIdentityDigest: plan.sourceIdentityDigest,
      bundleDigest: plan.bundleDigest,
      planDigest: DIGEST,
      buildVersion: 'build-1',
      summary: {
        prefix: '/imported',
        adapter: { name: 'api', version: '1' },
        totalSteps: plan.steps.length,
        counts: { people: 2, roles: 2, memberships: 1, pages: 2, revisions: 3, files: 1 },
      },
    });
  });

  it('counts the completed steps for every prefix of the plan', () => {
    const added: Partial<Record<StepKind, (keyof typeof ZERO)[]>> = {
      'person.create': ['people'],
      'person.map': ['people'],
      'role.create': ['roles'],
      'role.map': ['roles'],
      'membership.add': ['memberships'],
      'attachment.store': ['files'],
      'page.create': ['pages', 'revisions'],
      'revision.append': ['revisions'],
    };
    const done = { ...ZERO };
    for (let completed = 0; completed <= plan.steps.length; completed++) {
      const counts = boundAt(completed)?.counts;
      expect(Object.fromEntries(Object.entries(counts ?? {}).map(([kind, value]) => [kind, value.done]))).toEqual(done);
      for (const kind of added[plan.steps[completed]?.kind as StepKind] ?? []) done[kind] += 1;
    }
    expect(done).toEqual({ people: 2, roles: 2, memberships: 1, pages: 2, revisions: 3, files: 1 });
    // A page with one revision counts it as soon as it is created.
    expect(boundAt(stepOf('page.create', 'page/a') + 1)?.counts).toMatchObject({ pages: { done: 1 }, revisions: { done: 1, total: 3 } });
  });

  it.each<[StepKind, string, Record<string, string | null>]>([
    ['person.create', 'person/a', { targetId: 'u1', name: 'Alice' }],
    ['person.map', 'person/b', { targetId: 'u2', name: null }],
    ['role.create', 'role/a', { targetId: 'r1', roleName: 'Editors' }],
    ['role.map', 'role/b', { targetId: 'r2', roleName: null }],
    ['membership.add', 'roleMembership/a', { targetId: 'u1', name: 'Alice', roleName: 'Editors' }],
    ['attachment.store', 'attachment/a', { targetId: 'f1', path: '/imported/a' }],
    ['page.create', 'page/a', { targetId: 'p1', path: '/imported/a' }],
    ['revision.append', 'revision/b2', { targetId: 'revision/b2', path: '/imported/b' }],
    ['page.verify', 'page/b', { targetId: 'p2', path: '/imported/b' }],
  ])('names the subject of a %s step', (kind, ref, expected) => {
    expect(boundAt(0, stepOf(kind, ref))?.subject).toEqual({ path: null, name: null, roleName: null, ...expected });
  });

  it('has no subject for the run check, no step or a step out of range', () => {
    for (const stepIndex of [stepOf('run.verify', 'helper/run'), null, -1, plan.steps.length]) expect(boundAt(0, stepIndex)?.subject).toBeNull();
  });

  it('gives nothing for a row of another run or plan', () => {
    expect(buildImportRunBound(plan, DIGEST, { ...row(1), runId: 'other' }, 0)).toBeUndefined();
    expect(buildImportRunBound(plan, DIGEST, { ...row(1), planDigest: 'd'.repeat(64) }, 0)).toBeUndefined();
  });
});
