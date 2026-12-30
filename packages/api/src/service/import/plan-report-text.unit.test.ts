import type { AccessReader, AccessReport, AccessSummary, ReportPage } from './plan-access-types';
import { formatImportPlanReport } from './plan-report';
import type { AccessAfter, AccessValue, ImportPlanReport, IssueSubject, PlanIssue, PlanLoss } from './plan-types';

const DIGEST = '0123456789abcdef'.repeat(4);
const hex = (n: number) => n.toString(16).padStart(24, '0');
const digest = (char: string) => char.repeat(64);

const NO_COUNTS = {
  source: { person: 0, role: 0, roleMembership: 0, page: 0, revision: 0, attachment: 0, permission: 0, link: 0, diagnostic: 0 },
  peopleCreate: null,
  peopleMap: null,
  rolesCreate: null,
  rolesMap: null,
  membershipAdd: null,
  membershipAlready: null,
  pageOrdinary: null,
  pagePortal: null,
  helperPages: null,
  revisionsSelected: null,
  revisionsExcluded: null,
  attachments: null,
  explicitPolicies: null,
  steps: null,
  sourceBodyBytes: null,
  selectedSourceBodyBytes: null,
  preparedBodyBytes: null,
  uniqueBundleBlobBytes: null,
  targetOriginalBlobBytes: null,
};
const counts = (overrides: Record<string, number>): ImportPlanReport['counts'] => ({ ...NO_COUNTS, ...overrides }) as ImportPlanReport['counts'];

const reportOf = (overrides: Partial<ImportPlanReport>): ImportPlanReport => ({
  state: 'ready',
  issues: [],
  complete: true,
  counts: counts({}),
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
  planDigest: DIGEST,
  linkItems: [],
  pages: [],
  ...overrides,
});

const accessOf = (overrides: Partial<AccessReport>): AccessReport => ({
  summary: null,
  changes: [],
  accessBefores: [],
  accessAfters: [],
  activationIncreases: [],
  pending: [],
  levelDifferences: [],
  existingRoleAccess: [],
  ...overrides,
});

const subject = (ref: string, path: string, title: string | null = null): IssueSubject => ({
  kind: 'page',
  ref: ref as IssueSubject['ref'],
  path,
  title,
  name: null,
});
const reportPage = (id: string, path: string, title: string | null = null): ReportPage => ({ ref: `page/${id}` as never, path, title });
const loss = (kind: PlanLoss['kind'], ref: string, path: string, action: string, count = 1): PlanLoss => ({
  kind,
  ref: ref as PlanLoss['ref'],
  diagnosticId: null,
  subjects: [subject(ref, path)],
  action,
  count,
});

const reader = (kind: 'person' | 'role', id: string, name: string, level: AccessReader['level'], status: number | null = null): AccessReader => ({
  id,
  kind,
  name,
  level,
  status,
  grants: [{ kind: kind === 'role' ? 'role' : 'exact-user', id }],
});

const lines = (report: ImportPlanReport, language: 'ja' | 'en') => formatImportPlanReport(report, language).split('\n');
const text = (report: ImportPlanReport, language: 'ja' | 'en') => formatImportPlanReport(report, language);

const STEWARD = hex(0xa0);
const steward = (name: string) => ({ roleId: STEWARD, name, stateRevision: null, membership: 'explicit' as const, protected: false });
const after = (everyone: AccessAfter['everyone'], steward_: string): AccessAfter => ({
  everyone,
  anonymous: 'none',
  linkClaimant: 'none',
  principals: [{ principal: 'role', targetId: STEWARD, ref: null, name: steward_, level: 'manage' }],
});
const afterValue = (char: string, value: AccessAfter): AccessValue<AccessAfter> => ({ digest: digest(char), value });
const beforeValue = (char: string, everyone: 'read' | 'none' | null, anonymous: 'read' | 'none' | null = 'none') => ({
  digest: digest(char),
  value: { everyone, anonymous, linkClaimant: 'none' as const, principals: [] },
});
const change = (ref: string, page: string, reasons: string[], before: string | null, afterDigest: string, action = 'replace-page-access') =>
  ({
    subject: ref as never,
    page: page as never,
    action: action as never,
    diagnosticIds: [],
    before: before === null ? null : digest(before),
    after: digest(afterDigest),
    targetPolicyId: hex(9),
    reasons: reasons as never,
  }) as AccessReport['changes'][number];

