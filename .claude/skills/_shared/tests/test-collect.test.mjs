import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { globToRegExp, readTestCollect, uncollected } from '../test-collect.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, '..', 'test-collect.mjs');
const repoRoot = path.resolve(here, '..', '..', '..', '..');
const manifestPath = path.join(repoRoot, '.claude', 'dev-cycle.json');
const globs = JSON.parse(readFileSync(manifestPath, 'utf8')).testCollect;
const rootScripts = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).scripts;

describe('globToRegExp', () => {
  it('lets ** cross directories, including none', () => {
    const re = globToRegExp('packages/api/src/**/*.test.ts');
    assert.ok(re.test('packages/api/src/a.test.ts'));
    assert.ok(re.test('packages/api/src/x/y/a.test.ts'));
    assert.ok(!re.test('packages/api/common/a.test.ts'));
  });
  it('keeps * and ? inside one segment', () => {
    assert.ok(!globToRegExp('scripts/*.test.mjs').test('scripts/x/a.test.mjs'));
    assert.ok(globToRegExp('scripts/?.test.mjs').test('scripts/a.test.mjs'));
    assert.ok(!globToRegExp('scripts/?.test.mjs').test('scripts/ab.test.mjs'));
  });
  it('expands {a,b} and [...] and treats other characters literally', () => {
    const re = globToRegExp('src/**/*.test.{ts,tsx}');
    assert.ok(re.test('src/a.test.tsx'));
    assert.ok(!re.test('src/a.test.js'));
    assert.ok(globToRegExp('src/[ab].ts').test('src/b.ts'));
    assert.ok(!globToRegExp('src/a.ts').test('src/aXts'));
  });
  it('keeps a negated class inside one segment', () => {
    assert.ok(globToRegExp('src/a[!b]c.ts').test('src/axc.ts'));
    assert.ok(!globToRegExp('src/a[!b]c.ts').test('src/a/c.ts'));
  });
});

describe('readTestCollect', () => {
  it('rejects invalid JSON, a missing key, an empty array and non-string entries', () => {
    assert.ok(readTestCollect('{').error);
    assert.ok(readTestCollect('{}').error);
    assert.ok(readTestCollect('{"testCollect": []}').error);
    assert.ok(readTestCollect('{"testCollect": ["a", 1]}').error);
    assert.deepEqual(readTestCollect('{"testCollect": ["a/**"]}').globs, ['a/**']);
  });
});

describe('test-collect CLI', () => {
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  it('exits 0 when every file is collected, 1 listing the rest otherwise', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'test-collect-'));
    try {
      const manifest = path.join(dir, 'dev-cycle.json');
      writeFileSync(manifest, JSON.stringify({ testCollect: ['src/**/*.test.ts'] }));
      assert.equal(run(manifest, 'src/a.test.ts').status, 0);
      const res = run(manifest, 'src/a.test.ts', 'docs/a.md');
      assert.equal(res.status, 1);
      assert.equal(res.stdout, 'docs/a.md\n');
      writeFileSync(manifest, '{"testCollect": "src"}');
      assert.equal(run(manifest, 'src/a.test.ts').status, 2);
      assert.equal(run(path.join(dir, 'absent.json'), 'src/a.test.ts').status, 3);
      writeFileSync(manifest, JSON.stringify({ testCollect: ['src/{a,b'] }));
      const broken = run(manifest, 'src/a.test.ts');
      assert.equal(broken.status, 2);
      assert.equal(broken.stdout, '');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The manifest copies each runner's include patterns. These keep the copy in
// step with the runner configs it was taken from.
describe('.claude/dev-cycle.json testCollect matches the runners', () => {
  it('lists exactly the shell suites that test:scripts:sh runs', () => {
    const listed = rootScripts['test:scripts:sh'].match(/for f in (.*?); do/)[1].split(/\s+/).sort();
    const inManifest = globs.filter((g) => g.endsWith('.test.sh')).sort();
    assert.deepEqual(inManifest, listed);
  });

  it('lists exactly the files the api-contract test script runs', () => {
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'packages/api-contract/package.json'), 'utf8'));
    const listed = pkg.scripts.test
      .replace(/^tsx --test /, '')
      .split(/\s+/)
      .map((f) => `packages/api-contract/${f}`)
      .sort();
    const inManifest = globs.filter((g) => g.startsWith('packages/api-contract/')).sort();
    assert.deepEqual(inManifest, listed);
  });

  it('collects the node --test globs of test:scripts', () => {
    const listed = rootScripts['test:scripts'].replace(/^node --test /, '').split(/\s+/);
    for (const g of listed) assert.ok(globs.includes(g), `${g} is missing from testCollect`);
  });

  it('has a glob for every workspace package that has a test script, and none for a package that has not', () => {
    for (const parent of ['packages', 'apps']) {
      for (const name of readdirSync(path.join(repoRoot, parent))) {
        const pj = path.join(repoRoot, parent, name, 'package.json');
        if (!existsSync(pj)) continue;
        const scripts = JSON.parse(readFileSync(pj, 'utf8')).scripts ?? {};
        const hasTest = Boolean(scripts.test || scripts.e2e);
        const prefix = `${parent}/${name}/`;
        const covered = globs.some((g) => g.startsWith(prefix) && !g.startsWith(`${prefix}scripts/`));
        assert.equal(covered, hasTest, `${prefix}: test script ${hasTest ? 'present' : 'absent'} but testCollect ${covered ? 'has' : 'has no'} glob`);
      }
    }
  });

  it('collects every tracked file that matches a runner pattern', () => {
    const tracked = execFileSync('git', ['ls-files'], { cwd: repoRoot, encoding: 'utf8' }).split('\n').filter(Boolean);
    const testLike = tracked.filter((f) => /\.test\.(ts|tsx|mjs|sh)$/.test(f) || /^packages\/e2e\/tests\/.*\.(spec|setup)\.ts$/.test(f));
    assert.deepEqual(uncollected(globs, testLike), []);
  });
});
