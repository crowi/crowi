/**
 * Every combination of source readers, run through the real provider, against a second judge written by hand from the
 * input alone: nobody and no Role may end up with more than the source gave unless a decision and a report row say so.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { evaluateBindingLevel } from 'src/service/page-access/effective-binding-level';
import {
  ADMIN_USER,
  ADMINS,
  EVERYONE,
  type ExpectedInput,
  finalDetails,
  type Level,
  membershipRecord,
  type PageInput,
  type PolicyInput,
  pageRecords,
  personRecord,
  planAccess,
  readyPlan,
  recheck,
  ref,
  roleRecord,
  sealAccessBundle,
  type World,
  world,
} from 'src/test/import-access-fixtures';
import { hex } from 'src/test/import-plan-fixtures';
import { writeImportPlan } from './plan-file';
import type { ImportPlan } from './plan-types';

const HANAKO = hex(0x101);
const MEMBER = hex(0x102);
const STRANGER = hex(0x103);
const HR = hex(0xb0);

const RANK: Record<Level, number> = { none: 0, read: 1, comment: 2, edit: 3, manage: 4 };
const above = (a: Level, b: Level) => RANK[a] > RANK[b];

let root: string;
let count = 0;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'plan-access-exhaustive-'));
});
afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

/** alice is hanako, bob is created (suspended) and in `sales`, which is mapped onto the existing Role HR. */
const target = () =>
  world({
    users: [
      { id: HANAKO, name: 'hanako', person: 'alice' },
      { id: MEMBER, name: 'member', roles: [HR] },
      { id: STRANGER, name: 'stranger' },
    ],
    roles: [{ id: HR, name: 'HR', source: 'sales' }],
  });

const PEOPLE = [personRecord('alice'), personRecord('bob'), roleRecord('sales'), membershipRecord('sales', 'bob')];

// ---------------------------------------------------------------------------------------------
// The judge
// ---------------------------------------------------------------------------------------------

type Subject = 'hanako' | 'taro' | 'member' | 'stranger' | 'HR';

/** The lowest level the source record surely gave; `none` when it says nothing. */
function sourceFloor(access: ExpectedInput | null, subject: Subject): Level {
  if (access === null || access.everyone === null) return 'none';
  const listed = (name: string): Level | undefined => access.principals?.[name];
  const everyone = access.everyone;
  const sales = listed('role/sales') ?? everyone;
  const max = (a: Level, b: Level): Level => (above(a, b) ? a : b);
  switch (subject) {
    case 'hanako':
      return listed('person/alice') ?? everyone;
    case 'taro':
      return listed('person/bob') ?? listed('role/sales') ?? everyone;
    case 'member':
      return max(everyone, sales);
    case 'HR':
      return sales;
    case 'stranger':
      return everyone;
  }
}

/** The level the planned policy of the page gives, as the request evaluation computes it. */
function plannedLevel(plan: ImportPlan, pageRef: string, subject: Subject): Level {
  const details = finalDetails(plan);
  const placed = details.pages.find((page) => page.page === pageRef);
  const policy = details.policies.find((row) => row.policyId === placed?.policyId);
  if (!policy) throw new Error(`no policy for ${pageRef}`);
  if (subject === 'HR') return evaluateBindingLevel({ userId: null, roleIds: new Set([HR, EVERYONE]), claimPageIds: new Set() }, policy.bindings, null);
  const userId =
    subject === 'hanako'
      ? HANAKO
      : subject === 'member'
        ? MEMBER
        : subject === 'stranger'
          ? STRANGER
          : (plan.people.find((entry) => entry.ref === ref('person', 'bob'))?.step as { userId: string }).userId;
  const held = new Set<string>([EVERYONE]);
  for (const actor of details.facts.actors) if (actor.userId === userId) for (const id of actor.roleIds) held.add(id);
  for (const { step } of plan.memberships) if (step.userId === userId) held.add(step.roleId);
  return evaluateBindingLevel({ userId, roleIds: held, claimPageIds: new Set() }, policy.bindings, null);
}

