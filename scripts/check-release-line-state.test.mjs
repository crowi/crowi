import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { branchKind, checkReleaseLineState, readPushBranches } from './check-release-line-state.mjs';
import { gitEnv } from './release-line-info.mjs';
import { cleanup, commitAll, git, initRepo, tmpDir, write } from './release-test-fixture.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'check-release-line-state.mjs');
const REPO_ROOT = path.join(HERE, '..');

const trio = (version) => ['@fx/api', '@fx/web', '@fx/api-contract'].map((name) => ({ name, version }));
const state = (over) => ({
  branch: 'main',
  rcLine: '',
  kind: 'main',
  preState: { mode: 'pre', tag: 'rc' },
  trio: trio('2.0.0-rc.36'),
  pending: [],
  pushBranches: ['main'],
  ...over,
});
const line = (over) => state({ branch: 'dev-2.1', rcLine: 'dev-2.1', kind: 'line', base: '2.1.0', pushBranches: ['main', 'dev-2.1'], trio: trio('2.1.0-rc.3'), ...over });
const rules = (input) => checkReleaseLineState(input).map((v) => v.rule);

describe('K: branch kind', () => {
  test('branchKind table', () => {
    assert.equal(branchKind({ branch: 'main', rcLine: '', isLine: true }), 'main');
    assert.equal(branchKind({ branch: 'main', rcLine: 'dev-2.1', isLine: true }), 'main');
    assert.equal(branchKind({ branch: 'dev-2.1', rcLine: 'dev-2.1', isLine: true }), 'line');
    assert.equal(branchKind({ branch: 'dev-2.2', rcLine: 'dev-2.1', isLine: true }), '');
    assert.equal(branchKind({ branch: 'dev-2.1', rcLine: '', isLine: true }), '');
    assert.equal(branchKind({ branch: 'dev-9x', rcLine: 'dev-9x', isLine: false }), '');
  });
});

describe('G-M1 / G-M2: main', () => {
  test('empty RC_LINE: pre mode passes, missing pre.json or exit mode is G-M1', () => {
    assert.deepEqual(rules(state()), []);
    assert.deepEqual(rules(state({ preState: null })), ['G-M1']);
    assert.deepEqual(rules(state({ preState: { mode: 'exit', tag: 'rc' } })), ['G-M1']);
  });

  test('RC_LINE set: pre mode is G-M2, exit passes, stable passes, mixed versions are G-M2', () => {
    const base = { rcLine: 'dev-2.1', pushBranches: ['main', 'dev-2.1'] };
    assert.deepEqual(rules(state({ ...base, preState: { mode: 'pre', tag: 'rc' } })), ['G-M2']);
    assert.deepEqual(rules(state({ ...base, preState: { mode: 'exit', tag: 'rc' } })), []);
    assert.deepEqual(rules(state({ ...base, preState: null, trio: trio('2.0.1') })), []);
    assert.deepEqual(rules(state({ ...base, preState: null, trio: trio('2.0.1-rc.0') })), ['G-M2']);
    const mixed = [...trio('2.0.1').slice(0, 2), { name: '@fx/api-contract', version: '2.0.0' }];
    assert.deepEqual(rules(state({ ...base, preState: null, trio: mixed })), ['G-M2']);
  });
});

