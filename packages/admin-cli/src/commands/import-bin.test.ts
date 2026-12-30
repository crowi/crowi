/**
 * The built `crowi-admin import` as a child process, over a temporary runner project. The tests share the project and
 * nothing else — each writes its own bundle directory — so they run at the same time.
 */
import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, chmod, mkdir, readdir, readFile, rename, symlink, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import path from 'node:path';

import {
  createImportRunnerFixture,
  createMarkdownInput,
  type ImportRunnerFixture,
  inventory,
  MARKDOWN_SOURCE,
  readAll,
  REPO_ROOT,
  RUNNER_DIR,
  TEST_SOURCE,
} from './import-runner-fixture';

const BIN = path.join(REPO_ROOT, 'packages/admin-cli/dist/bin.js');
const TOKEN = 'SENTINEL-token-7f3a';
const BODY = 'SENTINEL-source-body';
const INPUT_NAME = 'SENTINEL-input-dir';

jest.setTimeout(60_000);

const NOISY_PLUGIN = '@crowi/plugin-import-noisy';
const noisy = `
console.log('SENTINEL-source-body from the top level');
console.error('SENTINEL-source-body from the top level');
process.emitWarning('SENTINEL-source-body warning');
setTimeout(() => console.log('SENTINEL-source-body later'), 1);
process.on('exit', () => console.log('SENTINEL-source-body at exit'));
module.exports.default = { name: ${JSON.stringify(NOISY_PLUGIN)}, version: '1.0.0' };
`;

let fixture: ImportRunnerFixture;
let project: string;
let input: string;
let work: string;
let server: Server;
let connections = 0;
let endpoints: NodeJS.ProcessEnv;
let counter = 0;

const freshPath = (name: string) => path.join(work, `${name}-${++counter}`);

async function jsonFile(value: unknown, mode = 0o600): Promise<string> {
  const file = freshPath('file.json');
  await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
  await chmod(file, mode);
  return file;
}

const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  );

type Run = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };

type Child = {
  child: ChildProcessWithoutNullStreams;
  done: Promise<Run>;
  /** Resolves once standard error holds `text`. */
  stderrIncludes(text: string): Promise<void>;
};

function start(args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; nodeArgs?: string[] } = {}): Child {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: path.join(fixture.root, 'home'), TMPDIR: path.join(fixture.root, 'tmp') };
  const child = spawn(process.execPath, [...(options.nodeArgs ?? []), BIN, 'import', ...args], {
    cwd: options.cwd ?? project,
    env: { ...env, ...endpoints, ...options.env },
  });
  let stdout = '';
  let stderr = '';
  let waiting: (() => void)[] = [];
  child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk;
    for (const check of waiting) check();
  });
  child.stdin.on('error', () => {});
  const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
  const done = once(child, 'close').then(([code, signal]) => {
    clearTimeout(timer);
    return { code, signal, stdout, stderr } as Run;
  });
  return {
    child,
    done,
    stderrIncludes: (text) =>
      Promise.race([
        new Promise<void>((resolve) => {
          const check = () => {
            if (stderr.includes(text)) resolve();
          };
          waiting = [...waiting, check];
          check();
        }),
        done.then((run) => {
          if (!run.stderr.includes(text)) throw new Error(`ended without "${text}": ${run.stdout}${run.stderr}`);
        }),
      ]),
  };
}

async function run(args: string[], options: Parameters<typeof start>[1] & { stdin?: string } = {}): Promise<Run> {
  const { child, done } = start(args, options);
  child.stdin.end(options.stdin ?? '');
  return done;
}

/** The one JSON value of standard output, and nothing else on it. */
function json(result: Run): any {
  expect(result.stdout.endsWith('\n')).toBe(true);
  expect(result.stdout.trimEnd().split('\n')).toHaveLength(1);
  return JSON.parse(result.stdout);
}

const PROGRESS_LINE = /^crowi-admin: import progress: [a-z-]+ \d+$/;
const expectOnlyProgress = (stderr: string) => expect(stderr.split('\n').filter((line) => line !== '' && !PROGRESS_LINE.test(line))).toEqual([]);

function expectNoSecret(result: Run, extra: string[] = []): void {
  for (const secret of [TOKEN, BODY, INPUT_NAME, ...extra]) {
    expect(result.stdout).not.toContain(secret);
    expect(result.stderr).not.toContain(secret);
  }
}