/** Example 1 of the specification: one page of a Markdown folder. */
const example1 = (): ImportPlanReport => {
  const index = reportPage('index', '/imported/', 'index');
  return reportOf({
    counts: counts({ peopleCreate: 1, rolesCreate: 0, membershipAdd: 0, pageOrdinary: 0, pagePortal: 1, revisionsSelected: 1, attachments: 0 }),
    access: accessOf({
      summary: {
        steward: steward('Editors'),
        groups: [{ policyBindingDigest: digest('a'), pages: [index], readers: [], everyone: 'read' }],
        decisions: [],
        syntheticRoles: [],
        existingIncreases: [],
      },
      changes: [change('page/index', 'page/index', ['unknown-page', 'steward'], null, 'c')],
      accessAfters: [afterValue('c', after('read', 'Editors'))],
    }),
    losses: [
      loss('conversionLosses', 'page/index', '/imported/', 'accept-loss', 5),
      loss('missingAuthors', 'page/index', '/imported/', 'missing-person', 2),
    ].map((row) => ({ ...row, subjects: [subject('page/index', '/imported/', 'index')] })),
  });
};

/** Example 2 of the specification: 28 pages in the order of their paths. */
const example2 = (): ImportPlanReport => {
  const d = Array.from({ length: 22 }, (_, i) => reportPage(`d${String(i + 1).padStart(2, '0')}`, `/imported/d${String(i + 1).padStart(2, '0')}`));
  const publicPages = [reportPage('public-1', '/imported/public-1'), reportPage('public-2', '/imported/public-2')];
  const sales = [reportPage('sales', '/imported/sales/'), reportPage('sales-a', '/imported/sales/a'), reportPage('sales-b', '/imported/sales/b')];
  const notes = reportPage('notes', '/imported/notes');
  const HR = hex(0xb0);
  const all = [...d, ...publicPages, ...sales, notes];
  const groups: AccessSummary['groups'] = [
    { policyBindingDigest: digest('1'), pages: [...d, ...publicPages], everyone: 'read', readers: [] },
    {
      policyBindingDigest: digest('2'),
      pages: sales,
      everyone: 'none',
      readers: [reader('role', HR, 'HR', 'edit'), reader('role', hex(0xb1), 'Sales', 'edit')],
    },
    {
      policyBindingDigest: digest('3'),
      pages: [notes],
      everyone: 'none',
      readers: [reader('person', hex(1), 'hanako', 'read', 2), reader('person', hex(2), 'taro', 'read', 3)],
    },
  ];
  const changes = [
    ...all.map((page) =>
      publicPages.includes(page) ? change(page.ref, page.ref, ['public-page', 'steward'], 'b', 'c') : change(page.ref, page.ref, ['steward'], 'd', 'c'),
    ),
    ...Array.from({ length: 3 }, (_, i) => change(`attachment/f${i}`, 'page/d01', ['follows-page'], null, 'c', 'replace-attachment-access')),
    ...Array.from({ length: 2 }, (_, i) => change(`revision/r${i}`, 'page/d01', ['follows-page'], null, 'c', 'expose-history')),
  ];
  return reportOf({
    counts: counts({
      peopleCreate: 3,
      rolesCreate: 1,
      membershipAdd: 3,
      pageOrdinary: 27,
      pagePortal: 1,
      revisionsSelected: 31,
      attachments: 3,
      peopleMap: 1,
      rolesMap: 1,
      membershipAlready: 1,
    }),
    existingRoleUses: [
      {
        userId: hex(7),
        username: 'yuki',
        roleId: HR,
        roleName: 'HR',
        suspended: false,
        uses: [{ policyId: 'p1', headRevision: 'h', anchorPageId: null, level: 'edit', path: '/handbook/' }],
      },
    ],
    access: accessOf({
      summary: {
        steward: steward('Migration Managers'),
        groups,
        decisions: [],
        syntheticRoles: [],
        existingIncreases: [
          {
            userId: hex(7),
            name: 'yuki',
            status: 2,
            policyId: 'p1',
            headRevision: 'h',
            path: '/handbook/',
            before: 'read',
            after: 'edit',
            pages: Array.from({ length: 4 }, () => ({ before: 'read', after: 'edit' }) as never),
            claimExceptions: [],
          },
        ],
      },
      changes,
      accessBefores: [beforeValue('b', 'read', 'read'), beforeValue('d', 'read')],
      accessAfters: [afterValue('c', after('read', 'Migration Managers'))],
      activationIncreases: [{ userId: hex(2), name: 'taro', pages: [{ ...notes, before: 'none', after: 'read' }] }],
      existingRoleAccess: [
        {
          roleId: HR,
          name: 'HR',
          members: [
            { userId: hex(1), name: 'hanako', status: 2 },
            { userId: hex(3), name: 'jiro', status: 3 },
          ],
          levels: [{ level: 'edit', pages: sales }],
        },
      ],
      unlistedPeopleWarning: true,
    }),
    refusedAttachments: [
      {
        ref: 'attachment/movie' as never,
        pageRef: 'page/d02',
        fileName: 'movie.mov',
        reasons: ['too-large'],
        size: 90_000_000,
        maxBytes: 50 * 1024 * 1024,
        page: subject('page/d02', '/imported/d02'),
        accepted: true,
      },
    ],
    losses: [
      ...Array.from({ length: 3 }, () => loss('historyExcluded', 'page/notes', '/imported/notes', 'exclude-history')).map((row, i) => ({
        ...row,
        ref: `revision/n${i}` as never,
      })),
      loss('conversionLosses', 'page/d05', '/imported/d05', 'accept-loss', 5),
      loss('originalBody', 'page/d06', '/imported/d06', 'keep-original', 0),
      loss('unresolvedLinks', 'page/d01', '/imported/d01', 'inert-link'),
      loss('unresolvedLinks', 'page/d02', '/imported/d02', 'inert-link'),
      loss('lostFragments', 'page/d03', '/imported/d03', 'drop-fragment'),
      ...Array.from({ length: 4 }, () => loss('missingAuthors', 'page/d04', '/imported/d04', 'missing-person')),
    ],
    names: [{ ref: 'page/d07', from: '/imported/Old Name', to: '/imported/d07', reason: 'collision', targetId: hex(4) }],
  });
};

