import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ImportRecord } from '@crowi/import-contract';
import { readManifest } from '@crowi/import-contract';
import { type CanonicalPageAccessBinding, canonicalizeBindings } from 'src/models/page-access-canonical';
import {
  ADMINS,
  actorFact,
  EVERYONE,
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
  sealAccessBundle,
  type World,
  world,
} from 'src/test/import-access-fixtures';
import { digestOf, hex } from 'src/test/import-plan-fixtures';
import { AccessBudget, readAccessSources } from './plan-access-input';
import { ACCESS_KINDS, createAccessExpander, parseImportAccessMapping } from './plan-access-mapping';
import { formatImportAccessReport } from './plan-access-report';
import type { AccessReport } from './plan-access-types';
import type { ImportPlan } from './plan-types';

const HANAKO = hex(0x101);
const MEMBER = hex(0x102);
const HR = hex(0xb0);
const ROLE_ONE = hex(0xc1);

let root: string;
let count = 0;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'plan-access-'));
});
afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const BASE: ImportRecord[] = [personRecord('alice'), personRecord('taro')];

const bundleOf = async (pages: PageInput[], records: ImportRecord[] = BASE, eligible = false) => {
  const dir = path.join(root, `bundle-${++count}`);
  return { dir, bundleDigest: await sealAccessBundle(dir, { records: [...records, ...pageRecords(pages)], eligible }) };
};

const run = async (bundle: { dir: string; bundleDigest: string }, access: unknown, worldOf: World = world()) =>
  planAccess({ ...bundle, mappingDir: root, world: worldOf, access });

const issuesOf = (result: Awaited<ReturnType<typeof run>>['result']) =>
  'report' in result ? result.report.issues.map(({ code, reason, field }) => ({ code, ...(reason && { reason }), ...(field && { field }) })) : [];

const rowsOf = (plan: ImportPlan) => {
  const notes = finalDetails(plan).notes;
  const befores = new Map(plan.permissions.value.accessBefores.map((entry) => [entry.digest, entry.value]));
  return plan.permissions.value.accessChanges.map((change) => ({
    subject: change.subject,
    action: change.action,
    before: change.before === null ? null : befores.get(change.before),
    reasons: notes.find((note) => note.subject === change.subject && note.action === change.action)?.reasons,
  }));
};

/** The stewards' Role as a Role the source may be mapped onto. */
const mappedAdmins = {
  roleId: ADMINS,
  stateRevision: null,
  displayName: 'Migration Managers',
  normalizedName: 'migration managers',
  description: '',
  color: null,
  order: 1,
  membership: 'explicit' as const,
  protected: false,
};

describe('the access section of the mapping file (AC-3)', () => {
  it('asks for the steward when the section is missing or names none', () => {
    for (const value of [null, {}]) {
      expect(parseImportAccessMapping(value)).toMatchObject({ kind: 'issues', issues: [{ code: 'decision-missing', field: 'steward' }] });
    }
  });

  it.each([
    ['an unknown key', { steward: ADMINS, more: 1 }, 'access'],
    ['a bad id', { steward: 'x' }, 'access.steward'],
    [
      'a Role named twice',
      {
        steward: ADMINS,
        publicPages: {
          roles: [
            { id: HR, level: 'read' },
            { id: HR, level: 'edit' },
          ],
        },
      },
      'access.publicPages.roles',
    ],
    ['a level of none', { steward: ADMINS, publicPages: { everyone: 'none' } }, 'access.publicPages.everyone'],
    ['an exception without a kind', { steward: ADMINS, except: [{ page: ref('page', 'a'), scope: 'page' }] }, 'access.except.0'],
  ])('refuses %s', (_name, value, field) => {
    expect(parseImportAccessMapping(value)).toMatchObject({ kind: 'issues', issues: [{ code: 'mapping-invalid', reason: 'schema', field }] });
  });

  it('refuses a repeated exception of one page, scope and kind', () => {
    const entry = { page: ref('page', 'a'), scope: 'page', differentFiles: 'like-page' };
    expect(parseImportAccessMapping({ steward: ADMINS, except: [entry, entry] })).toMatchObject({
      issues: [{ code: 'decision-invalid', field: 'access.except.1' }],
    });
  });

  it('takes a page exception, then the nearest subtree, then the default, and stop leaves it undecided', () => {
    const parents = new Map<any, any>([
      ['page/top', null],
      ['page/mid', 'page/top'],
      ['page/leaf', 'page/mid'],
      ['page/twin', 'page/top'],
    ]);
    const expand = createAccessExpander(
      {
        steward: ADMINS,
        differentFiles: 'like-page',
        except: [
          { page: 'page/top' as never, scope: 'subtree', differentFiles: 'narrow-page' },
          { page: 'page/mid' as never, scope: 'subtree', differentFiles: 'stop' },
          { page: 'page/leaf' as never, scope: 'page', differentFiles: 'like-page' },
        ],
      },
      parents,
    );
    const choice = (page: string) => expand(page as never).decisions.differentFiles;
    expect([choice('page/top'), choice('page/mid'), choice('page/leaf'), choice('page/twin'), choice('page/other')]).toEqual([
      'narrow-page',
      undefined,
      'like-page',
      'narrow-page',
      'like-page',
    ]);
    expect(expand('page/leaf' as never).winners.get('differentFiles')).toBe(2);
    expect(ACCESS_KINDS).toHaveLength(5);
  });

  it('marks a default and an exception apart for unknown pages', () => {
    const expand = createAccessExpander(
      { steward: ADMINS, unknownPages: {}, except: [{ page: 'page/a' as never, scope: 'page', unknownPages: 'use-recorded-access' }] },
      new Map(),
    );
    expect(expand('page/a' as never).decisions.unknownPages).toEqual({ choice: 'use-recorded-access', from: 'exception' });
    expect(expand('page/b' as never).decisions.unknownPages).toEqual({ choice: {}, from: 'default' });
  });
});