const prepareArgs = (source: string, out: string, extra: string[] = [], from = input) => [
  'prepare',
  source,
  '--out',
  out,
  '--input-kind',
  'directory',
  '--input',
  from,
  ...extra,
];

let markdownSelection: string;
let credentials: string;
const markdownArgs = (out: string, extra: string[] = [], from = input) => prepareArgs(MARKDOWN_SOURCE, out, ['--selection', markdownSelection, ...extra], from);

/** The test source in one of its modes, with the credential it asks for. */
async function testArgs(out: string, mode: string, extra: string[] = [], selection: Record<string, unknown> = {}): Promise<string[]> {
  const file = await jsonFile({ mode, ...selection });
  return prepareArgs(TEST_SOURCE, out, ['--selection', file, '--credentials', credentials, ...extra]);
}

beforeAll(async () => {
  fixture = await createImportRunnerFixture({ extra: { [NOISY_PLUGIN]: noisy } });
  project = fixture.project;
  input = path.join(fixture.root, INPUT_NAME);
  work = path.join(fixture.root, 'work');
  for (const dir of [work, path.join(fixture.root, 'home'), path.join(fixture.root, 'tmp')]) await mkdir(dir);
  await createMarkdownInput(input, BODY);
  markdownSelection = await jsonFile({ instance: 'docs', dataset: 'all' });
  credentials = await jsonFile({ token: TOKEN });
  server = createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  endpoints = {
    MONGO_URI: `mongodb://127.0.0.1:${port}/crowi`,
    REDIS_URL: `redis://127.0.0.1:${port}`,
    REDIS_TLS_URL: `rediss://127.0.0.1:${port}`,
    REDISTOGO_URL: `redis://127.0.0.1:${port}`,
    ELASTICSEARCH_URI: `http://127.0.0.1:${port}`,
  };
});

afterAll(async () => {
  server?.close();
  await fixture?.cleanup();
});

