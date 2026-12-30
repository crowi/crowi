import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ImportRecord } from '@crowi/import-contract';
import {
  ADMIN_USER,
  ADMINS,
  EVERYONE,
  actorFact,
  finalDetails,
  membershipRecord,
  type PageInput,
  pageRecords,
  personRecord,
  planAccess,
  readyPlan,
  recheck,
  ref,
  roleRecord,
  type SealOptions,
  sealAccessBundle,
  type World,
  world,
} from 'src/test/import-access-fixtures';
import { digestOf, hex } from 'src/test/import-plan-fixtures';
import { note } from '../../../../import-contract/src/__fixtures__/sources/shared';
import * as computation from './access-computation';
import type { StoredAccessFacts } from './access-verification';
import { parseAttachmentContributions, planImportAttachments } from './attachment-preparation';
import { verifyStoredImportAccess } from './plan-access';
import { AccessBudget } from './plan-access-input';
import { existingIncreasesOf } from './plan-access-summary';
import { writeImportPlan } from './plan-file';
import type { ImportPlan } from './plan-types';

const HANAKO = hex(0x101);
const HR = hex(0xb0);
const POLICY = hex(0x500);
const HEAD = hex(0x700);

let root: string;
let count = 0;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'plan-access-planner-'));
});
afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const PEOPLE: ImportRecord[] = [personRecord('alice'), personRecord('taro')];

const bundleOf = async (pages: PageInput[], records: ImportRecord[] = PEOPLE, options: Omit<SealOptions, 'records'> = {}) => {
  const dir = path.join(root, `bundle-${++count}`);
  return { dir, bundleDigest: await sealAccessBundle(dir, { records: [...records, ...pageRecords(pages)], ...options }) };
};

const hanako = (extra: Parameters<typeof world>[0] = {}) => world({ users: [{ id: HANAKO, name: 'hanako', person: 'alice' }], ...extra });

const run = (bundle: { dir: string; bundleDigest: string }, access: unknown, worldOf: World = hanako(), extra: object = {}) =>
  planAccess({ ...bundle, mappingDir: root, world: worldOf, access, ...extra });

const issuesOf = (result: Awaited<ReturnType<typeof run>>['result']) => ('report' in result ? result.report.issues : []);
const codesOf = (result: Awaited<ReturnType<typeof run>>['result']) =>
  issuesOf(result).map(({ code, reason, field }) => ({ code, ...(reason && { reason }), ...(field && { field }) }));
const reportOf = (planned: Awaited<ReturnType<typeof run>>) => planned.calls.at(-1)?.answer.report;

const onlyAlice = { access: { everyone: 'none' as const, principals: { 'person/alice': 'read' as const } } };
const both = { access: { everyone: 'none' as const, principals: { 'person/alice': 'read' as const, 'person/taro': 'read' as const } } };

/** What the writer would have stored for a plan. */
function storedFacts(plan: ImportPlan): StoredAccessFacts {
  const details = finalDetails(plan);
  const synthetic = plan.roles.flatMap((entry) => (entry.step.kind === 'role.create' ? [entry.step] : []));
  const actors = details.facts.actors.map((actor) => ({ ...actor }));
  for (const entry of plan.people) {
    if (entry.step.kind !== 'person.create') continue;
    actors.push(actorFact(entry.step.userId, entry.step.name, [], 3));
  }
  for (const { step } of plan.memberships) {
    const at = actors.findIndex((actor) => actor.userId === step.userId);
    actors[at] = { ...actors[at], roleIds: [...new Set([...actors[at].roleIds, step.roleId])].sort(), generation: step.after.generation };
  }
  const slots = new Map(plan.permissions.value.explicitPolicies.map((policy) => [policy.policyId, policy]));
  const pageByRef = new Map(details.pages.map((page) => [page.page as string, page]));
  return {
    actors,
    roles: [
      ...details.facts.roles,
      ...synthetic.map((step) => ({
        roleId: step.roleId,
        name: step.displayName,
        stateRevision: step.stateRevision,
        membership: 'explicit' as const,
        protected: false,
      })),
    ],
    policies: details.policies.map((policy) => ({
      policyId: policy.policyId,
      headRevision: slots.get(policy.policyId)?.headRevision as string,
      authorizationEpoch: 1,
      anchorPageId: pageByRef.get(slots.get(policy.policyId)?.pageRef as string)?.pageId as string,
      digest: policy.bindingDigest,
      bindings: policy.bindings,
    })),
    pages: details.pages.map(({ page, pageId, policyId, own, anchorPageId }) => ({ ref: page, pageId, policyId, own, anchorPageId })),
  };
}

