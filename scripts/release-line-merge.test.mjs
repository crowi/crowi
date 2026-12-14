import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gitEnv } from './release-line-info.mjs';
import { mergeChangelogs, resolveMerge, resolvePackageJson } from './release-line-merge.mjs';
import { addChangeset, changeset, cleanup, commitAll, git, initRepo, makeWorkspace, tmpDir, versionsOf, write } from './release-test-fixture.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'release-line-merge.mjs');
const STATE_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'check-release-line-state.mjs');
const run = (dir, ...args) => spawnSync('node', [SCRIPT, '--root', dir, ...args], { cwd: dir, env: gitEnv(), encoding: 'utf8' });

/** The E9 / E10 situation: an RC line at 2.1.0-rc.1 and main at 2.0.1 after the line consumed a changeset main also released. */
const makeE9 = () => {
  const dir = tmpDir('merge-');
  initRepo(dir);
  makeWorkspace(dir, { trio: '2.0.0', pluginA: '1.0.0', pluginB: '0.5.0', pre: null, rcLine: 'dev-2.1', branches: ['main', 'dev-2.1'] });
  addChangeset(dir, 'fix-w', { '@fx/plugin-a': 'patch' });
  commitAll(dir, 'a main fix that reaches the line before main releases it');
  git(dir, 'checkout', '-q', '-b', 'dev-2.1');
  changeset(dir, 'pre', 'enter', 'rc');
  addChangeset(dir, 'feat', { '@fx/api': 'minor', '@fx/plugin-b': 'patch' });
  changeset(dir, 'version');
  commitAll(dir, 'rc.0');
  addChangeset(dir, 'more', { '@fx/api': 'patch' });
  changeset(dir, 'version');
  commitAll(dir, 'rc.1');
  git(dir, 'checkout', '-q', 'main');
  addChangeset(dir, 'patch1', { '@fx/api': 'patch', '@fx/plugin-b': 'patch' });
  changeset(dir, 'version');
  commitAll(dir, 'v2.0.1');
  git(dir, 'checkout', '-q', 'dev-2.1');
  assert.throws(() => git(dir, 'merge', '--no-edit', 'main'));
  return dir;
};

