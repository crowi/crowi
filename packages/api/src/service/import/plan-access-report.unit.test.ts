import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ADMINS,
  membershipRecord,
  pageRecords,
  personRecord,
  planAccess,
  readyPlan,
  roleRecord,
  sealAccessBundle,
  world,
} from 'src/test/import-access-fixtures';
import { hex } from 'src/test/import-plan-fixtures';
import { formatImportAccessReport } from './plan-access-report';
import type { AccessReader, AccessReport, AccessSummary, ReportPage } from './plan-access-types';
import { formatImportPlanReport } from './plan-report';

const HANAKO = hex(0x101);
const HR = hex(0xb0);
const SALES = hex(0x201);

const page = (id: string, title: string): ReportPage => ({ ref: `page/${id}` as never, path: `/imported/${id}`, title });
const role = (id: string, name: string, level: AccessReader['level'] = 'read'): AccessReader => ({
  id,
  kind: 'role',
  name,
  level,
  status: null,
  grants: [{ kind: 'role', id }],
});
const person = (id: string, name: string, level: AccessReader['level'], status: number): AccessReader => ({
  id,
  kind: 'person',
  name,
  level,
  status,
  grants: [{ kind: 'exact-user', id }],
});

const group = (pages: ReportPage[], everyone: AccessReader['level'], readers: AccessReader[] = []): AccessSummary['groups'][number] => ({
  policyBindingDigest: 'a'.repeat(64),
  pages,
  everyone,
  readers,
});

const steward = { roleId: ADMINS, name: 'Migration Managers', stateRevision: null, membership: 'explicit' as const, protected: false };

const report = (overrides: Partial<AccessReport> = {}): AccessReport => ({
  summary: {
    steward,
    groups: [
      group([page('handbook', 'Handbook'), page('notice', 'Notice'), page('guide', 'Guide')], 'read'),
      group([page('sales', 'Sales')], 'none', [role(SALES, 'Imported Sales', 'edit')]),
    ],
    decisions: [],
    syntheticRoles: [],
    existingIncreases: [],
  },
  changes: [],
  accessBefores: [],
  accessAfters: [],
  activationIncreases: [],
  pending: [],
  levelDifferences: [],
  existingRoleAccess: [],
  ...overrides,
});

const text = (value: AccessReport, language: 'ja' | 'en') => {
  const { readers, undecided, scope } = formatImportAccessReport(value, language);
  return [...readers, ...undecided, ...scope].join('\n');
};

