/**
 * `crowi-admin import plan` above the database: a fake wiki, the real access, attachment and body providers, and sealed
 * bundles of the Markdown plugin or written record by record.
 */
import * as fsPromises from 'node:fs/promises';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type ImportRecord, prepareImport, sha256Hex, validateBundle } from '@crowi/import-contract';
import { createImportAccessProvider } from 'src/service/import/plan-access';
import { fakeAccessTarget, pageRecords, personRecord, sealAccessBundle, type World, world } from 'src/test/import-access-fixtures';
import { ORIGIN, readerOf } from 'src/test/import-plan-fixtures';
import { withoutFsync } from '../../../../import-contract/src/__fixtures__/build-bundles';
import { note } from '../../../../import-contract/src/__fixtures__/sources/shared';
import markdown from '../../../../plugin-import-markdown/src';
import { parseAttachmentContributions, planImportAttachments } from './attachment-preparation';
import { bodyProvider } from './body-provider';
import {
  classifyImportPlanReport,
  computeImportBuildVersion,
  decidingImportPlanCode,
  type ImportPlanCommand,
  type ImportPlanConnection,
  runImportPlan,
  unfilledFields,
} from './import-cli-plan';
import { claimExceptionPages, formatImportPlanScreen } from './import-cli-plan-text';
import * as planReport from './plan-report';
import { formatImportPlanReport } from './plan-report';
import { ImportMappingFileSchema, type ImportPlanReport, type PlanIssue } from './plan-types';
import * as targetPlan from './target-plan';

jest.mock('node:fs/promises', () => {
  const actual = jest.requireActual('node:fs/promises');
  return { ...actual, open: jest.fn(actual.open) };
});

jest.setTimeout(60_000);

let root: string;
let markdownBundle: string;
let counter = 0;
const fresh = (name: string) => path.join(root, `${name}-${++counter}`);

/** A target whose own origins are configured, with the steward Role "Editors" held by one active user. */
function wiki(): World {
  const state = world();
  state.target.facts = { ...state.target.facts, originInputs: { ...state.target.facts.originInputs, configured: [ORIGIN] } };
  const editors = state.access.roles.find((role) => role.name === 'Migration Managers') as World['access']['roles'][number];
  state.access.roles = state.access.roles.map((role) => (role === editors ? { ...role, name: 'Editors' } : role));
  return state;
}

type Connection = ImportPlanConnection & { close: jest.Mock };

function connectionTo(state: World): Connection {
  return {
    target: readerOf(state.target),
    providers: {
      access: createImportAccessProvider({ reader: fakeAccessTarget(state.access) }),
      attachments: { plan: planImportAttachments, parse: parseAttachmentContributions },
      bodies: bodyProvider,
    },
    access: fakeAccessTarget(state.access),
    close: jest.fn(async () => undefined),
  };
}

type Options = { connection?: Connection; signal?: AbortSignal; lang?: 'en' | 'ja'; connect?: () => Promise<ImportPlanConnection>; onProgress?: () => void };

function run(command: { dir: string } & ({ starterFile: string; mappingFile?: string } | { mappingFile: string; outFile: string }), options: Options = {}) {
  const connection = options.connection ?? connectionTo(wiki());
  const connect = jest.fn(options.connect ?? (async () => connection));
  const full = { action: 'plan', json: false, lang: options.lang ?? 'ja', ...command } as ImportPlanCommand;
  const result = runImportPlan(
    full,
    {
      cwd: root,
      signal: options.signal ?? new AbortController().signal,
      progress: () => {
        options.onProgress?.();
        return undefined;
      },
    },
    { connect },
  );
  return Object.assign(result, { connect, connection });
}

const readJson = async (file: string) => JSON.parse(await readFile(file, 'utf8'));
const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );

const seal = async (records: readonly ImportRecord[], options: { history?: 'available' | 'unavailable' } = {}) => {
  const dir = fresh('bundle');
  await sealAccessBundle(dir, { records, ...options });
  return dir;
};

/** Fills every `"?"` the way an operator would. */
async function fill(file: string, overrides: Record<string, unknown> = {}): Promise<void> {
  const mapping = await readJson(file);
  const values: Record<string, unknown> = {
    prefix: '/imported',
    rolePrefix: 'Imported',
    targetOrigins: [ORIGIN],
    'accept.missingAuthors': 'missing-person',
    'accept.conversionLosses': 'accept',
    'accept.emptyBodies': 'note',
    'accept.unresolvedLinks': 'text',
    'access.steward': '0000000000000000000000a0',
    'access.unknownPages': { everyone: 'read' },
    'access.publicPages': { everyone: 'read' },
    'access.differentFiles': 'narrow-page',
    'access.differentHistory': 'current-only',
    'access.cannotExpress': 'narrow-page',
    ...overrides,
  };
  for (const field of unfilledFields(mapping)) {
    const [head, key] = field.split('.');
    const value = field in values ? values[field] : field === 'rootPage' ? null : undefined;
    if (value === undefined) throw new Error(`no value for ${field}`);
    if (key === undefined) mapping[head] = value;
    else mapping[head][key] = value;
  }
  await writeFile(file, JSON.stringify(mapping));
}