describe('the steward and the Roles of the mapping (AC-3)', () => {
  let bundle: { dir: string; bundleDigest: string };
  beforeAll(async () => {
    bundle = await bundleOf([{ id: 'a' }]);
  });

  it('refuses a Role that does not exist as the steward', async () => {
    const result = (await run(bundle, { steward: hex(0x999) })).result;
    expect(issuesOf(result)).toEqual([{ code: 'mapped-role-unusable', field: 'access.steward' }]);
  });

  it('refuses a steward nobody active holds', async () => {
    const empty = world({ roles: [{ id: ROLE_ONE, name: 'empty' }] });
    expect(issuesOf((await run(bundle, { steward: ROLE_ONE }, empty)).result)).toEqual([{ code: 'preparation-rejected', reason: 'access-steward-unusable' }]);
  });

  it('takes everyone as the steward when somebody is active', async () => {
    const plan = readyPlan(await run(bundle, { steward: EVERYONE }));
    expect(finalDetails(plan).steward.membership).toBe('implicit-all');
  });

  it('refuses a ReaderSet Role that is not active, and everyone as a named Role', async () => {
    const missing = await run(bundle, { steward: ADMINS, publicPages: { roles: [{ id: hex(0x999), level: 'read' }] } });
    expect(issuesOf(missing.result)).toEqual([{ code: 'mapping-invalid', reason: 'role', field: 'access.publicPages' }]);
    const named = await run(bundle, { steward: ADMINS, unknownPages: { roles: [{ id: EVERYONE, level: 'read' }] } });
    expect(issuesOf(named.result)).toEqual([{ code: 'mapping-invalid', reason: 'schema', field: 'access.unknownPages' }]);
  });

  it('refuses an exception naming an unknown page, and one that decides nothing', async () => {
    const unknown = await run(bundle, { steward: ADMINS, except: [{ page: ref('page', 'nope'), scope: 'page', differentFiles: 'like-page' }] });
    expect(issuesOf(unknown.result)).toEqual([{ code: 'decision-invalid', reason: 'page', field: 'access.except.0' }]);
    const unused = await run(bundle, { steward: ADMINS, except: [{ page: ref('page', 'a'), scope: 'page', differentFiles: 'like-page' }] });
    expect(issuesOf(unused.result)).toEqual([{ code: 'decision-invalid', reason: 'unused', field: 'access.except.0' }]);
  });
});