describe('history selections and selected revisions (AC-5)', () => {
  const past = [{ access: { everyone: 'none' as const, principals: { 'person/alice': 'read' as const } } }];

  it.each(['current-only', 'like-page', 'narrow-page'] as const)('passes the planner checks under %s, with and without the helper root', async (choice) => {
    const bundle = await bundleOf([
      { id: 'a', historyAccess: 'unknown', past },
      { id: 'b', historyAccess: 'unknown' },
    ]);
    const access = { steward: ADMINS, differentHistory: choice, cannotExpress: 'narrow-page' };
    const planned = await run(bundle, access);
    const plan = readyPlan(planned);
    const selections = plan.permissions.value.historySelections;
    expect(selections.map((selection) => selection.page)).toEqual([ref('page', 'a'), ref('page', 'b')]);
    expect(selections.every((selection) => selection.diagnosticIds.length === 1)).toBe(true);
    expect(selections.map((selection) => selection.approval)).toEqual(
      choice === 'current-only'
        ? ['exclude-history', 'exclude-history']
        : choice === 'like-page'
          ? ['expose-history', 'expose-history']
          : ['narrow-page', 'narrow-page'],
    );
    expect(plan.permissions.value.selectedRevisionRefs).toContain('helper/revision/root');
    expect(plan.permissions.value.selectedRevisionRefs.includes(ref('revision', 'a-0'))).toBe(choice !== 'current-only');
    expect(await recheck(planned, plan, hanako())).toEqual({ kind: 'matches' });
  });

  it('names both history diagnostics of a page, and selects no helper revision when a page is the root', async () => {
    const second = note('history-access:a:again', {
      subject: 'history-access',
      scope: 'entity',
      information: 'missing',
      disposition: 'requires-decision',
      sourceRef: ref('page', 'a'),
    });
    const bundle = await bundleOf([{ id: 'a', historyAccess: 'unknown', past }], [...PEOPLE, second]);
    const planned = await run(bundle, { steward: ADMINS, differentHistory: 'like-page' }, hanako(), {
      mapping: { rootPage: ref('page', 'a'), helperAuthor: undefined },
    });
    const plan = readyPlan(planned);
    expect(plan.permissions.value.historySelections).toEqual([
      { page: ref('page', 'a'), choice: 'all', approval: 'expose-history', diagnosticIds: ['history-access:a', 'history-access:a:again'] },
    ]);
    expect(plan.permissions.value.selectedRevisionRefs).toEqual([ref('revision', 'a-0'), ref('revision', 'a-1')]);
    expect(plan.permissions.value.resolvedDecisionIds).toEqual(['history-access:a', 'history-access:a:again']);
    expect(await recheck(planned, plan, hanako())).toEqual({ kind: 'matches' });
  });

  it('takes approval none for a page read like its current version with no past one', async () => {
    const bundle = await bundleOf([{ id: 'a' }]);
    const planned = await planAccess({
      ...bundle,
      mappingDir: root,
      world: hanako(),
      access: { steward: ADMINS },
    });
    const plan = readyPlan(planned);
    expect(plan.permissions.value.historySelections).toEqual([{ page: ref('page', 'a'), choice: 'all', approval: 'none', diagnosticIds: [] }]);
  });
});

describe('synthetic Roles across the two calls (AC-6, AC-7)', () => {
  const pages: PageInput[] = [
    { id: 'x', policy: both },
    { id: 'y', policy: both },
    { id: 'z', policy: { access: { everyone: 'none', principals: { 'person/taro': 'edit', 'person/bob': 'edit' } } } },
  ];

  it('asks for the same Roles twice, one per set of people, and links them to the planned ids', async () => {
    const bundle = await bundleOf(pages, [...PEOPLE, personRecord('bob')]);
    const planned = await run(bundle, { steward: ADMINS });
    const plan = readyPlan(planned);
    expect(planned.calls).toHaveLength(2);
    expect(finalDetails(plan).syntheticRoles).toHaveLength(2);
    const [first] = planned.calls;
    expect(first.answer.kind).toBe('complete');
    expect(plan.roles.filter((entry) => entry.ref.startsWith('helper/role/'))).toHaveLength(2);
    expect(finalDetails(plan).proofSubjects.roleIds).toEqual(expect.arrayContaining(plan.roles.map((entry) => (entry.step as { roleId: string }).roleId)));
    const file = path.join(root, `plan-${++count}.json`);
    await expect(writeImportPlan(plan, file, bundle.dir, planned.providers)).resolves.toBeDefined();
    expect(await recheck(planned, plan, hanako())).toEqual({ kind: 'matches' });
  });

  it('plans a synthetic Role whose name an existing Role holds under another name, and re-checks', async () => {
    const bundle = await bundleOf(pages.slice(0, 1), [...PEOPLE, personRecord('bob')]);
    const first = readyPlan(await run(bundle, { steward: ADMINS }));
    const taken = finalDetails(first).syntheticRoles[0].name;
    const occupied = () => {
      const worldOf = hanako();
      worldOf.target.occupiedNames.push(`imported ${taken}`.toLowerCase());
      return worldOf;
    };
    const planned = await run(bundle, { steward: ADMINS }, occupied());
    const plan = readyPlan(planned);
    const [created] = plan.roles.flatMap((entry) => (entry.step.kind === 'role.create' ? [entry.step.displayName] : []));
    expect(created).toMatch(new RegExp(`^imported ${taken} #[0-9a-f]{8}$`));
    expect(await recheck(planned, plan, occupied())).toEqual({ kind: 'matches' });
  });

  it('keeps discovering while another page is undecided, and issues no plan', async () => {
    const bundle = await bundleOf([...pages, { id: 'u', historyAccess: 'unknown', policy: onlyAlice }], [...PEOPLE, personRecord('bob')]);
    const planned = await run(bundle, { steward: ADMINS });
    expect(planned.calls).toHaveLength(2);
    expect(planned.result.kind).toBe('decisions-missing');
    expect(codesOf(planned.result)).toContainEqual({ code: 'decision-missing', field: 'differentHistory', reason: 'unknown' });
  });

  it('does not share a proof between pages whose readable targets differ, and places own and inherited policies', async () => {
    const bundle = await bundleOf([
      { id: 'plain', policy: { access: { everyone: 'read' } } },
      { id: 'files', policy: { access: { everyone: 'read' } }, attachments: [{ id: 'f', policy: { access: { everyone: 'none' } } }] },
      { id: 'child', parent: 'plain', policy: { access: { everyone: 'read' } } },
      { id: 'child-own', parent: 'plain', policy: { access: { everyone: 'none', principals: {} } } },
    ]);
    const planned = await run(bundle, { steward: ADMINS, differentFiles: 'narrow-page', cannotExpress: 'narrow-page' });
    const plan = readyPlan(planned);
    const details = finalDetails(plan);
    const placed = new Map(details.pages.map((entry) => [entry.page as string, entry]));
    expect(placed.get(ref('page', 'child'))?.own).toBe(false);
    expect(placed.get(ref('page', 'child'))?.policyId).toBe(placed.get(ref('page', 'plain'))?.policyId);
    expect(placed.get(ref('page', 'child-own'))?.own).toBe(true);
    expect(placed.get(ref('page', 'files'))?.proofDigest).not.toBe(placed.get(ref('page', 'plain'))?.proofDigest);
    expect(plan.permissions.value.explicitPolicies.map((policy) => policy.pageRef)).toEqual(
      details.pages.filter((entry) => entry.own).map((entry) => entry.page),
    );
    expect(await recheck(planned, plan, hanako())).toEqual({ kind: 'matches' });
  });
});

