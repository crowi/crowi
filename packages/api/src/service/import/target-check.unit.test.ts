import type { AncestorFact, ImportRunTargetReader, RegionOccupant } from 'src/repository/import-plan-target-repository';
import { fakeTarget, hex, readerOf } from 'src/test/import-plan-fixtures';

import { buildImportSteps } from './plan-allocation';
import { ImportPlanError } from './plan-file';
import type { ImportPlan, TargetFacts } from './plan-types';
import { checkImportFixedTarget, findMissingImportPages, importPathTwins, judgeImportOccupants } from './target-check';

const occupant = (id: string, path: string, fields: Partial<RegionOccupant> = {}): RegionOccupant => ({
  id,
  path,
  authorizationPath: null,
  status: 'published',
  redirectTo: null,
  requestedPath: null,
  transitionOwner: null,
  ...fields,
});

const ancestor = (path: string, fields: Partial<AncestorFact> = {}): AncestorFact => ({
  ...occupant(hex(path.length), path),
  revision: null,
  currentRevision: null,
  accessGeneration: null,
  effectiveAccessPolicyId: null,
  ownedPolicy: null,
  ...fields,
});

const PAGES = [
  { ref: 'page/a', pageId: hex(1), path: '/imported', parent: null },
  { ref: 'page/b', pageId: hex(2), path: '/imported/b', parent: 'page/a' },
  { ref: 'page/c', pageId: hex(3), path: '/imported/c', parent: 'page/a' },
];

function planOf(facts: TargetFacts): ImportPlan {
  const plan = {
    runId: hex(9),
    prefix: '/imported',
    target: facts,
    people: [],
    roles: [],
    memberships: [],
    pages: PAGES,
    revisions: [],
    attachments: [],
  } as unknown as ImportPlan;
  return { ...plan, steps: buildImportSteps(plan) };
}

const above = [ancestor('/', { ownedPolicy: null })];
const plan = planOf({ ...fakeTarget().facts, ancestors: above });
const createIndexOf = (ref: string) => plan.steps.findIndex((step) => step.kind === 'page.create' && step.ref === ref);

describe('fixed target (AC-5)', () => {
  const reader = (overrides: Partial<ImportRunTargetReader> = {}, ancestors: AncestorFact[] = above): ImportRunTargetReader => {
    const state = fakeTarget();
    state.ancestors = ancestors;
    const base = readerOf(state);
    return {
      ...base,
      readFixedTargetFacts: (origins) => base.readTargetFacts(origins),
      assertNoPendingImportMigration: async () => {
        throw new Error('not part of the fixed state');
      },
      assertResumePending: async () => {
        throw new Error('not part of the fixed state');
      },
      readPathOccupants: async () => [],
      ...overrides,
    };
  };
  const failing = (error: Error) =>
    reader({
      readFixedTargetFacts: async () => {
        throw error;
      },
    });

  it('matches the accepted state, with or without pages the run put under the prefix', async () => {
    expect(await checkImportFixedTarget(plan, reader())).toEqual({ kind: 'matches' });
    const imported = [...above, ancestor('/imported'), ancestor('/imported/', { ownedPolicy: null })];
    expect(await checkImportFixedTarget(plan, reader({}, imported))).toEqual({ kind: 'matches' });
    expect(await checkImportFixedTarget(planOf({ ...plan.target, ancestors: imported }), reader())).toEqual({ kind: 'matches' });
  });

  it.each<[string, string, string]>([
    ['target-not-ready', 'activation', 'page-permission-model-required'],
    ['target-not-ready', 'gate', 'target-operation-busy'],
    ['target-not-ready', 'identity', 'target-changed'],
    ['target-not-ready', 'root', 'target-changed'],
    ['target-not-ready', 'everyone', 'target-changed'],
    ['target-not-ready', 'origin', 'target-changed'],
    ['mapping-invalid', 'origin', 'target-changed'],
  ])('reports %s (%s) as %s', async (code, reason, expected) => {
    expect(await checkImportFixedTarget(plan, failing(new ImportPlanError(code as never, reason)))).toEqual({ kind: 'refused', code: expected });
  });

  it.each<[string, Error]>([
    ['a read failure', new ImportPlanError('target-not-ready', 'read-failure')],
    ['a damaged ancestor', new ImportPlanError('target-not-ready', 'ancestor')],
    ['a reason outside the table', new ImportPlanError('target-not-ready', 'build')],
    ['another error', new Error('broken')],
  ])('throws %s on', async (_name, error) => {
    await expect(checkImportFixedTarget(plan, failing(error))).rejects.toBe(error);
  });

  it.each<[string, (facts: TargetFacts) => TargetFacts]>([
    ['installation', (facts) => ({ ...facts, identity: 'f'.repeat(64) })],
    ['build', (facts) => ({ ...facts, buildVersion: 'other' })],
    ['gate epoch', (facts) => ({ ...facts, gateEpoch: facts.gateEpoch + 1 })],
    ['upload limit', (facts) => ({ ...facts, upload: { ...facts.upload, maxBytes: 1 } })],
    ['storage', (facts) => ({ ...facts, storage: null })],
  ])('reports another %s as a changed target', async (_name, change) => {
    const changed = reader({ readFixedTargetFacts: async () => change(structuredClone(fakeTarget().facts)) });
    expect(await checkImportFixedTarget(plan, changed)).toEqual({ kind: 'refused', code: 'target-changed' });
  });

  it('reports a changed ancestor above the prefix', async () => {
    const moved = [ancestor('/', { effectiveAccessPolicyId: hex(5) })];
    expect(await checkImportFixedTarget(plan, reader({}, moved))).toEqual({ kind: 'refused', code: 'target-changed' });
  });
});

