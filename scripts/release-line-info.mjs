// The shared layer of the release-line tooling: version parsing and ordering,
// the changesets state of a checkout, and the one way to read `RC_LINE`.
// check-release-line-state.mjs, release-manifest.mjs, release-line-merge.mjs and
// release-rehearsal.mjs all build on it so a rule (what a version is, which
// branch is the RC line) lives in one place.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const RELEASE_LINE_SH = path.join(REPO_ROOT, '.claude', 'scripts', 'release-line.sh');

// A git child process must not inherit the variables a git hook exports
// (GIT_DIR and friends): they would point it at the hooking repository instead
// of the checkout it is told to operate on. Same list as
// .claude/scripts/git-test-env.sh.
const GIT_ENV_NAMES = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_CONFIG',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_DIR',
  'GIT_GRAFT_FILE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_OBJECT_DIRECTORY',
  'GIT_PREFIX',
  'GIT_REPLACE_REF_BASE',
  'GIT_SHALLOW_FILE',
  'GIT_WORK_TREE',
];

/** `base` without the variables a git hook exports. */
export const stripGitEnv = (base = process.env) => {
  const env = { ...base };
  for (const name of GIT_ENV_NAMES) delete env[name];
  return env;
};

export const gitEnv = (extra = {}) => ({ ...stripGitEnv(), ...extra });

export const git = (cwd, args, { input, allowFail = false } = {}) => {
  try {
    return execFileSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    if (allowFail) return null;
    throw err;
  }
};

/**
 * `v2.1.0-rc.3` / `2.1.0-rc.3` -> `{ core: [2, 1, 0], pre: ['rc', 3] }`.
 * Build metadata is ignored. Returns null when the text is not a semver.
 */
export const parseVersion = (text) => {
  if (typeof text !== 'string') return null;
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/.exec(text.trim());
  if (!m) return null;
  const pre = m[4] === undefined ? [] : m[4].split('.').map((id) => (/^\d+$/.test(id) ? Number(id) : id));
  return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre };
};

const compareIdentifier = (a, b) => {
  const an = typeof a === 'number';
  const bn = typeof b === 'number';
  if (an && bn) return Math.sign(a - b);
  if (an) return -1; // a numeric identifier is lower than an alphanumeric one
  if (bn) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
};

/** semver order as -1 / 0 / 1; a prerelease is lower than the release of the same core. */
export const compareVersions = (a, b) => {
  const pa = typeof a === 'string' ? parseVersion(a) : a;
  const pb = typeof b === 'string' ? parseVersion(b) : b;
  if (!pa || !pb) throw new Error(`compareVersions: not a version: ${!pa ? a : b}`);
  for (let i = 0; i < 3; i++) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] < pb.core[i] ? -1 : 1;
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const n = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < n; i++) {
    if (pa.pre[i] === undefined) return -1;
    if (pb.pre[i] === undefined) return 1;
    const c = compareIdentifier(pa.pre[i], pb.pre[i]);
    if (c !== 0) return c;
  }
  return 0;
};

export const coreString = (parsed) => parsed.core.join('.');

export const hasPrerelease = (text) => {
  const v = parseVersion(text);
  return v !== null && v.pre.length > 0;
};

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

/** The `fixed` packages of `.changeset/config.json`, flattened. */
export const trioNames = (root) => {
  const config = readJson(path.join(root, '.changeset', 'config.json'));
  return (config.fixed ?? []).flat();
};

/** `.changeset/pre.json` as `{ mode, tag }`, or null when the file is absent. */
export const readPreState = (root) => {
  const file = path.join(root, '.changeset', 'pre.json');
  if (!existsSync(file)) return null;
  const pre = readJson(file);
  return { mode: pre.mode, tag: pre.tag };
};

/** Every workspace package under `packages/*` and `apps/*`: `{ name, version, dir, private }`. */
export const workspacePackages = (root) => {
  const out = [];
  for (const group of ['packages', 'apps']) {
    const groupDir = path.join(root, group);
    if (!existsSync(groupDir)) continue;
    for (const entry of readdirSync(groupDir).sort()) {
      const file = path.join(groupDir, entry, 'package.json');
      if (!existsSync(file)) continue;
      const pkg = readJson(file);
      if (!pkg.name) continue;
      out.push({ name: pkg.name, version: pkg.version, dir: path.join(group, entry), private: pkg.private === true });
    }
  }
  return out;
};

// The files `@changesets/read` does not treat as changesets.
const isChangesetFile = (file) => file.endsWith('.md') && !file.startsWith('.') && !/^README\.md$/i.test(file) && !['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'].includes(file);

/** The unconsumed changesets directly under `.changeset/`: `{ file, packages: [{ name, type }] }`. */
export const pendingChangesets = (root) => {
  const dir = path.join(root, '.changeset');
  if (!existsSync(dir)) return [];
  const out = [];
  for (const file of readdirSync(dir).sort()) {
    if (!isChangesetFile(file)) continue;
    const source = readFileSync(path.join(dir, file), 'utf8');
    const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(source);
    const packages = [];
    if (match) {
      for (const line of match[1].split(/\r?\n/)) {
        const entry = /^\s*(?:'([^']+)'|"([^"]+)"|([^:\s]+))\s*:\s*(\S+)\s*$/.exec(line);
        if (entry) packages.push({ name: entry[1] ?? entry[2] ?? entry[3], type: entry[4] });
      }
    }
    out.push({ file, packages });
  }
  return out;
};

const runLineSh = (scriptPath, args) =>
  execFileSync('bash', [scriptPath, ...args], { encoding: 'utf8', env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'] }).replace(/\r?\n$/, '');

/** The first version of a line (`dev-2.1` -> `2.1.0`). Throws when the line has no base. */
export const lineBase = (line) => runLineSh(RELEASE_LINE_SH, ['base', line]);

/** Whether `branch` is a known release line (`main` included). */
export const isLine = (branch) => {
  try {
    execFileSync('bash', [RELEASE_LINE_SH, 'is-line', branch], { env: gitEnv(), stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
};

export const knownLines = () => runLineSh(RELEASE_LINE_SH, ['lines']).split('\n').filter(Boolean);

/** The branch that publishes `versionOrTag`, from this repository's `release-line.sh`. */
export const ofVersion = (versionOrTag) => runLineSh(RELEASE_LINE_SH, ['of-version', versionOrTag]);

/**
 * `RC_LINE` as `ref` (typically `origin/main`) has it: the ref's own
 * `release-line.sh` is written to a temp file and asked `rc-line`, so a stale
 * copy of the script on a line never decides which line publishes RCs.
 * Throws when the ref has no script or the value breaks I-1.
 */
export const readRcLineFromRef = (ref, { cwd = REPO_ROOT } = {}) => {
  const script = git(cwd, ['show', `${ref}:.claude/scripts/release-line.sh`]);
  const dir = mkdtempSync(path.join(tmpdir(), 'release-line-'));
  try {
    const file = path.join(dir, 'release-line.sh');
    writeFileSync(file, script);
    return runLineSh(file, ['rc-line']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/** Parses `--flag value` pairs and bare `--flag` switches. */
export const parseArgs = (argv, { switches = [] } = {}) => {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument '${a}'`);
    const name = a.slice(2);
    if (switches.includes(name)) {
      out[name] = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`--${name} needs a value`);
    out[name] = value;
    i++;
  }
  return out;
};