describe('source records and diagnostics (AC-4)', () => {
  const permission = (sourceRef: string, id = 'perm'): ImportRecord => ({
    kind: 'diagnostic',
    id,
    code: 'import.fixture.permission',
    severity: 'warning',
    disposition: 'requires-decision',
    decisionScope: 'target-plan',
    subject: 'permission',
    scope: 'entity',
    information: 'none',
    sourceRef: sourceRef as never,
    message: 'loss',
  });
  const selection: ImportRecord = {
    kind: 'diagnostic',
    id: 'selection',
    code: 'import.fixture.permission',
    severity: 'warning',
    disposition: 'requires-decision',
    decisionScope: 'target-plan',
    subject: 'permission',
    scope: 'selection',
    information: 'none',
    message: 'loss',
  };
  const readers = { steward: ADMINS, unknownPages: { everyone: 'read' }, differentFiles: 'like-page' };

  it('resolves a diagnostic only once every target has its decision, which general accept cannot give', async () => {
    const bundle = await bundleOf([{ id: 'a', attachments: [{ id: 'f', policy: { access: { everyone: 'read' } } }] }, { id: 'b' }], [...BASE, selection]);
    const none = await run(bundle, { steward: ADMINS });
    expect(issuesOf(none.result)).toEqual(expect.arrayContaining([{ code: 'decision-missing', field: 'unknownPages', reason: 'unknown' }]));
    const some = await run(bundle, { steward: ADMINS, unknownPages: { everyone: 'read' } });
    expect(issuesOf(some.result)).toContainEqual(expect.objectContaining({ code: 'decision-missing', field: 'differentFiles' }));
    const all = readyPlan(await run(bundle, readers));
    expect(all.permissions.value.resolvedDecisionIds).toEqual(['selection']);
    expect(all.decisions.filter((decision) => decision.id === 'selection')).toEqual([]);
  });

  it('expands an entity diagnostic onto its attachment and history-access onto its page', async () => {
    const bundle = await bundleOf(
      [{ id: 'a', historyAccess: 'unknown', attachments: [{ id: 'f', policy: { access: { everyone: 'read' } } }] }],
      [...BASE, permission(ref('attachment', 'f'))],
    );
    const plan = readyPlan(await run(bundle, { steward: ADMINS, differentFiles: 'like-page', differentHistory: 'current-only' }));
    expect(plan.permissions.value.resolvedDecisionIds).toEqual(['history-access:a', 'perm']);
    const decisions = finalDetails(plan).decisions.map((decision) => [decision.kind, decision.diagnosticIds]);
    expect(decisions).toEqual([
      ['differentFiles', ['perm']],
      ['differentHistory', ['history-access:a']],
    ]);
  });

  it('refuses a diagnostic nothing matches', async () => {
    const bundle = await bundleOf([{ id: 'a' }], [...BASE, permission(ref('person', 'alice'))]);
    const result = (await run(bundle, readers)).result;
    expect(result.kind).not.toBe('ready');
  });

  it('reads an attachment by the weaker of its coverages and treats a missing record as unknown', async () => {
    const dir = path.join(root, `bundle-${++count}`);
    const pages: PageInput[] = [{ id: 'a', attachments: [{ id: 'f', accessCoverage: 'partial', policy: { access: { everyone: 'read' } } }, { id: 'g' }] }];
    const bundleDigest = await sealAccessBundle(dir, { records: [...BASE, ...pageRecords(pages)] });
    const { manifest } = await readManifest(dir);
    const sources = await readAccessSources({ dir, manifest, bundleDigest }, new AccessBudget());
    const [weaker, absent] = sources.pages.get(ref('page', 'a'))?.attachments ?? [];
    expect(weaker.access).toMatchObject({ coverage: 'partial', expectedAccess: { everyone: 'read' } });
    expect(absent.access).toEqual({ coverage: 'absent', expectedAccess: null, bindings: [] });
  });
});

describe('the universe of actors and Roles (AC-2)', () => {
  it('leaves synthetic Roles out, plans suspended creates and collapses two persons into one account', async () => {
    const bundle = await bundleOf(
      [{ id: 'a', policy: { access: { everyone: 'none', principals: { 'person/alice': 'read', 'person/bob': 'read', 'person/taro': 'read' } } } }],
      [...BASE, personRecord('bob')],
    );
    const target = world({ users: [{ id: HANAKO, name: 'hanako', person: 'alice' }] });
    target.mapping.people.push({ person: ref('person', 'bob'), userId: HANAKO });
    const planned = await run(bundle, { steward: ADMINS }, target);
    const plan = readyPlan(planned);
    const details = finalDetails(plan);
    const created = plan.people.find((entry) => entry.ref === ref('person', 'taro'))?.step as { userId: string };
    expect(details.proofSubjects.userIds).toEqual(expect.arrayContaining([HANAKO, created.userId]));
    expect(details.proofSubjects.userIds).toHaveLength(3);
    expect(details.syntheticRoles).toEqual([expect.objectContaining({ people: [ref('person', 'taro')] })]);
    expect(await recheck(planned, plan, target)).toEqual({ kind: 'matches' });
  });

  it('counts the planned addition to the steward Role as a candidate', async () => {
    const bundle = await bundleOf([{ id: 'a' }], [...BASE, roleRecord('boss'), membershipRecord('boss', 'alice')]);
    const worldOf = world({
      users: [
        { id: HANAKO, name: 'hanako', person: 'alice' },
        { id: MEMBER, name: 'member', roles: [ROLE_ONE] },
      ],
      roles: [{ id: ROLE_ONE, name: 'boss', source: 'boss' }],
    });
    const plan = readyPlan(await run(bundle, { steward: ROLE_ONE }, worldOf));
    expect(finalDetails(plan).facts.stewardStateUserIds).toEqual([]);
  });
});