const unmerged = (dir) => git(dir, 'diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean);

describe('the E9 and E10 merge of main into an RC line', () => {
  test('resolves the release state, carries plugin-b over, and the guard and a real changeset version agree', () => {
    const dir = makeE9();
    try {
      const r = run(dir);
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /resolved \.changeset\/pre\/fix-w\.md \(R-2\)/);
      assert.match(r.stdout, /resolved packages\/plugin-b\/package\.json \(R-3\)/);
      assert.match(r.stdout, /resolved packages\/api\/CHANGELOG\.md \(R-4\)/);
      assert.match(r.stdout, /release-line-merge: \d+ resolved, 0 unresolved/);
      assert.deepEqual(unmerged(dir), []);
      assert.deepEqual(versionsOf(dir), { api: '2.1.0-rc.1', web: '2.1.0-rc.1', 'api-contract': '2.1.0-rc.1', 'plugin-a': '1.0.1', 'plugin-b': '0.5.1' });
      assert.ok(existsSync(path.join(dir, '.changeset/pre/fix-w.md')));
      assert.ok(existsSync(path.join(dir, '.changeset/pre.json')));
      assert.match(readFileSync(path.join(dir, '.changeset/carry-fx-plugin-b.md'), 'utf8'), /'@fx\/plugin-b': patch[\s\S]*Carry the changes released in 0\.5\.1-rc\.0 over 0\.5\.1\./);
      const carried = git(dir, 'diff', '--cached', '--name-only').split('\n');
      assert.ok(carried.includes('.changeset/carry-fx-plugin-b.md'), 'the carry changeset is staged');
      assert.match(readFileSync(path.join(dir, 'packages/api/CHANGELOG.md'), 'utf8'), /## 2\.1\.0-rc\.1[\s\S]*## 2\.1\.0-rc\.0[\s\S]*## 2\.0\.1/);

      const guard = spawnSync('node', [STATE_SCRIPT, '--branch', 'dev-2.1', '--rc-line', 'dev-2.1', '--root', dir], { cwd: dir, env: gitEnv(), encoding: 'utf8' });
      assert.equal(guard.status, 0, guard.stderr);

      commitAll(dir, 'merge main');
      changeset(dir, 'version');
      assert.equal(versionsOf(dir)['plugin-b'], '0.5.2-rc.0', 'the carried changes ship as an rc version npm does not have yet');
      assert.equal(versionsOf(dir).api, '2.1.0-rc.1', 'no changeset for the trio, so it stays');
    } finally {
      cleanup(dir);
    }
  });

  test('a conflict-free path stays as it was and a second run has nothing to do', () => {
    const dir = makeE9();
    try {
      const before = git(dir, 'rev-parse', 'HEAD');
      assert.equal(run(dir).status, 0);
      assert.equal(git(dir, 'rev-parse', 'HEAD'), before, 'nothing is committed');
      const again = run(dir);
      assert.equal(again.status, 0);
      assert.match(again.stdout, /0 resolved, 0 unresolved/);
    } finally {
      cleanup(dir);
    }
  });
});

describe('R-1 to R-5 on small conflicts', () => {
  /** base on main, `ours` on dev-2.1, `theirs` on main (null deletes the file), then a merge that stops on conflicts. */
  const conflict = ({ base, ours, theirs }) => {
    const dir = tmpDir('merge-small-');
    initRepo(dir);
    write(dir, '.claude/scripts/release-line.sh', readFileSync(path.join(path.dirname(SCRIPT), '../.claude/scripts/release-line.sh'), 'utf8'));
    const apply = (files) => {
      for (const [file, content] of Object.entries(files)) {
        if (content === null) git(dir, 'rm', '-q', '-f', file);
        else write(dir, file, content);
      }
    };
    apply(base);
    commitAll(dir, 'base');
    git(dir, 'checkout', '-q', '-b', 'dev-2.1');
    apply(ours);
    commitAll(dir, 'ours');
    git(dir, 'checkout', '-q', 'main');
    apply(theirs);
    commitAll(dir, 'theirs');
    git(dir, 'checkout', '-q', 'dev-2.1');
    assert.throws(() => git(dir, 'merge', '--no-edit', 'main'));
    return dir;
  };

  test('R-1: pre.json stays as ours, also against a deletion on main; a deletion on ours is left', () => {
    const pre = (extra = '') => `{\n  "mode": "pre",\n  "tag": "rc"${extra}\n}\n`;
    const a = conflict({ base: { '.changeset/pre.json': pre() }, ours: { '.changeset/pre.json': pre(',\n  "initialVersions": {}') }, theirs: { '.changeset/pre.json': pre(',\n  "changesets": []') } });
    const b = conflict({ base: { '.changeset/pre.json': pre() }, ours: { '.changeset/pre.json': pre(',\n  "x": 1') }, theirs: { '.changeset/pre.json': null } });
    const c = conflict({ base: { '.changeset/pre.json': pre() }, ours: { '.changeset/pre.json': null }, theirs: { '.changeset/pre.json': pre(',\n  "x": 2') } });
    try {
      assert.deepEqual(resolveMerge(a).resolved, [{ file: '.changeset/pre.json', rule: 'R-1' }]);
      assert.match(readFileSync(path.join(a, '.changeset/pre.json'), 'utf8'), /initialVersions/);
      assert.deepEqual(unmerged(a), []);
      assert.deepEqual(resolveMerge(b).resolved, [{ file: '.changeset/pre.json', rule: 'R-1' }]);
      assert.match(readFileSync(path.join(b, '.changeset/pre.json'), 'utf8'), /"x": 1/);
      const left = resolveMerge(c);
      assert.deepEqual(left.resolved, []);
      assert.equal(left.unresolved[0].file, '.changeset/pre.json');
      assert.deepEqual(unmerged(c), ['.changeset/pre.json']);
    } finally {
      for (const d of [a, b, c]) cleanup(d);
    }
  });

  test('R-5: source conflicts are untouched and reported with exit 1; the resolved path is still resolved', () => {
    const dir = conflict({
      base: { 'src/a.ts': 'one\n', 'packages/p/package.json': '{\n  "name": "@fx/p",\n  "version": "1.0.0"\n}\n' },
      ours: { 'src/a.ts': 'ours\n', 'packages/p/package.json': '{\n  "name": "@fx/p",\n  "version": "1.1.0-rc.0"\n}\n' },
      theirs: { 'src/a.ts': 'theirs\n', 'packages/p/package.json': '{\n  "name": "@fx/p",\n  "version": "1.0.1"\n}\n' },
    });
    try {
      const before = readFileSync(path.join(dir, 'src/a.ts'), 'utf8');
      const r = run(dir);
      assert.equal(r.status, 1);
      assert.match(r.stdout, /unresolved src\/a\.ts \(R-5/);
      assert.match(r.stdout, /resolved packages\/p\/package\.json \(R-3\)/);
      assert.equal(readFileSync(path.join(dir, 'src/a.ts'), 'utf8'), before, 'the source file is not touched');
      assert.deepEqual(unmerged(dir), ['src/a.ts']);
      assert.equal(JSON.parse(readFileSync(path.join(dir, 'packages/p/package.json'), 'utf8')).version, '1.1.0-rc.0');
      assert.equal(existsSync(path.join(dir, '.changeset')), false, 'ours is higher, so nothing is carried over');
    } finally {
      cleanup(dir);
    }
  });

  test('R-3: a conflict besides the version leaves markers, is not added and is reported', () => {
    const pkg = (version, dep) => `{\n  "name": "@fx/p",\n  "version": "${version}",\n  "dependencies": {\n    "left-pad": "${dep}"\n  }\n}\n`;
    const dir = conflict({
      base: { 'packages/p/package.json': pkg('1.0.0', '1.0.0') },
      ours: { 'packages/p/package.json': pkg('1.1.0-rc.0', '1.1.0') },
      theirs: { 'packages/p/package.json': pkg('1.0.1', '1.2.0') },
    });
    try {
      const r = resolveMerge(dir);
      assert.deepEqual(r.resolved, []);
      assert.match(r.unresolved[0].reason, /conflict/);
      assert.match(readFileSync(path.join(dir, 'packages/p/package.json'), 'utf8'), /<<<<<<< ours/);
      assert.deepEqual(unmerged(dir), ['packages/p/package.json']);
    } finally {
      cleanup(dir);
    }
  });

  test('exit 2 outside a merge and on a branch that is not a release line', () => {
    const dir = tmpDir('merge-none-');
    try {
      initRepo(dir);
      write(dir, '.claude/scripts/release-line.sh', '# not used\n');
      commitAll(dir, 'init');
      assert.equal(run(dir).status, 2, 'no merge in progress');
    } finally {
      cleanup(dir);
    }
    const conflicted = conflict({ base: { 'a.txt': '1\n' }, ours: { 'a.txt': '2\n' }, theirs: { 'a.txt': '3\n' } });
    try {
      git(conflicted, 'merge', '--abort');
      git(conflicted, 'checkout', '-q', '-b', 'feature/x');
      assert.throws(() => git(conflicted, 'merge', '--no-edit', 'main'));
      assert.equal(run(conflicted).status, 2);
    } finally {
      cleanup(conflicted);
    }
  });
});

describe('mergeChangelogs (R-4)', () => {
  const head = '# @fx/p\n\n';
  const sec = (v, body = 'A change.') => `## ${v}\n\n### Patch Changes\n\n- ${body}\n`;
  const doc = (...secs) => `${head}${secs.join('\n')}`;

  test('both sides added sections: ours new, theirs new, then base', () => {
    const base = doc(sec('1.0.0'));
    const merged = mergeChangelogs(base, doc(sec('1.1.0-rc.0'), sec('1.0.0')), doc(sec('1.0.1'), sec('1.0.0')));
    assert.deepEqual(
      merged.split('\n').filter((l) => l.startsWith('## ')),
      ['## 1.1.0-rc.0', '## 1.0.1', '## 1.0.0'],
    );
    assert.ok(merged.startsWith(head));
    assert.ok(merged.endsWith('\n') && !merged.endsWith('\n\n'));
  });

  test('a file added on both sides (no base) is merged when the text before the first section agrees', () => {
    const merged = mergeChangelogs(null, doc(sec('2.1.0-rc.1'), sec('2.1.0-rc.0')), doc(sec('2.0.1')));
    assert.deepEqual(
      merged.split('\n').filter((l) => l.startsWith('## ')),
      ['## 2.1.0-rc.1', '## 2.1.0-rc.0', '## 2.0.1'],
    );
    assert.equal(mergeChangelogs(null, doc(sec('1.0.0')), `# @fx/other\n\n${sec('1.0.1')}`), null);
  });

  test('an edited old section, a repeated heading, or the same new heading on both sides is not resolved', () => {
    const base = doc(sec('1.0.0'));
    assert.equal(mergeChangelogs(base, doc(sec('1.0.0', 'edited')), doc(sec('1.0.1'), sec('1.0.0'))), null);
    assert.equal(mergeChangelogs(base, doc(sec('1.0.0'), sec('1.0.0')), doc(sec('1.0.0'))), null);
    assert.equal(mergeChangelogs(base, doc(sec('1.1.0'), sec('1.0.0')), doc(sec('1.1.0', 'other'), sec('1.0.0'))), null);
    assert.equal(mergeChangelogs(base, doc(), doc(sec('1.0.0'))), null, 'a side that dropped a base section');
  });

  test('a `## ` line inside a code fence is not a section', () => {
    const fenced = (v) => `## ${v}\n\n\`\`\`md\n## not a heading\n\`\`\`\n`;
    const merged = mergeChangelogs(null, doc(fenced('1.1.0-rc.0')), doc(sec('1.0.1')));
    assert.deepEqual(
      merged.split('\n').filter((l) => /^## \S/.test(l) && !l.includes('not a heading')),
      ['## 1.1.0-rc.0', '## 1.0.1'],
    );
    assert.ok(merged.includes('## not a heading'));
  });
});

describe('resolvePackageJson (R-3)', () => {
  const pkg = (version, extra = '') => `{\n  "name": "@fx/p",\n  "version": "${version}"${extra}\n}\n`;
  test('the higher version wins, a prerelease is below its release', () => {
    assert.equal(JSON.parse(resolvePackageJson({ base: pkg('0.5.0'), ours: pkg('0.5.1-rc.0'), theirs: pkg('0.5.1') }).text).version, '0.5.1');
    assert.equal(JSON.parse(resolvePackageJson({ base: pkg('2.0.0'), ours: pkg('2.1.0-rc.1'), theirs: pkg('2.0.1') }).text).version, '2.1.0-rc.1');
    assert.equal(JSON.parse(resolvePackageJson({ base: pkg('2.0.0'), ours: pkg('2.1.0-rc.10'), theirs: pkg('2.1.0-rc.9') }).text).version, '2.1.0-rc.10');
  });

  test('other changes are merged on both sides', () => {
    const r = resolvePackageJson({
      base: pkg('1.0.0', ',\n  "description": "x"'),
      ours: pkg('1.1.0-rc.0', ',\n  "description": "x"'),
      theirs: pkg('1.0.1', ',\n  "description": "y"'),
    });
    assert.equal(r.status, 'resolved');
    assert.equal(JSON.parse(r.text).description, 'y');
  });
});