async function prepareMarkdown(input: string): Promise<string> {
  const dir = fresh('markdown-bundle');
  await withoutFsync(async () => {
    await prepareImport({
      mode: 'new',
      dir,
      signal: new AbortController().signal,
      importer: markdown.importer as never,
      input: { kind: 'directory', locator: input },
      selection: { instance: 'docs', dataset: 'all' },
      credentials: async () => undefined,
      onCheck: () => undefined,
      onProgress: () => undefined,
      validateCandidate: async (candidate) => {
        const report = await validateBundle({ kind: 'candidate', ...candidate });
        if (report.status !== 'valid') throw new Error(JSON.stringify(report.issues));
      },
    });
  });
  return dir;
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'import-cli-plan-'));
  const input = path.join(root, 'input');
  await fsPromises.mkdir(input);
  await writeFile(path.join(input, 'index.md'), '# Handbook\n\nWelcome.\n');
  markdownBundle = await prepareMarkdown(input);
});

afterAll(() => rm(root, { recursive: true, force: true }));

const starterScreen = {
  ja: `crowi-admin: import plan
対応付けファイルを作りました。"?" を書き換えてください。同じ説明は file の "_help" にもあります。
  prefix: 取り込むページを置く階層。まだ無い階層 (例: "/imported")
  rolePrefix: 取り込みで作るロール名の先頭に付ける語。自由な語 (例: "Imported")
  rootPage: 上の階層そのものに置くページ。"page/index.md" (通常はこれ) / null (案内だけのページを作る)
  accept.missingAuthors: 著者の無い記録 2 件の著者。"missing-person" (「不明な著者」のユーザーを作る)
  accept.conversionLosses: 取り込み元に無い情報 4 件 (作成日時、コメントなど) を、欠けたまま取り込むなら "accept"。内訳は \`import check\` で見られる
  access.steward: 取り込むページをすべて読んで管理するロール。0000000000000000000000a0 Editors (所属 1 人) / 000000000000000000000eee 全員 (選ぶと、全員が取り込んだページを管理できる)
  access.unknownPages: 閲覧範囲が分からないページを、管理ロールのほかに誰が読めるか ("everyone" には後で有効にする新しいアカウントも入る)。
    {"everyone":"read"} (全員が読める)
    {"everyone":"edit"} (全員が編集できる)
    {} (管理ロールだけ)
  access.differentHistory: 記入済み "current-only" (取り込み元に過去のバージョンが無い)
次に行うこと: 書き換えてから \`crowi-admin import plan <bundle> --mapping <対応付けファイル> --out <計画の file>\` を実行してください。`,
  en: `crowi-admin: import plan
Wrote the mapping file. Replace every "?". The same help is in "_help" of the file.
  prefix: Where the imported pages go. A path that does not exist yet (example: "/imported")
  rolePrefix: The word before the names of roles the import creates. Any word (example: "Imported")
  rootPage: The page placed at that path itself. "page/index.md" (the usual choice) / null (a page that only lists the others)
  accept.missingAuthors: The author of 2 records without one. "missing-person" (creates a user that stands for an unknown author)
  accept.conversionLosses: "accept" to import without 4 pieces of information the source does not have (creation times, comments and so on). See \`import check\` for the breakdown
  access.steward: The role that reads and manages every imported page. 0000000000000000000000a0 Editors (1 member) / 000000000000000000000eee everyone (if chosen, every user can manage the imported pages)
  access.unknownPages: Who reads pages with no known access besides the managing role ("everyone" includes accounts you activate later).
    {"everyone":"read"} (everyone reads)
    {"everyone":"edit"} (everyone edits)
    {} (the managing role only)
  access.differentHistory: already set to "current-only" (the source has no past versions)
Next: after editing, run \`crowi-admin import plan <bundle> --mapping <mapping file> --out <plan file>\`.`,
};