describe('the rows of the access changes (AC-9, AC-20)', () => {
  it('names replacement, recorded adoption, narrowing and increase apart, with their reasons', async () => {
    const eligible = await bundleOf(
      [
        { id: 'replace', historyAccess: 'unknown', policy: { coverage: 'partial', access: { everyone: null } } },
        { id: 'recorded', historyAccess: 'unknown', policy: { coverage: 'partial', access: { everyone: 'read', anonymous: null, linkClaimant: null } } },
        {
          id: 'narrow',
          historyAccess: 'unknown',
          policy: { access: { everyone: 'read' } },
          attachments: [{ id: 'f', policy: { access: { everyone: 'none' } } }],
        },
      ],
      BASE,
      true,
    );
    const plan = readyPlan(
      await run(eligible, {
        steward: ADMINS,
        unknownPages: 'use-recorded-access',
        differentFiles: 'narrow-page',
        differentHistory: 'current-only',
        cannotExpress: 'narrow-page',
        except: [{ page: ref('page', 'replace'), scope: 'page', unknownPages: { everyone: 'read' } }],
      }),
    );
    const rows = new Map(rowsOf(plan).map((row) => [`${row.subject} ${row.action}`, row.reasons]));
    expect(rows.get(`${ref('page', 'replace')} replace-page-access`)).toEqual(['unknown-page', 'steward']);
    expect(rows.get(`${ref('page', 'recorded')} accept-recorded-access`)).toEqual(['recorded-access', 'steward']);
    expect(rows.get(`${ref('page', 'narrow')} narrow-page-access`)).toEqual(expect.arrayContaining(['file-narrow-page']));
    expect(rows.get(`${ref('attachment', 'f')} narrow-attachment-access`) ?? rows.get(`${ref('attachment', 'f')} replace-attachment-access`)).toEqual(
      expect.arrayContaining(['file-narrow-page']),
    );
  });

  it('makes a page row for a narrowed page without difference, and rows for like-page files and past revisions', async () => {
    const same = { everyone: 'read' as const, principals: {} };
    const bundle = await bundleOf([
      { id: 'like', attachments: [{ id: 'f', policy: { access: { everyone: 'none' } } }] },
      { id: 'history', historyAccess: 'unknown', policy: { access: same }, past: [{ access: { everyone: 'none' } }] },
    ]);
    const plan = readyPlan(await run(bundle, { steward: ADMINS, differentFiles: 'like-page', differentHistory: 'like-page' }));
    const rows = new Map(rowsOf(plan).map((row) => [`${row.subject} ${row.action}`, row.reasons]));
    expect(rows.get(`${ref('attachment', 'f')} replace-attachment-access`)).toEqual(['file-like-page', 'steward']);
    expect(rows.get(`${ref('page', 'history')} expose-history`)).toEqual(['history-like-page', 'steward']);
    expect(rows.get(`${ref('revision', 'history-0')} expose-history`)).toEqual(['history-like-page', 'steward']);
  });

  it.each([
    // The stewards already manage in the source, so the only thing that changes is what others may do with old copies.
    { everyone: 'edit' as const, reasons: ['mapped-role', 'follows-page'] },
    { everyone: 'manage' as const, reasons: ['follows-page'] },
  ])('says that a file and a past revision read like a page everyone may $everyone follow it', async ({ everyone, reasons }) => {
    const narrower = { access: { everyone: 'read' as const, principals: { 'role/admins': 'manage' as const } } };
    const bundle = await bundleOf(
      [
        {
          id: 'a',
          policy: { access: { everyone, principals: { 'role/admins': 'manage' } } },
          attachments: [{ id: 'f', policy: narrower }],
          past: [narrower],
        },
      ],
      [...BASE, roleRecord('admins')],
    );
    const target = world();
    target.mapping.roles.push({ role: ref('role', 'admins'), roleId: ADMINS });
    target.target.roles.push(mappedAdmins);
    const planned = await run(bundle, { steward: ADMINS }, target);
    const plan = readyPlan(planned);
    const rows = new Map(rowsOf(plan).map((row) => [row.subject as string, row]));
    expect(rows.get(ref('attachment', 'f'))).toMatchObject({ action: 'replace-attachment-access', reasons });
    expect(rows.get(ref('revision', 'a-0'))).toMatchObject({ reasons });
    expect(rows.get(ref('page', 'a'))).toBeUndefined();
    const report = planned.calls.at(-1)?.answer.report as AccessReport;
    const sentences = formatImportAccessReport(report, 'en').readers.join('\n');
    expect(sentences).toContain('1 attachment can be replaced or deleted by anyone who can edit the page');
    expect(sentences).toContain('1 earlier revision gets the same access as their page');
    // A row that only follows its page is counted, not listed; one with another reason is also listed under it.
    expect(sentences.includes('attachment of /imported/a')).toBe(reasons.length > 1);
    expect(sentences.includes('same access as the page')).toBe(reasons.length > 1);
    expect(formatImportAccessReport(report, 'ja').readers.join('\n')).toContain('過去のバージョン 1 件は、ページと同じ権限になります');
    expect(await recheck(planned, plan, target)).toEqual({ kind: 'matches' });
  });

  // A file everyone may edit loses that on a page everyone may only read, whatever the history decision narrows.
  it.each([
    { past: 'read' as const, lost: 'nothing of the page', page: ['history-narrow-page', 'steward'], file: ['history-narrow-page', 'steward', 'source-wider'] },
    { past: 'none' as const, lost: 'the page itself', page: ['history-narrow-page', 'steward'], file: ['history-narrow-page', 'steward', 'source-wider'] },
  ])('says the source was wider for a loss the narrowing did not cause, when it takes $lost', async ({ past, page: pageReasons, file }) => {
    const bundle = await bundleOf([
      {
        id: 'a',
        historyAccess: 'unknown',
        past: [{ access: { everyone: past } }],
        attachments: [
          { id: 'wider', policy: { access: { everyone: 'edit' } } },
          { id: 'same', policy: { access: { everyone: 'read' } } },
        ],
      },
    ]);
    const plan = readyPlan(await run(bundle, { steward: ADMINS, differentHistory: 'narrow-page' }));
    const rows = new Map(rowsOf(plan).map((row) => [row.subject as string, row.reasons]));
    expect(rows.get(ref('page', 'a'))).toEqual(pageReasons);
    expect(rows.get(ref('attachment', 'wider'))).toEqual(file);
    expect(rows.get(ref('attachment', 'same'))).toEqual(['history-narrow-page', 'steward']);
  });

  it('tells the report which of the unnamed users are invited', async () => {
    const bundle = await bundleOf([{ id: 'a' }]);
    const target = world({
      users: [
        { id: HANAKO, name: '', status: 5 },
        { id: MEMBER, name: '' },
      ],
    });
    const planned = await run(bundle, { steward: ADMINS }, target);
    readyPlan(planned);
    expect(planned.calls.at(-1)?.answer.report?.invitedUserIds).toEqual([HANAKO]);
  });

  it('keeps before null for a past revision recorded as unknown, though it is read like its page', async () => {
    const bundle = await bundleOf([{ id: 'a', historyAccess: 'unknown', past: [{ access: null, coverage: 'partial' }] }], BASE, true);
    const plan = readyPlan(await run(bundle, { steward: ADMINS, differentHistory: 'like-page', unknownPages: { everyone: 'read' } }));
    expect(rowsOf(plan).find((row) => row.subject === ref('revision', 'a-0'))?.before).toBeNull();
  });

  it('makes no row where the expected values match a mapped Role, and lists it with its members', async () => {
    const bundle = await bundleOf(
      [{ id: 'a', policy: { access: { everyone: 'none', principals: { 'role/admins': 'manage', 'role/sales': 'read' } } } }],
      [...BASE, roleRecord('admins'), roleRecord('sales')],
    );
    const target = world({
      users: [{ id: MEMBER, name: 'member', roles: [HR] }],
      roles: [{ id: HR, name: 'HR', source: 'sales' }],
    });
    target.mapping.roles.push({ role: ref('role', 'admins'), roleId: ADMINS });
    target.target.roles.push(mappedAdmins);
    const planned = await run(bundle, { steward: ADMINS }, target);
    const plan = readyPlan(planned);
    expect(plan.permissions.value.accessChanges).toEqual([]);
    const report = planned.calls.at(-1)?.answer.report;
    expect(report?.existingRoleAccess).toEqual([
      expect.objectContaining({ roleId: HR, members: [expect.objectContaining({ userId: MEMBER })], levels: [expect.objectContaining({ level: 'read' })] }),
    ]);
  });

  it('names one digest for the same access of several pages, files and past revisions', async () => {
    const same = { access: { everyone: 'read' as const } };
    const bundle = await bundleOf([
      { id: 'a', historyAccess: 'unknown', past: [same, same], attachments: [{ id: 'f', policy: same }] },
      { id: 'b', policy: same },
    ]);
    const plan = readyPlan(await run(bundle, { steward: ADMINS, differentHistory: 'like-page' }));
    const { accessChanges, accessAfters, accessBefores } = plan.permissions.value;
    expect(accessChanges.length).toBeGreaterThan(3);
    expect(accessAfters).toHaveLength(1);
    expect(accessBefores).toHaveLength(1);
    expect(new Set(accessChanges.map((change) => change.after))).toEqual(new Set([accessAfters[0].digest]));
  });
});