describe('G-L: the RC line', () => {
  test('G-L1: pre.json must exist, be in pre mode and tag rc', () => {
    assert.deepEqual(rules(line({ preState: null })), ['G-L1']);
    assert.deepEqual(rules(line({ preState: { mode: 'exit', tag: 'rc' } })), ['G-L1']);
    assert.deepEqual(rules(line({ preState: { mode: 'pre', tag: 'alpha' } })), ['G-L1']);
    assert.deepEqual(rules(line()), []);
  });

  test('G-L2: version shapes', () => {
    assert.deepEqual(rules(line({ trio: trio('2.0.0-rc.36') })), ['G-L2']);
    assert.deepEqual(rules(line({ trio: trio('2.2.0-rc.0') })), ['G-L2']);
    assert.deepEqual(rules(line({ trio: [...trio('2.1.0-rc.3').slice(0, 2), { name: '@fx/api-contract', version: '2.1.0-rc.2' }] })), ['G-L2']);
    assert.deepEqual(rules(line({ trio: trio('2.1.0-rc.3') })), []);
    assert.deepEqual(rules(line({ trio: trio('2.0.4') })), []);
    assert.deepEqual(rules(line({ trio: trio('2.1.0') })), ['G-L2']);
  });

  test('G-L3: a major bump of the trio, but not of a plugin', () => {
    const cs = (name, type) => [{ file: 'x.md', packages: [{ name, type }] }];
    assert.deepEqual(rules(line({ pending: cs('@fx/api', 'major') })), ['G-L3']);
    assert.deepEqual(rules(line({ pending: cs('@fx/plugin-b', 'major') })), []);
    assert.deepEqual(rules(line({ pending: cs('@fx/api', 'minor') })), []);
  });

  test('G-L2b: a stable trio is refused once an RC tag exists', () => {
    assert.deepEqual(rules(line({ trio: trio('2.0.1'), hasRcTags: true })), ['G-L2b']);
    assert.deepEqual(rules(line({ trio: trio('2.0.1'), hasRcTags: false })), []);
  });

  test('G-X: an empty kind checks nothing', () => {
    assert.deepEqual(rules(state({ kind: '', preState: null, pushBranches: [] })), []);
  });
});

describe('G-T: release.yml trigger', () => {
  test('the trigger is main plus RC_LINE', () => {
    assert.deepEqual(rules(line({ pushBranches: ['main'] })), ['G-T']);
    assert.deepEqual(rules(line({ pushBranches: ['main', 'dev-2.2'] })), ['G-T']);
    assert.deepEqual(rules(line({ pushBranches: ['main', 'dev-2.1'] })), []);
    assert.deepEqual(rules(state({ pushBranches: ['main'] })), []);
    assert.deepEqual(rules(state({ pushBranches: ['main', 'dev-2.1'] })), ['G-T']);
    assert.deepEqual(rules(state({ pushBranches: null })), ['G-T']);
  });

  test('readPushBranches reads inline and block lists', () => {
    const inline = 'name: x\non:\n  workflow_dispatch:\n  push:\n    branches: [main, dev-2.1]\njobs:\n  a:\n    steps: []\n';
    assert.deepEqual(readPushBranches(inline), ['main', 'dev-2.1']);
    const block = "on:\n  push:\n    branches:\n      - main\n      - 'dev-2.1' # the RC line\n  pull_request:\n    branches: [other]\njobs: {}\n";
    assert.deepEqual(readPushBranches(block), ['main', 'dev-2.1']);
    assert.equal(readPushBranches('on:\n  pull_request:\n    branches: [main]\n'), null);
    assert.deepEqual(readPushBranches(readFileSync(path.join(REPO_ROOT, '.github/workflows/release.yml'), 'utf8')).includes('main'), true);
  });
});