const unfilledScreen = {
  ja: `crowi-admin: import plan
まだ書き換えていない項目が 2 件あります。
  access.steward: 取り込むページをすべて読んで管理するロール。0000000000000000000000a0 Editors (所属 1 人) / 000000000000000000000eee 全員 (選ぶと、全員が取り込んだページを管理できる)
  access.unknownPages: 閲覧範囲が分からないページを、管理ロールのほかに誰が読めるか ("everyone" には後で有効にする新しいアカウントも入る)。
    {"everyone":"read"} (全員が読める)
    {"everyone":"edit"} (全員が編集できる)
    {} (管理ロールだけ)
次に行うこと: 対応付けファイルの "?" を書き換えて、同じコマンドをもう一度実行してください。`,
  en: `crowi-admin: import plan
2 fields are still "?".
  access.steward: The role that reads and manages every imported page. 0000000000000000000000a0 Editors (1 member) / 000000000000000000000eee everyone (if chosen, every user can manage the imported pages)
  access.unknownPages: Who reads pages with no known access besides the managing role ("everyone" includes accounts you activate later).
    {"everyone":"read"} (everyone reads)
    {"everyone":"edit"} (everyone edits)
    {} (the managing role only)
Next: replace the "?" in the mapping file and run the same command again.`,
};

describe('the screens of a Markdown bundle (AC-6)', () => {
  test.each(['ja', 'en'] as const)('%s: the starter, what is still unfilled and the finished plan', async (lang) => {
    const starter = fresh('mapping');
    const written = await run({ dir: markdownBundle, starterFile: starter }, { lang });
    expect(written.humanText).toBe(starterScreen[lang]);
    expect(written.output).toMatchObject({ outcome: 'decisions-needed', command: 'plan' });
    const file = await readJson(starter);
    expect(file).toMatchObject({ prefix: '?', rootPage: '?', access: { steward: '?', differentHistory: 'current-only' }, targetOrigins: [] });
    expect(file._help.rootPage).toEqual(
      lang === 'ja'
        ? ['上の階層そのものに置くページ。', '"page/index.md" (通常はこれ)', 'null (案内だけのページを作る)']
        : ['The page placed at that path itself.', '"page/index.md" (the usual choice)', 'null (a page that only lists the others)'],
    );
    expect(JSON.stringify(file)).not.toContain('import-starter-');
    expect((await stat(starter)).mode & 0o777).toBe(0o600);

    await fill(starter, { rootPage: 'page/index.md' });
    const mapping = await readJson(starter);
    mapping.access.steward = '?';
    mapping.access.unknownPages = '?';
    await writeFile(starter, JSON.stringify(mapping));
    const unfilled = run({ dir: markdownBundle, mappingFile: starter, outFile: fresh('plan') }, { lang });
    const reported = await unfilled;
    expect(reported.humanText).toBe(unfilledScreen[lang]);
    expect(reported.output).toMatchObject({ outcome: 'decisions-needed', report: { unfilled: ['access.steward', 'access.unknownPages'] } });
    expect(unfilled.connect).not.toHaveBeenCalled();

    mapping.access.steward = '0000000000000000000000a0';
    mapping.access.unknownPages = { everyone: 'read' };
    mapping.rootPage = 'page/index.md';
    await writeFile(starter, JSON.stringify(mapping));
    const planned = await run({ dir: markdownBundle, mappingFile: starter, outFile: fresh('plan') }, { lang });
    expect(planned.output.outcome).toBe('done');
    const report = planned.output.report as ImportPlanReport;
    const lines = planned.humanText.split('\n');
    expect(lines[0]).toBe('crowi-admin: import plan');
    expect(planned.humanText).toContain(formatImportPlanReport(report, lang));
    expect(lines.slice(-2)).toEqual(
      lang === 'ja'
        ? [
            '計画の file を作りました。',
            '次に行うこと: 内容を確かめ、計画の SHA-256 を控えてください。wiki は動かしたままでかまいませんが、適用するときは wiki を止めてから plan をもう一度実行し、その計画を使ってください。',
          ]
        : [
            'Wrote the plan file.',
            'Next: review it and keep the plan SHA-256. The wiki may stay up, but before applying, stop it, run plan again and use that plan.',
          ],
    );
    expect(report.access?.summary?.existingIncreases.flatMap((increase) => increase.claimExceptions) ?? []).toEqual([]);
    expect(planned.humanText).not.toContain(lang === 'ja' ? '共有リンクで開いたことがある人の権限' : 'people who opened a share link');
  });
});