describe('the members of existing Roles (AC-12)', () => {
  const bundleFor = () =>
    bundleOf([{ id: 'a', policy: { access: { everyone: 'none', principals: { 'role/sales': 'read' } } } }], [...BASE, roleRecord('sales')]);
  const target = (users: Parameters<typeof world>[0] = {}) => world({ roles: [{ id: HR, name: 'HR', source: 'sales' }], ...users });
  const access = { steward: ADMINS, cannotExpress: 'narrow-page' };
  const reportOf = (planned: Awaited<ReturnType<typeof run>>) => planned.calls.at(-1)?.answer.report;

  it('lists a mapped Role with no member and notices one joining or leaving after the plan', async () => {
    const bundle = await bundleFor();
    const empty = target();
    const planned = await run(bundle, access, empty);
    const plan = readyPlan(planned);
    expect(reportOf(planned)?.existingRoleAccess).toEqual([expect.objectContaining({ roleId: HR, members: [] })]);
    const joined = target({ users: [{ id: MEMBER, name: 'member', roles: [HR] }] });
    expect((await recheck(planned, plan, joined)).kind).toBe('changed');

    const withMember = target({ users: [{ id: MEMBER, name: 'member', roles: [HR] }] });
    const second = await run(bundle, access, withMember);
    const leftAfter = target({ users: [{ id: MEMBER, name: 'member' }] });
    expect((await recheck(second, readyPlan(second), leftAfter)).kind).toBe('changed');
  });

  it('counts suspended and invited members apart, and leaves a mapped person to the page rows', async () => {
    const bundle = await bundleFor();
    const worldOf = target({
      users: [
        { id: MEMBER, name: 'member', roles: [HR] },
        { id: hex(0x103), name: 'suspended', roles: [HR], status: 3 },
        { id: hex(0x104), name: '', roles: [HR], status: 5 },
        { id: HANAKO, name: 'hanako', roles: [HR], person: 'alice' },
      ],
    });
    const planned = await run(bundle, access, worldOf);
    const [entry] = reportOf(planned)?.existingRoleAccess ?? [];
    expect(entry.members.map((member) => [member.userId, member.status])).toEqual([
      [MEMBER, 2],
      [hex(0x103), 3],
      [hex(0x104), 5],
    ]);
    expect(entry.levels.map((level) => [level.level, level.pages.length])).toEqual([['read', 1]]);
  });

  it('lists the members of a Role that only a ReaderSet names', async () => {
    const bundle = await bundleOf([{ id: 'a', policy: { access: { everyone: 'read', anonymous: 'read' } } }]);
    const worldOf = world({ users: [{ id: MEMBER, name: 'member', roles: [ROLE_ONE] }], roles: [{ id: ROLE_ONE, name: 'readers' }] });
    const planned = await run(bundle, { steward: ADMINS, publicPages: { roles: [{ id: ROLE_ONE, level: 'read' }] } }, worldOf);
    readyPlan(planned);
    expect(reportOf(planned)?.existingRoleAccess).toEqual([
      {
        roleId: ROLE_ONE,
        name: 'readers',
        members: [{ userId: MEMBER, name: 'member', status: 2 }],
        levels: [{ level: 'read', pages: [expect.objectContaining({ ref: ref('page', 'a') })] }],
      },
    ]);
  });

  it('does not count a page where the Role gets what everyone gets', async () => {
    const bundle = await bundleOf(
      [{ id: 'a', policy: { access: { everyone: 'read', principals: { 'role/sales': 'read' } } } }],
      [...BASE, roleRecord('sales')],
    );
    const planned = await run(bundle, access, target({ users: [{ id: MEMBER, name: 'member', roles: [HR] }] }));
    readyPlan(planned);
    expect(reportOf(planned)?.existingRoleAccess).toEqual([expect.objectContaining({ roleId: HR, levels: [] })]);
  });
});