describe('CLI', () => {
  const makeRoot = ({ rcLine, pre, version, branches }) => {
    const dir = tmpDir('check-line-');
    initRepo(dir);
    mkdirSync(path.join(dir, '.claude/scripts'), { recursive: true });
    copyFileSync(path.join(REPO_ROOT, '.claude/scripts/release-line.sh'), path.join(dir, '.claude/scripts/release-line.sh'));
    const sh = readFileSync(path.join(dir, '.claude/scripts/release-line.sh'), 'utf8').replace(/^RC_LINE=".*"$/m, `RC_LINE="${rcLine}"`);
    write(dir, '.claude/scripts/release-line.sh', sh);
    write(dir, '.changeset/config.json', { fixed: [['@fx/api', '@fx/web', '@fx/api-contract']] });
    if (pre) write(dir, '.changeset/pre.json', pre);
    for (const n of ['api', 'web', 'api-contract']) write(dir, `packages/${n}/package.json`, { name: `@fx/${n}`, version });
    write(dir, '.github/workflows/release.yml', `on:\n  push:\n    branches: [${branches.join(', ')}]\njobs: {}\n`);
    commitAll(dir, 'state');
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    return dir;
  };
  const run = (dir, args) => spawnSync('node', [SCRIPT, ...args], { cwd: dir, env: gitEnv(), encoding: 'utf8' });

  test('exit 0 on a good main, with --github-output', () => {
    const dir = makeRoot({ rcLine: '', pre: { mode: 'pre', tag: 'rc' }, version: '2.0.0-rc.36', branches: ['main'] });
    try {
      const out = path.join(dir, 'gh-output');
      const r = run(dir, ['--branch', 'main', '--rc-line-from', 'origin/main', '--github-output', out]);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /release-line-state: main ok \(kind=main, RC_LINE=\)/);
      assert.equal(readFileSync(out, 'utf8'), 'kind=main\nrc_line=\n');
    } finally {
      cleanup(dir);
    }
  });

  test('exit 1 with rule ids on a violation; exit 0 for a non-release branch; exit 2 on bad usage', () => {
    const dir = makeRoot({ rcLine: 'dev-2.1', pre: null, version: '2.0.1', branches: ['main'] });
    try {
      const bad = run(dir, ['--branch', 'dev-2.1', '--rc-line-from', 'origin/main']);
      assert.equal(bad.status, 1);
      assert.match(bad.stderr, /^G-T /m);
      assert.match(bad.stderr, /^G-L1 /m);
      const out = path.join(dir, 'gh-output');
      const other = run(dir, ['--branch', 'dev-2.2', '--rc-line-from', 'origin/main', '--github-output', out]);
      assert.equal(other.status, 0, other.stderr);
      assert.match(other.stdout, /dev-2\.2 is not a release branch \(RC_LINE=dev-2\.1\)/);
      assert.equal(readFileSync(out, 'utf8'), 'kind=\nrc_line=dev-2.1\n');
      assert.equal(run(dir, ['--branch', 'main']).status, 2);
      assert.equal(run(dir, ['--branch', 'main', '--rc-line-from', 'origin/nope']).status, 2);
      assert.equal(run(dir, ['--branch', 'main', '--rc-line', '', '--rc-line-from', 'origin/main']).status, 2);
    } finally {
      cleanup(dir);
    }
  });

  test('G-L2b through git tags', () => {
    const dir = makeRoot({ rcLine: 'dev-2.1', pre: { mode: 'pre', tag: 'rc' }, version: '2.0.1', branches: ['main', 'dev-2.1'] });
    try {
      assert.equal(run(dir, ['--branch', 'dev-2.1', '--rc-line-from', 'origin/main']).status, 0);
      git(dir, 'tag', 'v2.1.0-rc.0');
      const r = run(dir, ['--branch', 'dev-2.1', '--rc-line-from', 'origin/main']);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /^G-L2b /m);
    } finally {
      cleanup(dir);
    }
  });
});

describe('setPushBranches', () => {
  test('rewrites the block and the inline forms and nothing else', async () => {
    const { setPushBranches } = await import('./check-release-line-state.mjs');
    const block = 'on:\n  workflow_dispatch:\n  push:\n    branches:\n      - main\n\nconcurrency: x\n';
    assert.equal(setPushBranches(block, ['main', 'dev-2.1']), 'on:\n  workflow_dispatch:\n  push:\n    branches:\n      - main\n      - dev-2.1\n\nconcurrency: x\n');
    assert.deepEqual(readPushBranches(setPushBranches(block, ['main', 'dev-2.2'])), ['main', 'dev-2.2']);
    const inline = 'on:\n  push:\n    branches: [main, dev-2.1]\njobs: {}\n';
    assert.equal(setPushBranches(inline, ['main', 'dev-2.2']), 'on:\n  push:\n    branches:\n      - main\n      - dev-2.2\njobs: {}\n');
    assert.throws(() => setPushBranches('on:\n  workflow_dispatch:\n', ['main']), /no on\.push\.branches/);
  });
});