describe('the starter (AC-5)', () => {
  test('lists a bundle with two root candidates and asks for past-version items only as history', async () => {
    const records = pageRecords([{ id: 'a', historyAccess: 'narrower', past: [{ access: { everyone: 'none' } }] }, { id: 'b' }]).map((record) =>
      record.kind === 'revision' && !record.current ? { ...record, body: '', bodySha256: sha256Hex(Buffer.alloc(0)) } : record,
    );
    const dir = await seal([personRecord('alice'), ...(records as ImportRecord[])]);
    const starter = fresh('mapping');
    const written = await run({ dir, starterFile: starter });
    const file = await readJson(starter);
    expect(file.rootPage).toBe('?');
    expect(file._help.rootPage).toEqual(['上の階層そのものに置くページ。', '"page/a"', '"page/b"', 'null (案内だけのページを作る)']);
    expect(file.access).toMatchObject({ steward: '?', differentHistory: '?' });
    expect(file.accept.emptyBodies).toBe('?');
    expect(file._help['accept.emptyBodies'][0]).toContain('(過去のバージョンも取り込む場合だけ要る。current-only を選ぶなら、この項目を消す)。');
    expect(file.accept.missingAuthors).toBe('?');
    expect(file._help['accept.missingAuthors'][0]).toBe('rootPage を null にする場合の、案内だけのページの著者。');
    const report = written.output.report as { requirements: { field: string; count: number | null }[] };
    expect(report.requirements.map((item) => item.field)).toContain('accept.emptyBodies');

    // Choosing to import past versions asks for nothing more.
    await fill(starter, { 'access.differentHistory': 'like-page' });
    const planned = await run({ dir, mappingFile: starter, outFile: fresh('plan') });
    expect(planned.output).toMatchObject({ outcome: 'done' });
  });

  test.each([
    ['ja', '過去のバージョンも取り込む場合だけの問題 (現在のバージョンだけを取り込むなら、起きません):'],
    ['en', 'Problems only when earlier revisions are imported too (they do not occur if you import current revisions only):'],
  ] as const)('%s: reports what only importing past versions runs into, without changing the outcome', async (lang, heading) => {
    const records = pageRecords([{ id: 'a', past: [{ access: { everyone: 'read' } }] }]);
    const dir = await seal([personRecord('alice'), ...(records as ImportRecord[])]);
    const issue = (code: PlanIssue['code'], extra: Partial<PlanIssue> = {}): PlanIssue => ({ code, refs: [], targetIds: [], subjects: [], ...extra });
    const always = issue('path-collision', { refs: ['page/a' as never] });
    const historyOnly = [issue('role-limit', { field: 'bindings', observed: 21, limit: 20 }), issue('preparation-rejected', { reason: 'body-input-mismatch' })];
    const actual = targetPlan.planImportTarget;
    const planner = jest.spyOn(targetPlan, 'planImportTarget').mockImplementation(async (input, providers) => {
      const result = await actual(input, providers);
      if (result.kind === 'bundle-invalid') return result;
      const history = (await readJson(input.mappingFile)).access.differentHistory === 'like-page';
      const issues = [...result.report.issues, always, ...(history ? historyOnly : [])];
      return { ...result, report: { ...result.report, issues } };
    });
    try {
      const starter = fresh('mapping');
      const result = await run({ dir, starterFile: starter }, { lang });
      expect(result.output).toMatchObject({ outcome: 'failed', code: 'path-collision' });
      expect(await exists(starter)).toBe(true);
      const lines = result.humanText.split('\n');
      const at = lines.indexOf(heading);
      expect(lines.slice(at - 1, at + 3)).toEqual([
        '  path-collision: page/a',
        heading,
        '  role-limit: bindings',
        '  preparation-rejected: body-input-mismatch',
      ]);
      expect(lines.filter((line) => line === '  path-collision: page/a')).toHaveLength(1);
      expect((result.output.report as { historyIssues: unknown }).historyIssues).toEqual(historyOnly);
    } finally {
      planner.mockRestore();
    }
  });

  test('writes the version, digest and help of this run over those of a previous file', async () => {
    const previous = fresh('mapping');
    await run({ dir: markdownBundle, starterFile: previous });
    const mapping = await readJson(previous);
    await writeFile(previous, JSON.stringify({ ...mapping, version: '0.9' }));
    const next = fresh('mapping');
    await run({ dir: markdownBundle, starterFile: next, mappingFile: previous });
    expect((await readJson(next)).version).toBe('1.0');
  });

  test('keeps the values of a previous file and asks only for the rest', async () => {
    const previous = fresh('mapping');
    await run({ dir: markdownBundle, starterFile: previous });
    const mapping = await readJson(previous);
    Object.assign(mapping, { prefix: '/kept', accept: { ...mapping.accept, conversionLosses: 'accept' } });
    await writeFile(previous, JSON.stringify(mapping));
    const next = fresh('mapping');
    await run({ dir: markdownBundle, starterFile: next, mappingFile: previous });
    const file = await readJson(next);
    expect(file.prefix).toBe('/kept');
    expect(file.accept).toEqual({ conversionLosses: 'accept', missingAuthors: '?' });
    expect(file._help['accept.conversionLosses']).toBeUndefined();
    expect(file.rolePrefix).toBe('?');
  });

  test('writes null for a bundle with no root candidate and "?" for an origin that is not configured', async () => {
    const records = pageRecords([{ id: 'a' }]).map((record) => (record.kind === 'page' ? { ...record, parentMissing: true } : record));
    const missing = note('parent:a', {
      subject: 'other',
      scope: 'entity',
      information: 'missing',
      disposition: 'requires-decision',
      sourceRef: 'page/a' as never,
    });
    const dir = await seal([personRecord('alice'), ...(records as ImportRecord[]), missing as ImportRecord]);
    const state = wiki();
    state.target.facts = { ...state.target.facts, originInputs: { ...state.target.facts.originInputs, configured: [] } };
    const starter = fresh('mapping');
    await run({ dir, starterFile: starter }, { connection: connectionTo(state) });
    const file = await readJson(starter);
    expect(file.rootPage).toBeNull();
    expect(file.targetOrigins).toEqual(['?']);
    expect(file.accept.missingParents).toBe('?');
    expect(file.accept.missingAuthors).toBe('?');
    await fill(starter, { 'accept.missingParents': 'root' });
    const planned = await run({ dir, mappingFile: starter, outFile: fresh('plan') }, { connection: connectionTo(state) });
    expect(planned.output).toMatchObject({ outcome: 'done' });
  });

  test('offers everyone alone and says a role can be made; with no candidate it fails without a file', async () => {
    const state = wiki();
    state.access.actors = state.access.actors.map((actor) => ({ ...actor, roleIds: [] }));
    const starter = fresh('mapping');
    const result = await run({ dir: markdownBundle, starterFile: starter }, { connection: connectionTo(state) });
    expect(result.output.outcome).toBe('decisions-needed');
    expect((await readJson(starter))._help['access.steward'][0]).toBe('取り込むページをすべて読んで管理するロール。管理用のロールは管理画面で作れる。');

    state.access.actors = [];
    const none = fresh('mapping');
    const failed = await run({ dir: markdownBundle, starterFile: none }, { connection: connectionTo(state) });
    expect(failed.output.outcome).toBe('failed');
    expect(await exists(none)).toBe(false);
  });

  test('asks what to do with a link that has no destination', async () => {
    const input = fresh('input');
    await fsPromises.mkdir(input);
    await writeFile(path.join(input, 'index.md'), '# Handbook\n\n[gone](./missing.md)\n');
    const dir = await prepareMarkdown(input);
    const starter = fresh('mapping');
    await run({ dir, starterFile: starter });
    expect((await readJson(starter)).accept.unresolvedLinks).toBe('?');

    await fill(starter, { rootPage: 'page/index.md' });
    const planned = await run({ dir, mappingFile: starter, outFile: fresh('plan') });
    expect(planned.output).toMatchObject({ outcome: 'done' });
  });

  test('asks in one run for the permission items that only some pages need', async () => {
    const records = pageRecords([
      { id: 'public', policy: { access: { everyone: 'read', anonymous: 'read' } } },
      { id: 'files', attachments: [{ id: 'f', policy: { access: { everyone: 'none' } } }] },
      { id: 'except', policy: { access: { everyone: 'read', principals: { 'person/taro': 'none' } } } },
    ]);
    const dir = await seal([personRecord('alice'), personRecord('taro'), ...(records as ImportRecord[])]);
    const starter = fresh('mapping');
    await run({ dir, starterFile: starter });
    expect((await readJson(starter)).access).toMatchObject({ publicPages: '?', differentFiles: '?', cannotExpress: '?' });

    await fill(starter, { rootPage: null });
    const planned = await run({ dir, mappingFile: starter, outFile: fresh('plan') });
    expect(planned.output).toMatchObject({ outcome: 'done' });
  });

  test('asks again for a decision that still holds a "?" inside', async () => {
    const previous = fresh('mapping');
    await run({ dir: markdownBundle, starterFile: previous });
    const mapping = await readJson(previous);
    mapping.access.unknownPages = { everyone: '?' };
    await writeFile(previous, JSON.stringify(mapping));
    const next = fresh('mapping');
    await run({ dir: markdownBundle, starterFile: next, mappingFile: previous });
    expect((await readJson(next)).access.unknownPages).toBe('?');
  });

  test('writes the file for an issue no "?" settles, and shows one line for it', async () => {
    // Pages nested until their path is longer than a path may be.
    const pages = pageRecords(
      Array.from({ length: 6 }, (_, i) => ({ id: `p${i}`, ...(i > 0 && { parent: `p${i - 1}` }), pathCandidate: [String(i).repeat(200)] })),
    );
    const dir = await seal([personRecord('alice'), ...(pages as ImportRecord[])]);
    const starter = fresh('mapping');
    const report = jest.spyOn(planReport, 'formatImportPlanReport');
    try {
      const result = await run({ dir, starterFile: starter });
      expect(result.output).toMatchObject({ outcome: 'failed', code: 'path-too-long' });
      expect(result.humanText).toMatch(/^ {2}path-too-long: page\/p5$/m);
      expect(report).not.toHaveBeenCalled();
      expect(await exists(starter)).toBe(true);
    } finally {
      report.mockRestore();
    }
  });

  test('a previous value the planner refuses is reported by one line per issue and no report body', async () => {
    const previous = fresh('mapping');
    await run({ dir: markdownBundle, starterFile: previous });
    const mapping = await readJson(previous);
    mapping.prefix = 'no-slash';
    await writeFile(previous, JSON.stringify(mapping));
    const next = fresh('mapping');
    const result = await run({ dir: markdownBundle, starterFile: next, mappingFile: previous });
    expect(result.output).toMatchObject({ outcome: 'invalid', code: 'prefix-invalid' });
    expect(result.humanText).toMatch(/^ {2}prefix-invalid: prefix/m);
  });
});

