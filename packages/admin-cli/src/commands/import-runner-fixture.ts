/** For the tests of `crowi-admin import`: a temporary runner project and a folder of Markdown files to import. */
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const REPO_ROOT = path.resolve(__dirname, '../../../..');
export const RUNNER_DIR = path.join(REPO_ROOT, 'apps/crowi-runner');
export const MARKDOWN_SOURCE = '@crowi/plugin-import-markdown';
export const TEST_SOURCE = '@crowi/plugin-import-test-source';

const LINKED_PLUGINS = ['@crowi/plugin-storage-local', '@crowi/plugin-search-mongo', '@crowi/plugin-mail-smtp', MARKDOWN_SOURCE];
const TEST_SOURCE_DIR = path.join(REPO_ROOT, 'packages/api/src/test/fixtures/import-test-source');

export type ImportRunnerFixture = {
  /** Removed by `cleanup`; everything below lives in it. */
  root: string;
  project: string;
  cleanup(): Promise<void>;
};

/**
 * A runner project with the default plugins, the Markdown source and the test source, plus the plugins of `extra`
 * (name → entry source). `config` replaces the text of `crowi.config.json`.
 */
export async function createImportRunnerFixture(options: { extra?: Record<string, string>; config?: string } = {}): Promise<ImportRunnerFixture> {
  const root = await mkdtemp(path.join(tmpdir(), 'crowi-admin-import-'));
  const project = path.join(root, 'project');
  const extra = options.extra ?? {};
  await mkdir(path.join(project, 'node_modules/@crowi'), { recursive: true });
  await writeFile(path.join(project, 'package.json'), '{}');
  const plugins = [MARKDOWN_SOURCE, TEST_SOURCE, ...Object.keys(extra)];
  await writeFile(path.join(project, 'crowi.config.json'), options.config ?? JSON.stringify({ plugins }));
  for (const name of LINKED_PLUGINS) await symlink(path.join(RUNNER_DIR, 'node_modules', name), path.join(project, 'node_modules', name));
  await cp(TEST_SOURCE_DIR, path.join(project, 'node_modules', TEST_SOURCE), { recursive: true });
  for (const [name, source] of Object.entries(extra)) {
    const dir = path.join(project, 'node_modules', name);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'index.js'), source);
  }
  return { root, project, cleanup: () => rm(root, { recursive: true, force: true }) };
}

/** Two pages, one attachment, a link that resolves to nothing and a file no page uses. */
export async function createMarkdownInput(dir: string, body = 'Body text.'): Promise<void> {
  await mkdir(path.join(dir, 'guide'), { recursive: true });
  await writeFile(path.join(dir, 'index.md'), `# Top\n\n${body}\n\n[guide](guide/index.md) [gone](nowhere.md) ![a](guide/a.png)\n`);
  await writeFile(path.join(dir, 'guide/index.md'), `# Guide\n\n${body}\n`);
  await writeFile(path.join(dir, 'guide/a.png'), 'not really a png');
  await writeFile(path.join(dir, 'unused.txt'), 'nobody refers to this');
}

/** Every entry below `dir` with what tells whether it changed; symbolic links are not followed. */
export async function inventory(dir: string): Promise<string[]> {
  const entries: string[] = [];
  const walk = async (current: string) => {
    for (const name of (await readdir(current)).sort()) {
      const file = path.join(current, name);
      const stats = await lstat(file);
      entries.push(`${path.relative(dir, file)} ${stats.mode} ${stats.isDirectory() ? '' : `${stats.size} ${stats.mtimeMs}`}`);
      if (stats.isDirectory()) await walk(file);
    }
  };
  await walk(dir);
  return entries;
}

/** The bytes of every file below `dir`, as one string. */
export async function readAll(dir: string): Promise<string> {
  let text = '';
  for (const name of await readdir(dir)) {
    const file = path.join(dir, name);
    text += (await lstat(file)).isDirectory() ? await readAll(file) : await readFile(file, 'latin1');
  }
  return text;
}