describe('twin pages (AC-7)', () => {
  const pages: PageInput[] = [
    { id: 'plain', pathCandidate: ['dir'], policy: { access: { everyone: 'read' } } },
    { id: 'portal', kind: 'portal', pathCandidate: ['dir'], policy: { access: { everyone: 'none', principals: {} } } },
  ];
  const mapping = { twins: [{ ordinary: ref('page', 'plain'), portal: ref('page', 'portal') }] };

  it('gives twins of different access their own policies in the slots the planner checks', async () => {
    const planned = await run(await bundleOf(pages), { steward: ADMINS, cannotExpress: 'narrow-page' }, hanako(), { mapping });
    const plan = readyPlan(planned);
    const placed = finalDetails(plan).pages.filter((entry) => entry.page !== 'helper/root');
    expect(placed.map((entry) => entry.own)).toEqual([true, true]);
    expect(new Set(placed.map((entry) => entry.policyId)).size).toBe(2);
    expect(new Set(placed.map((entry) => entry.proofDigest)).size).toBe(2);
    expect(await recheck(planned, plan, hanako())).toEqual({ kind: 'matches' });
  });
});

describe('undecided and refused states (AC-8)', () => {
  it.each<[string, PageInput, object, { code: string; field?: string; reason?: string }]>([
    [
      'unknown readers',
      { id: 'a', historyAccess: 'unknown', policy: { coverage: 'partial', access: { everyone: null } } },
      {},
      { code: 'decision-missing', field: 'unknownPages', reason: 'unknown' },
    ],
    [
      'a public page',
      { id: 'a', policy: { access: { everyone: 'read', anonymous: 'read' } } },
      {},
      { code: 'decision-missing', field: 'publicPages', reason: 'unknown' },
    ],
    [
      'conflicting public and unknown answers',
      { id: 'a', historyAccess: 'unknown', policy: { coverage: 'partial', access: { everyone: 'read', anonymous: 'read', linkClaimant: null } } },
      { unknownPages: {}, publicPages: { everyone: 'read' } },
      { code: 'decision-missing', field: 'unknownPages', reason: 'conflicting' },
    ],
    [
      'a different file',
      { id: 'a', attachments: [{ id: 'f', policy: { access: { everyone: 'none' } } }] },
      {},
      { code: 'decision-missing', field: 'differentFiles', reason: 'unknown' },
    ],
    [
      'a different past revision',
      { id: 'a', historyAccess: 'unknown', past: [{ access: { everyone: 'none' } }] },
      {},
      { code: 'decision-missing', field: 'differentHistory', reason: 'unknown' },
    ],
    [
      'access that cannot be expressed',
      { id: 'a', policy: { access: { everyone: 'read', principals: { 'person/taro': 'none' } } } },
      {},
      { code: 'decision-missing', field: 'cannotExpress', reason: 'unknown' },
    ],
  ])('turns %s into an issue without a plan', async (_name, page, extra, issue) => {
    const planned = await run(await bundleOf([page]), { steward: ADMINS, ...extra });
    expect(planned.result.kind).not.toBe('ready');
    expect(codesOf(planned.result)).toContainEqual(issue);
  });

  it('refuses 257 bindings and accepts 256', async () => {
    const people = Array.from({ length: 256 }, (_, i) => `p${i}`);
    const records = [...PEOPLE, ...people.map((id) => personRecord(id))];
    const access = (n: number) => ({
      access: { everyone: 'none' as const, principals: Object.fromEntries(people.slice(0, n).map((id) => [`person/${id}`, 'read' as const])) },
    });
    const users = people.map((id, i) => ({ id: hex(0x2000 + i), name: id, person: id }));
    const target = () => world({ users });
    // 255 readers and the steward Role are 256 bindings.
    const accepted = await run(await bundleOf([{ id: 'a', policy: access(255) }], records), { steward: ADMINS }, target());
    expect(accepted.result.kind).toBe('ready');
    const over = await run(await bundleOf([{ id: 'a', policy: access(256) }], records), { steward: ADMINS }, target());
    expect(codesOf(over.result)).toContainEqual({ code: 'role-limit', field: 'bindings' });
    expect(issuesOf(over.result).find((issue) => issue.code === 'role-limit')).toMatchObject({ observed: 257, limit: 256 });
  }, 60_000);

  it('refuses a steward whose only holders cannot manage', async () => {
    const target = hanako();
    target.access.witnesses.set(ADMINS, []);
    const planned = await run(await bundleOf([{ id: 'a' }]), { steward: ADMINS }, target);
    expect(codesOf(planned.result)).toContainEqual({ code: 'preparation-rejected', reason: 'access-steward-unusable' });
  });
});