describe('a Markdown folder', () => {
  test.concurrent('is listed, prepared and checked, with the counts in both languages and in JSON', async () => {
    const out = freshPath('bundle');
    const listed = await run(['sources', '--json']);
    expect(listed.code).toBe(0);
    expect(json(listed).report.sources.map((source: any) => source.name)).toEqual([MARKDOWN_SOURCE, TEST_SOURCE]);

    const prepared = await run([...markdownArgs(out), '--json']);
    expect(prepared.code).toBe(0);
    expectOnlyProgress(prepared.stderr);
    const report = json(prepared).report;
    expect(report).toMatchObject({ counts: { page: 2, revision: 2, attachment: 1 }, blobCount: 1, diagnosticCountsComplete: true });
    const codes = Object.fromEntries(report.diagnosticCountsByCode.map(({ code, count }: any) => [code, count]));
    expect(codes).toMatchObject({ 'import.link.unresolved_not_found': 1, 'import.markdown.unused_asset': 1 });

    const [en, ja] = await Promise.all([run(['check', out]), run(['check', out, '--lang', 'ja'])]);
    expect([en.code, ja.code]).toEqual([0, 0]);
    expect(en.stdout).toMatch(/^crowi-admin: import check\n/);
    expect(en.stdout).toContain('pages: 2,');
    expect(ja.stdout).toContain('ページ 2、');
    expect(en.stdout).toContain('A file no page refers to (not imported): 1 (import.markdown.unused_asset)');
    expect(ja.stdout).toContain('どのページからも参照されていない file (取り込まない): 1 件 (import.markdown.unused_asset)');
    expectNoSecret(en);
    expectNoSecret(ja);
    expectNoSecret(prepared);

    // Sealed already: neither a resume nor a recovery touches it.
    const resumed = await run([...markdownArgs(out, ['--resume']), '--json']);
    const recovered = await run(['prepare', '--out', out, '--recover-seal', '--json']);
    for (const result of [resumed, recovered]) {
      expect(result.code).toBe(1);
      expect(json(result).code).toBe('import.bundle.state');
    }
  });

  test.concurrent('does not resume, and a candidate is published by --recover-seal', async () => {
    const unsupported = await run([...markdownArgs(freshPath('bundle'), ['--resume']), '--json']);
    expect(unsupported.code).toBe(2);
    expect(json(unsupported).code).toBe('import.checkpoint.unsupported');

    const out = freshPath('bundle');
    expect((await run(markdownArgs(out))).code).toBe(0);
    await rename(path.join(out, 'manifest.json'), path.join(out, 'manifest.tmp'));
    const unsealed = await run(['check', out, '--json']);
    expect(unsealed.code).toBe(2);
    expect(json(unsealed).code).toBe('import.bundle.unsealed');
    const recovered = await run(['prepare', '--out', out, '--recover-seal', '--json']);
    expect(recovered.code).toBe(0);
    expect(json(recovered).report).toMatchObject({ counts: { page: 2 } });
    expect((await run(['check', out])).code).toBe(0);
  });

  test.concurrent.each<[string, () => Promise<string[]>, number, string, boolean]>([
    ['no selection', async () => prepareArgs(MARKDOWN_SOURCE, freshPath('bundle')), 2, 'import.source.invalid_selection', false],
    [
      'a selection the source refuses',
      async () => prepareArgs(MARKDOWN_SOURCE, freshPath('bundle'), ['--selection', await jsonFile({ instance: BODY })]),
      2,
      'import.source.invalid_selection',
      false,
    ],
    [
      'a selection that is not JSON',
      async () => prepareArgs(MARKDOWN_SOURCE, freshPath('bundle'), ['--selection', await jsonFile(`{${BODY}`)]),
      2,
      'import.bundle.invalid_schema',
      false,
    ],
    [
      'a folder with no page',
      async () => {
        const empty = freshPath(INPUT_NAME);
        await mkdir(empty);
        return markdownArgs(freshPath('bundle'), [], empty);
      },
      2,
      'import.source.no_pages',
      false,
    ],
    [
      'a symbolic link in the folder',
      async () => {
        const dir = freshPath(INPUT_NAME);
        await createMarkdownInput(dir, BODY);
        await symlink(path.join(dir, 'index.md'), path.join(dir, 'link.md'));
        return markdownArgs(freshPath('bundle'), [], dir);
      },
      2,
      'import.source.unsupported_entry',
      false,
    ],
    [
      'a file that is not UTF-8',
      async () => {
        const dir = freshPath(INPUT_NAME);
        await createMarkdownInput(dir, BODY);
        await writeFile(path.join(dir, 'index.md'), Buffer.concat([Buffer.from(BODY), Buffer.from([0xff])]));
        return markdownArgs(freshPath('bundle'), [], dir);
      },
      2,
      'import.source.invalid_encoding',
      // The read had started, so the unsealed directory stays.
      true,
    ],
    ['an input that is not there', async () => markdownArgs(freshPath('bundle'), [], freshPath(INPUT_NAME)), 2, 'import.source.unavailable', false],
    ['an --out inside the input', async () => markdownArgs(path.join(input, 'out')), 2, 'import.input.output_overlap', false],
    [
      'an --out that exists',
      async () => {
        const out = freshPath('bundle');
        await mkdir(out);
        return markdownArgs(out);
      },
      2,
      'import.bundle.layout',
      true,
    ],
  ])('refuses %s', async (_name, args, exit, code, outExists) => {
    const argv = await args();
    const out = argv[argv.indexOf('--out') + 1];
    const result = await run([...argv, '--json']);
    expect(result.code).toBe(exit);
    expect(json(result).code).toBe(code);
    expectNoSecret(result);
    expect(await exists(out)).toBe(outExists);
  });

  test.concurrent('a URL that carries credentials stops prepare, and no output repeats it', async () => {
    const dir = freshPath(INPUT_NAME);
    await createMarkdownInput(dir, `[x](https://user:${BODY}@example.com/)`);
    for (const [flags, text] of [
      [['--json'], '"code":"import.source.credential_in_content"'],
      [['--lang', 'ja'], '取り込み元の URL に資格情報が含まれています。'],
    ] as const) {
      const out = freshPath('bundle');
      const result = await run(markdownArgs(out, [...flags], dir));
      expect(result.code).toBe(2);
      expect(result.stdout).toContain(text);
      expectNoSecret(result, ['example.com']);
      expect(await exists(path.join(out, 'manifest.json'))).toBe(false);
    }
  });

  test.concurrent('counts every unused and left out file past the size of a summary', async () => {
    const dir = freshPath(INPUT_NAME);
    for (const sub of ['assets', 'skip']) await mkdir(path.join(dir, sub), { recursive: true });
    await writeFile(path.join(dir, 'index.md'), '# Top\n');
    await Promise.all(
      Array.from({ length: 201 }, (_, i) =>
        Promise.all([writeFile(path.join(dir, `assets/unused-${i}.bin`), 'u'), writeFile(path.join(dir, `skip/drop-${i}.md`), 'd')]),
      ),
    );
    const selection = await jsonFile({ instance: 'docs', dataset: 'all', exclude: ['skip/*'] });
    const args = (out: string, flags: string[]) => prepareArgs(MARKDOWN_SOURCE, out, ['--selection', selection, ...flags], dir);
    const out = freshPath('bundle');
    const [prepared, preparedJa] = await Promise.all([run(args(out, ['--json'])), run(args(freshPath('bundle'), ['--lang', 'ja']))]);
    const [checked, checkedJa] = await Promise.all([run(['check', out, '--json']), run(['check', out, '--lang', 'ja'])]);

    expect([prepared.code, preparedJa.code, checked.code, checkedJa.code]).toEqual([0, 0, 0, 0]);
    for (const result of [prepared, checked]) {
      const report = json(result).report;
      const codes = Object.fromEntries(report.diagnosticCountsByCode.map(({ code, count }: any) => [code, count]));
      expect(codes).toMatchObject({ 'import.markdown.unused_asset': 201, 'import.markdown.outside_selection': 201 });
      expect(report.diagnosticCountsComplete).toBe(true);
    }
    expect(json(checked).report.warningsTruncated).toBe(true);
    for (const result of [preparedJa, checkedJa]) {
      expect(result.stdout).toContain('201 件 (import.markdown.unused_asset)');
      expect(result.stdout).toContain('201 件 (import.markdown.outside_selection)');
    }
  });

  test.concurrent('a folder that changes while it is read stops prepare unsealed', async () => {
    for (const flags of [['--json'], ['--lang', 'ja']]) {
      const dir = freshPath(INPUT_NAME);
      await createMarkdownInput(dir, BODY);
      const probe = freshPath('probe.js');
      // Once the first page is opened the listing is done, so this write is a change during the read.
      await writeFile(
        probe,
        `const fs = require('node:fs'); const path = require('node:path'); const promises = require('node:fs/promises'); const open = promises.open;
const dir = fs.realpathSync(${JSON.stringify(dir)}); let changed = false;
promises.open = async function (file) { const handle = await open.apply(this, arguments);
if (!changed && file === path.join(dir, 'index.md')) { changed = true; fs.writeFileSync(path.join(dir, 'unused.txt'), 'changed while it was read'); }
return handle; };
require('node:module').syncBuiltinESMExports();`,
      );
      const out = freshPath('bundle');
      const result = await run(markdownArgs(out, flags, dir), { nodeArgs: ['--require', probe] });
      expect(result.code).toBe(1);
      if (flags[0] === '--json') expect(json(result)).toMatchObject({ outcome: 'failed', code: 'import.source.changed' });
      else expect(result.stdout).toContain('読取り中に取り込み元が変わりました。');
      expectNoSecret(result);
      expect(await exists(path.join(out, 'manifest.json'))).toBe(false);
    }
  });

  test.concurrent('a bundle that was changed, or is not there, fails the check', async () => {
    const out = freshPath('bundle');
    expect((await run(markdownArgs(out))).code).toBe(0);
    const stream = path.join(out, 'records/revision.ndjson');
    await writeFile(stream, (await readFile(stream, 'utf8')).replace('Guide', 'Gu1de'));
    for (const lang of ['en', 'ja']) {
      const changed = await run(['check', out, '--lang', lang]);
      expect(changed.code).toBe(2);
      expect(changed.stdout).toContain('import.bundle.digest_mismatch');
      expect(changed.stdout).toContain(lang === 'en' ? 'Next: ' : '次に行うこと: ');
      expectNoSecret(changed);
    }
    const missing = await run(['check', freshPath('nothing'), '--json']);
    expect(missing.code).not.toBe(0);
    json(missing);
  });
});

