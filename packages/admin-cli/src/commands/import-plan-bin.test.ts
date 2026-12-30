/**
 * The built `crowi-admin import` against a new wiki in a real database: from a folder of Markdown through the mapping
 * file to the plan, without changing the wiki or its storage, then the plan applied and checked.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createImportWikiFixture, type ImportWikiFixture } from './import-plan-wiki-fixture';
import { createImportRunnerFixture, type ImportRunnerFixture, inventory, MARKDOWN_SOURCE, REPO_ROOT } from './import-runner-fixture';

const BIN = path.join(REPO_ROOT, 'packages/admin-cli/dist/bin.js');
const HOOKS_PLUGIN = '@crowi/plugin-import-hooks';
const hooks = `
const fs = require('fs');
const mark = (name) => () => { if (process.env.CROWI_HOOK_MARKER) fs.appendFileSync(process.env.CROWI_HOOK_MARKER, name + '\\n'); };
module.exports.default = {
  name: ${JSON.stringify(HOOKS_PLUGIN)}, version: '0.0.0',
  registerAuth: mark('registerAuth'), registerStorage: mark('registerStorage'), registerSearch: mark('registerSearch'),
  registerNotifier: mark('registerNotifier'), registerMailSender: mark('registerMailSender'), registerRoutes: mark('registerRoutes'),
  activate: mark('activate'), onInstall: mark('onInstall'), verifyConfig: mark('verifyConfig'),
};
`;

jest.setTimeout(180_000);

let fixture: ImportRunnerFixture;
let wiki: ImportWikiFixture;
let work: string;
let marker: string;
let bundle: string;

const at = (name: string) => path.join(work, name);
/** The project's files and storage; the marker the test source's `registerAuth` writes into its own directory is left out. */
const projectFiles = async () => (await inventory(fixture.project)).filter((entry) => !entry.includes('/hook-called '));
const exists = (file: string) =>
  access(file).then(
    () => true,
    () => false,
  );

type Run = { code: number | null; stdout: string; stderr: string };

const run = (args: string[]): Promise<Run> => admin(['import', ...args]);

async function admin(args: string[]): Promise<Run> {
  const env = { PATH: process.env.PATH, HOME: path.join(fixture.root, 'home'), TMPDIR: path.join(fixture.root, 'tmp'), CROWI_HOOK_MARKER: marker };
  const child = spawn(process.execPath, [BIN, ...args], { cwd: fixture.project, env });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
  child.stdin.end();
  const [code] = await once(child, 'close');
  return { code, stdout, stderr };
}

beforeAll(async () => {
  fixture = await createImportRunnerFixture({ extra: { [HOOKS_PLUGIN]: hooks } });
  work = path.join(fixture.root, 'work');
  marker = path.join(fixture.root, 'hooks.log');
  for (const dir of [work, path.join(fixture.root, 'home'), path.join(fixture.root, 'tmp'), path.join(work, 'input')]) await mkdir(dir);
  await writeFile(path.join(work, 'input/index.md'), '# Handbook\n\nWelcome.\n');
  wiki = await createImportWikiFixture(fixture.project);

  const selection = at('selection.json');
  await writeFile(selection, JSON.stringify({ instance: 'docs', dataset: 'all' }));
  bundle = at('bundle');
  const prepared = await run(['prepare', MARKDOWN_SOURCE, '--out', bundle, '--input-kind', 'directory', '--input', at('input'), '--selection', selection]);
  expect(prepared).toMatchObject({ code: 0 });
});

afterAll(async () => {
  await wiki?.drop();
  await fixture?.cleanup();
});

