import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ImportStorageWorkerInput } from 'src/test/import-storage-context-worker';
import { MONGO_URI } from 'src/test/setup';

const API_PACKAGE_DIR = path.resolve(__dirname, '..', '..', '..');
const PACKAGES_DIR = path.resolve(API_PACKAGE_DIR, '..');
const WORKER = path.join(API_PACKAGE_DIR, 'src', 'test', 'import-storage-context-worker.ts');

const HOOK_PLUGIN = `
  const hooks = (globalThis.__importStorageFixture = {});
  const count = (name) => () => { hooks[name] = (hooks[name] || 0) + 1; };
  module.exports = { default: {
    name: 'crowi-plugin-import-hooks', version: '0.0.0',
    registerStorage: count('registerStorage'),
    registerSearch: count('registerSearch'),
    registerNotifier: count('registerNotifier'),
    registerMailSender: count('registerMailSender'),
    registerRoutes: count('registerRoutes'),
    activate: count('activate'),
    onInstall: count('onInstall'),
    verifyConfig: count('verifyConfig'),
  } };`;
const THROWING_SEARCH_PLUGIN = `
  module.exports = { default: {
    name: 'crowi-plugin-import-search-broken', version: '0.0.0',
    registerSearch() { throw new Error('secret search detail'); },
  } };`;
const THROWING_PLUGIN = `
  module.exports = { default: {
    name: 'crowi-plugin-import-storage-broken', version: '0.0.0',
    registerStorage() { throw new Error('secret storage detail'); },
  } };`;

describe('import read context driver registration (AC-8, AC-21)', () => {
  let projects: string;
  beforeAll(async () => {
    projects = await mkdtemp(path.join(os.tmpdir(), 'crowi-import-storage-'));
  });
  afterAll(() => rm(projects, { recursive: true, force: true }));

  async function makeProject(name: string, plugins: Record<string, string> = {}, driver = 'local', linked: readonly string[] = []): Promise<string> {
    const dir = path.join(projects, name);
    const modules = path.join(dir, 'node_modules');
    await mkdir(path.join(modules, '@crowi'), { recursive: true });
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({ name }));
    const config = { plugins: [...Object.keys(plugins), ...linked], storage: { driver }, search: { driver: 'mongo' } };
    await writeFile(path.join(dir, 'crowi.config.json'), JSON.stringify(config));
    for (const plugin of ['plugin-storage-local', 'plugin-search-mongo', 'plugin-mail-smtp']) {
      await symlink(path.join(PACKAGES_DIR, plugin), path.join(modules, '@crowi', plugin), 'dir');
    }
    for (const [plugin, source] of Object.entries(plugins)) {
      await mkdir(path.join(modules, plugin));
      await writeFile(path.join(modules, plugin, 'package.json'), JSON.stringify({ name: plugin, main: 'index.js' }));
      await writeFile(path.join(modules, plugin, 'index.js'), source);
    }
    return dir;
  }

  function runWorker(cwd: string, input: ImportStorageWorkerInput): Promise<Record<string, unknown>> {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      MONGO_URI,
      CLIENT_URL: 'http://localhost:13001',
      TSX_TSCONFIG_PATH: path.join(API_PACKAGE_DIR, 'tsconfig.json'),
      CROWI_IMPORT_STORAGE_INPUT: JSON.stringify(input),
    };
    delete env.REDIS_URL;
    delete env.DEBUG;
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', require.resolve('tsx'), WORKER], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
      child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
      child.once('error', reject);
      child.once('close', (code) => {
        const report = stdout.split('\n').find((line) => line.startsWith('@@report '));
        if (code !== 0 || !report) reject(new Error(`import storage worker exited with ${code}: ${stderr || stdout}`));
        else resolve(JSON.parse(report.slice('@@report '.length)));
      });
    });
  }

  it('registers and selects the local driver only when asked, under the runner directory, without other hooks', async () => {
    const [registered, skipped, broken, missing] = await Promise.all(
      (
        [
          ['registered', { 'crowi-plugin-import-hooks': HOOK_PLUGIN }, 'local', true],
          ['skipped', { 'crowi-plugin-import-hooks': HOOK_PLUGIN }, 'local', undefined],
          ['broken', { 'crowi-plugin-import-storage-broken': THROWING_PLUGIN }, 'local', true],
          ['missing', {}, 'nowhere', true],
        ] as const
      ).map(async ([name, plugins, driver, registerTargetStorage]) => {
        const dir = await makeProject(name, plugins, driver);
        return { dir, report: await runWorker(dir, { registerTargetStorage, key: 'import-test/object.txt' }) };
      }),
    );

    expect(registered.report).toEqual({
      active: true,
      drivers: [{ driverName: 'local', plugin: '@crowi/plugin-storage-local' }],
      hooks: { registerStorage: 1 },
    });
    await expect(readFile(path.join(registered.dir, 'data', 'uploads', 'import-test', 'object.txt'), 'utf8')).resolves.toBe('imported');
    expect(skipped.report).toEqual({ active: false, drivers: [], hooks: {} });
    expect(broken.report).toEqual({ error: { code: 'target-not-ready', reason: 'storage', message: expect.not.stringContaining('secret') } });
    expect(missing.report).toMatchObject({ active: false, drivers: [{ driverName: 'local' }] });
  }, 60_000);

  it('registers and selects the search driver only when asked, without other hooks', async () => {
    const [registered, skipped, broken] = await Promise.all(
      (
        [
          ['search-registered', { 'crowi-plugin-import-hooks': HOOK_PLUGIN }, ['@crowi/plugin-search-mongo'], true],
          ['search-skipped', { 'crowi-plugin-import-hooks': HOOK_PLUGIN }, ['@crowi/plugin-search-mongo'], undefined],
          ['search-broken', { 'crowi-plugin-import-search-broken': THROWING_SEARCH_PLUGIN }, [], true],
        ] as const
      ).map(async ([name, plugins, linked, registerTargetSearch]) => {
        const dir = await makeProject(name, plugins, 'local', linked);
        return runWorker(dir, { registerTargetSearch, key: 'import-test/object.txt' });
      }),
    );

    expect(registered).toEqual({
      active: false,
      drivers: [],
      hooks: { registerSearch: 1 },
      searchActive: true,
      searchDrivers: [{ driverName: 'mongo', plugin: '@crowi/plugin-search-mongo' }],
    });
    expect(skipped).toEqual({ active: false, drivers: [], hooks: {} });
    expect(broken).toEqual({ error: { code: 'target-not-ready', reason: 'search', message: expect.not.stringContaining('secret') } });
  }, 60_000);
});
