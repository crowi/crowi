import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { REPO_ROOT, compareVersions, lineBase, ofVersion, parseVersion, pendingChangesets, readPreState, readRcLineFromRef, trioNames, workspacePackages } from './release-line-info.mjs';
import { cleanup, commitAll, git, initRepo, tmpDir, write } from './release-test-fixture.mjs';

test('parseVersion reads core and prerelease identifiers', () => {
  assert.deepEqual(parseVersion('v2.1.0-rc.3'), { core: [2, 1, 0], pre: ['rc', 3] });
  assert.deepEqual(parseVersion('2.0.1'), { core: [2, 0, 1], pre: [] });
  assert.equal(parseVersion('nonsense'), null);
  assert.equal(parseVersion('v1'), null);
});

test('compareVersions follows semver', () => {
  const gt = (a, b) => {
    assert.equal(compareVersions(a, b), 1, `${a} > ${b}`);
    assert.equal(compareVersions(b, a), -1, `${b} < ${a}`);
  };
  gt('2.1.0-rc.10', '2.1.0-rc.9');
  gt('2.1.0', '2.1.0-rc.9');
  gt('2.1.0-rc.0', '2.0.4');
  gt('0.5.1', '0.5.1-rc.0');
  gt('2.0.0-rc.1', '2.0.0-alpha.9');
  gt('2.0.0-rc.1.1', '2.0.0-rc.1');
  gt('2.0.0-rc', '2.0.0-1');
  assert.equal(compareVersions('v2.0.0', '2.0.0'), 0);
  assert.throws(() => compareVersions('x', '2.0.0'));
});

test('lineBase and ofVersion call the repository release-line.sh', () => {
  assert.equal(lineBase('dev-2.1'), '2.1.0');
  assert.throws(() => lineBase('main'));
  assert.equal(ofVersion('v2.0.0-rc.36'), 'main');
  assert.equal(ofVersion('v2.1.0-rc.0'), 'dev-2.1');
});

test('changeset state readers', () => {
  const dir = tmpDir();
  try {
    write(dir, '.changeset/config.json', { fixed: [['@fx/api', '@fx/web']], ignore: [] });
    write(dir, '.changeset/pre.json', { mode: 'pre', tag: 'rc' });
    write(dir, '.changeset/README.md', '# readme');
    write(dir, '.changeset/AGENTS.md', '# agents');
    write(dir, '.changeset/big-fix.md', "---\n'@fx/api': minor\n\"@fx/web\": patch\n---\n\nbody\n");
    write(dir, 'packages/api/package.json', { name: '@fx/api', version: '1.0.0' });
    write(dir, 'apps/runner/package.json', { name: '@fx/runner', version: '0.1.0', private: true });
    assert.deepEqual(trioNames(dir), ['@fx/api', '@fx/web']);
    assert.deepEqual(readPreState(dir), { mode: 'pre', tag: 'rc' });
    assert.deepEqual(pendingChangesets(dir), [
      {
        file: 'big-fix.md',
        packages: [
          { name: '@fx/api', type: 'minor' },
          { name: '@fx/web', type: 'patch' },
        ],
      },
    ]);
    assert.deepEqual(
      workspacePackages(dir).map((p) => [p.name, p.version, p.dir, p.private]),
      [
        ['@fx/api', '1.0.0', 'packages/api', false],
        ['@fx/runner', '0.1.0', 'apps/runner', true],
      ],
    );
    cleanup(path.join(dir, '.changeset/pre.json'));
    assert.equal(readPreState(dir), null);
  } finally {
    cleanup(dir);
  }
});

test('readRcLineFromRef reads RC_LINE as the ref has it, not the working tree', () => {
  const dir = tmpDir();
  try {
    initRepo(dir);
    mkdirSync(path.join(dir, '.claude/scripts'), { recursive: true });
    const script = readFileSync(path.join(REPO_ROOT, '.claude/scripts/release-line.sh'), 'utf8');
    write(dir, '.claude/scripts/release-line.sh', script.replace(/^RC_LINE=".*"$/m, 'RC_LINE=""'));
    commitAll(dir, 'empty RC_LINE');
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    assert.equal(readRcLineFromRef('origin/main', { cwd: dir }), '');
    const edited = (value) => `${require_text()}`.replace(/^RC_LINE=".*"$/m, `RC_LINE="${value}"`);
    const require_text = () => git(dir, 'show', 'HEAD:.claude/scripts/release-line.sh');
    write(dir, '.claude/scripts/release-line.sh', edited('dev-2.1'));
    commitAll(dir, 'RC_LINE=dev-2.1');
    assert.equal(readRcLineFromRef('HEAD', { cwd: dir }), 'dev-2.1');
    assert.equal(readRcLineFromRef('origin/main', { cwd: dir }), '', 'a ref that was not moved still answers with its own value');
    write(dir, '.claude/scripts/release-line.sh', edited('main'));
    commitAll(dir, 'RC_LINE=main (invalid)');
    assert.throws(() => readRcLineFromRef('HEAD', { cwd: dir }));
    assert.throws(() => readRcLineFromRef('origin/nope', { cwd: dir }));
  } finally {
    cleanup(dir);
  }
});