describe('the existing scopes a membership opens (AC-12)', () => {
  const POLICY = hex(0x500);
  const ANCHOR = hex(0x600);
  const HEAD = hex(0x700);
  const bindings = (entries: [string, 'read' | 'edit'][]) =>
    canonicalizeBindings(entries.map(([id, level]) => ({ principalType: 'role', principalId: id, level }) as CanonicalPageAccessBinding)).sorted;
  const scopePage = (n: number, status: 'published' | 'deleted' | 'wip' | 'deprecated' | 'draft', creatorId: string | null = null) => ({
    pageId: hex(0x800 + n),
    path: `/wiki/${n}`,
    status,
    creatorId,
  });

  const scoped = async (
    policyBindings: [string, 'read' | 'edit'][],
    claims: string[] = [],
    pages = [scopePage(1, 'published')],
    { others = [], status }: { others?: CanonicalPageAccessBinding[]; status?: number } = {},
  ) => {
    const bundle = await bundleOf(
      [{ id: 'a', policy: { access: { everyone: 'none', principals: { 'role/sales': 'read' } } } }],
      [...BASE, roleRecord('sales'), membershipRecord('sales', 'alice'), membershipRecord('sales', 'taro')],
    );
    const worldOf = world({ users: [{ id: HANAKO, name: 'hanako', person: 'alice', status }], roles: [{ id: HR, name: 'HR', source: 'sales' }] });
    worldOf.access.actors = worldOf.access.actors.map((actor) => (actor.userId === HANAKO ? { ...actor, claimPageIds: claims } : actor));
    worldOf.target.uses.set(HR, [{ policyId: POLICY, headRevision: HEAD, anchorPageId: ANCHOR, level: 'edit', path: '/wiki' }]);
    worldOf.access.policies.set(POLICY, {
      policyId: POLICY,
      headRevision: HEAD,
      authorizationEpoch: 1,
      anchorPageId: ANCHOR,
      digest: digestOf('policy'),
      bindings: canonicalizeBindings([...bindings(policyBindings), ...others]).sorted,
    });
    worldOf.access.scopes.set(POLICY, pages);
    const planned = await run(bundle, { steward: ADMINS, cannotExpress: 'narrow-page' }, worldOf);
    return { planned, worldOf };
  };

  const increasesOf = (planned: Awaited<ReturnType<typeof run>>) => finalDetails(readyPlan(planned)).existingIncreases;

  it('reports the additions per user, with the pages that rise, not those hidden by lifecycle', async () => {
    const { planned } = await scoped(
      [[HR, 'edit']],
      [],
      [
        scopePage(1, 'published'),
        scopePage(2, 'deleted'),
        scopePage(3, 'wip'),
        scopePage(4, 'deprecated'),
        scopePage(5, 'draft', HANAKO),
        scopePage(6, 'draft', ADMINS),
      ],
    );
    const increase = increasesOf(planned).find((entry) => entry.userId === HANAKO);
    expect(increase).toMatchObject({ policyId: POLICY, path: '/wiki', before: 'none', after: 'edit' });
    expect(increase?.pages.map((page) => page.path)).toEqual(['/wiki/1', '/wiki/2', '/wiki/3', '/wiki/4', '/wiki/5']);
  });

  it('counts no increase for readers an everyone binding already covers', async () => {
    const { planned } = await scoped([[EVERYONE, 'edit']]);
    expect(increasesOf(planned)).toEqual([]);
    const raised = await scoped([
      [EVERYONE, 'read'],
      [HR, 'edit'],
    ]);
    expect(increasesOf(raised.planned)[0]).toMatchObject({ before: 'read', after: 'edit' });
  });

  const claimant = (level: 'read' | 'edit') => ({ principalType: 'linkClaimant', principalId: '*', level }) as CanonicalPageAccessBinding;
  const levelsOf = (entries: readonly { path: string; before: string; after: string }[] | undefined) =>
    entries?.map(({ path, before, after }) => [path, before, after]);

  it.each([
    {
      name: 'a claimed page that starts higher and still rises',
      role: 'edit' as const,
      link: 'read' as const,
      general: { before: 'none', after: 'edit' },
      pages: [
        ['/wiki/1', 'read', 'edit'],
        ['/wiki/2', 'none', 'edit'],
      ],
      exceptions: [['/wiki/1', 'read', 'edit']],
    },
    {
      name: 'a claimed page the membership does not raise',
      role: 'read' as const,
      link: 'edit' as const,
      general: { before: 'none', after: 'read' },
      pages: [['/wiki/2', 'none', 'read']],
      exceptions: [['/wiki/1', 'edit', 'edit']],
    },
  ])('lists $name as a claim exception', async ({ role, link, general, pages, exceptions }) => {
    const { planned } = await scoped([[HR, role]], [hex(0x801)], [scopePage(1, 'published'), scopePage(2, 'published')], { others: [claimant(link)] });
    const increase = increasesOf(planned).find((entry) => entry.userId === HANAKO);
    expect(increase).toMatchObject(general);
    expect(levelsOf(increase?.pages)).toEqual(pages);
    expect(levelsOf(increase?.claimExceptions)).toEqual(exceptions);
  });

  it('counts no increase for the owner of a page that follows the default, and keeps it for everyone else', async () => {
    const home = { ...scopePage(2, 'published'), homeOwnerId: HANAKO };
    const { planned } = await scoped([[HR, 'edit']], [], [scopePage(1, 'published'), home]);
    const pagesOf = (own: boolean) =>
      increasesOf(planned)
        .find((entry) => (entry.userId === HANAKO) === own)
        ?.pages.map((page) => page.path);
    expect(pagesOf(true)).toEqual(['/wiki/1']);
    expect(pagesOf(false)).toEqual(['/wiki/1', '/wiki/2']);
  });

  it('counts no increase for a user the policy denies by name', async () => {
    const denied = { principalType: 'user', principalId: HANAKO, level: 'none' } as CanonicalPageAccessBinding;
    const { planned } = await scoped([[HR, 'edit']], [], undefined, { others: [denied] });
    // The other new member, whom the denial does not name, still gains the Role's level.
    expect(increasesOf(planned).map((entry) => [entry.userId === HANAKO, entry.after])).toEqual([[false, 'edit']]);
  });

  it('reports what a suspended user gets once activated', async () => {
    const { planned } = await scoped([[HR, 'edit']], [], undefined, { status: 3 });
    const increase = increasesOf(planned).find((entry) => entry.userId === HANAKO);
    expect(increase).toMatchObject({ status: 3, before: 'none', after: 'edit' });
    expect(levelsOf(increase?.pages)).toEqual([['/wiki/1', 'none', 'edit']]);
  });

  it('keeps the claims of users with an existing use only', async () => {
    const { planned } = await scoped([[HR, 'edit']], [hex(0x801)]);
    const facts = finalDetails(readyPlan(planned)).facts;
    expect(facts.actors.find((actor) => actor.userId === HANAKO)?.claimPageIds).toEqual([hex(0x801)]);
  });

  it('stops when the head is not the one of the planned use', async () => {
    const { worldOf } = await scoped([[HR, 'edit']]);
    const head = worldOf.access.policies.get(POLICY);
    worldOf.access.policies.set(POLICY, { ...(head as NonNullable<typeof head>), headRevision: hex(0x701) });
    const bundle = await bundleOf(
      [{ id: 'a', policy: { access: { everyone: 'none', principals: { 'role/sales': 'read' } } } }],
      [...BASE, roleRecord('sales'), membershipRecord('sales', 'taro')],
    );
    const again = await run(bundle, { steward: ADMINS, cannotExpress: 'narrow-page' }, worldOf);
    expect(issuesOf(again.result)).toContainEqual({ code: 'target-changed', field: 'existingPolicyUses' });
  });

  it('reports what a user the plan creates gets once activated', async () => {
    const { planned } = await scoped([[HR, 'edit']]);
    const created = increasesOf(planned).find((entry) => entry.userId !== HANAKO);
    expect(created).toMatchObject({ name: 'taro', status: 3, before: 'none', after: 'edit', claimExceptions: [] });
    expect(levelsOf(created?.pages)).toEqual([['/wiki/1', 'none', 'edit']]);
  });

  it('reports the already-member disposition as no increase', async () => {
    const bundle = await bundleOf(
      [{ id: 'a', policy: { access: { everyone: 'none', principals: { 'role/sales': 'read' } } } }],
      [...BASE, roleRecord('sales'), membershipRecord('sales', 'alice')],
    );
    const worldOf = world({ users: [{ id: HANAKO, name: 'hanako', person: 'alice', roles: [HR] }], roles: [{ id: HR, name: 'HR', source: 'sales' }] });
    worldOf.target.uses.set(HR, [{ policyId: POLICY, headRevision: HEAD, anchorPageId: ANCHOR, level: 'edit', path: '/wiki' }]);
    worldOf.access.policies.set(POLICY, {
      policyId: POLICY,
      headRevision: HEAD,
      authorizationEpoch: 1,
      anchorPageId: ANCHOR,
      digest: digestOf('policy'),
      bindings: bindings([[HR, 'edit']]),
    });
    worldOf.access.scopes.set(POLICY, [scopePage(1, 'published')]);
    const planned = await run(bundle, { steward: ADMINS, cannotExpress: 'narrow-page' }, worldOf);
    expect(increasesOf(planned)).toEqual([]);
    expect(finalDetails(readyPlan(planned)).facts.existingScopes).toHaveLength(1);
  });
});