describe('import occupants (AC-6)', () => {
  const [a, b, c] = PAGES;
  const done = createIndexOf('page/b') + 1;
  const current = createIndexOf('page/c');
  const completed = [occupant(a.pageId, a.path), occupant(b.pageId, b.path)];
  const refusedFor = (id: string) => ({ kind: 'refused', code: 'page-path-conflict', targetId: id });

  it('allows the completed pages and whatever state the current page is in', () => {
    expect(judgeImportOccupants(plan, current, completed)).toEqual({ kind: 'matches' });
    for (const state of [{ status: 'wip' }, { status: 'draft' }, { transitionOwner: hex(7) }]) {
      expect(judgeImportOccupants(plan, current, [...completed, occupant(c.pageId, '/_crowi-internal/x', state)])).toEqual({ kind: 'matches' });
    }
    expect(judgeImportOccupants(plan, done, completed)).toEqual({ kind: 'matches' });
  });

  it.each<[string, Partial<RegionOccupant>]>([
    ['a draft', { status: 'draft' }],
    ['a work in progress', { status: 'wip' }],
    ['a redirect', { redirectTo: '/elsewhere' }],
    ['a trashed page', { path: '/trash/imported/b', status: 'deleted' }],
    ['a page in a transition', { transitionOwner: hex(7) }],
    ['a moved page', { path: '/imported/moved' }],
  ])('refuses a completed page that is now %s', (_name, state) => {
    expect(judgeImportOccupants(plan, current, [occupant(b.pageId, b.path, state)])).toEqual(refusedFor(b.pageId));
  });

  it('refuses a future page and a row of another id', () => {
    expect(judgeImportOccupants(plan, createIndexOf('page/b'), [occupant(c.pageId, c.path)])).toEqual(refusedFor(c.pageId));
    expect(judgeImportOccupants(plan, current, [...completed, occupant(hex(8), '/imported/b')])).toEqual(refusedFor(hex(8)));
  });

  it('lists the completed pages that are gone, in step order', () => {
    expect(findMissingImportPages(plan, current, completed)).toEqual([]);
    expect(findMissingImportPages(plan, current, [])).toEqual([
      { targetId: a.pageId, ref: a.ref, path: a.path },
      { targetId: b.pageId, ref: b.ref, path: b.path },
    ]);
    expect(findMissingImportPages(plan, createIndexOf('page/a'), [])).toEqual([]);
  });

  it('names both twins of a path', () => {
    expect(importPathTwins('/a/b')).toEqual(['/a/b', '/a/b/']);
    expect(importPathTwins('/a/b/')).toEqual(['/a/b', '/a/b/']);
  });
});
