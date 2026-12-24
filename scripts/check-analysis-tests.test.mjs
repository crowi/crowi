// The whole-program analysis tests leave CI's sharded api run and run in a job
// of their own (packages/api/src/test/analysis-test-files.js). These checks
// keep a new analysis test from landing in the shards, where two of them
// exhaust the runner's memory, and keep the list from being dropped by either
// side of the split.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const apiRoot = path.join(repoRoot, 'packages/api');
const { ANALYSIS_TEST_FILES } = createRequire(import.meta.url)(path.join(apiRoot, 'src/test/analysis-test-files.js'));

const SKIPPED_DIRS = new Set(['node_modules', 'dist', '.next', '.turbo', '.astro', 'coverage']);

function* sourceFiles(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || SKIPPED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(full);
    else if (/\.[cm]?[jt]sx?$/.test(entry.name)) yield full;
  }
}

test('every test file that builds the whole-repo program is in the analysis list', () => {
  const tests = [];
  const others = [];
  for (const root of ['packages', 'apps']) {
    for (const file of sourceFiles(path.join(repoRoot, root))) {
      if (!fs.readFileSync(file, 'utf8').includes('createRepoProgram')) continue;
      const relative = path.relative(apiRoot, file).split(path.sep).join('/');
      (/\.test\.[cm]?[jt]sx?$/.test(file) ? tests : others).push(relative);
    }
  }
  assert.deepEqual(tests.sort(), [...ANALYSIS_TEST_FILES].sort());
  // A helper that wrapped the call would let a test build the program without naming it.
  assert.deepEqual(others.sort(), ['src/test/analysis-test-files.js', 'src/test/page-write-source-scan.ts']);
});

test('every listed analysis test file exists', () => {
  for (const file of ANALYSIS_TEST_FILES) assert.ok(fs.existsSync(path.join(apiRoot, file)), `${file} is listed but missing`);
});

test('turbo hands CROWI_TEST_SKIP_ANALYSIS to the api test task and keys its cache on it', () => {
  // Without it turbo's strict env mode drops the variable and the shards run the analysis tests again.
  const turbo = JSON.parse(fs.readFileSync(path.join(repoRoot, 'turbo.json'), 'utf8'));
  assert.ok(turbo.tasks.test.env?.includes('CROWI_TEST_SKIP_ANALYSIS'), 'turbo.json tasks.test.env must list CROWI_TEST_SKIP_ANALYSIS');
});

test('CI leaves the analysis tests out of the shards and runs them on their own', () => {
  const workflow = fs.readFileSync(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
  assert.match(workflow, /CROWI_TEST_SKIP_ANALYSIS: '1'\n(?:\s+#[^\n]*\n)*\s+run: pnpm turbo run test [^\n]*--filter=@crowi\/api -- --shard=/);
  assert.match(workflow, /run: pnpm --filter @crowi\/api test:analysis\n/);
  const apiPackage = JSON.parse(fs.readFileSync(path.join(apiRoot, 'package.json'), 'utf8'));
  assert.match(apiPackage.scripts['test:analysis'], /scripts\/test-analysis\.mjs/);
});

test('the jest config drops exactly the listed files when CROWI_TEST_SKIP_ANALYSIS=1', () => {
  const requireFresh = createRequire(path.join(apiRoot, 'jest.config.js'));
  const configPath = requireFresh.resolve('./jest.config.js');
  const load = (skip) => {
    const saved = process.env.CROWI_TEST_SKIP_ANALYSIS;
    if (skip) process.env.CROWI_TEST_SKIP_ANALYSIS = '1';
    else delete process.env.CROWI_TEST_SKIP_ANALYSIS;
    delete requireFresh.cache[configPath];
    try {
      return requireFresh(configPath);
    } finally {
      if (saved === undefined) delete process.env.CROWI_TEST_SKIP_ANALYSIS;
      else process.env.CROWI_TEST_SKIP_ANALYSIS = saved;
      delete requireFresh.cache[configPath];
    }
  };
  const ignoredBy = (config, file) => {
    const server = config.projects.find((project) => project.displayName === 'server');
    return server.testPathIgnorePatterns.some((pattern) => new RegExp(pattern).test(path.join(apiRoot, file)));
  };
  for (const file of ANALYSIS_TEST_FILES) {
    assert.ok(ignoredBy(load(true), file), `${file} must be left out of the sharded run`);
    assert.ok(!ignoredBy(load(false), file), `${file} must stay in a plain local run`);
  }
  assert.ok(!ignoredBy(load(true), 'src/service/page-access/protected-page-write.test.ts'), 'only the listed files are left out');
});