describe('the access report (AC-14)', () => {
  it('words the readers of the pages with the managers, in both languages', () => {
    const { readers } = formatImportAccessReport(report(), 'en');
    expect(readers).toEqual([
      'Members of the role Migration Managers can read and manage every imported page',
      '3 pages: everyone who is signed in can read',
      '1 page: the role Imported Sales can edit',
    ]);
    expect(formatImportAccessReport(report(), 'ja').readers).toEqual([
      'ロール Migration Managers のメンバーは、取り込むすべてのページを読んで管理できます',
      '3 ページ: サインインしている全員が読めます',
      '1 ページ: ロール Imported Sales は編集できます',
    ]);
    const everyone = report({ summary: { ...(report().summary as AccessSummary), steward: { ...steward, membership: 'implicit-all' as never } } });
    expect(formatImportAccessReport(everyone, 'en').readers[0]).toBe('Everyone who is signed in can read and manage every imported page');
  });

  it('tells who can read now and who only once activated, and who cannot', () => {
    const summary = {
      ...report().summary,
      groups: [
        group([page('notes', 'Notes')], 'read', [person(hex(1), 'hanako', 'edit', 2), person(hex(2), 'taro', 'read', 3), person(hex(3), 'jiro', 'none', 2)]),
      ],
    } as AccessSummary;
    expect(text(report({ summary }), 'en')).toContain(
      '1 page: everyone who is signed in can read; hanako can edit; taro can read once activated; jiro cannot read',
    );
    expect(text(report({ summary }), 'ja')).toContain(
      '1 ページ: サインインしている全員が読めます。hanako は編集できます。taro は有効にすると読めます。jiro は読めません',
    );
  });

  it('lists a member of a synthetic role as a reader, and says who is left when nobody is named', () => {
    const viaSynthetic = { ...person(hex(1), 'hanako', 'read', 2), grants: [{ kind: 'synthetic-role' as const, id: hex(8) }] };
    const summary = {
      ...report().summary,
      groups: [group([page('a', 'A')], 'none', [viaSynthetic]), group([page('b', 'B')], 'none', [])],
    } as AccessSummary;
    expect(formatImportAccessReport(report({ summary }), 'en').readers).toEqual(
      expect.arrayContaining(['1 page: hanako can read', '1 page: only members of the managing role can read']),
    );
    expect(formatImportAccessReport(report({ summary }), 'ja').readers).toContain('1 ページ: 管理するロールのメンバーだけが読めます');
  });

  it('counts the groups of readers and of changes that are left out past twenty', () => {
    const groups = Array.from({ length: 21 }, (_, i) => group([page(`p${i}`, `P${i}`)], 'none', [person(hex(i + 1), `u${i}`, 'read', 2)]));
    const changes = Array.from({ length: 22 }, (_, i) => ({
      subject: `page/p${i}` as const,
      page: `page/p${i}` as const,
      action: 'change-page-access' as const,
      diagnosticIds: [],
      before: 'b'.repeat(64),
      after: String(i).padStart(64, '0'),
      targetPolicyId: hex(9),
      reasons: ['source-wider' as const],
    }));
    const value = report({
      summary: { ...(report().summary as AccessSummary), groups },
      changes,
      accessBefores: [{ digest: 'b'.repeat(64), value: { everyone: 'read', anonymous: 'none', linkClaimant: 'none', principals: [] } }],
      accessAfters: changes.map((change, i) => ({
        digest: change.after,
        value: {
          everyone: 'none',
          anonymous: 'none',
          linkClaimant: 'none',
          principals: [{ principal: 'role', targetId: hex(9), ref: null, name: `R${i}`, level: 'read' }],
        },
      })),
    });
    const ja = text(value, 'ja');
    expect(ja).toContain('ほか 1 組 (1 ページ)');
    expect(ja).toContain('ほか 2 組 (2 ページ)');
    const en = text(value, 'en');
    expect(en).toContain('1 more group (1 page)');
    expect(en).toContain('2 more groups (2 pages)');
    expect(en).toContain('Imported with access that differs from the source (22)');
  });

  it('counts unknown sources by the page rows only', () => {
    const row = (subject: string, before: string | null) => ({
      subject: subject as never,
      page: 'page/a' as never,
      action: 'change-page-access' as const,
      diagnosticIds: [],
      before,
      after: 'c'.repeat(64),
      targetPolicyId: hex(9),
      reasons: ['source-wider' as const],
    });
    const value = report({ changes: [row('page/a', 'b'.repeat(64)), row('revision/a-0', null)] });
    expect(text(value, 'ja')).not.toContain('分からなかった');
    expect(text(report({ changes: [row('page/a', null)] }), 'ja')).toContain('元の閲覧範囲が分からなかった 1 ページは、下の範囲にします');
    expect(text(report({ changes: [row('page/a', null)] }), 'en')).toContain('1 page had unknown access in the source; it gets the range below');
  });

  it('names a level difference by the path of its page', () => {
    const value = report({
      levelDifferences: [
        { page: 'page/a', subject: 'attachment/f', principal: 'everyone', targetId: null, ref: null, name: null, expected: ['read', null], candidate: null },
        { page: 'page/a', subject: 'revision/r', principal: 'role', targetId: HR, ref: null, name: 'HR', expected: ['none'], candidate: 'edit' },
      ],
    });
    const pages = new Map([['page/a', { path: '/imported/a', title: 'A' }]]);
    expect(formatImportAccessReport(value, 'ja', pages).undecided).toEqual([
      '元の権限と合わないもの 2 件',
      '  /imported/a の添付 サインインしている全員: 元 読める/不明',
      '  /imported/a の過去のバージョン ロール HR: 元 読めない、候補 (未承認の試算) 編集できる',
    ]);
    expect(formatImportAccessReport(value, 'en', pages).undecided).toEqual([
      'Access that does not match the source (2)',
      '  attachment of /imported/a everyone who is signed in: source can read/unknown',
      '  earlier revision of /imported/a the role HR: source cannot read, candidate (unapproved estimate) can edit',
    ]);
  });

  it('names an invited user and a user or role whose name is not shown by their ids', () => {
    const summary = {
      ...report().summary,
      groups: [group([page('a', 'A')], 'none', [person(hex(4), '', 'read', 5), person(hex(5), '', 'read', 2), role(hex(6), '')])],
    } as AccessSummary;
    expect(text(report({ summary }), 'en')).toEqual(expect.stringContaining(`Invited user (${hex(4)})`));
    expect(text(report({ summary }), 'en')).toEqual(expect.stringContaining(`User whose name is not shown (${hex(5)})`));
    expect(text(report({ summary }), 'en')).toEqual(expect.stringContaining(`the role whose name is not shown (${hex(6)})`));
    expect(text(report({ summary }), 'ja')).toEqual(expect.stringContaining(`招待中のユーザー (${hex(4)})`));
    expect(text(report({ summary }), 'ja')).toEqual(expect.stringContaining(`名前を表示できないロール (${hex(6)})`));
  });

  it('summarizes existing roles, none gaining and more than twenty pages', () => {
    const many = Array.from({ length: 25 }, (_, i) => page(`p${i}`, `P${i}`));
    const value = report({
      existingRoleAccess: [
        { roleId: HR, name: 'HR', members: [], levels: [] },
        {
          roleId: SALES,
          name: 'Sales',
          members: [
            { userId: hex(1), name: 'hanako', status: 2 },
            { userId: hex(2), name: 'taro', status: 3 },
          ],
          levels: [{ level: 'edit', pages: many }],
        },
      ],
      pending: [{ page: 'page/x' as never, subjects: [], kinds: ['publicPages'], diagnosticIds: [] }],
    });
    const en = text(value, 'en');
    expect(en).toContain('No current member of the role HR gains access');
    expect(en).toContain('1 current member of the role Sales can edit 25 imported pages (1 more once their accounts are active)');
    expect(en).toContain('The same access applies to attachments and imported earlier revisions');
    expect(en).toContain('The role summaries count only pages whose access is decided');
    expect(en).toContain('and 5 more pages');
    expect(en).not.toContain('/imported/p20');
    const ja = text(value, 'ja');
    expect(ja).toContain('今あるロール HR のメンバーに、新しく広がる権限はありません');
    expect(ja).toContain('今あるロール Sales のメンバー 1 人が、取り込む 25 ページを編集できます (停止中などの 1 人は、有効にすると同じことができます)');
    expect(ja).toContain('上のロールのまとめは、権限が決まったページだけを数えています');
  });

  it('counts what a long list leaves out in the unit of the list', () => {
    const members = Array.from({ length: 25 }, (_, i) => ({ userId: hex(i + 1), name: `member ${i}`, status: 2 }));
    const changes = Array.from({ length: 23 }, (_, i) => ({
      subject: `page/p${i}` as const,
      page: `page/p${i}` as const,
      action: 'change-page-access' as const,
      diagnosticIds: [],
      before: null,
      after: 'c'.repeat(64),
      targetPolicyId: hex(9),
      reasons: ['source-wider' as const],
    }));
    const value = report({
      changes,
      existingRoleAccess: [{ roleId: SALES, name: 'Sales', members, levels: [{ level: 'read', pages: [page('a', 'A')] }] }],
    });
    const en = text(value, 'en');
    expect(en).toContain('and 5 more people');
    expect(en).toContain('and 3 more pages');
    const ja = text(value, 'ja');
    expect(ja).toContain('ほか 5 人');
    expect(ja).toContain('ほか 3 ページ');
  });

  it('words the one row left out of an English list in the singular', () => {
    const rows = Array.from({ length: 21 }, (_, i) => i);
    const value = report({
      activationIncreases: rows.map((i) => ({ userId: hex(i + 1), name: `u${i}`, pages: [] })),
      pending: rows.map((i) => ({ page: `page/p${i}` as const, kinds: ['unknownPages' as const] })),
      levelDifferences: rows.map((i) => ({
        page: `page/p${i}` as const,
        subject: `page/p${i}` as const,
        principal: 'everyone' as const,
        targetId: null,
        ref: null,
        name: null,
        expected: ['none' as const],
        candidate: null,
      })),
    });
    const en = text(value, 'en').split('\n');
    expect(en).toEqual(expect.arrayContaining(['  1 more person', '  1 more page', '  1 more item']));
  });

  it('words an invited person in the activation list and the level differences', () => {
    const invited = hex(7);
    const value = report({
      invitedUserIds: [invited],
      activationIncreases: [{ userId: invited, name: '', pages: [{ ...page('a', 'A'), before: 'none', after: 'read' }] }],
      levelDifferences: [
        { page: 'page/a', subject: 'page/a', principal: 'person', targetId: invited, ref: null, name: '', expected: ['none'], candidate: 'read' },
      ],
    });
    expect(text(value, 'en').match(new RegExp(`Invited user \\(${invited}\\)`, 'g'))).toHaveLength(2);
    expect(text(value, 'ja').match(new RegExp(`招待中のユーザー \\(${invited}\\)`, 'g'))).toHaveLength(2);
  });

  it('calls no one in the activation list suspended, since invited and pending people are in it (AC-8)', () => {
    const invited = hex(7);
    const value = report({
      invitedUserIds: [invited],
      activationIncreases: [{ userId: invited, name: '', pages: [{ ...page('a', 'A'), before: 'none', after: 'read' }] }],
    });
    expect(text(value, 'ja')).toContain('有効にすると権限が増える人 (1 人)');
    expect(text(value, 'ja')).not.toContain('停止中');
    expect(text(value, 'en')).toContain('People whose access grows once their accounts are active (1)');
    expect(text(value, 'en')).not.toMatch(/suspended/i);
  });

  it('lists no row when every one only follows its page', () => {
    const change = {
      subject: 'attachment/a',
      page: 'page/sales',
      action: 'replace-attachment-access',
      diagnosticIds: [],
      before: null,
      after: 'b'.repeat(64),
      targetPolicyId: ADMINS,
    };
    const only = report({ changes: [{ ...change, reasons: ['follows-page'] }] as never });
    expect(text(only, 'ja')).not.toContain('元の閲覧範囲と違う形');
    expect(text(only, 'ja')).toContain('添付 1 件は、ページを編集できる人が差し替えや削除もできるようになります');
  });

  it('says what the check does not cover', () => {
    expect(formatImportAccessReport(report(), 'ja').scope).toEqual([
      'ここで確かめたのは、計画した時点での、取り込むページの権限です。取り込んだ後に所属・ロール・権限を変えると、読める人も変わります。',
    ]);
    expect(formatImportAccessReport(report(), 'en').scope).toEqual([
      'This covers the access of the imported pages as planned. If you change memberships, roles or permissions after the import, who can read changes too.',
    ]);
  });

  it('prints the fixed texts only under their conditions', () => {
    const none = text(report(), 'ja');
    expect(none).not.toContain('確かめていません');
    expect(none).not.toContain('有効にすると権限が増える');
    expect(none).not.toContain('ゲスト');
    const change = {
      subject: 'page/sales' as const,
      page: 'page/sales' as const,
      action: 'accept-recorded-access' as const,
      diagnosticIds: [],
      before: 'b'.repeat(64),
      after: 'c'.repeat(64),
      targetPolicyId: hex(9),
      reasons: ['recorded-access' as const],
    };
    const before = (anonymous: 'none' | null, linkClaimant: 'none' | null) => [
      { digest: 'b'.repeat(64), value: { everyone: 'read' as const, anonymous, linkClaimant, principals: [] } },
    ];
    expect(text(report({ changes: [change], accessBefores: before(null, null) }), 'ja')).toContain('匿名と公開リンクで読めたかは、確かめていません');
    expect(text(report({ changes: [change], accessBefores: before(null, 'none') }), 'ja')).toContain('匿名で読めたかは、確かめていません');
    expect(text(report({ changes: [change], accessBefores: before('none', null) }), 'ja')).toContain('公開リンクで読めたかは、確かめていません');
    expect(text(report({ changes: [change], accessBefores: before('none', 'none') }), 'ja')).not.toContain('確かめていません');

    const publicBefore = [
      { digest: 'b'.repeat(64), value: { everyone: 'read' as const, anonymous: 'read' as const, linkClaimant: 'read' as const, principals: [] } },
    ];
    expect(text(report({ changes: [change], accessBefores: publicBefore }), 'ja')).toContain(
      '匿名で読めた 1 ページと、共有リンクで読めた 1 ページは、サインインしたユーザーだけが読めるようになります。共有リンクは作りません',
    );
    expect(text(report({ changes: [change], accessBefores: publicBefore }), 'en')).toContain(
      '1 page readable anonymously and 1 page readable by a share link become readable by signed-in users only. No share link is created',
    );

    const activated = report({
      activationIncreases: [{ userId: hex(2), name: 'taro', pages: [{ ...page('a', 'A'), before: 'none', after: 'read' }] }],
      unlistedPeopleWarning: true,
      summary: {
        ...(report().summary as AccessSummary),
        syntheticRoles: [{ ref: 'role/s' as never, name: 'Readers of A', people: ['person/a' as never], roleId: hex(8) }],
      },
    });
    expect(text(activated, 'ja')).toContain('有効にすると権限が増える人 (1 人)');
    expect(text(activated, 'ja')).toContain('元の wiki では読めなかった人も含みます。有効にする前に権限を見直してください');
    expect(text(activated, 'en')).toContain(
      'These people cannot open these pages until their accounts are active, and then get the listed access. The same access applies to the pages’ attachments and imported earlier versions. Some of them could not read these pages in the source wiki. Review their access before you activate their accounts.',
    );
    expect(text(activated, 'en')).toContain(
      'Access was not verified for guests and external collaborators who do not appear in the imported data, and no one’s license status was checked.',
    );
    expect(text(activated, 'ja').match(/ゲストと外部協力者の権限と/g)).toHaveLength(1);
    expect(text(activated, 'ja')).toContain('1 人ずつの権限は、次のロールを作って置き換えます (1 件): Readers of A (1 人)');
  });
});