describe('the report of an unfinished plan (AC-13)', () => {
  it('lists pending pages and unmatched values in source order, keeps unknowns null and shows the decided ones apart', async () => {
    const bundle = await bundleOf(
      [{ id: 'split', policy: { access: { everyone: 'none', principals: { 'person/alice': 'read', 'person/bob': 'none' } } } }, { id: 'fine' }],
      [...PEOPLE, personRecord('bob')],
    );
    const worldOf = hanako();
    worldOf.mapping.people.push({ person: ref('person', 'bob'), userId: HANAKO });
    const planned = await run(bundle, { steward: ADMINS }, worldOf);
    const report = reportOf(planned);
    expect(planned.result.kind).toBe('decisions-missing');
    expect(report?.pending.map((entry) => entry.page)).toEqual([ref('page', 'split')]);
    const [difference] = report?.levelDifferences.filter((found) => found.principal === 'person') ?? [];
    expect(difference).toMatchObject({ targetId: HANAKO, ref: ref('person', 'alice'), expected: ['read', 'none'] });
    expect(difference.candidate).not.toBeUndefined();
    expect(report?.summary?.groups.flatMap((group) => group.pages.map((page) => page.ref))).toContain(ref('page', 'fine'));
    expect(report?.changes.every((change) => change.page !== ref('page', 'split'))).toBe(true);
  });

  it('keeps a value unknown as null rather than none', async () => {
    const bundle = await bundleOf([{ id: 'u', historyAccess: 'unknown', policy: { coverage: 'partial', access: { everyone: null } } }]);
    const planned = await run(bundle, { steward: ADMINS, differentHistory: 'current-only' });
    const report = reportOf(planned);
    expect(report?.levelDifferences.length).toBeGreaterThan(0);
    expect(report?.levelDifferences.every((difference) => difference.candidate === null)).toBe(true);
    expect(report?.levelDifferences.some((difference) => difference.expected.includes(null))).toBe(true);
  });
});

describe('people the export does not list (AC-14)', () => {
  const unlisted = note('unlisted', {
    code: 'import.confluence.unlisted_people',
    subject: 'permission',
    scope: 'selection',
    information: 'none',
    disposition: 'requires-decision',
  });
  const sealed = (access: PageInput['policy']) => bundleOf([{ id: 'a', historyAccess: 'unknown', policy: access }], [...PEOPLE, unlisted], { eligible: true });
  const signedIn = { coverage: 'partial' as const, access: { everyone: 'read' as const, anonymous: null, linkClaimant: null } };

  it('are warned about while adopting the recorded readers is still open', async () => {
    const planned = await run(await sealed(signedIn), { steward: ADMINS, differentHistory: 'current-only' });
    expect(planned.result.kind).toBe('decisions-missing');
    expect(reportOf(planned)?.unlistedPeopleWarning).toBe(true);
  });

  it('are not warned about on a page whose recorded readers cannot be adopted', async () => {
    const open = { ...signedIn, access: { ...signedIn.access, anonymous: 'read' as const } };
    const planned = await run(await sealed(open), { steward: ADMINS, differentHistory: 'current-only' });
    expect(planned.result.kind).toBe('decisions-missing');
    expect(reportOf(planned)?.unlistedPeopleWarning).toBeUndefined();
  });
});

describe('an extraction without a page (AC-10)', () => {
  it('passes the check before it is applied', async () => {
    const worldOf = world();
    const planned = await run(await bundleOf([], [], { zeroWork: true }), { steward: ADMINS }, worldOf, { mapping: { helperAuthor: undefined } });
    expect(await recheck(planned, readyPlan(planned), worldOf)).toMatchObject({ kind: 'matches' });
  });
});

describe('rows that are dropped (AC-11)', () => {
  let planned: Awaited<ReturnType<typeof run>>;
  let plan: ImportPlan;
  let worldOf: World;
  beforeAll(async () => {
    worldOf = hanako();
    planned = await run(
      await bundleOf([{ id: 'a', historyAccess: 'unknown', past: [{ access: { everyone: 'none' } }] }, { id: 'b' }]),
      {
        steward: ADMINS,
        differentHistory: 'like-page',
      },
      worldOf,
    );
    plan = readyPlan(planned);
  });

  const tampered = (edit: (value: any) => void): ImportPlan => {
    const copy = structuredClone(plan) as any;
    edit(copy.permissions.value);
    return copy;
  };
  const outcome = async (changed: ImportPlan) => {
    try {
      planned.providers.access?.parse(changed.permissions.value);
    } catch {
      return 'parse';
    }
    return (await recheck(planned, changed, worldOf)).kind;
  };
  /** Keeps the value lists consistent so that only the meaning changes. */
  const prune = (value: any) => {
    const befores = new Set(value.accessChanges.map((change: any) => change.before));
    const afters = new Set(value.accessChanges.map((change: any) => change.after));
    value.accessBefores = value.accessBefores.filter((entry: any) => befores.has(entry.digest));
    value.accessAfters = value.accessAfters.filter((entry: any) => afters.has(entry.digest));
  };
  const noteOf = (value: any, change: any) => value.details.notes.findIndex((note: any) => note.subject === change.subject && note.action === change.action);

  it('is refused by parse for a row without its note', async () => {
    const changed = tampered((value) => {
      value.accessChanges.splice(0, 1);
      prune(value);
    });
    expect(await outcome(changed)).toBe('parse');
  });

  it('is refused by the re-check for a row dropped with its note, one row at a time', async () => {
    for (let i = 0; i < plan.permissions.value.accessChanges.length; i++) {
      const changed = tampered((value) => {
        const [row] = value.accessChanges.splice(i, 1);
        value.details.notes.splice(noteOf(value, row), 1);
        prune(value);
      });
      expect(await outcome(changed)).not.toBe('matches');
    }
  });

  it('is refused for dropped policies, alone or together with their page', async () => {
    const alone = tampered((value) => (value.explicitPolicies = value.explicitPolicies.slice(1)));
    expect(await outcome(alone)).toBe('parse');
    const consistent = tampered((value) => {
      const gone = value.details.pages[value.details.pages.length - 1];
      value.details.pages.pop();
      value.explicitPolicies = value.explicitPolicies.filter((policy: any) => policy.policyId !== gone.policyId);
      value.details.policies = value.details.policies.filter((policy: any) => policy.policyId !== gone.policyId);
      value.details.proofs = value.details.proofs.filter((proof: any) => value.details.pages.some((page: any) => page.proofDigest === proof.digest));
    });
    expect(await outcome(consistent)).not.toBe('matches');
  });
});