describe('the text of prepare', () => {
  const next = {
    ja: '次に行うこと: `crowi-admin import check <--out の directory>` でいつでも検査できます。directory は運用者だけが読めるようにしておいてください。',
    en: 'Next: Check it any time with `crowi-admin import check <the --out directory>`. Keep the directory readable by operators only.',
  };
  const head = {
    ja: ['crowi-admin: import prepare', '取り込みデータ (bundle) を作りました。', 'bundleDigest: (digest)'],
    en: ['crowi-admin: import prepare', 'Created the import data (bundle).', 'bundleDigest: (digest)'],
  };
  const coverage = {
    ja: [
      '取り込み元から読めた範囲:',
      '  ページの閲覧権限: 取り込み元に無い',
      '  ページの履歴: 現在のバージョンだけ',
      '  添付の閲覧権限: 取り込み元に無い',
      '  中断した取得の再開: できない',
    ],
    en: [
      'What was read from the source:',
      '  page access rules: not in the source',
      '  page history: current versions only',
      '  attachment access rules: not in the source',
      '  resuming an interrupted read: not supported',
    ],
  };
  const absent = {
    ja: 'この取り込み元には無い情報です。取り込む計画を作るときに、扱いを決めます:',
    en: 'Information this source does not have. You decide how to handle it when you make the import plan:',
  };

  const examples: [string, Record<string, string>, Record<'ja' | 'en', string[]>][] = [
    [
      'a folder with nothing to fix',
      { 'index.md': '# Top\n\n[guide](guide.md)\n', 'guide.md': '# Guide\n' },
      {
        ja: [
          ...head.ja,
          '件数: 人 0、ロール 0、所属 0、ページ 2、バージョン 2、閲覧権限の記録 2、添付 0、リンク 1、ファイルの実体 0',
          ...coverage.ja,
          '直せる問題はありません。',
          '診断: 12 件',
          absent.ja,
          '  著者が記録されていない: 4 件 (import.markdown.missing_author)',
          '  作成日時と更新日時が記録されていない: 1 件 (import.markdown.missing_dates)',
          '  過去のバージョンが無く、現在の内容だけ: 2 件 (import.markdown.missing_history)',
          '  ページや添付ごとの閲覧権限の指定が無い: 2 件 (import.markdown.missing_permission)',
          '  フォルダ全体の閲覧権限の指定が無い: 1 件 (import.markdown.missing_permissions_scope)',
          '  読み取っている間にフォルダを変えると、内容が揃わないことがある (変化は照合する): 1 件 (import.markdown.snapshot_limit)',
          '  コメントなど、ページに付くデータは読めない: 1 件 (import.markdown.unavailable_page_data)',
          next.ja,
        ],
        en: [
          ...head.en,
          'Counts: people: 0, roles: 0, memberships: 0, pages: 2, versions: 2, access records: 2, attachments: 0, links: 1, stored files: 0',
          ...coverage.en,
          'There is nothing to fix.',
          'Diagnostics: 12',
          absent.en,
          '  No author is recorded: 4 (import.markdown.missing_author)',
          '  No creation or update time is recorded: 1 (import.markdown.missing_dates)',
          '  No past versions, only the current content: 2 (import.markdown.missing_history)',
          '  No access rules on each page or attachment: 2 (import.markdown.missing_permission)',
          '  No access rules for the folder as a whole: 1 (import.markdown.missing_permissions_scope)',
          '  Changing the folder while it is read can leave the content inconsistent (changes are compared): 1 (import.markdown.snapshot_limit)',
          '  Comments and other data attached to pages cannot be read: 1 (import.markdown.unavailable_page_data)',
          next.en,
        ],
      },
    ],
    [
      'a folder with problems',
      {
        'index.md': '# Top\n\n[setup](docs/setup.md) [gone](nowhere.md) ![a](a.png)\n',
        'docs/setup.md': '# Setup\n',
        'a.png': 'not really a png',
        'old.txt': 'nobody refers to this',
      },
      {
        ja: [
          ...head.ja,
          '件数: 人 0、ロール 0、所属 0、ページ 2、バージョン 2、閲覧権限の記録 3、添付 1、リンク 3、ファイルの実体 1',
          ...coverage.ja,
          '診断: 16 件 (うち移行先の計画で決めるもの 15 件)',
          '直せる問題:',
          '  リンク先のページや file が見つからない: 1 件 (import.link.unresolved_not_found)',
          '  上のフォルダに index.md か README.md が無い: 1 件 (import.markdown.missing_parent)',
          '  どのページからも参照されていない file (取り込まない): 1 件 (import.markdown.unused_asset)',
          '直す場合は、取り込み元を直してから、新しい --out で prepare をやり直してください。',
          absent.ja,
          '  著者が記録されていない: 5 件 (import.markdown.missing_author)',
          '  作成日時と更新日時が記録されていない: 1 件 (import.markdown.missing_dates)',
          '  過去のバージョンが無く、現在の内容だけ: 2 件 (import.markdown.missing_history)',
          '  ページや添付ごとの閲覧権限の指定が無い: 3 件 (import.markdown.missing_permission)',
          '  読み取っている間にフォルダを変えると、内容が揃わないことがある (変化は照合する): 1 件 (import.markdown.snapshot_limit)',
          '  コメントなど、ページに付くデータは読めない: 1 件 (import.markdown.unavailable_page_data)',
          next.ja,
        ],
        en: [
          ...head.en,
          'Counts: people: 0, roles: 0, memberships: 0, pages: 2, versions: 2, access records: 3, attachments: 1, links: 3, stored files: 1',
          ...coverage.en,
          'Diagnostics: 16 (15 of them are decided in the target plan)',
          'Problems you can fix:',
          '  The linked page or file is not found: 1 (import.link.unresolved_not_found)',
          '  A folder above the page has no index.md or README.md: 1 (import.markdown.missing_parent)',
          '  A file no page refers to (not imported): 1 (import.markdown.unused_asset)',
          'To fix them, change the source and run prepare again with a new --out.',
          absent.en,
          '  No author is recorded: 5 (import.markdown.missing_author)',
          '  No creation or update time is recorded: 1 (import.markdown.missing_dates)',
          '  No past versions, only the current content: 2 (import.markdown.missing_history)',
          '  No access rules on each page or attachment: 3 (import.markdown.missing_permission)',
          '  Changing the folder while it is read can leave the content inconsistent (changes are compared): 1 (import.markdown.snapshot_limit)',
          '  Comments and other data attached to pages cannot be read: 1 (import.markdown.unavailable_page_data)',
          next.en,
        ],
      },
    ],
  ];

  test.concurrent.each(examples)('of %s, in both languages', async (_name, files, expected) => {
    const dir = freshPath(INPUT_NAME);
    for (const [name, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await writeFile(path.join(dir, name), content);
    }
    for (const lang of ['ja', 'en'] as const) {
      const result = await run(markdownArgs(freshPath('bundle'), ['--lang', lang], dir));
      expect(result.code).toBe(0);
      expect(
        result.stdout
          .replace(/[0-9a-f]{64}/, '(digest)')
          .trimEnd()
          .split('\n'),
      ).toEqual(expected[lang]);
    }
  });
});

describe('interruption', () => {
  test.concurrent('during the read keeps the checkpoint, and --resume seals the bundle', async () => {
    const out = freshPath('bundle');
    const args = await testArgs(out, 'wait');
    const first = start([...args, '--json']);
    await first.stderrIncludes('progress: read-saved');
    first.child.kill('SIGINT');
    first.child.kill('SIGINT');
    const interrupted = await first.done;
    expect(interrupted.code).toBe(130);
    expect(json(interrupted)).toMatchObject({ command: 'prepare', outcome: 'interrupted', code: 'import.bundle.aborted' });
    expectOnlyProgress(interrupted.stderr);
    expectNoSecret(interrupted);

    const resumed = await run([...args, '--resume', '--json']);
    expect(resumed.code).toBe(0);
    expect(json(resumed).outcome).toBe('done');
    expect((await run(['check', out])).code).toBe(0);
    const bundle = await readAll(out);
    expect(bundle).not.toContain(TOKEN);
    expect(bundle).not.toContain(INPUT_NAME);
  });

  test.concurrent('says in both languages how to continue', async () => {
    const children = await Promise.all(['en', 'ja'].map(async (lang) => start([...(await testArgs(freshPath('bundle'), 'wait')), '--lang', lang])));
    for (const [i, child] of children.entries()) {
      await child.stderrIncludes('progress: read-saved');
      child.child.kill('SIGINT');
      const result = await child.done;
      expect(result.code).toBe(130);
      expect(result.stdout).toContain(i === 0 ? 'Next: To continue' : '次に行うこと: 続ける場合は');
      expect(result.stdout).toContain('--resume');
      expectNoSecret(result);
    }
  });

  test.concurrent('while waiting for standard input creates nothing', async () => {
    const out = freshPath('bundle');
    const listening = freshPath('listening');
    const probe = freshPath('probe.js');
    await writeFile(probe, `process.on('newListener', (name) => name === 'SIGINT' && require('node:fs').writeFileSync(${JSON.stringify(listening)}, ''));`);
    const { child, done } = start([...markdownArgs(out, ['--credentials', '-']), '--json'], { nodeArgs: ['--require', probe] });
    child.stdin.write(`{"token":"${TOKEN}`);
    while (!(await exists(listening))) await new Promise((resolve) => setTimeout(resolve, 20));
    child.kill('SIGINT');
    const result = await done;
    expect(result.code).toBe(130);
    expect(json(result)).toMatchObject({ outcome: 'interrupted', code: 'import.cli.interrupted' });
    expect(await exists(out)).toBe(false);
    expectNoSecret(result);
  });
});

describe('nothing but the bundle directory is written, and nothing is connected to', () => {
  test('sources, prepare and check load no database module, call no hook and change no file', async () => {
    const loaded = freshPath('loaded.txt');
    const probe = freshPath('probe.js');
    await writeFile(
      probe,
      `const Module = require('node:module'); const fs = require('node:fs'); const load = Module._load;
Module._load = function (request, parent) { const out = load.apply(this, arguments); try { fs.appendFileSync(${JSON.stringify(loaded)}, Module._resolveFilename(request, parent) + '\\n'); } catch {} return out; };`,
    );
    const out = path.join(fixture.root, 'out-ac2');
    const nodeArgs = ['--require', probe];
    const before = { project: await inventory(project), input: await inventory(input) };

    for (const args of [['sources'], markdownArgs(out), ['check', out], await testArgs(path.join(fixture.root, 'out-ac2-test'), 'ok')]) {
      expect((await run(args, { nodeArgs })).code).toBe(0);
    }

    expect({ project: await inventory(project), input: await inventory(input) }).toEqual(before);
    // The parent of both --out: nothing is left beside them. The other tests write below `work` only.
    expect((await readdir(fixture.root)).sort()).toEqual([INPUT_NAME, 'home', 'out-ac2', 'out-ac2-test', 'project', 'tmp', 'work']);
    expect(await inventory(path.join(fixture.root, 'home'))).toEqual([]);
    expect(await inventory(path.join(fixture.root, 'tmp'))).toEqual([]);
    const modules = await readFile(loaded, 'utf8');
    expect(modules).toContain('import-cli-source.js');
    expect(modules).not.toMatch(/node_modules\/(mongoose|mongodb|ioredis|redis|@redis)\//);
    expect(modules).not.toMatch(/packages\/api\/dist\/(app|crowi|models)\b/);
    expect(await exists(path.join(project, 'node_modules', TEST_SOURCE, 'hook-called'))).toBe(false);
    expect(connections).toBe(0);
  });

  test.concurrent('a failed command does not connect either', async () => {
    const result = await run([...(await testArgs(freshPath('bundle'), 'read-throws')), '--json']);
    expect(result.code).toBe(1);
    expect(connections).toBe(0);
  });
});

describe('credentials', () => {
  test.concurrent('are read from a file only the owner can read, or from standard input', async () => {
    const selection = await jsonFile({ mode: 'ok' });
    const args = (credentialsFrom: string) => prepareArgs(TEST_SOURCE, freshPath('bundle'), ['--selection', selection, '--credentials', credentialsFrom]);
    const piped = await run([...args('-'), '--json'], { stdin: JSON.stringify({ token: TOKEN }) });
    expect(piped.code).toBe(0);
    for (const file of [await jsonFile({ token: TOKEN }, 0o644), await jsonFile({ token: TOKEN }, 0o640), await jsonFile(`{"token":"${TOKEN}"`), work]) {
      const out = freshPath('bundle');
      const result = await run([...prepareArgs(TEST_SOURCE, out, ['--selection', selection, '--credentials', file]), '--json', '--lang', 'ja']);
      expect(result.code).toBe(2);
      expect(json(result).code).toBe('import.cli.invalid_input');
      expect(await exists(out)).toBe(false);
      expectNoSecret(result);
    }
    const oversized = await run([...args('-'), '--json'], { stdin: 'x'.repeat(1024 * 1024 + 1) });
    expect(oversized.code).toBe(2);
  });
});

describe('no output repeats a credential, the input or the source', () => {
  const env = { DEBUG: '*', LOG_LEVEL: 'SENTINEL-source-body' };

  test.concurrent.each<[string, number]>([
    ['ok', 0],
    ['print', 0],
    ['check-throws', 1],
    ['check-blocked', 1],
    ['read-throws', 1],
    ['blocking', 2],
    ['stray-rejection', 0],
    ['stray-exception', 1],
  ])('the source in mode %s, with debugging on', async (mode, exit) => {
    const [asJson, asText] = await Promise.all([
      run([...(await testArgs(freshPath('bundle'), mode)), '--json'], { env }),
      run([...(await testArgs(freshPath('bundle'), mode)), '--lang', 'ja'], { env }),
    ]);
    for (const result of [asJson, asText]) {
      expect(result.code).toBe(exit);
      expectOnlyProgress(result.stderr);
      expectNoSecret(result, [work]);
    }
    expect(json(asJson).command).toBe('prepare');
    expect(asText.stdout).toContain(exit === 0 ? '取り込みデータ (bundle) を作りました。' : '次に行うこと: ');
  });

  test.concurrent.each<[string, string[]]>([
    ['an unknown option', ['sources', `--${TOKEN}`]],
    ['--debug', ['sources', '--debug']],
    ['a repeated option', ['prepare', TOKEN, '--input', INPUT_NAME, '--input', INPUT_NAME]],
    ['an unknown subcommand', [TOKEN]],
    ['an extra argument', ['check', INPUT_NAME, TOKEN]],
    ['a value for a switch', ['sources', `--json=${TOKEN}`]],
    ['an unknown input kind', ['prepare', 'x', '--out', INPUT_NAME, '--input-kind', TOKEN, '--input', INPUT_NAME]],
    ['an unknown source', ['prepare', TOKEN, '--out', INPUT_NAME, '--input-kind', 'directory', '--input', INPUT_NAME]],
  ])('%s', async (_name, args) => {
    const result = await run([...args, '--json'], { env });
    expect(result.code).toBe(2);
    expect(json(result)).toMatchObject({ outcome: 'invalid', code: 'import.cli.invalid_input', report: null });
    expectNoSecret(result);
  });

  test.concurrent.each<[string, { extra?: Record<string, string>; config?: string }]>([
    ['a plugin that throws while loading', { extra: { 'throwing-plugin': `throw new Error('${TOKEN}');` } }],
    ['a configuration that does not parse', { config: `{"plugins": ${TOKEN}` }],
  ])('%s', async (_name, options) => {
    const broken = await createImportRunnerFixture(options);
    try {
      for (const args of [['sources'], markdownArgs(freshPath('bundle'))]) {
        const result = await run([...args, '--json'], { cwd: broken.project, env });
        expect(result.code).toBe(1);
        expect(json(result)).toMatchObject({ outcome: 'failed', code: 'import.cli.failed' });
        expectNoSecret(result);
      }
    } finally {
      await broken.cleanup();
    }
  });

  test.concurrent('a reader of standard output that closed early changes neither the exit code nor standard error', async () => {
    const out = freshPath('bundle');
    expect((await run(markdownArgs(out))).code).toBe(0);
    const { child, done } = start(['check', out, '--json'], { env });
    child.stdout.destroy();
    child.stdin.end();
    const result = await done;
    expect(result.code).toBe(0);
    expectOnlyProgress(result.stderr);
  });
});

describe('the project of this repository', () => {
  test.concurrent('offers the Confluence, Markdown and Notion sources', async () => {
    const result = await run(['sources', '--json'], { cwd: RUNNER_DIR });
    expect(result.code).toBe(0);
    expect(json(result).report.sources).toEqual([
      expect.objectContaining({ name: '@crowi/plugin-import-confluence', sourceKind: 'confluence', compatible: true }),
      expect.objectContaining({ name: MARKDOWN_SOURCE, sourceKind: 'markdown', compatible: true }),
      expect.objectContaining({ name: '@crowi/plugin-import-notion', sourceKind: 'notion', compatible: true }),
    ]);
    expectOnlyProgress(result.stderr);
  });
});
