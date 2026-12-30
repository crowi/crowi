import type { ValidationReport } from '@crowi/import-contract';

import { MARKDOWN_DIAGNOSTIC_CODES } from '../../../../plugin-import-markdown/src/diagnostics';
import { executeImportSource, type ImportSourceCommand } from './import-cli-source';
import { bundleLines, DIAGNOSTIC_TEXT, describeCode, type ImportTextLanguage } from './import-cli-text';

const mockValidateBundle = jest.fn();
const mockPrepareImport = jest.fn();
jest.mock('@crowi/import-contract', () => ({
  ...jest.requireActual('@crowi/import-contract'),
  validateBundle: (...args: unknown[]) => mockValidateBundle(...args),
  prepareImport: (...args: unknown[]) => mockPrepareImport(...args),
}));

const DIGEST = 'a'.repeat(64);

type Overrides = Record<string, unknown>;

/** The report of E3: a source whose codes this Crowi does not know. */
const report = (overrides: Overrides = {}) =>
  ({
    status: 'valid',
    phase: 'whole',
    issues: [],
    issueCount: 0,
    issuesTruncated: false,
    diagnosticCountsComplete: true,
    diagnosticCountsByCode: [
      { code: 'import.acme.lost_widget', count: 2 },
      { code: 'import.acme.note', count: 1 },
    ],
    warnings: [],
    warningCount: 0,
    warningsTruncated: false,
    losses: [],
    lossCount: 0,
    lossesTruncated: false,
    requiredDecisions: [],
    requiredDecisionCount: 3,
    acceptedExtractionDecisions: [],
    acceptedExtractionDecisionCount: 0,
    acceptedExtractionDecisionsTruncated: false,
    extractionRequirements: [],
    extractionRequirementsTruncated: false,
    bundleDigest: DIGEST,
    capabilities: {
      pages: { permissions: 'complete', history: 'available' },
      attachments: { permissions: 'complete' },
      consistency: { snapshot: 'point-in-time', basis: [] },
      checkpoint: 'resumable',
    },
    counts: { person: 0, role: 0, roleMembership: 0, page: 1, revision: 1, policy: 1, attachment: 0, link: 0, diagnostic: 3 },
    blobCount: 0,
    ...overrides,
  }) as unknown as ValidationReport;

const run = (command: ImportSourceCommand) =>
  executeImportSource(command, { cwd: '/', env: {}, signal: new AbortController().signal, progress: () => undefined });

/** `--recover-seal` reads no source, so the mocked SDK is all it takes. */
const prepare = (lang: ImportTextLanguage) => run({ json: false, lang, action: 'prepare', mode: 'recover-seal', dir: '/bundle' });
const check = (lang: ImportTextLanguage) => run({ json: false, lang, action: 'check', dir: '/bundle' });

const E3 = {
  ja: [
    'crowi-admin: import prepare',
    '取り込みデータ (bundle) を作りました。',
    `bundleDigest: ${DIGEST}`,
    '件数: 人 0、ロール 0、所属 0、ページ 1、バージョン 1、閲覧権限の記録 1、添付 0、リンク 0、ファイルの実体 0',
    '取り込み元から読めた範囲:',
    '  ページの閲覧権限: すべて読めた',
    '  ページの履歴: 過去のバージョンも読めた',
    '  添付の閲覧権限: すべて読めた',
    '  中断した取得の再開: できる',
    '診断: 3 件',
    'その他の診断:',
    '  import.acme.lost_widget: 2 件',
    '  import.acme.note: 1 件',
    '次に行うこと: `crowi-admin import check <--out の directory>` でいつでも検査できます。directory は運用者だけが読めるようにしておいてください。',
  ],
  en: [
    'crowi-admin: import prepare',
    'Created the import data (bundle).',
    `bundleDigest: ${DIGEST}`,
    'Counts: people: 0, roles: 0, memberships: 0, pages: 1, versions: 1, access records: 1, attachments: 0, links: 0, stored files: 0',
    'What was read from the source:',
    '  page access rules: read in full',
    '  page history: past versions included',
    '  attachment access rules: read in full',
    '  resuming an interrupted read: supported',
    'Diagnostics: 3',
    'Other diagnostics:',
    '  import.acme.lost_widget: 2',
    '  import.acme.note: 1',
    'Next: Check it any time with `crowi-admin import check <the --out directory>`. Keep the directory readable by operators only.',
  ],
};

const succeed = (value: ValidationReport) => {
  mockValidateBundle.mockResolvedValue(value);
  mockPrepareImport.mockImplementation(async (options: { validateCandidate: (candidate: object) => Promise<void> }) => {
    await options.validateCandidate({});
    return { bundleDigest: DIGEST };
  });
};

