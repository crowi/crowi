import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gitEnv } from './release-line-info.mjs';
import { pickPreviousDistTag, previousDistTag } from './aggregate-release-notes.mjs';
import { cleanup, commitAll, git, initRepo, tmpDir, write } from './release-test-fixture.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'aggregate-release-notes.mjs');

describe('pickPreviousDistTag (P-2, P-3)', () => {
  const pick = (currentTag, reachableTags) => pickPreviousDistTag({ currentTag, reachableTags });
  test('a stable release compares against the highest stable tag', () => {
    assert.equal(pick('v2.1.0', ['v2.0.0', 'v2.0.2', 'v2.1.0-rc.3', 'v2.0.1']), 'v2.0.2');
    assert.equal(pick('v2.0.1', ['v2.0.0', 'v2.0.0-rc.36']), 'v2.0.0');
  });

  test('a prerelease, or a stable release with no stable before it, compares against the highest tag', () => {
    assert.equal(pick('v2.1.0-rc.0', ['v2.0.0', 'v2.0.1']), 'v2.0.1', 'the first RC of a line starts from main\'s newest stable');
    assert.equal(pick('v2.1.0-rc.2', ['v2.0.1', 'v2.1.0-rc.1', 'v2.1.0-rc.0']), 'v2.1.0-rc.1');
    assert.equal(pick('v2.1.0-rc.10', ['v2.1.0-rc.9', 'v2.1.0-rc.2']), 'v2.1.0-rc.9');
    assert.equal(pick('v2.0.0', ['v2.0.0-rc.36', 'v2.0.0-rc.9']), 'v2.0.0-rc.36', 'no earlier stable tag: the highest candidate');
  });

  test('the current tag (a re-run) and non-semver tags are not candidates; none left is null', () => {
    assert.equal(pick('v2.0.1', ['v2.0.1', 'v2.0.0', 'vNext']), 'v2.0.0');
    assert.equal(pick('v2.0.1', ['v2.0.1']), null);
    assert.equal(pick('v2.0.1', []), null);
    assert.equal(pick('v2.0.1', ['v1', 'latest']), null);
  });
});