describe('the re-check (AC-15)', () => {
  const pages: PageInput[] = [
    { id: 'a', policy: { access: { everyone: 'none', principals: { 'role/sales': 'read' } } } },
    { id: 'b', attachments: [{ id: 'f', policy: { access: { everyone: 'read' } } }] },
  ];
  const records = [...PEOPLE, roleRecord('sales'), membershipRecord('sales', 'taro')];
  const target = () => hanako({ roles: [{ id: HR, name: 'HR', source: 'sales' }] });
  let planned: Awaited<ReturnType<typeof run>>;
  let plan: ImportPlan;
  let bundle: { dir: string; bundleDigest: string };
  beforeAll(async () => {
    bundle = await bundleOf(pages, records);
    planned = await run(bundle, { steward: ADMINS, cannotExpress: 'narrow-page' }, target());
    plan = readyPlan(planned);
  });

  it('matches without the mapping file', async () => {
    expect(await recheck(planned, plan, target())).toEqual({ kind: 'matches' });
  });

  it.each<[string, (value: World) => void]>([
    ['a user joining', (w) => w.access.actors.push(actorFact(hex(0x900), 'new'))],
    ['a user suspended', (w) => (w.access.actors = w.access.actors.map((actor) => (actor.userId === HANAKO ? { ...actor, status: 3 } : actor)))],
    ['a Role renamed', (w) => (w.access.roles = w.access.roles.map((role) => (role.roleId === HR ? { ...role, name: 'People' } : role)))],
    ['a Role given to someone', (w) => (w.access.actors = w.access.actors.map((actor) => (actor.userId === HANAKO ? { ...actor, roleIds: [HR] } : actor)))],
    ['a witness added', (w) => w.access.witnesses.set(ADMINS, [ADMIN_USER, hex(0x901)])],
  ])('notices %s', async (_name, change) => {
    const changed = target();
    change(changed);
    const result = await recheck(planned, plan, changed);
    expect(result.kind).toBe('changed');
    expect(result.kind === 'changed' && result.report.issues.some((issue) => issue.code === 'target-changed')).toBe(true);
  });

  it('notices a different bundle', async () => {
    const other = await bundleOf([{ id: 'a' }, { id: 'b' }], records);
    await expect(recheck({ ...planned, bundleDir: other.dir }, plan, target())).rejects.toMatchObject({ code: 'plan-io-invalid' });
  });

  it('keeps the decisions and rows of a refused attachment in the re-check', async () => {
    const files: PageInput[] = [{ id: 'a', attachments: [{ id: 'f', policy: { access: { everyone: 'none' } } }] }];
    const dir = path.join(root, `bundle-${++count}`);
    const bundleDigest = await sealAccessBundle(dir, { records: [...PEOPLE, ...pageRecords(files)] });
    const refusing = hanako();
    refusing.target.facts = { ...refusing.target.facts, upload: { maxBytes: 1, allowedMime: ['application/octet-stream'] } };
    const attachments = {
      plan: planImportAttachments,
      parse: parseAttachmentContributions,
    };
    const planned = await planAccess({
      dir,
      bundleDigest,
      mappingDir: root,
      world: refusing,
      access: { steward: ADMINS, differentFiles: 'like-page' },
      accept: { refusedFiles: 'leave-out' },
      attachments,
    });
    const plan = readyPlan(planned);
    expect(plan.attachments).toEqual([]);
    expect(plan.permissions.value.accessChanges.map((change) => change.subject)).toContain(ref('attachment', 'f'));
    expect(finalDetails(plan).decisions.map((decision) => decision.kind)).toEqual(['differentFiles']);
    expect(await recheck(planned, plan, refusing)).toEqual({ kind: 'matches' });
  });
});

describe('the re-check of an existing policy use (AC-15)', () => {
  const target = () => {
    const worldOf = hanako({ roles: [{ id: HR, name: 'HR', source: 'sales' }] });
    worldOf.access.actors = worldOf.access.actors.map((actor) => (actor.userId === HANAKO ? { ...actor, claimPageIds: [hex(0x801)] } : actor));
    worldOf.target.uses.set(HR, [{ policyId: POLICY, headRevision: HEAD, anchorPageId: hex(0x600), level: 'edit', path: '/wiki' }]);
    worldOf.access.policies.set(POLICY, {
      policyId: POLICY,
      headRevision: HEAD,
      authorizationEpoch: 1,
      anchorPageId: hex(0x600),
      digest: digestOf('policy'),
      bindings: [{ principalType: 'role', principalId: HR, level: 'edit' } as never],
    });
    worldOf.access.scopes.set(POLICY, [{ pageId: hex(0x801), path: '/wiki/1', status: 'published', creatorId: null }]);
    return worldOf;
  };
  let planned: Awaited<ReturnType<typeof run>>;
  let plan: ImportPlan;
  beforeAll(async () => {
    const bundle = await bundleOf(
      [{ id: 'a', policy: { access: { everyone: 'none', principals: { 'role/sales': 'read' } } } }],
      [...PEOPLE, roleRecord('sales'), membershipRecord('sales', 'alice')],
    );
    planned = await run(bundle, { steward: ADMINS, cannotExpress: 'narrow-page' }, target());
    plan = readyPlan(planned);
  });

  it('matches the unchanged target', async () => {
    expect(await recheck(planned, plan, target())).toEqual({ kind: 'matches' });
  });

  it.each<[string, (value: World) => void]>([
    [
      'a claim of a claimant',
      (w) => (w.access.actors = w.access.actors.map((actor) => (actor.userId === HANAKO ? { ...actor, claimPageIds: [hex(0x802)] } : actor))),
    ],
    [
      'the head of the policy',
      (w) =>
        w.access.policies.set(POLICY, {
          ...(w.access.policies.get(POLICY) as NonNullable<ReturnType<World['access']['policies']['get']>>),
          headRevision: hex(0x701),
        }),
    ],
  ])('notices a change of %s', async (_name, change) => {
    const changed = target();
    change(changed);
    const result = await recheck(planned, plan, changed);
    expect(result.kind).toBe('changed');
    expect(result.kind === 'changed' && result.report.issues.some((issue) => issue.code === 'target-changed')).toBe(true);
  });
});

