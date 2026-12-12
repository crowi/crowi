import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gitEnv } from './release-line-info.mjs';
import { childEnv, mergeMainInto } from './release-rehearsal.mjs';
import { TRIO, addChangeset, changeset, cleanup, commitAll, git, initRepo, makeWorkspace, tmpDir, versionsOf, write } from './release-test-fixture.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'release-rehearsal.mjs');
const published = (versions, tags) => ({ versions, 'dist-tags': tags ?? { latest: versions.at(-1) } });

/** Before 2.0.0: main is in pre mode at 2.0.0-rc.36 with a consumed changeset; dev-2.1 holds a pending feature. */
const migrationSource = ({ knownLines } = {}) => {
  const dir = tmpDir('rehearsal-src-');
  initRepo(dir);
  makeWorkspace(dir);
  write(dir, '.changeset/pre/old.md', `---\n'@fx/api': major\n---\n\nEarlier, consumed.\n`);
  if (knownLines) {
    const file = path.join(dir, '.claude/scripts/release-line.sh');
    write(dir, '.claude/scripts/release-line.sh', readFileSync(file, 'utf8').replace(/^KNOWN_LINES=".*"$/m, `KNOWN_LINES="${knownLines}"`));
  }
  commitAll(dir, 'main in pre mode');
  git(dir, 'checkout', '-q', '-b', 'dev-2.1');
  addChangeset(dir, 'feat', { '@fx/api': 'minor', '@fx/plugin-b': 'patch' });
  commitAll(dir, 'a 2.1 feature');
  git(dir, 'checkout', '-q', 'main');
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'main');
  git(dir, 'update-ref', 'refs/remotes/origin/dev-2.1', 'dev-2.1');
  return dir;
};

const migrationNpm = (dir) => {
  const file = path.join(dir, '..', `${path.basename(dir)}-npm.json`);
  write(path.dirname(file), path.basename(file), {
    ...Object.fromEntries(TRIO.map((n) => [n, published(['2.0.0-rc.36'], { rc: '2.0.0-rc.36' })])),
    '@fx/plugin-a': published(['1.0.0-rc.3'], { rc: '1.0.0-rc.3' }),
    '@fx/plugin-b': published(['0.5.0']),
  });
  return file;
};