test.each(['ja', 'en'] as const)('a source with codes of its own is reported by code and count (%s)', async (lang) => {
  succeed(report());
  const { humanText } = await prepare(lang);
  expect(humanText.split('\n')).toEqual(E3[lang]);
});

describe('the table of diagnostic codes', () => {
  const LINK_CODES = ['not_found', 'ambiguous', 'unsupported', 'unreadable'].map((reason) => `import.link.unresolved_${reason}`);
  const OTHER_PLUGINS = ['import.confluence.body_conversion', 'import.notion.body_conversion', 'import.notion.property_loss'];

  test('holds every code of the Markdown source and of the links, and no other of theirs', () => {
    const codes = Object.keys(DIAGNOSTIC_TEXT);
    expect([...codes].sort()).toEqual([...LINK_CODES, ...MARKDOWN_DIAGNOSTIC_CODES, ...OTHER_PLUGINS].sort());
    for (const code of codes) {
      expect(DIAGNOSTIC_TEXT[code].en).not.toBe('');
      expect(DIAGNOSTIC_TEXT[code].ja).not.toBe('');
    }
  });

  test('sorts the codes of the other plugins into the ones to check', () => {
    expect(OTHER_PLUGINS.map((code) => DIAGNOSTIC_TEXT[code].group)).toEqual(['check', 'check', 'check']);
  });
});

describe('bundleLines', () => {
  const lines = (lang: ImportTextLanguage, overrides: Overrides = {}, retry: 'prepare' | 'check' | null = null) => bundleLines(lang, report(overrides), retry);

  const fixable = { diagnosticCountsByCode: [{ code: 'import.markdown.unused_asset', count: 1 }] };

  test.each<['prepare' | 'check' | null, string | undefined, string | undefined]>([
    [
      'prepare',
      '直す場合は、取り込み元を直してから、新しい --out で prepare をやり直してください。',
      'To fix them, change the source and run prepare again with a new --out.',
    ],
    [
      'check',
      '直す場合は、取り込み元を直してから `crowi-admin import prepare` を新しい --out で実行してください。',
      'To fix them, change the source and run `crowi-admin import prepare` with a new --out.',
    ],
    [null, undefined, undefined],
  ])('after %s says how to fix what can be fixed', (retry, ja, en) => {
    for (const [lang, line] of [
      ['ja', ja],
      ['en', en],
    ] as const) {
      const after = lines(lang, fixable, retry);
      const row = after.findIndex((text) => text.endsWith('(import.markdown.unused_asset)'));
      expect(after.slice(row + 1)).toEqual(line ? [line] : []);
    }
  });

  test('groups the codes in order, each under its heading', () => {
    const diagnosticCountsByCode = [
      'import.acme.note',
      'import.markdown.index_wins',
      'import.markdown.missing_author',
      'import.markdown.unused_asset',
      'import.link.unresolved_not_found',
    ].map((code) => ({ code, count: 1 }));
    const all = lines('en', { diagnosticCountsByCode });
    expect(all.slice(all.indexOf('Diagnostics: 3'))).toEqual([
      'Diagnostics: 3',
      'Problems you can fix:',
      '  The linked page or file is not found: 1 (import.link.unresolved_not_found)',
      '  A file no page refers to (not imported): 1 (import.markdown.unused_asset)',
      'Things to check:',
      "  Both index.md and README.md exist; index.md is the folder's page: 1 (import.markdown.index_wins)",
      'Other diagnostics:',
      '  import.acme.note: 1',
      'Information this source does not have. You decide how to handle it when you make the import plan:',
      '  No author is recorded: 1 (import.markdown.missing_author)',
    ]);
  });

  test("describes a code of the SDK's errors among the others", () => {
    const diagnosticCountsByCode = [{ code: 'import.source.access_denied', count: 1 }];
    expect(lines('ja', { diagnosticCountsByCode })).toContain('  取り込み元がアクセスを拒否しました: 1 件 (import.source.access_denied)');
  });

  test('counts that are not complete say at least, and never that there is nothing to fix', () => {
    const overrides = { diagnosticCountsComplete: false, acceptedExtractionDecisionCount: 1 };
    const ja = lines('ja', overrides);
    expect(ja).toContain('診断: 3 件 (うち移行先の計画で決めるもの 少なくとも 3 件、取得のときに受け入れた損失 少なくとも 1 件)');
    expect(ja).toContain('  import.acme.note: 少なくとも 1 件');
    expect(ja).not.toContain('直せる問題はありません。');
    const en = lines('en', { ...overrides, diagnosticCountsByCode: [] });
    expect(en).toContain('Diagnostics: 3 (at least 3 of them are decided in the target plan; at least 1 losses were accepted while reading)');
    expect(en).not.toContain('There is nothing to fix.');
  });

  test('says what is decided in the target plan only when it is not everything, and the accepted losses', () => {
    expect(lines('en')).toContain('Diagnostics: 3');
    expect(lines('en', { requiredDecisionCount: 2 })).toContain('Diagnostics: 3 (2 of them are decided in the target plan)');
    expect(lines('en', { acceptedExtractionDecisionCount: 2 })).toContain('Diagnostics: 3 (2 losses were accepted while reading)');
    expect(lines('ja', { requiredDecisionCount: 2, acceptedExtractionDecisionCount: 2 })).toContain(
      '診断: 3 件 (うち移行先の計画で決めるもの 2 件、取得のときに受け入れた損失 2 件)',
    );
  });

  test('says there is nothing to fix when only information is missing', () => {
    expect(lines('en', { diagnosticCountsByCode: [{ code: 'import.markdown.missing_author', count: 3 }] })).toContain('There is nothing to fix.');
    expect(lines('en', fixable)).not.toContain('There is nothing to fix.');
  });

  test.each<[string, string, string, string, string]>([
    ['partial', 'unavailable', 'none', '一部だけ読めた|取得できない|できない', 'read in part|not available|not supported'],
    ['absent', 'current-only', 'resumable', '取り込み元に無い|現在のバージョンだけ|できる', 'not in the source|current versions only|supported'],
    ['complete', 'available', 'none', 'すべて読めた|過去のバージョンも読めた|できない', 'read in full|past versions included|not supported'],
  ])('reads permissions %s, history %s and checkpoint %s', (permissions, history, checkpoint, ja, en) => {
    const capabilities = { pages: { permissions, history }, attachments: { permissions }, consistency: { snapshot: 'unknown', basis: [] }, checkpoint };
    for (const [lang, expected] of [
      ['ja', ja],
      ['en', en],
    ] as const) {
      const [page, past, resume] = expected.split('|');
      const values = lines(lang, { capabilities })
        .filter((line) => line.startsWith('  ') && !line.includes('import.'))
        .map((line) => line.split(': ')[1]);
      expect(values).toEqual([page, past, page, resume]);
    }
  });

  test('says nothing about a bundle that could not be read, but its problems', () => {
    const physical = { status: 'invalid', issues: [{ code: 'import.bundle.digest_mismatch' }], diagnosticCountsComplete: false };
    expect(lines('en', { ...physical, diagnosticCountsByCode: [], counts: null, blobCount: null, capabilities: null })).toEqual([
      'Problems found:',
      `  import.bundle.digest_mismatch: 1 — ${describeCode('import.bundle.digest_mismatch', 'en')}`,
    ]);
  });
});