const EX1_JA = [
  '取り込む計画ができました。まだ何も書き込んでいません。',
  '',
  '作るもの (取り込み先 /imported)',
  '  ページ 1 (うちポータル 1)、バージョン 1、添付 0',
  '  ユーザー 1、ロール 0、所属 0',
  '',
  '既にある wiki への影響',
  '  ありません',
  '',
  '読める人',
  '  ロール Editors のメンバーは、取り込むすべてのページを読んで管理できます',
  '  1 ページは元の閲覧範囲が分からないので、対応付けファイルの指定どおり、サインインしている全員が読めるようにします',
  '',
  '補うもの・失われるもの',
  '  変換で欠けるか形が変わる情報 5 件を、そのまま取り込みます: /imported/ (index) 5 件',
  '  著者の無い 2 件の著者を「不明な著者」にします: /imported/ (index) 2 件',
  '',
  'ここで確かめたのは、計画した時点での、取り込むページの権限です。取り込んだ後に所属・ロール・権限を変えると、読める人も変わります。',
  '1 件ずつの一覧は --json の報告で確かめられます。',
  'この内容で取り込むときは、次の SHA-256 を指定します。',
  `計画の SHA-256: ${DIGEST}`,
];

const EX1_EN = [
  'The import plan is ready. Nothing has been written yet.',
  '',
  'What is created (destination /imported)',
  '  1 page (1 portal), 1 revision, 0 attachments',
  '  1 user, 0 roles, 0 memberships',
  '',
  'Effect on your existing wiki',
  '  None',
  '',
  'Who can read',
  '  Members of the role Editors can read and manage every imported page',
  '  1 page had unknown access in the source, so it follows the mapping file: everyone who is signed in can read',
  '',
  'Filled in or lost',
  '  5 items are imported missing or changed by conversion: /imported/ (index) (5)',
  '  2 records without an author get an unknown author: /imported/ (index) (2)',
  '',
  'This covers the access of the imported pages as planned. If you change memberships, roles or permissions after the import, who can read changes too.',
  'See the --json report for every item.',
  'To import exactly this, give the SHA-256 below.',
  `Plan SHA-256: ${DIGEST}`,
];

