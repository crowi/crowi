/** A run stopped around any write of people, Roles, memberships or files is finished by the same plan. */
import { type Point, stepIndexOf, stopAndResume } from 'src/test/import-run-faults';
import {
  composeTestContext,
  createImportRunFixture,
  createImportRunWorld,
  type ImportRunBaseline,
  type ImportRunFixture,
  importRunPeople,
  importRunWithFile,
  readImportRunResult,
  removeImportRunFixture,
  reopenPageWrites,
  snapshotDatabase,
} from 'src/test/import-run-fixture';
import { applyImport } from './maintenance';
import type { StepKind } from './plan-types';

type Case = { fixture: ImportRunFixture; baseline: ImportRunBaseline };

/** Without pages of their own, so that a resume of a person or a membership does not publish a tree of them. */
let people: Case;
let file: Case;
let restore: () => Promise<void>;

beforeAll(async () => {
  const world = await createImportRunWorld();
  const fixtures = [await createImportRunFixture(world, importRunPeople()), await createImportRunFixture(world, importRunWithFile())];
  restore = await snapshotDatabase();
  const cases: Case[] = [];
  for (const fixture of fixtures) {
    await expect(applyImport(fixture.input, composeTestContext())).resolves.toMatchObject({ kind: 'written' });
    cases.push({ fixture, baseline: await readImportRunResult(fixture) });
    reopenPageWrites();
    await restore();
  }
  [people, file] = cases;
});
afterAll(async () => {
  await removeImportRunFixture(people.fixture);
  await removeImportRunFixture(file.fixture);
});
afterEach(async () => {
  jest.restoreAllMocks();
  reopenPageWrites();
  await restore();
});

const PEOPLE_KINDS: readonly StepKind[] = ['person.create', 'person.map', 'role.create', 'role.map', 'membership.add'];
const BOUNDARIES = ['before-step', 'after-step', 'recorded'] as const;

describe('the step boundaries (AC-9, AC-10)', () => {
  it.each(PEOPLE_KINDS.flatMap((kind) => BOUNDARIES.map((at) => [at, kind] as const)))('finishes a run stopped %s %s', async (at, kind) => {
    await stopAndResume(people.fixture, { at, index: stepIndexOf(people.fixture.plan, kind) }, people.baseline);
  });

  it.each(BOUNDARIES)('finishes a run stopped %s attachment.store', async (at) => {
    await stopAndResume(file.fixture, { at, index: stepIndexOf(file.fixture.plan, 'attachment.store') }, file.baseline);
  });
});

describe('the writes inside a step (AC-9, AC-10)', () => {
  const around = (port: 'attachment' | 'people', methods: readonly string[]): Point[] =>
    methods.flatMap((method) => (['before', 'after'] as const).map((when): Point => ({ at: 'port', port, method, when })));

  it.each(around('people', ['insertPerson', 'appendPersonAudit']))('finishes a run stopped around %o', async (point) => {
    await stopAndResume(people.fixture, point, people.baseline);
  });

  it.each(around('attachment', ['putOriginal', 'prepareDisplay', 'insert']))('finishes a run stopped around %o', async (point) => {
    await stopAndResume(file.fixture, point, file.baseline);
  });

  const inside = (kind: StepKind, collection: string, method: string, when: 'before' | 'after' = 'before'): Point => ({
    at: 'write',
    collection,
    method,
    when,
    index: stepIndexOf(people.fixture.plan, kind),
  });

  it.each([
    ['role.create', 'roles', 'insertOne'],
    ['role.create', 'authorizationauditevents', 'updateOne'],
    ['membership.add', 'userauthorizationstates', 'insertOne'],
    ['membership.add', 'rolememberships', 'updateOne'],
    ['membership.add', 'authorizationauditevents', 'updateOne'],
  ] as const)('finishes a run whose %s failed writing %s', async (kind, collection, method) => {
    await stopAndResume(people.fixture, inside(kind, collection, method), people.baseline);
  });
});

describe('stopping on request (AC-8)', () => {
  /** Aborts when the named call of the run port is made. */
  const abortingAt = (predicate: (method: string, completed: number) => boolean) => {
    const context = composeTestContext();
    const controller = new AbortController();
    let completed = 0;
    const runs = Object.fromEntries(
      Object.entries(context.runs).map(([name, method]) => [
        name,
        async (...args: unknown[]) => {
          const result = await (method as (...a: unknown[]) => Promise<unknown>)(...args);
          if (name === 'assertClaim') completed = (result as { completedSteps: number }).completedSteps;
          if (predicate(name, completed)) controller.abort(new Error('stopped by the operator'));
          return result;
        },
      ]),
    ) as unknown as typeof context.runs;
    return { context: { ...context, runs }, input: { ...file.fixture.input, stopSignal: controller.signal } };
  };

  const stopsAt = async (predicate: (method: string, completed: number) => boolean, stepIndex: number) => {
    const { context, input } = abortingAt(predicate);
    const result = await applyImport(input, context);
    expect(result).toMatchObject({ kind: 'stopped', code: 'interrupted', report: { lastStop: { stepIndex, code: 'interrupted' }, claim: null } });
    await expect(applyImport(file.fixture.input, context)).resolves.toMatchObject({ kind: 'written' });
  };

  it('stops before the first step when asked before it', async () => {
    await stopsAt((method) => method === 'claim' || method === 'insert', 0);
  });

  it('finishes the step it is writing, then stops', async () => {
    const index = stepIndexOf(file.fixture.plan, 'attachment.store');
    await stopsAt((method, completed) => method === 'assertClaim' && completed === index, index + 1);
  });

  it('stops between the leaves of the read-back of the whole run', async () => {
    const index = stepIndexOf(file.fixture.plan, 'run.verify');
    await stopsAt((method, completed) => method === 'assertClaim' && completed === index, index);
  });

  it('ignores a stop after the last record', async () => {
    const { context, input } = abortingAt((method) => method === 'finish');
    await expect(applyImport(input, context)).resolves.toMatchObject({ kind: 'written' });
  });
});