describe('the helper person of a missing author (AC-2, AC-15, AC-16)', () => {
  const accept = { missingAuthors: 'missing-person' };
  const helperOf = (plan: ImportPlan) => plan.people.find((entry) => entry.ref === 'helper/person/missing-author');
  const userIdOfHelper = (plan: ImportPlan) => (helperOf(plan)?.step as { userId: string }).userId;

  it('is kept out of the facts and subjects, matches the re-check and is stored suspended without a Role', async () => {
    const bundle = await bundleOf([{ id: 'a', author: null, policy: both }]);
    const planned = await run(bundle, { steward: ADMINS }, hanako(), { accept });
    const plan = readyPlan(planned);
    const details = finalDetails(plan);
    const helper = userIdOfHelper(plan);
    expect(details.proofSubjects.userIds).not.toContain(helper);
    expect(details.facts.actors.map((actor) => actor.userId)).not.toContain(helper);
    expect(await recheck(planned, plan, hanako())).toEqual({ kind: 'matches' });

    const stored = storedFacts(plan);
    expect(stored.actors.find((actor) => actor.userId === helper)).toMatchObject({ status: 3, roleIds: [] });
    expect(verifyStoredImportAccess(plan, stored)).toEqual({ kind: 'matches' });
    const missing = { ...stored, actors: stored.actors.filter((actor) => actor.userId !== helper) };
    expect(verifyStoredImportAccess(plan, missing).kind).toBe('changed');
  });

  it('matches the re-check when the planner drops it after the access check', async () => {
    const past = [{ access: { everyone: 'none' as const, principals: { 'person/alice': 'read' as const } } }];
    const bundle = await bundleOf([{ id: 'a', historyAccess: 'unknown', past, pastAuthor: null }]);
    const planned = await run(bundle, { steward: ADMINS, differentHistory: 'current-only' }, hanako(), { accept });
    const plan = readyPlan(planned);
    expect(helperOf(plan)).toBeUndefined();
    expect(await recheck(planned, plan, hanako())).toEqual({ kind: 'matches' });
  });
});

describe('the stored result (AC-16)', () => {
  let plan: ImportPlan;
  let actual: StoredAccessFacts;
  beforeAll(async () => {
    const bundle = await bundleOf(
      [
        { id: 'a', policy: both },
        { id: 'b', parent: 'a', policy: both },
      ],
      PEOPLE,
    );
    plan = readyPlan(await run(bundle, { steward: ADMINS }));
    actual = storedFacts(plan);
  });

  it('matches what was written', () => {
    expect(verifyStoredImportAccess(plan, actual)).toEqual({ kind: 'matches' });
  });

  it.each<[string, (value: any) => void]>([
    ['a membership', (v) => (v.actors[v.actors.length - 1].roleIds = [])],
    ['a generation', (v) => (v.actors[0].generation += 1)],
    ['a status', (v) => (v.actors[0].status = 3)],
    ['a head', (v) => (v.policies[0].headRevision = hex(0x123))],
    ['a binding', (v) => (v.policies[0].bindings = v.policies[0].bindings.slice(1))],
    ['a pointer', (v) => (v.pages[1].anchorPageId = hex(0x124))],
    ['a missing page', (v) => v.pages.pop()],
  ])('is changed by %s', (_name, edit) => {
    const changed = structuredClone(actual) as any;
    edit(changed);
    const result = verifyStoredImportAccess(plan, changed);
    expect(result.kind).toBe('changed');
    expect(result.kind === 'changed' && result.issues.every((issue) => issue.code === 'target-changed')).toBe(true);
  });
});