const EX2_JA = [
  '取り込む計画ができました。まだ何も書き込んでいません。',
  '',
  '作るもの (取り込み先 /imported)',
  '  ページ 28 (うちポータル 1)、バージョン 31、添付 3',
  '  ユーザー 3、ロール 1、所属 3',
  '  今ある wiki のユーザー 1、ロール 1 をそのまま使います。所属 1 はすでにあります',
  '',
  '既にある wiki への影響',
  '  今あるページで権限が増える人 (1 件)',
  '    yuki: /handbook/ (4 ページ) 読める → 編集できる (ロール HR)',
  '',
  '読める人',
  '  ロール Migration Managers のメンバーは、取り込むすべてのページを読んで管理できます',
  '  有効にすると権限が増える人 (1 人)',
  '    taro: /imported/notes 読めない → 読める',
  '    この人たちは、アカウントが有効になるまではこれらのページを開けず、有効にすると上の権限を得ます。添付と過去のバージョンにも同じ権限が及びます。元の wiki では読めなかった人も含みます。有効にする前に権限を見直してください',
  '  今あるロール HR のメンバー 1 人が、取り込む 3 ページを編集できます (停止中などの 1 人は、有効にすると同じことができます)',
  '    メンバー: hanako と jiro',
  '    ページ: /imported/sales/、/imported/sales/a と /imported/sales/b',
  '  添付と、一緒に移す過去のバージョンにも同じ権限が及びます',
  '  添付 3 件は、ページを編集できる人が差し替えや削除もできるようになります (元の wiki では読むだけだった人も含みます)',
  '  取り込み元のデータに現れないゲストと外部協力者の権限と、各ユーザーのライセンスは確かめていません。この wiki でアカウントを作るか有効にすると、サインインしている全員に与えた権限を得ることがあります。すでにアカウントがあるゲストや外部協力者は、そのアカウントに対応付けると元の制限を引き継げます',
  '  24 ページ: サインインしている全員が読めます',
  '  3 ページ: ロール HR とロール Sales は編集できます',
  '  1 ページ: hanako は読めます。taro は有効にすると読めます',
  '  元の閲覧範囲と違う形で取り込むもの (28 件)',
  '    公開の範囲を置き換える・管理ロールを加える (2 ページ): /imported/public-1 と /imported/public-2',
  '      元の範囲: 全員は読める、サインインなしでも読める',
  '      取り込み後: 全員は読める、ロール Migration Managers は管理できる',
  '    元の範囲に管理ロールを加えるだけ (26 ページ)',
  '  匿名で読めた 2 ページは、サインインしたユーザーだけが読めるようになります。共有リンクは作りません',
  '  過去のバージョン 2 件は、ページと同じ権限になります',
  '',
  '補うもの・失われるもの',
  '  保存できない添付 1 件は取り込みません:',
  '    /imported/d02: movie.mov (上限より大きい、85.8 MB、上限 50.0 MB)',
  '    これらの添付を指すリンクと画像は文字になります (元の文章のまま取り込むバージョンは元の文字のままです)。上の件数にこの添付が含まれることがありますが、ファイルは保存しません',
  '  過去のバージョン 3 件は取り込みません: /imported/notes 3 件',
  '  変換で欠けるか形が変わる情報 5 件を、そのまま取り込みます: /imported/d05 5 件',
  '  元の文章のまま取り込むバージョン 1 件。このバージョンのリンクはクリックできず、元の wiki のアドレスは本文に残ります: /imported/d06',
  '  行き先の分からないリンク 2 件を文字にします: /imported/d01 と /imported/d02',
  '  リンクの見出しの指定 1 件を外します: /imported/d03',
  '  著者の無い 4 件の著者を「不明な著者」にします: /imported/d04 4 件',
  '  名前か置き場所を変えるもの (1 件)',
  '    /imported/Old Name → /imported/d07 (同じ名前のページがあるため)',
  '',
  'ここで確かめたのは、計画した時点での、取り込むページの権限です。取り込んだ後に所属・ロール・権限を変えると、読める人も変わります。',
  '1 件ずつの一覧は --json の報告で確かめられます。',
  'この内容で取り込むときは、次の SHA-256 を指定します。',
  `計画の SHA-256: ${DIGEST}`,
];

const EX2_EN = [
  'The import plan is ready. Nothing has been written yet.',
  '',
  'What is created (destination /imported)',
  '  28 pages (1 portal), 31 revisions, 3 attachments',
  '  3 users, 1 role, 3 memberships',
  '  Uses 1 existing user and 1 existing role. 1 membership already exists',
  '',
  'Effect on your existing wiki',
  '  People who gain access to existing pages (1)',
  '    yuki: /handbook/ (4 pages) can read → can edit (role HR)',
  '',
  'Who can read',
  '  Members of the role Migration Managers can read and manage every imported page',
  '  People whose access grows once their accounts are active (1)',
  '    taro: /imported/notes cannot read → can read',
  '    These people cannot open these pages until their accounts are active, and then get the listed access. The same access applies to the pages’ attachments and imported earlier versions. Some of them could not read these pages in the source wiki. Review their access before you activate their accounts.',
  '  1 current member of the role HR can edit 3 imported pages (1 more once their accounts are active)',
  '    Members: hanako and jiro',
  '    Pages: /imported/sales/, /imported/sales/a and /imported/sales/b',
  '  The same access applies to attachments and imported earlier revisions',
  '  3 attachments can be replaced or deleted by anyone who can edit the page, including people who could only read them in the source wiki',
  '  Access was not verified for guests and external collaborators who do not appear in the imported data, and no one’s license status was checked. If their accounts are created or enabled at the destination, they may receive the permissions granted to all signed-in users. Map guests and external collaborators who already have an account on this wiki to that account to keep their source restrictions.',
  '  24 pages: everyone who is signed in can read',
  '  3 pages: the role HR and the role Sales can edit',
  '  1 page: hanako can read; taro can read once activated',
  '  Imported with access that differs from the source (28)',
  '    public access is replaced, the managing role is added (2 pages): /imported/public-1 and /imported/public-2',
  '      Source: everyone can read, without signing in: can read',
  '      After import: everyone can read, the role Migration Managers can manage',
  '    Only the managing role is added (26 pages)',
  '  2 pages readable anonymously become readable by signed-in users only. No share link is created',
  '  2 earlier revisions get the same access as their page',
  '',
  'Filled in or lost',
  '  1 attachment cannot be stored and will not be imported:',
  '    /imported/d02: movie.mov (over the upload limit, 85.8 MB, limit 50.0 MB)',
  '    Links and images pointing at them become text (revisions imported with their original text keep their original characters). The counts above may include these attachments, but their files are not stored.',
  '  3 earlier revisions are not imported: /imported/notes (3)',
  '  5 items are imported missing or changed by conversion: /imported/d05 (5)',
  '  1 revision is imported with its original text. Its links are not clickable, and addresses of the source wiki stay in the text: /imported/d06',
  '  2 links with no known target become text: /imported/d01 and /imported/d02',
  '  1 heading target is dropped from links: /imported/d03',
  '  4 records without an author get an unknown author: /imported/d04 (4)',
  '  Renamed or moved (1)',
  '    /imported/Old Name → /imported/d07 (duplicate page name)',
  '',
  'This covers the access of the imported pages as planned. If you change memberships, roles or permissions after the import, who can read changes too.',
  'See the --json report for every item.',
  'To import exactly this, give the SHA-256 below.',
  `Plan SHA-256: ${DIGEST}`,
];