describe('with a git fixture', () => {
  const changelog = (name, ...sections) => `# ${name}\n\n${sections.map(([v, body]) => `## ${v}\n\n### Patch Changes\n\n- ${body}\n`).join('\n')}`;
  const pkg = (dir, name, sections) => {
    write(dir, `packages/${name}/package.json`, { name: `@crowi/${name}`, version: '1.0.0' });
    write(dir, `packages/${name}/CHANGELOG.md`, changelog(`@crowi/${name}`, ...sections));
  };
  const notes = (dir, tag) => {
    const r = spawnSync('node', [SCRIPT, '--root', dir, '--dist-version', tag], { cwd: dir, env: gitEnv(), encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const sectionsIn = (text) => [...text.matchAll(/^### `(@[^`]+)` (\S+)$/gm)].map((m) => `${m[1]} ${m[2]}`);

  /**
   * main: v2.0.0 then 2.0.1; dev-2.1 branches after 2.0.0, tags rc.0, takes main in, tags rc.1.
   * HEAD is left on dev-2.1.
   */
  const build = () => {
    const dir = tmpDir('notes-');
    initRepo(dir);
    pkg(dir, 'api', [['2.0.0', 'first stable']]);
    pkg(dir, 'plugin-x', [['0.1.0', 'plugin first']]);
    commitAll(dir, '2.0.0');
    git(dir, 'tag', 'v2.0.0');
    git(dir, 'checkout', '-q', '-b', 'dev-2.1');
    pkg(dir, 'api', [['2.1.0-rc.0', 'feature'], ['2.0.0', 'first stable']]);
    commitAll(dir, 'rc.0');
    git(dir, 'tag', 'v2.1.0-rc.0');
    git(dir, 'checkout', '-q', 'main');
    pkg(dir, 'api', [['2.0.1', 'main fix'], ['2.0.0', 'first stable']]);
    commitAll(dir, '2.0.1');
    git(dir, 'tag', 'v2.0.1');
    git(dir, 'checkout', '-q', 'dev-2.1');
    return dir;
  };

  test('previousDistTag ignores tags of other lines that are not merged and picks by P', () => {
    const dir = build();
    try {
      assert.equal(previousDistTag('v2.0.2', { ref: 'main', cwd: dir }), 'v2.0.1');
      git(dir, 'checkout', '-q', 'main');
      assert.equal(previousDistTag('v2.0.2', { cwd: dir }), 'v2.0.1', 'v2.1.0-rc.0 is not merged into main, so it is not a candidate');
      git(dir, 'checkout', '-q', 'dev-2.1');
      assert.equal(previousDistTag('v2.1.0-rc.1', { cwd: dir }), 'v2.1.0-rc.0', 'the line has not merged v2.0.1 yet');
      git(dir, 'merge', '-q', '--no-edit', '-X', 'theirs', 'main');
      assert.equal(previousDistTag('v2.1.0-rc.1', { cwd: dir }), 'v2.1.0-rc.0', 'the highest reachable tag');
      assert.equal(previousDistTag('v2.1.0', { cwd: dir }), 'v2.0.1', 'a stable release compares against the newest stable');
      assert.equal(previousDistTag('v2.0.0', { cwd: dir }), 'v2.0.1', 'a re-run of an older stable tag still excludes only itself');
      assert.equal(previousDistTag('v2.1.0-rc.0', { cwd: dir, ref: 'v2.1.0-rc.0' }), 'v2.0.0', 'the first RC of the line starts from main\'s stable it had merged');
    } finally {
      cleanup(dir);
    }
  });

  test('a git failure is an error, not an empty answer', () => {
    const dir = tmpDir('notes-nogit-');
    try {
      assert.throws(() => previousDistTag('v1.0.0', { ref: 'nope', cwd: dir }));
    } finally {
      cleanup(dir);
    }
  });

  test('a release candidate lists the sections the previous tag lacked, including main\'s merged in (N-1)', () => {
    const dir = build();
    try {
      git(dir, 'merge', '-q', '--no-edit', '-X', 'ours', 'main');
      // the merge kept the line's changelog; add main's section as the real tooling would (R-4)
      pkg(dir, 'api', [['2.1.0-rc.1', 'more'], ['2.1.0-rc.0', 'feature'], ['2.0.1', 'main fix'], ['2.0.0', 'first stable']]);
      commitAll(dir, 'rc.1 with main merged in');
      assert.deepEqual(sectionsIn(notes(dir, 'v2.1.0-rc.1')), ['@crowi/api 2.1.0-rc.1', '@crowi/api 2.0.1']);
    } finally {
      cleanup(dir);
    }
  });

  test('a stable release leaves out the prerelease sections (N-2)', () => {
    const dir = build();
    try {
      git(dir, 'checkout', '-q', 'main');
      git(dir, 'merge', '-q', '--no-edit', '-X', 'theirs', 'dev-2.1');
      pkg(dir, 'api', [['2.1.0', 'everything'], ['2.1.0-rc.0', 'feature'], ['2.0.1', 'main fix'], ['2.0.0', 'first stable']]);
      commitAll(dir, '2.1.0');
      assert.deepEqual(sectionsIn(notes(dir, 'v2.1.0')), ['@crowi/api 2.1.0']);
    } finally {
      cleanup(dir);
    }
  });

  test('apps/*/CHANGELOG.md is read too (N-1) and a null previous tag lists the first section of each file (N-3)', () => {
    const dir = tmpDir('notes-apps-');
    try {
      initRepo(dir);
      pkg(dir, 'api', [['1.0.0', 'one']]);
      write(dir, 'apps/runner/package.json', { name: '@crowi/runner', version: '1.0.0' });
      write(dir, 'apps/runner/CHANGELOG.md', changelog('@crowi/runner', ['1.0.0', 'runner one']));
      commitAll(dir, 'first');
      assert.deepEqual(sectionsIn(notes(dir, 'v1.0.0')).sort(), ['@crowi/api 1.0.0', '@crowi/runner 1.0.0']);
      git(dir, 'tag', 'v1.0.0');
      write(dir, 'apps/runner/CHANGELOG.md', changelog('@crowi/runner', ['1.0.1', 'runner two'], ['1.0.0', 'runner one']));
      commitAll(dir, 'second');
      assert.deepEqual(sectionsIn(notes(dir, 'v1.0.1')), ['@crowi/runner 1.0.1']);
    } finally {
      cleanup(dir);
    }
  });

  test('--previous-of prints the previous tag and writes no notes', () => {
    const dir = build();
    try {
      const r = spawnSync('node', [SCRIPT, '--root', dir, '--previous-of', 'v2.1.0-rc.0'], { cwd: dir, env: gitEnv(), encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, 'v2.0.0\n');
      const none = spawnSync('node', [SCRIPT, '--root', dir, '--previous-of', 'v2.0.0'], { cwd: dir, env: gitEnv(), encoding: 'utf8' });
      assert.equal(none.stdout, '\n');
    } finally {
      cleanup(dir);
    }
  });
});