describe('recorded signed-in access (AC-17)', () => {
  const partial: PageInput[] = [
    { id: 'a', historyAccess: 'unknown', policy: { coverage: 'partial', access: { everyone: 'read', anonymous: null, linkClaimant: null } } },
  ];
  const access = { steward: ADMINS, unknownPages: 'use-recorded-access', differentHistory: 'current-only' };

  it('adopts it for an eligible export and re-checks', async () => {
    const planned = await run(await bundleOf(partial, PEOPLE, { eligible: true }), access);
    const plan = readyPlan(planned);
    expect(await recheck(planned, plan, hanako())).toEqual({ kind: 'matches' });
  });

  it('adopts it whatever the adapter version', async () => {
    const planned = await run(await bundleOf(partial, PEOPLE, { eligible: true, source: { adapterVersion: '2' } }), access);
    readyPlan(planned);
  });

  it.each<[string, SealOptions['source']]>([
    ['without recorded permissions', { selection: {} }],
    ['of another adapter', { adapterName: '@crowi/plugin-import-other' }],
    ['of another source kind', { kind: 'notion' }],
  ])('needs a ReaderSet for an export %s', async (_name, source) => {
    const planned = await run(await bundleOf(partial, PEOPLE, { eligible: true, source }), access);
    expect(codesOf(planned.result)).toContainEqual({ code: 'decision-missing', field: 'unknownPages', reason: 'unknown' });
  });

  it.each(['role/sales', 'person/taro'] as const)('needs a ReaderSet when %s is bound but its access is not recorded', async (missing) => {
    const [kind, id] = missing.split('/');
    const pages: PageInput[] = [
      {
        id: 'a',
        historyAccess: 'unknown',
        policy: {
          coverage: 'partial',
          access: { everyone: 'read', anonymous: null, linkClaimant: null },
          bindings: [{ principal: kind as 'person', ref: ref(kind as 'person', id), level: 'read' }],
        },
      },
    ];
    const planned = await run(await bundleOf(pages, [...PEOPLE, roleRecord('sales')], { eligible: true }), access);
    expect(codesOf(planned.result)).toContainEqual({ code: 'decision-missing', field: 'unknownPages', reason: 'unknown' });
  });

  it('needs a ReaderSet for any other bundle', async () => {
    const planned = await run(await bundleOf(partial), access);
    expect(codesOf(planned.result)).toContainEqual({ code: 'decision-missing', field: 'unknownPages', reason: 'unknown' });
  });

  it('needs a ReaderSet for an unknown everyone or a public page, unless publicPages agrees', async () => {
    const unknownEveryone = await run(
      await bundleOf([{ id: 'a', historyAccess: 'unknown', policy: { coverage: 'partial', access: { everyone: null } } }], PEOPLE, { eligible: true }),
      access,
    );
    expect(codesOf(unknownEveryone.result)).toContainEqual({ code: 'decision-missing', field: 'unknownPages', reason: 'unknown' });
    const open = [
      {
        id: 'a',
        historyAccess: 'unknown' as const,
        policy: { coverage: 'partial' as const, access: { everyone: 'read' as const, anonymous: 'read' as const, linkClaimant: null } },
      },
    ];
    const bundle = await bundleOf(open, PEOPLE, { eligible: true });
    const agreed = await run(bundle, { ...access, unknownPages: { everyone: 'read' }, publicPages: { everyone: 'read' } });
    expect(agreed.result.kind).toBe('ready');
    const disagreed = await run(bundle, { ...access, unknownPages: { everyone: 'edit' }, publicPages: { everyone: 'read' } });
    expect(codesOf(disagreed.result)).toContainEqual({ code: 'decision-missing', field: 'publicPages', reason: 'conflicting' });
  });
});

describe('allowing access once activated (AC-18)', () => {
  const pages: PageInput[] = [{ id: 'a', policy: { access: { everyone: 'read', principals: { 'person/taro': 'none' } } } }];
  const access = { steward: ADMINS, cannotExpress: 'allow-when-activated' };

  it('takes no individual binding or synthetic Role, and reports the increase', async () => {
    const planned = await run(await bundleOf(pages), access);
    const plan = readyPlan(planned);
    const details = finalDetails(plan);
    expect(details.syntheticRoles).toEqual([]);
    expect(details.policies.flatMap((policy) => policy.bindings).some((binding) => binding.principalType === 'user')).toBe(false);
    const created = plan.people.find((entry) => entry.ref === ref('person', 'taro'))?.step as { userId: string };
    expect(details.notes.find((note) => note.activationIncreases)?.activationIncreases).toEqual([{ userId: created.userId, before: 'none', after: 'read' }]);
    expect(details.notes.find((note) => note.activationIncreases)?.reasons).toContain('allowed-when-activated');
    expect(reportOf(planned)?.activationIncreases.map((entry) => entry.userId)).toEqual([created.userId]);
    expect(await recheck(planned, plan, hanako())).toEqual({ kind: 'matches' });
  });

  it('is not for an active person', async () => {
    const planned = await run(await bundleOf([{ id: 'a', policy: { access: { everyone: 'read', principals: { 'person/alice': 'none' } } } }]), access);
    // hanako is active, so an individual denial can be written and nothing needs activating.
    const plan = readyPlan(planned);
    expect(finalDetails(plan).notes.every((note) => !note.activationIncreases)).toBe(true);
    expect(
      finalDetails(plan)
        .policies.flatMap((policy) => policy.bindings)
        .some((binding) => binding.principalType === 'user'),
    ).toBe(true);
  });

  const suspended = () => world({ users: [{ id: HANAKO, name: 'taro', person: 'taro', status: 3 }] });
  const followed: PageInput[] = [
    {
      id: 'a',
      policy: { access: { everyone: 'read', principals: { 'person/taro': 'none' } } },
      attachments: [{ id: 'f', policy: { access: { everyone: 'read', principals: { 'person/taro': 'none' } } } }],
      past: [{ access: { everyone: 'read', principals: { 'person/taro': 'none' } } }],
    },
  ];

  it('covers an existing suspended user, and the files and past revisions of the page', async () => {
    const planned = await run(await bundleOf(followed), access, suspended());
    const plan = readyPlan(planned);
    expect(finalDetails(plan).notes.find((entry) => entry.activationIncreases)?.activationIncreases).toEqual([
      { userId: HANAKO, before: 'none', after: 'read' },
    ]);
    const reasons = new Map(finalDetails(plan).notes.map((entry) => [entry.subject as string, entry.reasons]));
    expect(reasons.get(ref('attachment', 'f'))).toEqual(['allowed-when-activated', 'steward']);
    expect(reasons.get(ref('revision', 'a-0'))).toEqual(['allowed-when-activated', 'steward']);
    expect(await recheck(planned, plan, suspended())).toEqual({ kind: 'matches' });
  });

  it('gives no increase under narrow-page, which takes the access from everyone instead', async () => {
    const planned = await run(await bundleOf(followed), { steward: ADMINS, cannotExpress: 'narrow-page' }, suspended());
    const plan = readyPlan(planned);
    const notes = finalDetails(plan).notes;
    expect(notes.some((entry) => entry.activationIncreases || entry.reasons.includes('allowed-when-activated'))).toBe(false);
    expect(notes.find((entry) => entry.subject === ref('page', 'a'))?.reasons).toContain('cannot-express');
    const [page] = plan.permissions.value.accessChanges.filter((change) => change.subject === ref('page', 'a'));
    expect(plan.permissions.value.accessAfters.find((entry) => entry.digest === page.after)?.value.everyone).toBe('none');
  });

  it('leaves another kind of problem undecided', async () => {
    const planned = await run(
      await bundleOf(
        [{ id: 'a', policy: { access: { everyone: 'read', principals: { 'person/taro': 'none', 'role/sales': 'none' } } } }],
        [...PEOPLE, roleRecord('sales')],
      ),
      access,
    );
    expect(codesOf(planned.result)).toContainEqual({ code: 'decision-missing', field: 'cannotExpress', reason: 'unknown' });
  });
});