describe('unfilled fields and the schema (AC-7)', () => {
  test('finds "?" outside _help and names a list by its field', () => {
    expect(unfilledFields({ _help: { prefix: ['?'] }, prefix: '/a', targetOrigins: ['?'], access: { steward: '?' }, people: [{ userId: '?' }] })).toEqual([
      'targetOrigins',
      'access.steward',
      'people.0.userId',
    ]);
  });

  test('accepts _help and refuses any other unknown key', async () => {
    const mapping = { version: '1.0', bundleDigest: 'a'.repeat(64), prefix: '/a', rolePrefix: 'b', rootPage: null, _help: { prefix: ['x'] } };
    expect(ImportMappingFileSchema.safeParse(mapping).success).toBe(true);
    expect(ImportMappingFileSchema.safeParse({ ...mapping, _note: 'x' }).success).toBe(false);

    const file = fresh('mapping');
    await writeFile(file, JSON.stringify({ ...mapping, _note: 'x' }));
    const result = run({ dir: markdownBundle, mappingFile: file, outFile: fresh('plan') });
    expect((await result).output).toMatchObject({ outcome: 'invalid', code: 'mapping-invalid' });
    expect(result.connect).not.toHaveBeenCalled();
  });
});

describe('results (AC-1)', () => {
  const issue = (code: PlanIssue['code'], extra: Partial<PlanIssue> = {}): PlanIssue => ({ code, refs: [], targetIds: [], subjects: [], ...extra });
  const report = (issues: PlanIssue[], state: ImportPlanReport['state'] = 'decisions-missing') => ({ state, issues });

  test('takes the first of the rows that applies', () => {
    expect(classifyImportPlanReport(report([issue('decision-missing'), issue('mapping-ref-invalid')], 'target-unusable'))).toBe('invalid');
    expect(classifyImportPlanReport(report([issue('decision-missing'), issue('path-collision')]))).toBe('failed');
    expect(classifyImportPlanReport(report([issue('decision-missing', { reason: 'unclassified' })]))).toBe('failed');
    expect(classifyImportPlanReport(report([issue('decision-missing', { decisionKind: 'conversionLosses' }), issue('target-origin-missing')]))).toBe(
      'decisions-needed',
    );
    expect(classifyImportPlanReport(report([issue('decision-missing')], 'target-unusable'))).toBe('failed');
  });

  test('takes the code from the issue that decided the outcome, not from a missing decision before it', () => {
    const issues = [issue('decision-missing'), issue('path-collision'), issue('mapping-ref-invalid')];
    expect(decidingImportPlanCode('invalid', issues)).toBe('mapping-ref-invalid');
    expect(decidingImportPlanCode('failed', issues)).toBe('path-collision');
  });

  test.each([
    ['exists', 'invalid'],
    ['inside-bundle', 'invalid'],
  ] as const)('refuses an output that is %s', async (reason, outcome) => {
    const mapping = fresh('mapping');
    const out = reason === 'exists' ? fresh('plan') : path.join(markdownBundle, 'plan.json');
    if (reason === 'exists') await writeFile(out, '');
    await run({ dir: markdownBundle, starterFile: mapping });
    await fill(mapping, { rootPage: 'page/index.md' });
    const result = await run({ dir: markdownBundle, mappingFile: mapping, outFile: out });
    expect(result.output).toMatchObject({ outcome, code: 'plan-io-invalid' });
  });

  test.each(['exists', 'inside-bundle'] as const)('tells an output that is %s before the fields that are still "?"', async (reason) => {
    const mapping = fresh('mapping');
    await run({ dir: markdownBundle, starterFile: mapping });
    const out = reason === 'exists' ? fresh('plan') : path.join(markdownBundle, 'plan.json');
    if (reason === 'exists') await writeFile(out, '');
    const result = run({ dir: markdownBundle, mappingFile: mapping, outFile: out });
    expect((await result).output).toMatchObject({ outcome: 'invalid', code: 'plan-io-invalid' });
    expect(result.connect).not.toHaveBeenCalled();
  });

  test.each([
    ['not there', undefined, 'mapping-invalid'],
    ['not JSON', '{', 'mapping-invalid'],
  ])('a mapping file that is %s is invalid and connects to nothing', async (_name, content, code) => {
    const file = fresh('mapping');
    if (content !== undefined) await writeFile(file, content);
    const result = run({ dir: markdownBundle, mappingFile: file, outFile: fresh('plan') });
    expect((await result).output).toMatchObject({ outcome: 'invalid', code });
    expect(result.connect).not.toHaveBeenCalled();
  });
});