describe('the lines of a command', () => {
  test.each(['ja', 'en'] as const)('check says the data has no problems and how to fix the source with prepare (%s)', async (lang) => {
    const value = report({ diagnosticCountsByCode: [{ code: 'import.markdown.unused_asset', count: 1 }] });
    mockValidateBundle.mockResolvedValue(value);
    const { output, humanText } = await check(lang);
    expect(output).toMatchObject({ outcome: 'done', code: 'import.cli.done' });
    expect(humanText.split('\n').slice(1)).toEqual([
      lang === 'ja' ? '取り込みデータ (bundle) に問題はありません。' : 'The import data (bundle) has no problems.',
      `bundleDigest: ${DIGEST}`,
      ...bundleLines(lang, value, 'check'),
    ]);
  });

  test.each(['check', 'prepare'] as const)('a bundle refused by %s offers no fix line of its own', async (action) => {
    const value = report({
      status: 'invalid',
      issues: [{ code: 'import.validation.page_revision_missing', context: {} }],
      issueCount: 1,
      diagnosticCountsByCode: [{ code: 'import.markdown.unused_asset', count: 1 }],
    });
    mockValidateBundle.mockResolvedValue(value);
    mockPrepareImport.mockImplementation(async (options: { validateCandidate: (candidate: object) => Promise<void> }) => {
      await options.validateCandidate({});
    });
    const { output, humanText } = await (action === 'check' ? check('ja') : prepare('ja'));
    expect(output).toMatchObject({ outcome: 'invalid', code: 'import.validation.page_revision_missing' });
    expect(humanText).toContain(bundleLines('ja', value, null).join('\n'));
    expect(humanText).toContain('バージョンの無いページがあります。');
    expect(humanText).not.toContain('直す場合は');
  });

  test('the Japanese text calls a revision バージョン', () => {
    for (const code of [
      'import.revision.order',
      'import.validation.page_revision_missing',
      'import.validation.current_revision_mismatch',
      'import.validation.history_capability_mismatch',
      ...Object.keys(DIAGNOSTIC_TEXT),
    ]) {
      expect(describeCode(code, 'ja')).not.toContain('revision');
    }
  });
});