// A CI runner may have no git identity at all while a developer's machine has one, and an
// operator's merge settings are not the copy's. The rehearsal runs with identity
// auto-detection off and merge.ff=only, so it cannot pass on the host's config alone.
const noIdentityDir = tmpDir('rehearsal-gitconfig-');
after(() => cleanup(noIdentityDir));
write(noIdentityDir, 'gitconfig', '[user]\n\tuseConfigOnly = true\n[merge]\n\tff = only\n');
const noIdentityEnv = (extra) => {
  const env = { ...gitEnv(), GIT_CONFIG_GLOBAL: path.join(noIdentityDir, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', ...extra };
  for (const name of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL']) delete env[name];
  return env;
};

const rehearse = (source, workdir, npm, ...args) =>
  spawnSync('node', [SCRIPT, '--line', 'dev-2.1', '--source', source, '--workdir', workdir, ...args], {
    cwd: source,
    env: noIdentityEnv({ RELEASE_REHEARSAL_NPM_FIXTURE: npm, NPM_TOKEN: 'secret-npm', GITHUB_TOKEN: 'secret-gh' }),
    encoding: 'utf8',
  });

const state = (dir) => ({ refs: git(dir, 'for-each-ref'), status: git(dir, 'status', '--porcelain') });
const scene = (workdir, name) => JSON.parse(readFileSync(path.join(workdir, `${name}.json`), 'utf8'));

describe('the migration stage (before 2.0.0)', () => {
  test('plays stable, patch, rc and minor with the versions of E1, E2, E3 and E7', () => {
    const source = migrationSource();
    const work = tmpDir('rehearsal-work-');
    const dir = path.join(work, 'copy');
    try {
      const before = state(source);
      const r = rehearse(source, dir, migrationNpm(source));
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /migration stage/);
      const rows = Object.fromEntries(['stable', 'patch', 'rc', 'minor'].map((n) => [n, scene(dir, n)]));
      assert.deepEqual(
        Object.values(rows).map((x) => [x.scene, x.version, x.distGitTag, x.githubRelease, x.docker]),
        [
          ['stable', '2.0.0', 'v2.0.0', '--latest', '2.0.0, latest'],
          ['patch', '2.0.1', 'v2.0.1', '--latest', '2.0.1, latest'],
          ['rc', '2.1.0-rc.0', 'v2.1.0-rc.0', '--prerelease --latest=false', '2.1.0-rc.0, rc'],
          ['minor', '2.1.0', 'v2.1.0', '--latest', '2.1.0, latest'],
        ],
      );
      assert.deepEqual(rows.stable.distTags, ['latest']);
      assert.deepEqual(rows.rc.distTags, ['rc']);
      assert.ok(rows.stable.before.path === 'V' && rows.stable.after.path === 'P', 'each scene is a Version PR then a publish run');
      assert.equal(rows.stable.after.packages.find((p) => p.name === '@fx/plugin-a').version, '1.0.0', 'a prerelease package becomes stable (E1)');
      assert.equal(versionsOf(dir)['plugin-b'], '0.5.1', 'plugin-b: the line\'s 0.5.1-rc.0 leaves pre mode as 0.5.1');
      assert.match(git(dir, 'show', 'main:packages/api/CHANGELOG.md'), /## 2\.1\.0\n[\s\S]*## 2\.1\.0-rc\.0/);

      assert.equal(git(dir, 'remote'), '', 'the copy has no remote');
      assert.deepEqual(state(source), before, 'the source repository is untouched');
      assert.ok(git(dir, 'tag').split('\n').includes('v2.1.0'), 'tags exist in the copy only');
      assert.equal(git(source, 'tag'), '');
      assert.equal(git(dir, 'show', 'main:.claude/scripts/release-line.sh').match(/^RC_LINE="(.*)"$/m)[1], 'dev-2.2', 'the minor scene moves RC_LINE to the next line');
    } finally {
      cleanup(source);
      cleanup(work);
    }
  });

  test('exit 2 when the next line is not in KNOWN_LINES', () => {
    const source = migrationSource({ knownLines: 'main dev-2.1' });
    const work = tmpDir('rehearsal-work-');
    try {
      const r = rehearse(source, path.join(work, 'copy'), migrationNpm(source));
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.match(r.stderr, /no line after dev-2\.1/);
    } finally {
      cleanup(source);
      cleanup(work);
    }
  });

  test('exit 2 in a directory that has a remote or is not empty', () => {
    const source = migrationSource();
    const work = tmpDir('rehearsal-work-');
    try {
      const withRemote = path.join(work, 'remote');
      initRepo(withRemote.replace(/.*/, (p) => (git(work, 'init', '-q', p), p)));
      git(withRemote, 'remote', 'add', 'origin', 'https://example.invalid/x.git');
      const r = rehearse(source, withRemote, migrationNpm(source));
      assert.equal(r.status, 2);
      assert.match(r.stderr, /has a remote/);
      const busy = path.join(work, 'busy');
      write(busy, 'file.txt', 'x');
      assert.equal(rehearse(source, busy, migrationNpm(source)).status, 2);
    } finally {
      cleanup(source);
      cleanup(work);
    }
  });

  test('exit 2 when main is in neither starting state', () => {
    const source = migrationSource();
    const work = tmpDir('rehearsal-work-');
    try {
      git(source, 'rm', '-q', '.changeset/pre.json');
      commitAll(source, 'no pre.json while RC_LINE is empty');
      git(source, 'update-ref', 'refs/remotes/origin/main', 'main');
      const r = rehearse(source, path.join(work, 'copy'), migrationNpm(source));
      assert.equal(r.status, 2);
      assert.match(r.stderr, /neither state/);
    } finally {
      cleanup(source);
      cleanup(work);
    }
  });
});

describe('the steady stage (after 2.0.0)', () => {
  /** main stable 2.0.1 with RC_LINE=dev-2.1; the line is at 2.1.0-rc.1 with tags like a real release left. */
  const steadySource = ({ lineOnlyChangeset = false } = {}) => {
    const dir = tmpDir('rehearsal-steady-');
    initRepo(dir);
    makeWorkspace(dir, { trio: '2.0.1', pluginA: '1.0.0', pluginB: '0.5.0', pre: null, rcLine: 'dev-2.1', branches: ['main', 'dev-2.1'] });
    git(dir, 'tag', 'v2.0.1');
    git(dir, 'checkout', '-q', '-b', 'dev-2.1');
    changeset(dir, 'pre', 'enter', 'rc');
    addChangeset(dir, 'feat', { '@fx/api': 'minor' });
    changeset(dir, 'version');
    addChangeset(dir, 'more', { '@fx/api': 'patch' });
    changeset(dir, 'version');
    commitAll(dir, 'rc.1');
    git(dir, 'tag', 'v2.1.0-rc.1');
    git(dir, 'tag', '@fx/api@2.1.0-rc.1');
    if (lineOnlyChangeset) {
      addChangeset(dir, 'plugin-only', { '@fx/plugin-b': 'patch' });
      commitAll(dir, 'a plugin-only changeset waits');
    }
    git(dir, 'checkout', '-q', 'main');
    git(dir, 'update-ref', 'refs/remotes/origin/main', 'main');
    git(dir, 'update-ref', 'refs/remotes/origin/dev-2.1', 'dev-2.1');
    return dir;
  };
  const steadyNpm = (dir) => {
    const file = path.join(dir, '..', `${path.basename(dir)}-npm.json`);
    write(path.dirname(file), path.basename(file), {
      ...Object.fromEntries(TRIO.map((n) => [n, published(['2.0.1', '2.1.0-rc.0', '2.1.0-rc.1'], { latest: '2.0.1', rc: '2.1.0-rc.1' })])),
      '@fx/plugin-a': published(['1.0.0']),
      '@fx/plugin-b': published(['0.5.0']),
    });
    return file;
  };

  test('plays patch, rc and minor: 2.0.2, 2.1.0-rc.2 and 2.1.0, with M-V4 checked against the copy\'s origin refs', () => {
    const source = steadySource();
    const work = tmpDir('rehearsal-work-');
    const dir = path.join(work, 'copy');
    try {
      const r = rehearse(source, dir, steadyNpm(source));
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /steady stage/);
      assert.deepEqual(['patch', 'rc', 'minor'].map((n) => scene(dir, n).version), ['2.0.2', '2.1.0-rc.2', '2.1.0']);
      assert.deepEqual(scene(dir, 'rc').distTags, ['rc']);
      const exit = scene(dir, 'minor').before;
      assert.deepEqual(exit.ancestor, { line: 'dev-2.1', exists: true, isAncestor: true });
      assert.deepEqual(exit.violations, []);
    } finally {
      cleanup(source);
      cleanup(work);
    }
  });

  test('a plugin-only changeset waiting on the line does not change the expected trio version', () => {
    const source = steadySource({ lineOnlyChangeset: true });
    const work = tmpDir('rehearsal-work-');
    const dir = path.join(work, 'copy');
    try {
      const r = rehearse(source, dir, steadyNpm(source));
      assert.equal(r.status, 0, r.stdout + r.stderr);
      const rc = scene(dir, 'rc');
      assert.equal(rc.version, '2.1.0-rc.2');
      assert.match(rc.after.packages.find((p) => p.name === '@fx/plugin-b').version, /-rc\.\d+$/);
      assert.equal(rc.after.packages.some((p) => p.name === '@fx/plugin-b' && p.expectedTag === 'rc'), true);
    } finally {
      cleanup(source);
      cleanup(work);
    }
  });

  test('--line must be the RC line main names', () => {
    const source = steadySource();
    const work = tmpDir('rehearsal-work-');
    try {
      const r = spawnSync('node', [SCRIPT, '--line', 'dev-2.2', '--source', source, '--workdir', path.join(work, 'copy')], { cwd: source, env: gitEnv(), encoding: 'utf8' });
      assert.equal(r.status, 2);
    } finally {
      cleanup(source);
      cleanup(work);
    }
  });
});

describe('merging main into the line', () => {
  test('a merge that fails for another reason than conflicts shows git\'s own error', () => {
    const dir = tmpDir('rehearsal-merge-');
    try {
      initRepo(dir);
      commitAll(dir, 'base');
      git(dir, 'checkout', '-q', '-b', 'dev-2.1');
      git(dir, 'checkout', '-q', 'main');
      write(dir, 'added-on-main.txt', 'main\n');
      commitAll(dir, 'main adds a file');
      git(dir, 'checkout', '-q', 'dev-2.1');
      write(dir, 'added-on-main.txt', 'untracked on the line\n');
      assert.throws(
        () => mergeMainInto({ dir, line: 'dev-2.1' }, 'dev-2.1'),
        (err) => /would be overwritten by merge/.test(err.message) && !/left conflicts/.test(err.message),
      );
      assert.equal(existsSync(path.join(dir, '.git', 'MERGE_HEAD')), false, 'git stopped before a merge began');
    } finally {
      cleanup(dir);
    }
  });
});

describe('what a rehearsal can never do', () => {
  test('child processes get no token and npm is in dry-run', () => {
    const env = childEnv({ PATH: '/usr/bin', NPM_TOKEN: 'a', NODE_AUTH_TOKEN: 'b', GITHUB_TOKEN: 'c', GH_TOKEN: 'd', npm_config__authToken: 'e', GIT_DIR: '/x', HOME: '/h' });
    for (const name of ['NPM_TOKEN', 'NODE_AUTH_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN', 'npm_config__authToken', 'GIT_DIR']) assert.equal(name in env, false, name);
    assert.equal(env.npm_config_dry_run, 'true');
    assert.equal(env.HOME, '/h');
  });

  test('the script never calls publish, push, gh or docker', () => {
    const text = readFileSync(SCRIPT, 'utf8').split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
    assert.doesNotMatch(text, /\b(run|node|changesetCli|spawnSync|execFileSync)\([^)]*['"](publish|push|gh|docker)['"]/);
    assert.equal(existsSync(SCRIPT), true);
  });
});