test('AC-2 / AC-3: from the starter to the plan, following the screens, leaving the wiki as it was', async () => {
  const before = { database: await wiki.snapshot(), project: await projectFiles() };
  await rm(marker, { force: true });

  const starter = at('mapping.json');
  const written = await run(['plan', bundle, '--write-mapping', starter, '--lang', 'ja']);
  expect(written).toMatchObject({ code: 3 });
  expect(written.stdout).toContain('対応付けファイルを作りました。');
  expect(written.stdout).toContain('access.differentHistory: 記入済み "current-only"');

  const planFile = at('plan.json');
  const unfilled = await run(['plan', bundle, '--mapping', starter, '--out', planFile]);
  expect(unfilled).toMatchObject({ code: 3 });
  expect(await exists(planFile)).toBe(false);

  const mapping = JSON.parse(await readFile(starter, 'utf8'));
  const everyone = mapping._help['access.steward'].find((line: string) => / (全員|everyone) /.test(line))?.split(' ')[0];
  expect(everyone).toMatch(/^[0-9a-f]{24}$/);
  expect(mapping.prefix).toBe('?');
  expect(mapping.targetOrigins).toEqual([]);
  Object.assign(mapping, {
    prefix: '/imported',
    rolePrefix: 'Imported',
    rootPage: 'page/index.md',
    accept: { missingAuthors: 'missing-person', conversionLosses: 'accept' },
    access: { ...mapping.access, steward: everyone, unknownPages: { everyone: 'read' } },
  });
  // Every field the starter asked for is filled; the planner asks for nothing else.
  await writeFile(starter, JSON.stringify(mapping));

  const planned = await run(['plan', bundle, '--mapping', starter, '--out', planFile, '--json']);
  expect(planned).toMatchObject({ code: 0 });
  const result = JSON.parse(planned.stdout);
  expect(result).toMatchObject({ command: 'plan', outcome: 'done', code: 'import.cli.done' });
  expect(result.report.state).toBe('ready');
  expect(await exists(planFile)).toBe(true);

  const again = await run(['plan', bundle, '--mapping', starter, '--out', planFile]);
  expect(again).toMatchObject({ code: 2 });
  const starterAgain = await run(['plan', bundle, '--write-mapping', starter]);
  expect(starterAgain).toMatchObject({ code: 2 });

  expect(await wiki.snapshot()).toBe(before.database);
  expect(await projectFiles()).toEqual(before.project);
  const calls = (await readFile(marker, 'utf8')).split('\n').filter(Boolean);
  expect([...new Set(calls)]).toEqual(['registerAuth']);
});

test('import status reads the same wiki without a record, leaving it as it was', async () => {
  const before = { database: await wiki.snapshot(), project: await projectFiles() };
  await rm(marker, { force: true });

  const status = await run(['status']);
  expect(status).toMatchObject({ code: 0, stdout: 'crowi-admin: import status\nThere is no import run record.\n' });

  expect(await wiki.snapshot()).toBe(before.database);
  expect(await projectFiles()).toEqual(before.project);
  expect(await exists(marker)).toBe(false);
});

test('AC-19: the plan is applied, verified, shown, applied again and followed by both rebuilds', async () => {
  const planFile = at('plan.json');
  const digest = createHash('sha256')
    .update(await readFile(planFile))
    .digest('hex');
  const args = [bundle, '--plan', planFile];

  const refused = await run(['apply', ...args, '--accept', '0'.repeat(64), '--yes', '--json']);
  expect(refused).toMatchObject({ code: 2 });
  expect(JSON.parse(refused.stdout)).toMatchObject({ command: 'apply', code: 'plan-io-invalid', restartAllowed: false });
  expect(await run(['status'])).toMatchObject({ stdout: 'crowi-admin: import status\nThere is no import run record.\n' });

  const applied = await run(['apply', ...args, '--accept', digest, '--yes', '--json']);
  expect(applied).toMatchObject({ code: 0 });
  expect(JSON.parse(applied.stdout)).toMatchObject({ command: 'apply', outcome: 'done', restartAllowed: true, nextAction: 'rebuild-then-start' });
  expect(applied.stderr).toContain('Check the target.');

  const verified = await run(['verify', ...args]);
  expect(verified).toMatchObject({ code: 0 });
  expect(verified.stdout).toContain('crowi-admin: import verify\n');
  expect(verified.stdout).toContain('The import and its final checks are complete.');

  const status = await run(['status']);
  expect(status).toMatchObject({ code: 0 });
  expect(status.stdout).toContain('State: complete');

  const again = await run(['apply', ...args, '--accept', digest, '--yes', '--json']);
  expect(again).toMatchObject({ code: 0 });
  expect(JSON.parse(again.stdout)).toMatchObject({ report: { code: 'already-complete' }, restartAllowed: true });

  const rendered = await admin(['rebuild', 'rendered-ast']);
  expect(rendered).toMatchObject({ code: 0 });
  expect(rendered.stdout).toContain("Rebuild 'rendered-ast' complete.");
  expect(await admin(['rebuild', 'backlink'])).toMatchObject({ code: 0 });
});
