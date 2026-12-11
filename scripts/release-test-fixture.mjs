// Helpers shared by the release-line tests. Not a test itself (no `.test.`
// in the name), so `node --test scripts/*.test.mjs` does not run it.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gitEnv } from './release-line-info.mjs';

export const sh = (cwd, cmd, args, env = {}) =>
  execFileSync(cmd, args, { cwd, env: gitEnv(env), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

export const git = (cwd, ...args) => sh(cwd, 'git', args);

export const tmpDir = (prefix = 'release-fixture-') => mkdtempSync(path.join(tmpdir(), prefix));

export const cleanup = (dir) => rmSync(dir, { recursive: true, force: true });

export const write = (root, rel, content) => {
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
};

export const initRepo = (dir, branch = 'main') => {
  git(dir, 'init', '-q', '-b', branch);
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'config', 'commit.gpgsign', 'false');
};

export const commitAll = (dir, message = 'commit') => {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--allow-empty', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
};

// ---------------------------------------------------------------------------
// A small pnpm workspace that behaves like crowi for changesets: a fixed trio,
// a prerelease plugin and a stable plugin, with crowi's changesets config.
// `node_modules` points at the real repository's so the real @changesets/cli runs.

import { copyFileSync, symlinkSync } from 'node:fs';
import { REPO_ROOT } from './release-line-info.mjs';

export const TRIO = ['@fx/api', '@fx/web', '@fx/api-contract'];
export const CHANGESET_BIN = path.join(REPO_ROOT, 'node_modules', '@changesets', 'cli', 'bin.js');

export const releaseYml = (branches) => `name: Release\non:\n  workflow_dispatch:\n  push:\n    branches: [${branches.join(', ')}]\njobs: {}\n`;

const withRcLine = (rcLine) =>
  readFileSync(path.join(REPO_ROOT, '.claude/scripts/release-line.sh'), 'utf8').replace(/^RC_LINE=".*"$/m, `RC_LINE="${rcLine}"`);

/**
 * Creates the workspace in `dir` (already a git repo on `main`) and commits it.
 * opts: { trio, pluginA, pluginB, pre ({mode, tag} | null), rcLine, branches }
 */
export const makeWorkspace = (dir, { trio = '2.0.0-rc.36', pluginA = '1.0.0-rc.3', pluginB = '0.5.0', pre = { mode: 'pre', tag: 'rc' }, rcLine = '', branches = ['main'] } = {}) => {
  write(dir, 'package.json', { name: 'fx-root', private: true, devDependencies: { '@changesets/cli': '3.0.3' } });
  write(dir, 'pnpm-workspace.yaml', "packages:\n  - 'packages/*'\n  - 'apps/*'\n");
  write(dir, '.changeset/config.json', {
    changelog: '@changesets/cli/changelog',
    commit: false,
    fixed: [TRIO],
    linked: [],
    access: 'public',
    baseBranch: 'main',
    updateInternalDependencies: 'patch',
    privatePackages: { version: true, tag: false },
    ignore: [],
  });
  write(dir, '.changeset/README.md', '# changesets\n');
  if (pre) write(dir, '.changeset/pre.json', pre);
  for (const name of TRIO) write(dir, `packages/${name.split('/')[1]}/package.json`, { name, version: trio });
  write(dir, 'packages/plugin-a/package.json', { name: '@fx/plugin-a', version: pluginA });
  write(dir, 'packages/plugin-b/package.json', { name: '@fx/plugin-b', version: pluginB });
  write(dir, '.claude/scripts/release-line.sh', withRcLine(rcLine));
  write(dir, '.github/workflows/release.yml', releaseYml(branches));
  symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  write(dir, '.gitignore', 'node_modules\n');
  return commitAll(dir, 'workspace');
};

/** `changeset <args>` in `dir`, for real. */
export const changeset = (dir, ...args) => sh(dir, process.execPath, [CHANGESET_BIN, ...args]);

export const addChangeset = (dir, id, bumps, body = 'A change.') => {
  const front = Object.entries(bumps)
    .map(([name, type]) => `'${name}': ${type}`)
    .join('\n');
  write(dir, `.changeset/${id}.md`, `---\n${front}\n---\n\n${body}\n`);
};

export const versionsOf = (dir) =>
  Object.fromEntries(
    ['api', 'web', 'api-contract', 'plugin-a', 'plugin-b'].map((n) => {
      const pkg = JSON.parse(readFileSync(path.join(dir, `packages/${n}/package.json`), 'utf8'));
      return [n, pkg.version];
    }),
  );

export { copyFileSync };
