import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import mongoose from 'mongoose';
import type { ImportTargetWorkerInput } from 'src/test/import-cli-target-worker';
import { MONGO_URI } from 'src/test/setup';

const API_PACKAGE_DIR = path.resolve(__dirname, '..', '..', '..');
const PACKAGES_DIR = path.resolve(API_PACKAGE_DIR, '..');
const WORKER = path.join(API_PACKAGE_DIR, 'src', 'test', 'import-cli-target-worker.ts');

describe('import plan target profile', () => {
  let project: string;
  let buildDir: string;

  beforeAll(async () => {
    project = await mkdtemp(path.join(os.tmpdir(), 'crowi-import-target-'));
    buildDir = path.join(project, 'built');
    const modules = path.join(project, 'node_modules', '@crowi');
    await mkdir(modules, { recursive: true });
    await mkdir(buildDir);
    await writeFile(path.join(buildDir, 'index.js'), '');
    await writeFile(path.join(project, 'package.json'), '{}');
    await writeFile(path.join(project, 'crowi.config.json'), '{}');
    for (const plugin of ['plugin-storage-local', 'plugin-search-mongo', 'plugin-mail-smtp']) {
      await symlink(path.join(PACKAGES_DIR, plugin), path.join(modules, plugin), 'dir');
    }
  });
  afterAll(() => rm(project, { recursive: true, force: true }));

  function open(uri: string, input: Omit<ImportTargetWorkerInput, 'buildDir'> = {}): Promise<Record<string, unknown>> {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      MONGO_URI: uri,
      TSX_TSCONFIG_PATH: path.join(API_PACKAGE_DIR, 'tsconfig.json'),
      CROWI_IMPORT_TARGET_INPUT: JSON.stringify({ buildDir, ...input }),
    };
    delete env.REDIS_URL;
    delete env.DEBUG;
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', require.resolve('tsx'), WORKER], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
      child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
      child.once('error', reject);
      child.once('close', (code) => {
        const report = stdout.split('\n').find((line) => line.startsWith('@@report '));
        if (code !== 0 || !report) reject(new Error(`import target worker exited with ${code}: ${stderr || stdout}`));
        else resolve(JSON.parse(report.slice('@@report '.length)));
      });
    });
  }

  it('closes the connection after success, a failure and an abort, and refuses reads that may not go to the primary', async () => {
    const separator = MONGO_URI.includes('?') ? '&' : '?';
    const [opened, secondary, hello, aborted] = await Promise.all([
      open(MONGO_URI),
      open(`${MONGO_URI}${separator}readPreference=secondaryPreferred`),
      open(MONGO_URI, { secondaryHello: true }),
      open(MONGO_URI, { abort: true }),
    ]);

    expect(opened).toEqual({ opened: 1, closed: 0 });
    expect(secondary).toEqual({ error: 'not-primary', closed: 0 });
    expect(hello).toEqual({ error: 'not-primary', closed: 0 });
    expect(aborted).toEqual({ error: 'AbortError', closed: 0 });
  }, 60_000);

  it('opens the run target under the same conditions, without creating a collection', async () => {
    const database = `crowi-import-runs-${process.pid}-${Date.now()}`;
    const uri = MONGO_URI.replace(/^(mongodb(?:\+srv)?:\/\/[^/?]+)\/?[^?]*/, `$1/${database}`);
    const separator = uri.includes('?') ? '&' : '?';
    // The harness's client reaches every database of the server.
    const probe = mongoose.connection.getClient().db(database);
    try {
      const [opened, secondary, hello, aborted] = await Promise.all([
        open(uri, { runs: true }),
        open(`${uri}${separator}readPreference=secondaryPreferred`, { runs: true }),
        open(uri, { runs: true, secondaryHello: true }),
        open(uri, { runs: true, abort: true }),
      ]);

      expect(opened).toEqual({ opened: 1, closed: 0 });
      expect(secondary).toEqual({ error: 'not-primary', closed: 0 });
      expect(hello).toEqual({ error: 'not-primary', closed: 0 });
      expect(aborted).toEqual({ error: 'AbortError', closed: 0 });
      await expect(probe.listCollections().toArray()).resolves.toEqual([]);
    } finally {
      await probe.dropDatabase();
    }
  }, 60_000);
});
