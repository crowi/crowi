import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { counterFromTags, nextDistVersion, preflight } from './compute-dist-version.mjs';

const SCRIPT = fileURLToPath(new URL('./compute-dist-version.mjs', import.meta.url));
const run = (...args) => {
  const env = { ...process.env };
  delete env.GITHUB_OUTPUT;
  return spawnSync('node', [SCRIPT, ...args], { encoding: 'utf8', env });
};

test('a prerelease counts past the highest tag of its channel', () => {
  assert.equal(nextDistVersion('2.0.0-rc.35', ['v2.0.0-rc.0', 'v2.0.0-rc.1', 'v2.0.0-alpha.32']).distVersion, 'v2.0.0-rc.2');
  assert.equal(nextDistVersion('2.0.0-rc.35', ['v2.0.0-alpha.32']).distVersion, 'v2.0.0-rc.0');
  assert.equal(nextDistVersion('2.0.0-alpha.1', ['v2.0.0-alpha.0', 'v2.0.0-alpha.1']).distVersion, 'v2.0.0-alpha.2');
  assert.equal(counterFromTags('2.0.0-rc', ['v2.0.0-rc.9', 'v2.0.0-rc.10', 'v2.0.0-rcx.99']), 11);
});

test('a prerelease never conflicts', () => {
  assert.equal(nextDistVersion('2.0.0-rc.3', ['v2.0.0-rc.0']).conflict, false);
});

test('a stable version is its own distribution version, with no counter', () => {
  assert.deepEqual(nextDistVersion('2.0.0', ['v2.0.0-rc.4']), { distVersion: 'v2.0.0', conflict: false });
  assert.deepEqual(nextDistVersion('2.0.1', ['v2.0.0']), { distVersion: 'v2.0.1', conflict: false });
});

test('a stable version whose tag exists is a conflict', () => {
  assert.deepEqual(nextDistVersion('2.0.0', ['v2.0.0']), { distVersion: 'v2.0.0', conflict: true });
});

const never = async () => {
  throw new Error('npm must not be queried');
};

test('preflight passes a prerelease without looking at npm, even when its tag exists', async () => {
  const r = await preflight({ version: '2.0.0-rc.35', tags: ['v2.0.0-rc.0'], hasPendingChangesets: false, listUnpublished: never });
  assert.equal(r.ok, true);
});

test('preflight passes a stable version whose tag is free', async () => {
  const r = await preflight({ version: '2.0.1', tags: ['v2.0.0'], hasPendingChangesets: false, listUnpublished: never });
  assert.equal(r.ok, true);
});

test('preflight passes when the tag exists but this run only opens a Version PR', async () => {
  const r = await preflight({ version: '2.0.0', tags: ['v2.0.0'], hasPendingChangesets: true, listUnpublished: never });
  assert.equal(r.ok, true);
});

test('preflight passes an ordinary push after a stable release: tag exists, nothing to publish', async () => {
  const r = await preflight({ version: '2.0.0', tags: ['v2.0.0'], hasPendingChangesets: false, listUnpublished: async () => [] });
  assert.equal(r.ok, true);
});

test('preflight fails when packages would publish under an existing stable tag', async () => {
  const r = await preflight({
    version: '2.0.0',
    tags: ['v2.0.0'],
    hasPendingChangesets: false,
    listUnpublished: async () => ['@crowi/plugin-slack@1.0.1'],
  });
  assert.equal(r.ok, false);
  assert.match(r.message, /v2\.0\.0 already exists/);
  assert.match(r.message, /@crowi\/plugin-slack@1\.0\.1/);
  assert.match(r.message, /patch bump for\s+`@crowi\/api`/);
});

test('the CLI prints the prerelease fixture versions it always has', () => {
  assert.equal(run('--base', '2.0.0-rc.0', '--tags', 'v2.0.0-rc.0,v2.0.0-rc.1').stdout, 'v2.0.0-rc.2\n');
  assert.equal(run('--base', '2.0.0-alpha.1', '--tags', 'v2.0.0-alpha.0,v2.0.0-alpha.1').stdout, 'v2.0.0-alpha.2\n');
  assert.equal(run('--base', '2.0.0-rc.3', '--tags', '').stdout, 'v2.0.0-rc.0\n');
});

test('the CLI prints a free stable tag and refuses an existing one', () => {
  assert.equal(run('--base', '2.0.1', '--tags', 'v2.0.0,v2.0.0-rc.3').stdout, 'v2.0.1\n');
  const taken = run('--base', '2.0.0', '--tags', 'v2.0.0');
  assert.equal(taken.status, 1);
  assert.equal(taken.stdout, '');
  assert.match(taken.stderr, /v2\.0\.0 already exists/);
});
