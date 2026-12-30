/** A run stopped around any write of people, Roles or memberships is finished by the same plan. */
import { type Point, stepIndexOf, stopAndResume } from 'src/test/import-run-faults';
import {
  composeTestContext,
  createImportRunFixture,
  createImportRunWorld,
  type ImportRunBaseline,
  type ImportRunFixture,
  importRunPeople,
  readImportRunResult,
  removeImportRunFixture,
  reopenPageWrites,
  snapshotDatabase,
} from 'src/test/import-run-fixture';
import { applyImport } from './maintenance';
import type { StepKind } from './plan-types';

/** Without pages of its own, so that a resume of a person or a membership does not publish a tree of them. */
let fixture: ImportRunFixture;
let baseline: ImportRunBaseline;
let restore: () => Promise<void>;

beforeAll(async () => {
  fixture = await createImportRunFixture(await createImportRunWorld(), importRunPeople());
  restore = await snapshotDatabase();
  await expect(applyImport(fixture.input, composeTestContext())).resolves.toMatchObject({ kind: 'written' });
  baseline = await readImportRunResult(fixture);
  reopenPageWrites();
  await restore();
});
afterAll(() => removeImportRunFixture(fixture));
afterEach(async () => {
  jest.restoreAllMocks();
  reopenPageWrites();
  await restore();
});

const PEOPLE_KINDS: readonly StepKind[] = ['person.create', 'person.map', 'role.create', 'role.map', 'membership.add'];
const BOUNDARIES = ['before-step', 'after-step', 'recorded'] as const;

describe('the step boundaries (AC-9, AC-10)', () => {
  it.each(PEOPLE_KINDS.flatMap((kind) => BOUNDARIES.map((at) => [at, kind] as const)))('finishes a run stopped %s %s', async (at, kind) => {
    await stopAndResume(fixture, { at, index: stepIndexOf(fixture.plan, kind) }, baseline);
  });
});

describe('the writes inside a step (AC-9, AC-10)', () => {
  const around = (methods: readonly string[]): Point[] =>
    methods.flatMap((method) => (['before', 'after'] as const).map((when): Point => ({ at: 'port', port: 'people', method, when })));

  it.each(around(['insertPerson', 'appendPersonAudit']))('finishes a run stopped around %o', async (point) => {
    await stopAndResume(fixture, point, baseline);
  });

  const inside = (kind: StepKind, collection: string, method: string, when: 'before' | 'after' = 'before'): Point => ({
    at: 'write',
    collection,
    method,
    when,
    index: stepIndexOf(fixture.plan, kind),
  });

  it.each([
    ['role.create', 'roles', 'insertOne'],
    ['role.create', 'authorizationauditevents', 'updateOne'],
    ['membership.add', 'userauthorizationstates', 'insertOne'],
    ['membership.add', 'rolememberships', 'updateOne'],
    ['membership.add', 'authorizationauditevents', 'updateOne'],
  ] as const)('finishes a run whose %s failed writing %s', async (kind, collection, method) => {
    await stopAndResume(fixture, inside(kind, collection, method), baseline);
  });
});