describe('what to do next when decisions are missing (AC-6)', () => {
  const starterNext = '足りない項目を書き足したひな形を作れます。';
  const fixNext = '次に行うこと: <対応付けファイル> を直して、同じコマンドをもう一度実行してください。';

  async function planWith(change: (mapping: Record<string, any>) => void) {
    const file = fresh('mapping');
    await run({ dir: markdownBundle, starterFile: file });
    await fill(file, { rootPage: 'page/index.md' });
    const mapping = await readJson(file);
    change(mapping);
    await writeFile(file, JSON.stringify(mapping));
    return run({ dir: markdownBundle, mappingFile: file, outFile: fresh('plan') });
  }

  test('says to fix the mapping file when only an "except" stop is left', async () => {
    const result = await planWith((mapping) => {
      mapping.except = [{ ref: 'page/index.md', action: 'stop' }];
    });
    expect(result.output.outcome).toBe('decisions-needed');
    expect(result.humanText.split('\n').at(-1)).toBe(fixNext);
  });

  test('offers a starter when something besides a stop is left', async () => {
    const undecided = await planWith((mapping) => {
      mapping.except = [{ ref: 'page/index.md', action: 'stop' }];
      delete mapping.accept.conversionLosses;
    });
    expect(undecided.humanText).toContain(starterNext);

    const losses = await planWith((mapping) => {
      delete mapping.accept.conversionLosses;
    });
    const loss = (losses.output.report as ImportPlanReport).issues.find((issue) => issue.diagnosticId)?.diagnosticId;
    // A stopped loss does not keep the permissions from being computed, unlike a stopped author.
    const access = await planWith((mapping) => {
      mapping.except = [{ diagnostic: loss, action: 'stop' }];
      delete mapping.access.unknownPages;
    });
    expect((access.output.report as ImportPlanReport).access?.pending).not.toEqual([]);
    expect(access.humanText).toContain(starterNext);
  });
});