describe('the report of a plan (AC-14)', () => {
  let root: string;
  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'plan-access-report-'));
  });
  afterAll(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('shows the five examples before the digest and never an address or a secret', async () => {
    const records = [
      personRecord('alice', 'alice@example.invalid'),
      personRecord('taro'),
      roleRecord('sales'),
      membershipRecord('sales', 'taro'),
      ...pageRecords([
        { id: 'handbook', policy: { access: { everyone: 'read', anonymous: 'read' } } },
        { id: 'sales', policy: { access: { everyone: 'none', principals: { 'role/sales': 'edit' } } } },
        { id: 'research', policy: { access: { everyone: 'none', principals: { 'person/alice': 'read', 'person/taro': 'read' } } } },
        {
          id: 'events',
          policy: { access: { everyone: 'read' } },
          attachments: [{ id: 'budget', policy: { access: { everyone: 'none', principals: { 'person/alice': 'read' } } } }],
        },
        { id: 'handover', historyAccess: 'unknown', policy: { coverage: 'partial', access: { everyone: null } } },
      ]),
    ];
    const dir = path.join(root, 'bundle');
    const bundleDigest = await sealAccessBundle(dir, { records });
    const target = world({ users: [{ id: HANAKO, name: 'hanako@example.invalid', person: 'alice' }], roles: [{ id: HR, name: 'HR' }] });
    const run = await planAccess({
      dir,
      bundleDigest,
      mappingDir: root,
      world: target,
      access: {
        steward: ADMINS,
        publicPages: { everyone: 'read' },
        unknownPages: { roles: [{ id: HR, level: 'read' }] },
        differentFiles: 'narrow-page',
        differentHistory: 'current-only',
        cannotExpress: 'narrow-page',
        except: [{ page: 'page/handbook', scope: 'page', unknownPages: { everyone: 'read' } }],
      },
    });
    const plan = readyPlan(run);
    for (const language of ['ja', 'en'] as const) {
      const report = run.result.kind === 'ready' ? run.result.report : null;
      const lines = formatImportPlanReport(report as NonNullable<typeof report>, language);
      expect(lines).not.toContain('@example');
      expect(lines.indexOf((report as NonNullable<typeof report>).planDigest as string)).toBeGreaterThan(lines.indexOf('Migration Managers'));
      for (const id of ['handbook', 'events', 'handover']) expect(lines).toContain(`/imported/${id}`);
      expect(lines).toContain(language === 'ja' ? '元の範囲に管理ロールを加えるだけ (2 ページ)' : 'Only the managing role is added (2 pages)');
      expect(lines).toContain(language === 'ja' ? '指定した読み手にする' : 'replaced by the readers you named');
    }
  });

  it('tells how to fix the access problems', () => {
    const base = {
      state: 'target-unusable' as const,
      complete: true,
      counts: null,
      prefix: '/imported',
      origins: [],
      names: [],
      existingRoleUses: [],
      accessChanges: [],
      accessBefores: [],
      accessAfters: [],
      decisions: [],
      losses: [],
      emailMatches: [],
      planDigest: null,
      linkItems: [],
      pages: [],
    };
    const issue = (reason: string) => ({ code: 'preparation-rejected' as const, reason, refs: [], targetIds: [], subjects: [] });
    for (const [reason, word] of [
      ['access-steward-unusable', 'access.steward'],
      ['access-proof-mismatch', 'does not reproduce'],
      ['access-diagnostic-unmatched', 'matches nothing'],
    ]) {
      expect(formatImportPlanReport({ ...base, issues: [issue(reason)] }, 'en')).toContain(word);
    }
    const missing = { code: 'decision-missing' as const, field: 'differentFiles', refs: [], targetIds: [], subjects: [] };
    expect(formatImportPlanReport({ ...base, issues: [missing] }, 'en')).toContain('access.differentFiles');
    expect(formatImportPlanReport({ ...base, issues: [missing] }, 'ja')).toContain('access.differentFiles');
  });
});