describe('budgets (AC-19, AC-22)', () => {
  // Every page has other readers, so no proof is shared.
  const readers = Array.from({ length: 6 }, (_, i) => `r${i}`);
  const records = [...PEOPLE, ...readers.map((id) => personRecord(id))];
  const users = readers.map((id, i) => ({ id: hex(0x3000 + i), name: id, person: id }));
  const pages: PageInput[] = Array.from({ length: 40 }, (_, i) => ({
    id: `p${i}`,
    policy: {
      access: {
        everyone: 'none',
        principals: Object.fromEntries(readers.filter((_, bit) => (i + 1) & (1 << bit)).map((id) => [`person/${id}`, 'read' as const])),
      },
    },
  }));
  let bundle: { dir: string; bundleDigest: string };
  beforeAll(async () => {
    bundle = await bundleOf(pages, records);
  });

  it.each(['planBytes', 'planJsonNodes'] as const)('stops at the %s bound before every page is proven', async (field) => {
    const spy = jest.spyOn(computation, 'provePageAccess');
    try {
      const target = () => world({ users });
      const full = await run(bundle, { steward: ADMINS }, target());
      readyPlan(full);
      const proven = spy.mock.calls.length;
      spy.mockClear();
      const planned = await run(bundle, { steward: ADMINS }, target(), { limits: { [field]: field === 'planBytes' ? 9000 : 900 } });
      expect(planned.result.kind).toBe('target-unusable');
      expect(issuesOf(planned.result)).toEqual([expect.objectContaining({ code: 'import.bound.exceeded', field })]);
      expect(spy.mock.calls.length).toBeGreaterThan(0);
      expect(spy.mock.calls.length).toBeLessThan(proven);
      expect(proven).toBeGreaterThanOrEqual(40);
    } finally {
      spy.mockRestore();
    }
  }, 60_000);

  it('does not count the readers of pages that need no row', async () => {
    const access = { steward: ADMINS };
    // The managers already manage every page at the source, so nothing changes on any of them.
    const same = pages.map((page) => ({
      ...page,
      policy: {
        access: { ...page.policy?.access, everyone: 'none' as const, principals: { ...page.policy?.access?.principals, 'role/admins': 'manage' as const } },
      },
    }));
    const target = () => {
      const made = world({ users });
      made.target.roles.push({
        roleId: ADMINS,
        stateRevision: null,
        displayName: 'Migration Managers',
        normalizedName: 'migration managers',
        description: '',
        color: null,
        order: 1,
        membership: 'explicit',
        protected: false,
      });
      made.mapping.roles.push({ role: 'role/admins', roleId: ADMINS });
      return made;
    };
    const quiet = await bundleOf(same, [...records, roleRecord('admins')]);
    const plan = readyPlan(await run(quiet, access, target()));
    expect(plan.permissions.value.accessChanges).toEqual([]);
    const size = Buffer.byteLength(JSON.stringify(plan.permissions.value));
    readyPlan(await run(quiet, access, target(), { limits: { planBytes: Math.ceil(size * 1.1) } }));
  }, 60_000);

  it('stops while the increases on existing pages are listed, not after', () => {
    const scoped = Array.from({ length: 50 }, (_, i) => ({ pageId: hex(0x9000 + i), path: `/hr/${i}`, status: 'published', creatorId: null }));
    let scans = 0;
    const scope = {
      policy: { policyId: POLICY, headRevision: HEAD, bindings: [{ principalType: 'role', principalId: HR, level: 'read' }] },
      anchorPath: '/hr',
      get pages() {
        scans++;
        return scoped;
      },
    };
    const people = new Map(users.map((user) => [user.id, { name: user.name, status: 2 }]));
    const memberships = users.map((user) => ({
      step: {
        userId: user.id,
        mappedRole: true,
        disposition: 'add',
        existingPolicyUses: [{ policyId: POLICY }],
        before: { generation: 0, roleIds: [] },
        after: { generation: 1, roleIds: [HR] },
      },
    }));
    const list = (planBytes: number) =>
      existingIncreasesOf(memberships as never, { actors: [], existingScopes: [scope] } as never, people as never, EVERYONE, new AccessBudget({ planBytes }));
    expect(list(1_000_000)).toHaveLength(6);
    expect(scans).toBe(6);
    scans = 0;
    expect(() => list(10_000)).toThrow(expect.objectContaining({ code: 'import.bound.exceeded' }));
    expect(scans).toBeLessThan(3);
  });

  it('stops at the working memory bound and on an abort', async () => {
    const planned = await run(bundle, { steward: ADMINS }, world({ users }), { limits: { planWorkingBytes: 2000 } });
    expect(codesOf(planned.result)).toEqual([{ code: 'import.bound.exceeded', field: 'planWorkingBytes', reason: 'limit' }]);
    const controller = new AbortController();
    controller.abort(new Error('stop'));
    await expect(run(bundle, { steward: ADMINS }, world({ users }), { signal: controller.signal })).rejects.toThrow('stop');
  });
});
