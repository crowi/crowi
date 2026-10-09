import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { E2E_MONGO_URI } from './config';
import { assertE2eDatabaseName } from './db';

/**
 * The model-authority run of the e2e suite: after `global-setup` reset `crowi_e2e` to an upgraded wiki, apply the
 * activation arms and the authority cutover the way an operator does in a stopped maintenance — each migration by id,
 * each in its own CLI process, with the same environment and working directory `start:api` uses — and require every
 * one to exit 0 before Playwright starts the servers under the model authority.
 */

/** The first stop, then the final stop, of the cutover procedure, in order. */
export const MODEL_AUTHORITY_MIGRATIONS = [
  'authorization-enable-revision-staging',
  'authorization-enable-page-marker-producers',
  'authorization-backfill',
  'authorization-compare',
  'authorization-freeze',
  'authorization-prepare-cutover',
  'authorization-enable-model-authority',
  'authorization-cutover',
] as const;

const PACKAGE_DIR = path.resolve(__dirname, '..');
const RUNNER_DIR = path.join(PACKAGE_DIR, 'runner');
const ADMIN_CLI_BIN = path.resolve(PACKAGE_DIR, '..', 'admin-cli', 'dist', 'bin.js');

/** The environment of `start:api` in this package's package.json; keep the two in step. */
const API_ENV: Record<string, string> = {
  NODE_ENV: 'development',
  PORT: '4290',
  MONGO_URI: E2E_MONGO_URI,
  CLIENT_URL: 'http://localhost:4291',
  SECRET_TOKEN: 'crowi-e2e-secret-token-for-tests-32chars',
  PASSWORD_SEED: 'crowi-e2e-password-seed',
  REDIS_URL: 'redis://localhost:6379',
  REDIS_KEY_PREFIX: 'crowi-e2e',
};

export function setupModelAuthority(): void {
  assertE2eDatabaseName(E2E_MONGO_URI);
  for (const id of MODEL_AUTHORITY_MIGRATIONS) {
    console.log(`[e2e] crowi-admin migrate apply --id ${id}`);
    const result = spawnSync(process.execPath, [ADMIN_CLI_BIN, 'migrate', 'apply', '--id', id], {
      cwd: RUNNER_DIR,
      env: { ...process.env, ...API_ENV },
      stdio: 'inherit',
    });
    if (result.status !== 0) {
      throw new Error(`[e2e] crowi-admin migrate apply --id ${id} exited ${result.status ?? result.signal}`);
    }
  }
}

if (process.argv[1]?.endsWith('model-authority-setup.ts')) {
  try {
    setupModelAuthority();
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