describe('interruption and failure leave nothing behind (AC-8)', () => {
  let mapping: string;
  beforeAll(async () => {
    mapping = fresh('mapping');
    await run({ dir: markdownBundle, starterFile: mapping });
    await fill(mapping, { rootPage: 'page/index.md' });
  });

  const trialDirs = async () => (await readdir(tmpdir())).filter((name) => name.startsWith('crowi-import-starter-')).sort();

  test('aborting while connecting, while planning a starter or after writing closes the connection', async () => {
    const connecting = new AbortController();
    const connection = connectionTo(wiki());
    const out = fresh('plan');
    const first = await run(
      { dir: markdownBundle, mappingFile: mapping, outFile: out },
      {
        signal: connecting.signal,
        connect: async () => {
          connecting.abort();
          return connection;
        },
      },
    );
    expect(first.output.outcome).toBe('interrupted');
    expect(connection.close).toHaveBeenCalled();
    expect(await exists(out)).toBe(false);

    const planning = new AbortController();
    const before = await trialDirs();
    const starter = fresh('mapping');
    const second = run({ dir: markdownBundle, starterFile: starter }, { signal: planning.signal, onProgress: () => planning.abort() });
    expect((await second).output.outcome).toBe('interrupted');
    expect(second.connection.close).toHaveBeenCalled();
    expect(await exists(starter)).toBe(false);
    expect(await trialDirs()).toEqual(before);

    const late = new AbortController();
    const lateOut = fresh('plan');
    const lateConnection = connectionTo(wiki());
    lateConnection.close.mockImplementation(async () => late.abort());
    const third = await run({ dir: markdownBundle, mappingFile: mapping, outFile: lateOut }, { signal: late.signal, connection: lateConnection });
    expect(third.output.outcome).toBe('interrupted');
    expect(await exists(lateOut)).toBe(false);
  });

  test('a failed connection names its reason and a failed write leaves no file', async () => {
    const { ImportPlanError } = await import('./plan-file');
    const refused = await run(
      { dir: markdownBundle, mappingFile: mapping, outFile: fresh('plan') },
      {
        connect: async () => {
          throw new ImportPlanError('target-not-ready', 'not-primary');
        },
      },
    );
    expect(refused.output.outcome).toBe('failed');
    expect(refused.humanText).toContain('readPreference');

    // A name no file system takes: the write itself fails, for any user.
    const directory = fresh('output');
    await fsPromises.mkdir(directory);
    const failed = await run({ dir: markdownBundle, mappingFile: mapping, outFile: path.join(directory, 'p'.repeat(300)) });
    expect(failed.output).toMatchObject({ outcome: 'failed', code: 'plan-io-invalid' });
    expect(await readdir(directory)).toEqual([]);
  });

  test('refuses an output directory that is not there before connecting', async () => {
    const out = path.join(root, 'no-such-directory', 'plan.json');
    for (const command of [{ mappingFile: mapping, outFile: out }, { starterFile: out }]) {
      const result = run({ dir: markdownBundle, ...command });
      expect((await result).output).toMatchObject({ outcome: 'failed', code: 'plan-io-invalid' });
      expect(result.connect).not.toHaveBeenCalled();
    }
  });

  test('keeps a file whose directory could not be synced, names which file and says its digest', async () => {
    const actual = jest.requireActual<typeof fsPromises>('node:fs/promises');
    jest.mocked(fsPromises.open).mockImplementation(async (...args) => {
      const handle = await actual.open(...args);
      if ((await handle.stat()).isDirectory()) handle.sync = () => Promise.reject(new Error('sync'));
      return handle;
    });
    const out = fresh('plan');
    try {
      const result = await run({ dir: markdownBundle, mappingFile: mapping, outFile: out });
      expect(result.output).toMatchObject({ outcome: 'failed', code: 'plan-io-invalid' });
      expect(result.humanText).toMatch(/SHA-256 [0-9a-f]{64}/);
      expect(await exists(out)).toBe(true);
      expect(result.output.report).toEqual({ sha256: sha256Hex(await readFile(out)) });

      const starter = fresh('mapping');
      const second = await run({ dir: markdownBundle, starterFile: starter });
      expect(second.humanText).toContain('対応付けファイルは残っていますが');
      expect(await exists(starter)).toBe(true);
      expect(second.output.report).toEqual({ sha256: sha256Hex(await readFile(starter)) });
    } finally {
      jest.mocked(fsPromises.open).mockImplementation(actual.open);
    }
  });
});