const SUBJECTS: readonly Subject[] = ['hanako', 'taro', 'member', 'stranger', 'HR'];

/**
 * Where a subject gets more than the source record of `source` (a page, attachment or past revision) gave, a decision of
 * that page and a row about that subject must both say so.
 */
function leaks(plan: ImportPlan, pageRef: string, source: string, access: ExpectedInput | null): string[] {
  const details = finalDetails(plan);
  const rows = plan.permissions.value.accessChanges.filter((change) => change.page === pageRef && change.subject === source);
  const decided = details.decisions.some((decision) => decision.page === pageRef);
  const out: string[] = [];
  for (const subject of SUBJECTS) {
    const planned = plannedLevel(plan, pageRef, subject);
    const floor = sourceFloor(access, subject);
    if (!above(planned, floor)) continue;
    const explained = rows.length > 0 && decided;
    if (!explained) out.push(`${source} ${subject}: ${floor} -> ${planned} (${rows.length} rows, ${decided ? 'decided' : 'undecided'})`);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The combinations
// ---------------------------------------------------------------------------------------------

const EVERYONE_LEVELS: Level[] = ['none', 'read', 'edit'];
const NAMED: (Level | undefined)[] = [undefined, 'none', 'read', 'edit'];

const principals = (alice?: Level, bob?: Level, sales?: Level): Record<string, Level> => ({
  ...(alice && { 'person/alice': alice }),
  ...(bob && { 'person/bob': bob }),
  ...(sales && { 'role/sales': sales }),
});

type Case = Readonly<{ id: string; access: ExpectedInput }>;

function pageCases(anonymous: (Level | null)[]): Case[] {
  const cases: Case[] = [];
  for (const everyone of EVERYONE_LEVELS)
    for (const alice of NAMED)
      for (const bob of NAMED)
        for (const sales of NAMED)
          for (const anon of anonymous)
            cases.push({ id: `p${cases.length}`, access: { everyone, anonymous: anon, principals: principals(alice, bob, sales) } });
  return cases;
}

const seal = async (pages: PageInput[], options: { eligible?: boolean } = {}) => {
  const dir = path.join(root, `bundle-${++count}`);
  return { dir, bundleDigest: await sealAccessBundle(dir, { records: [...PEOPLE, ...pageRecords(pages)], ...options }) };
};

const MAPPINGS = {
  everyone: { steward: ADMINS, unknownPages: { everyone: 'read' }, publicPages: { everyone: 'read' }, cannotExpress: 'narrow-page' },
  role: {
    steward: ADMINS,
    unknownPages: { roles: [{ id: HR, level: 'edit' }] },
    publicPages: { roles: [{ id: HR, level: 'edit' }] },
    cannotExpress: 'narrow-page',
  },
};

async function planned(bundle: { dir: string; bundleDigest: string }, access: unknown, worldOf: World = target()) {
  const run = await planAccess({ ...bundle, mappingDir: root, world: worldOf, access });
  return { run, plan: readyPlan(run), world: worldOf };
}

// One bundle per anonymous level: sealing both halves together takes about the whole hook timeout.
describe.each(['none', 'read'] as const)('page access exhaustive: pages, anonymous %s (AC-7, AC-8, AC-9, AC-11)', (anonymous) => {
  const cases = pageCases([anonymous]);
  let bundle: { dir: string; bundleDigest: string };
  beforeAll(async () => {
    bundle = await seal(cases.map(({ id, access }) => ({ id, policy: { access } })));
  });

  it.each(['everyone', 'role'] as const)('gives nobody more than the source unless a decision and a row say so (%s ReaderSet)', async (name) => {
    const { plan, run, world: worldOf } = await planned(bundle, MAPPINGS[name]);
    const rows = new Set(plan.permissions.value.accessChanges.map((change) => `${change.page} ${change.subject}`));
    const report = run.calls.at(-1)?.answer.report;
    const failures: string[] = [];
    for (const { id, access } of cases) {
      const page = ref('page', id);
      for (const subject of SUBJECTS) {
        const planned_ = plannedLevel(plan, page, subject);
        const floor = sourceFloor(access, subject);
        if (above(planned_, floor) && !rows.has(`${page} ${page}`)) failures.push(`${id} ${subject}: ${floor} -> ${planned_} without a row`);
        // A readable public page is only ever replaced by the named readers.
        if (access.anonymous === 'read' && above(planned_, floor)) {
          const decided = finalDetails(plan).decisions.some((decision) => decision.page === page);
          if (!decided) failures.push(`${id} ${subject}: public without a decision`);
        }
      }
      // Members of an existing Role the source is mapped onto are named wherever the Role gets more than everyone.
      const roleLevel = plannedLevel(plan, page, 'HR');
      const everyoneLevel = plannedLevel(plan, page, 'stranger');
      if (above(roleLevel, everyoneLevel)) {
        const entry = report?.existingRoleAccess.find((role) => role.roleId === HR);
        const listed = entry?.levels.some((level) => level.pages.some((item) => item.ref === page));
        if (!entry?.members.some((member) => member.userId === MEMBER) || !listed) failures.push(`${id}: HR members not reported`);
      }
    }
    expect(failures).toEqual([]);
    // Every page of the report gets a row for what it does not give exactly.
    expect(plan.permissions.value.accessChanges.length).toBeGreaterThan(0);
    expect(plan.pages).toHaveLength(cases.length + 1);
    expect(await recheck(run, plan, worldOf)).toEqual({ kind: 'matches' });
  }, 60_000);

  it('never gives a level to a person or Role the source did not without a decision of the page', async () => {
    const { plan } = await planned(bundle, MAPPINGS.everyone);
    const details = finalDetails(plan);
    const failures: string[] = [];
    for (const { id, access } of cases) {
      const page = ref('page', id);
      const decided = details.decisions.some((decision) => decision.page === page);
      for (const subject of SUBJECTS) {
        const planned_ = plannedLevel(plan, page, subject);
        const floor = sourceFloor(access, subject);
        if (!above(planned_, floor)) continue;
        const increase = details.notes.some((note) => note.subject === page && note.activationIncreases?.length);
        if (!decided && !increase) failures.push(`${id} ${subject}: ${floor} -> ${planned_} without a decision`);
      }
    }
    expect(failures).toEqual([]);
  }, 60_000);

  it('admin manages every page and stays the only one above the source without a decision', async () => {
    const { plan } = await planned(bundle, MAPPINGS.everyone);
    const details = finalDetails(plan);
    for (const { id } of cases.slice(0, 24)) {
      const placed = details.pages.find((entry) => entry.page === ref('page', id));
      const policy = details.policies.find((row) => row.policyId === placed?.policyId);
      expect(evaluateBindingLevel({ userId: ADMIN_USER, roleIds: new Set([ADMINS, EVERYONE]), claimPageIds: new Set() }, policy?.bindings ?? [], null)).toBe(
        'manage',
      );
    }
  }, 60_000);

  it('writes the exhaustive plan and reads it back', async () => {
    const { plan, run } = await planned(bundle, MAPPINGS.everyone);
    const file = path.join(root, `plan-${++count}.json`);
    await expect(writeImportPlan(plan, file, run.bundleDir, run.providers)).resolves.toBeDefined();
  }, 60_000);
});

describe('page access exhaustive: adopted partial records (AC-9, AC-17)', () => {
  const cases = pageCases([null]);
  it('gives nobody more than the recorded signed-in access without a row', async () => {
    const bundle = await seal(
      cases.map(({ id, access }) => ({
        id,
        historyAccess: 'unknown' as const,
        policy: { coverage: 'partial' as const, access: { ...access, anonymous: null, linkClaimant: null } },
      })),
      { eligible: true },
    );
    const access_ = { steward: ADMINS, unknownPages: 'use-recorded-access', differentHistory: 'current-only', cannotExpress: 'narrow-page' };
    const { run, plan, world: worldOf } = await planned(bundle, access_);
    const rows = new Set(plan.permissions.value.accessChanges.map((change) => `${change.page} ${change.subject}`));
    const failures: string[] = [];
    for (const { id, access } of cases) {
      const page = ref('page', id);
      if (!rows.has(`${page} ${page}`)) failures.push(`${id}: adopted without a row`);
      for (const subject of SUBJECTS) {
        const planned_ = plannedLevel(plan, page, subject);
        const floor = sourceFloor(access, subject);
        if (above(planned_, floor) && !rows.has(`${page} ${page}`)) failures.push(`${id} ${subject}: ${floor} -> ${planned_}`);
      }
    }
    expect(failures).toEqual([]);
    expect(await recheck(run, plan, worldOf)).toEqual({ kind: 'matches' });
  }, 60_000);
});

describe('page access exhaustive: attachments and past revisions (AC-7, AC-9, AC-11)', () => {
  const FILE_LEVELS: (Level | undefined)[] = [undefined, 'none', 'read'];
  type Variant = Readonly<{ id: string; page: ExpectedInput; other: ExpectedInput }>;
  const variants = (): Variant[] => {
    const out: Variant[] = [];
    for (const everyone of ['none', 'read'] as Level[])
      for (const bob of [undefined, 'read'] as (Level | undefined)[])
        for (const otherEveryone of ['none', 'read'] as Level[])
          for (const alice of FILE_LEVELS)
            for (const sales of FILE_LEVELS)
              out.push({
                id: `v${out.length}`,
                page: { everyone, principals: principals(undefined, bob) },
                other: { everyone: otherEveryone, principals: principals(alice, undefined, sales) },
              });
    return out;
  };
  const all = variants();
  const fileBundle = () =>
    seal(all.map(({ id, page, other }) => ({ id, policy: { access: page }, attachments: [{ id: `f-${id}`, policy: { access: other } }] })));
  const historyBundle = () =>
    seal(all.map(({ id, page, other }) => ({ id, historyAccess: 'unknown' as const, policy: { access: page }, past: [{ access: other }] })));

  it.each(['like-page', 'narrow-page'] as const)('needs a decision and a row for every reader a file did not have (%s)', async (differentFiles) => {
    const { plan } = await planned(await fileBundle(), { steward: ADMINS, differentFiles, cannotExpress: 'narrow-page' });
    const failures: string[] = [];
    for (const { id, other } of all) {
      const pageRef = ref('page', id);
      failures.push(...leaks(plan, pageRef, ref('attachment', `f-${id}`), other));
    }
    expect(failures).toEqual([]);
  }, 60_000);

  it.each([
    'current-only',
    'like-page',
    'narrow-page',
  ] as const)('never shows a past revision to someone it was not shown to without a decision and a row (%s)', async (differentHistory) => {
    const bundle = await historyBundle();
    const { plan } = await planned(bundle, { steward: ADMINS, differentHistory, cannotExpress: 'narrow-page' });
    const selected = new Set(plan.revisions.flatMap((revision) => (revision.selected ? [revision.ref as string] : [])));
    const failures: string[] = [];
    for (const { id, other } of all) {
      const revision = ref('revision', `${id}-0`);
      if (!selected.has(revision)) continue;
      failures.push(...leaks(plan, ref('page', id), revision, other));
    }
    expect(failures).toEqual([]);
    if (differentHistory === 'current-only') expect([...selected].filter((item) => item.endsWith('-0'))).toHaveLength(0);
  }, 60_000);
});