describe('import plan report text', () => {
  it('prints example 1 line by line in both languages (AC-1)', () => {
    expect(lines(example1(), 'ja')).toEqual(EX1_JA);
    expect(lines(example1(), 'en')).toEqual(EX1_EN);
  });

  it('prints example 2 line by line in both languages (AC-1)', () => {
    expect(lines(example2(), 'ja')).toEqual(EX2_JA);
    expect(lines(example2(), 'en')).toEqual(EX2_EN);
  });

  const issue = (code: PlanIssue['code'], overrides: Partial<PlanIssue> = {}): PlanIssue => ({ code, refs: [], targetIds: [], subjects: [], ...overrides });
  const blocked = (issues: PlanIssue[], overrides: Partial<ImportPlanReport> = {}) =>
    reportOf({ state: 'target-unusable', planDigest: null, issues, ...overrides });

  it.each([
    [
      'permissions-pending',
      reportOf({ state: 'permissions-pending', planDigest: null }),
      ['計画は途中です。権限の検査がまだ終わっていません。何も書き込んでいません。', '  今分かっている範囲では、ありません'],
      ['The plan is incomplete: access has not been checked yet. Nothing has been written.', '  None found so far'],
    ],
    [
      'preparation-pending',
      reportOf({ state: 'preparation-pending', planDigest: null }),
      ['計画は途中です。添付と本文の検査がまだ終わっていません。何も書き込んでいません。', '  今分かっている範囲では、ありません'],
      ['The plan is incomplete: attachments and page text have not been checked yet. Nothing has been written.', '  None found so far'],
    ],
    [
      'changed',
      blocked([
        issue('target-changed', { field: 'identity' }),
        issue('target-changed', { field: 'permissions' }),
        issue('target-changed', { field: 'gateEpoch' }),
        issue('target-changed', { field: 'policy.bindings' }),
      ]),
      [
        '計画を作った後に、取り込み先が変わりました。何も書き込んでいません。',
        '直すこと',
        '  変わったもの: この wiki の識別子、権限、取り込み先の状態',
        'もう一度、計画を作ってください。前の計画は適用できません。',
      ],
      [
        'The wiki changed after the plan was made. Nothing has been written.',
        'To fix',
        '  Changed: identifier of this wiki, permissions, target state',
        'Plan again. The previous plan can no longer be applied.',
      ],
    ],
    [
      'limit',
      blocked([issue('import.bound.exceeded', { field: 'planWorkingBytes', limit: 1024 * 1024, observed: 2 * 1024 * 1024 })], { counts: null }),
      [
        '取り込みの上限を超えたため、計画を作れませんでした。何も書き込んでいません。',
        '  計画に使うメモリが上限 1.0 MB を超えました (使った量 2.0 MB)。取り込む範囲を小さくしてください',
        '今の対応付けファイルは、そのまま使えます。新しい計画は作っていません。',
      ],
      [
        'The import exceeds a limit, so no plan was made. Nothing has been written.',
        '  The limit of 1.0 MB for memory for planning was exceeded (used 2.0 MB). Reduce what you import',
        'You can keep your mapping file as it is. No new plan was made.',
      ],
    ],
  ] as const)('words the %s scene (AC-2)', (_name, report, ja, en) => {
    for (const line of ja) expect(lines(report, 'ja')).toContain(line);
    for (const line of en) expect(lines(report, 'en')).toContain(line);
  });

  it('leaves out what is known of a change or a limit without source counts, and keeps the count of entries as a number', () => {
    const report = blocked([issue('import.bound.exceeded', { field: 'planJsonNodes', limit: 10 })], { counts: null });
    expect(text(report, 'ja')).not.toContain('分かっていること');
    expect(text(report, 'ja')).toContain('計画ファイルの項目の数が上限 10 を超えました (使った量 不明)');
  });

  const uses = (suspended: boolean) => [
    {
      userId: hex(7),
      username: 'yuki',
      roleId: hex(8),
      roleName: 'HR',
      suspended,
      uses: [{ policyId: 'p1', headRevision: 'h', anchorPageId: null, level: 'edit' as const, path: '/handbook/' }],
    },
  ];

  it('names who may gain access when the access check has not run (AC-3)', () => {
    const report = reportOf({ state: 'permissions-pending', planDigest: null, existingRoleUses: uses(true) });
    expect(text(report, 'ja')).toContain('今あるページで権限が増える可能性がある人 (1 件)\n    yuki (有効にすると): /handbook/ で編集できる (ロール HR)');
    expect(text(report, 'en')).toContain('People who may gain access to existing pages (1)\n    yuki (once activated): can edit /handbook/ (role HR)');
  });

  it('names the role of a computed increase, shows the highest page when the head does not change, and shows the section of an unusable wiki (AC-3)', () => {
    const increase = {
      userId: hex(7),
      name: 'yuki',
      status: 3,
      policyId: 'p1',
      headRevision: 'h',
      path: '/handbook/',
      before: 'read' as const,
      after: 'read' as const,
      pages: [
        { before: 'read', after: 'read' },
        { before: 'none', after: 'edit' },
      ] as never,
      claimExceptions: [],
    };
    const report = blocked([issue('prefix-occupied')], {
      existingRoleUses: uses(false),
      access: accessOf({
        summary: { steward: steward('Admins'), groups: [], decisions: [], syntheticRoles: [], existingIncreases: [increase] },
      }),
    });
    expect(text(report, 'ja')).toContain('yuki (有効にすると): /handbook/ (2 ページ) 読めない → 編集できる (ロール HR)');
    expect(text(report, 'ja')).toContain('作る数は、まだ分かりません');
    expect(text(report, 'en')).toContain('What would be created is not known yet');
    const many = accessOf({
      summary: {
        steward: steward('Admins'),
        groups: [],
        decisions: [],
        syntheticRoles: [],
        existingIncreases: Array.from({ length: 23 }, () => increase),
      },
    });
    expect(text(reportOf({ access: many }), 'ja')).toContain('今あるページで権限が増える人 (23 件)');
    expect(text(reportOf({ access: many }), 'ja')).toContain('\n    ほか 3 件\n');
  });

  const changed = (reasons: string[], count = 1, before: string | null = 'b', action = 'replace-page-access') => {
    const pages = Array.from({ length: count }, (_, i) => `page/p${i}`);
    return reportOf({
      pages: pages.map((ref, i) => subject(ref, `/imported/p${i}`)),
      access: accessOf({
        changes: pages.map((ref) => change(ref, ref, reasons, before, 'c', action)),
        accessBefores: [beforeValue('b', 'read')],
        accessAfters: [afterValue('c', after('none', 'Admins'))],
      }),
    });
  };

  it('groups rows of the same reason and ranges, orders them and counts the rows that only add the managers (AC-4)', () => {
    const report = changed(['source-wider', 'unknown-page'], 2);
    expect(text(report, 'ja')).toContain('指定した読み手にする・元のほうが広い (2 ページ): /imported/p0 と /imported/p1');
    const mixed = reportOf({
      pages: report.pages,
      access: accessOf({
        ...(report.access as AccessReport),
        changes: [
          change('page/p0', 'page/p0', ['public-page'], 'b', 'c'),
          change('page/p1', 'page/p1', ['allowed-when-activated'], 'b', 'c'),
          change('revision/r1', 'page/p1', ['steward'], 'b', 'c', 'expose-history'),
          change('page/p0', 'page/p0', ['steward'], 'b', 'c'),
        ],
      }),
    });
    const all = lines(mixed, 'ja');
    const at = (start: string) => all.findIndex((line) => line.trim().startsWith(start));
    expect(at('過去のバージョンを読めるようにする・管理ロールを加える (1 件)')).toBeGreaterThan(-1);
    expect(at('過去のバージョンを読めるようにする')).toBeLessThan(at('有効にすると広がることを許す'));
    expect(at('有効にすると広がることを許す')).toBeLessThan(at('公開の範囲を置き換える'));
    expect(at('公開の範囲を置き換える')).toBeLessThan(at('元の範囲に管理ロールを加えるだけ (1 ページ)'));
    expect(text(mixed, 'ja')).toContain('元の閲覧範囲と違う形で取り込むもの (4 件)');
    expect(text(changed(['steward'], 2), 'ja')).not.toContain('元の範囲:');
  });

  const single = (rows: AccessReport['changes'], everyones: ('read' | 'none')[] = ['read']) =>
    reportOf({
      access: accessOf({
        summary: {
          steward: steward('Admins'),
          groups: everyones.map((everyone, i) => ({
            policyBindingDigest: digest(String(i)),
            pages: [reportPage(`p${i}`, `/imported/p${i}`)],
            readers: [],
            everyone,
          })),
          decisions: [],
          syntheticRoles: [],
          existingIncreases: [],
        },
        changes: rows,
        accessAfters: [afterValue('c', after('read', 'Admins'))],
      }),
    });
  const unknownRow = (id: string, reasons = ['unknown-page', 'steward'], before: string | null = null) =>
    change(`page/${id}`, `page/${id}`, reasons, before, 'c');

  it('states pages of unknown range that share one readership in one line, and only then (AC-4)', () => {
    expect(text(single([unknownRow('p0'), unknownRow('p1')], ['read', 'read']), 'ja')).toContain(
      '2 ページは元の閲覧範囲が分からないので、対応付けファイルの指定どおり、サインインしている全員が読めるようにします',
    );
    const others = [
      single([unknownRow('p0'), unknownRow('p1')], ['read', 'none']),
      single([unknownRow('p0')], ['read', 'read']),
      single([unknownRow('p0', ['unknown-page', 'public-page'])]),
      single([unknownRow('p0', ['steward'])]),
      single([unknownRow('p0', ['unknown-page'], 'b')]),
      single([change('attachment/a', 'page/p0', ['unknown-page'], null, 'c')]),
    ];
    for (const report of others) {
      expect(text(report, 'ja')).not.toContain('指定どおり');
      expect(text(report, 'ja')).toMatch(/\d+ ページ: /);
    }
    expect(text(others[0], 'ja')).toContain('元の閲覧範囲が分からなかった 2 ページは、下の範囲にします');
  });

  it('words rows without reasons by their action (AC-4)', () => {
    const report = reportOf({
      accessChanges: [change('attachment/a', 'page/p0', [], null, 'c', 'narrow-attachment-access')],
      accessAfters: [afterValue('c', after('read', 'Admins'))],
      pages: [subject('page/p0', '/imported/p0', 'P')],
    });
    expect(text(report, 'ja')).toContain('添付の権限を狭める (1 件): /imported/p0 (P) の添付\n      元の範囲: 分からない');
    expect(text(report, 'en')).toContain('attachment access is narrowed (1 item): attachment of /imported/p0 (P)\n      Source: unknown');
  });

  it('words an unnamed reader in the ranges and the levels nobody can tell (AC-3)', () => {
    const report = reportOf({
      access: accessOf({
        changes: [change('page/p0', 'page/p0', ['source-wider'], 'b', 'c')],
        accessBefores: [
          {
            digest: digest('b'),
            value: {
              everyone: null,
              anonymous: null,
              linkClaimant: null,
              principals: [
                { principal: 'role', ref: 'role/x', level: 'read' },
                { principal: 'person', ref: 'person/y', level: 'edit' },
              ],
            } as never,
          },
        ],
        accessAfters: [afterValue('c', after('read', 'Admins'))],
      }),
    });
    expect(text(report, 'ja')).toContain(
      '元の範囲: 全員の権限は不明、サインインなしで読めたかは不明、共有リンクで読めたかは不明、名前を表示できないロールは読める、名前を表示できないユーザーは編集できる',
    );
    expect(text(report, 'en')).toContain(
      'Source: access of everyone is unknown, unknown whether readable without signing in, unknown whether readable by share link, the role whose name is not shown can read, user whose name is not shown can edit',
    );
  });

  it('shows the pending decisions of access with an example to add to the mapping file (AC-5)', () => {
    const report = reportOf({
      state: 'decisions-missing',
      planDigest: null,
      issues: [issue('decision-missing', { field: 'differentHistory' }), issue('decision-missing', { field: 'steward' })],
      pages: [subject('page/a', '/imported/a')],
      access: accessOf({
        pending: [{ page: 'page/a' as never, subjects: [], kinds: ['differentHistory', 'unknownPages', 'differentFiles'], diagnosticIds: [] }],
      }),
    });
    const ja = lines(report, 'ja');
    expect(ja).toContain('    /imported/a: 過去のバージョンの範囲が違う、閲覧範囲が分からない、添付の範囲がページと違う');
    expect(ja).toContain('  "access": {"unknownPages":{},"differentFiles":"narrow-page","differentHistory":"current-only"}');
    expect(ja.join('\n')).not.toContain('access.differentHistory');
    expect(ja.join('\n')).toContain('access.steward');
  });

  const author = (ref: string, overrides: Partial<PlanIssue> = {}) =>
    issue('author-missing', { refs: [ref as never], decisionKind: 'missingAuthors', subjects: [subject('page/a', '/imported/a')], ...overrides });
  const pending = (issues: PlanIssue[], overrides: Partial<ImportPlanReport> = {}) =>
    reportOf({ state: 'decisions-missing', planDigest: null, issues, ...overrides });

  const STOP_JA = [
    '    うち 1 件は、対応付けファイルの "except" で "stop" にしています: /imported/a に 1 件',
    '    取り込むには、その "stop" を "missing-person" に変えるか、"accept" で "missingAuthors" を決めてその指定を消してください',
  ];
  const STOP_EN = [
    '    1 of these are set to "stop" in "except" of the mapping file: 1 on /imported/a',
    '    To import them, change "stop" to "missing-person", or decide "missingAuthors" in "accept" and remove those entries',
  ];
  const personLines = (ref: string) => [
    `    特定の人にするときは、"missing-person" の代わりにその人の ref ("person/…") を書きます。1 件だけ決めるときは、"except" に {"ref":"${ref}","action":"person/…"} の形で足します`,
    `    To name a person, write their ref ("person/…") instead of "missing-person". To decide a single record, add an entry like {"ref":"${ref}","action":"person/…"} to "except"`,
  ];
  const ACCEPT = '  "accept": {"missingAuthors":"missing-person"}';

  it('says how to change a stop, and offers no accept for a kind that is only stopped (AC-8)', () => {
    const report = pending([author('revision/a-1', { reason: 'stopped' })]);
    const [ja, en] = [lines(report, 'ja'), lines(report, 'en')];
    expect(ja).toEqual(expect.arrayContaining(['  著者の無い記録 1 件: /imported/a に 1 件', ...STOP_JA]));
    expect(en).toEqual(expect.arrayContaining(STOP_EN));
    expect(ja.join('\n')).not.toContain('"accept": {');
    expect(ja.join('\n')).not.toContain('対応付けファイルに次を足して');
    expect(en.join('\n')).not.toContain('Add this to the mapping file');
    expect(ja.join('\n')).not.toContain('特定の人にするとき');
  });

  it('keeps the accept and names a person for the records that are not stopped (AC-8)', () => {
    const report = pending([author('revision/a-2'), author('revision/a-1', { reason: 'stopped' })]);
    const ja = lines(report, 'ja');
    expect(ja).toEqual(expect.arrayContaining(['  著者の無い記録 2 件: /imported/a に 2 件', ...STOP_JA, personLines('revision/a-2')[0], ACCEPT]));
    expect(lines(report, 'en')).toEqual(expect.arrayContaining([...STOP_EN, personLines('revision/a-2')[1]]));
  });

  it('shows the first record in byte order as the one to except, and no stop (AC-8)', () => {
    const report = pending([author('revision/b'), author('revision/a')]);
    const ja = lines(report, 'ja');
    expect(ja).toEqual(expect.arrayContaining([personLines('revision/a')[0], ACCEPT]));
    expect(lines(report, 'en')).toContain(personLines('revision/a')[1]);
    expect(ja.join('\n')).not.toContain('stop');
  });

  it('offers helperAuthor for the page made at the top of the destination (AC-8)', () => {
    const report = pending([issue('helper-author-missing', { refs: ['helper/root' as never], decisionKind: 'missingAuthors' })]);
    expect(lines(report, 'ja')).toContain(
      '    取り込み先の一番上に作るページの著者だけを決めるときは、"helperAuthor" に "missing-person" か "person/…" を書きます',
    );
    expect(lines(report, 'en')).toContain(
      '    To decide only the author of the page created at the top of the destination, set "helperAuthor" to "missing-person" or "person/…"',
    );
    expect(text(report, 'ja')).not.toContain('特定の人にするとき');
  });

  it('asks to change a stop in access whenever a page is undecided (AC-8)', () => {
    const report = pending([], {
      pages: [subject('page/a', '/imported/a')],
      access: accessOf({ pending: [{ page: 'page/a' as never, subjects: [], kinds: ['differentHistory'], diagnosticIds: [] }] }),
    });
    const ja = lines(report, 'ja');
    expect(ja[ja.indexOf('  "access": {"differentHistory":"current-only"}') + 1]).toBe(
      '  "access" の "except" で "stop" にしたページがあれば、その指定も変えてください',
    );
    expect(lines(report, 'en')).toContain('  If "except" in "access" sets a page to "stop", change that entry too');
  });

  it('keeps diagnostic identifiers, codes and internal names out, and escapes control characters (AC-6)', () => {
    const hostile = 'x\u0007\u200b';
    const named = blocked([
      issue('preparation-rejected', { reason: 'provider-unknown', subjects: [subject('page/a', '/imported/a', hostile)] }),
      issue('plan-io-invalid', { reason: 'digest' }),
    ]);
    const outputs = [example1(), example2(), named].flatMap((report) => [text(report, 'ja'), text(report, 'en')]);
    for (const output of outputs) {
      expect(output).not.toMatch(
        /\b(history-access|permission):|preparation-rejected|plan-io-invalid|current-only|planWorkingBytes|everyoneId|helper\/|Everyone:|版|provider-unknown/,
      );
    }
    for (const output of [text(named, 'ja'), text(example2(), 'ja')]) expect(output).not.toMatch(/Role /);
    for (const output of outputs) expect(output).not.toContain('\u0007');
    expect(text(named, 'ja')).toContain('x\\u0007\\u200b');
  });
});