describe('the build identity (AC-9)', () => {
  test('changes with the built content at the same version', async () => {
    const dir = fresh('build');
    await fsPromises.mkdir(dir);
    await writeFile(path.join(dir, 'a.js'), '1');
    const dirs = [{ name: '@crowi/api', dir }];
    const first = await computeImportBuildVersion({ version: '2.6.0', dirs });
    await writeFile(path.join(dir, 'a.js'), '2');
    const second = await computeImportBuildVersion({ version: '2.6.0', dirs });
    expect(first).toMatch(/^2\.6\.0\+[0-9a-f]{16}$/);
    expect(second).not.toBe(first);
    await rm(path.join(dir, 'a.js'));
    await expect(computeImportBuildVersion({ version: '2.6.0', dirs })).rejects.toMatchObject({ reason: 'build' });
  });
});

describe('the share-link line (AC-10)', () => {
  const planned = (increases: { claimExceptions: { pageId: string }[] }[]) =>
    ({
      state: 'ready',
      issues: [],
      planDigest: 'd'.repeat(64),
      access: { summary: { existingIncreases: increases } },
    }) as unknown as ImportPlanReport;

  test('appears only when a page differs, counting each page once', () => {
    expect(claimExceptionPages(planned([{ claimExceptions: [] }]))).toBe(0);
    const two = planned([{ claimExceptions: [{ pageId: '1' }, { pageId: '2' }] }, { claimExceptions: [{ pageId: '1' }] }]);
    expect(claimExceptionPages(two)).toBe(2);
    jest.spyOn(planReport, 'formatImportPlanReport').mockReturnValue('(report)');
    try {
      expect(formatImportPlanScreen({ kind: 'planned', report: two }, 'ja').split('\n')[2]).toBe(
        '共有リンクで開いたことがある人の権限が、上の一般の結果と違う既存ページが 2 件あります。一覧は `--json` の報告で確かめてください。',
      );
      expect(formatImportPlanScreen({ kind: 'planned', report: planned([]) }, 'en')).not.toContain('--json');
    } finally {
      jest.restoreAllMocks();
    }
  });
});
