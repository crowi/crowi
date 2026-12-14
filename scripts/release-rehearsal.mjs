#!/usr/bin/env node
// A dress rehearsal of the next releases that publishes nothing. It copies the
// repository into a throwaway directory (no remote, so nothing can be pushed),
// plays the next stable / patch / RC / minor releases in it with the same guard
// and manifest the release workflow runs, and prints what each would put out.
// Run it before leaving pre mode for 2.0.0 and before every next-minor stable
// release (S0 and S in the runbook).
//
//   node scripts/release-rehearsal.mjs --line <line> [--workdir <dir>] [--from-local] [--source <dir>]
//
// Stage, from the copy of `main`:
//   migration  RC_LINE is empty and pre.json is in `pre` mode (before 2.0.0)
//                -> stable, patch, rc, minor
//   steady     RC_LINE is set and there is no pre.json (after 2.0.0)
//                -> patch, rc, minor
//
// Safety: it never runs `changeset publish`, `git push`, `gh` or `docker`; it
// refuses a working directory that has a remote; its child processes get no npm
// or GitHub token; npm is only read (`pnpm info`, `changeset publish-plan`).
// Exit 0: every scene passed, 1: a violation or an unexpected version, 2: bad
// usage or a state the rehearsal cannot start from.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setPushBranches } from './check-release-line-state.mjs';
import { REPO_ROOT, coreString, lineBase, parseArgs, parseVersion, readPreState, stripGitEnv, trioNames, workspacePackages } from './release-line-info.mjs';
import { npmFixtureReader, releaseTagFor } from './release-manifest.mjs';

const SCRIPTS = path.dirname(fileURLToPath(import.meta.url));
const TOKEN_NAMES = ['NPM_TOKEN', 'NODE_AUTH_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN'];

/** Raised for a situation the rehearsal cannot or must not start from: exit 2. */
export class RehearsalSetupError extends Error {}

/** The environment of every child process: no token that could publish or push, and npm only in dry-run. */
export const childEnv = (base = process.env) => {
  const env = stripGitEnv(base);
  for (const name of TOKEN_NAMES) delete env[name];
  for (const name of Object.keys(env)) if (/^npm_config_.*(authtoken|_auth|password)$/i.test(name)) delete env[name];
  env.npm_config_dry_run = 'true';
  return env;
};

const ENV = childEnv();

const run = (cwd, cmd, args, { allowFail = false } = {}) => {
  const r = spawnSync(cmd, args, { cwd, env: ENV, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0 && !allowFail) throw new Error(`${cmd} ${args.join(' ')} failed (${r.status}): ${`${r.stdout}${r.stderr}`.trim().slice(0, 600)}`);
  return r;
};
const git = (dir, ...args) => run(dir, 'git', args).stdout.trim();
const node = (dir, script, args, opts) => run(dir, process.execPath, [path.join(SCRIPTS, script), ...args], opts);
const changesetCli = (dir, args) => run(dir, process.execPath, [path.join(dir, 'node_modules', '@changesets', 'cli', 'bin.js'), ...args]);

const readFile = (dir, rel) => readFileSync(path.join(dir, rel), 'utf8');
const writeFile = (dir, rel, text) => {
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), text);
};
const commit = (dir, message) => {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--allow-empty', '-m', message);
};

// ---------------------------------------------------------------------------
// the copy

const assertNoRemote = (dir) => {
  if (git(dir, 'remote') !== '') throw new RehearsalSetupError(`${dir} has a remote; the rehearsal only runs where nothing can be pushed`);
};

const prepare = ({ workdir, source, line, fromLocal }) => {
  if (existsSync(workdir) && readdirSync(workdir).length > 0) {
    if (existsSync(path.join(workdir, '.git'))) assertNoRemote(workdir);
    throw new RehearsalSetupError(`${workdir} is not empty; give the rehearsal a new directory`);
  }
  mkdirSync(workdir, { recursive: true });
  git(workdir, 'init', '-q', '-b', 'rehearsal-base');
  // Every commit, merge and tag in the copy is made under this identity, unsigned and with
  // git's default merge: a CI runner has no identity of its own, and the copy must not use
  // the operator's signing key or a merge.ff=only that would refuse the line's merge.
  const local = [['user.email', 'rehearsal@example.invalid'], ['user.name', 'release rehearsal'], ['commit.gpgsign', 'false'], ['tag.gpgsign', 'false'], ['merge.ff', 'true']];
  for (const [key, value] of local) git(workdir, 'config', key, value);
  const refs = fromLocal
    ? ['+refs/heads/main:refs/heads/main', `+refs/heads/${line}:refs/heads/${line}`]
    : ['+refs/remotes/origin/main:refs/heads/main', `+refs/remotes/origin/${line}:refs/heads/${line}`];
  // Fetching from a path keeps no remote behind, so there is nothing to push to.
  const fetched = run(workdir, 'git', ['fetch', '-q', '--no-tags', source, ...refs], { allowFail: true });
  if (fetched.status !== 0) throw new RehearsalSetupError(`cannot fetch main and ${line} from ${source}: ${fetched.stderr.trim()}`);
  run(workdir, 'git', ['fetch', '-q', source, '+refs/tags/*:refs/tags/*'], { allowFail: true });
  git(workdir, 'checkout', '-q', 'main');
  const modules = path.join(source, 'node_modules');
  if (existsSync(modules)) symlinkSync(modules, path.join(workdir, 'node_modules'));
  assertNoRemote(workdir);
};

// ---------------------------------------------------------------------------
// reading the state

const knownLinesOf = (dir) => run(dir, 'bash', [path.join(dir, '.claude/scripts/release-line.sh'), 'lines']).stdout.split('\n').filter(Boolean);

/** RC_LINE as the copy's own release-line.sh has it (`rc-line`); the repository's script is laid in when the copy predates it. */
const rcLineOf = (dir) => {
  const script = path.join(dir, '.claude/scripts/release-line.sh');
  const asked = existsSync(script) ? run(dir, 'bash', [script, 'rc-line'], { allowFail: true }) : { status: 1 };
  if (asked.status === 0) return asked.stdout.trim();
  writeFile(dir, '.claude/scripts/release-line.sh', readFileSync(path.join(REPO_ROOT, '.claude/scripts/release-line.sh'), 'utf8'));
  commit(dir, 'chore: lay in the release-line tooling this checkout carries');
  return run(dir, 'bash', [script, 'rc-line']).stdout.trim();
};

const setRcLine = (dir, value) => {
  const file = '.claude/scripts/release-line.sh';
  const text = readFile(dir, file);
  if (!/^RC_LINE=".*"$/m.test(text)) throw new RehearsalSetupError('release-line.sh has no RC_LINE variable to set');
  writeFile(dir, file, text.replace(/^RC_LINE=".*"$/m, `RC_LINE="${value}"`));
};

const setTrigger = (dir, branches) => {
  const file = '.github/workflows/release.yml';
  writeFile(dir, file, setPushBranches(readFile(dir, file), branches));
};

const stageOf = (dir, line) => {
  const rcLine = rcLineOf(dir);
  const pre = readPreState(dir);
  if (rcLine === '' && pre?.mode === 'pre') return { stage: 'migration', rcLine };
  if (rcLine !== '' && !pre) {
    if (rcLine !== line) throw new RehearsalSetupError(`--line ${line} is not the RC line: main says RC_LINE=${rcLine}`);
    return { stage: 'steady', rcLine };
  }
  throw new RehearsalSetupError(`main is in neither state the rehearsal starts from (RC_LINE='${rcLine}', pre.json ${pre ? `mode ${pre.mode}` : 'absent'}); it needs pre mode with RC_LINE empty (before 2.0.0) or stable with RC_LINE set (after it)`);
};

const apiNameOf = (dir) => {
  const trio = trioNames(dir);
  return trio.find((n) => /\/api$/.test(n)) ?? trio[0];
};
const trioVersion = (dir) => workspacePackages(dir).find((p) => p.name === apiNameOf(dir))?.version;

// ---------------------------------------------------------------------------
// what every scene runs

class SceneFailure extends Error {}

const fixturePublishPlan = (dir, npmFile) => {
  const reader = npmFixtureReader(npmFile);
  const preState = readPreState(dir);
  const entries = workspacePackages(dir)
    .filter((p) => !p.private)
    .filter((p) => !reader(p.name)?.versions.includes(p.version))
    .map((p) => ({ kind: 'publish', name: p.name, version: p.version, access: 'public', tag: releaseTagFor({ preState, npmInfo: reader(p.name) }) }));
  const file = path.join(dir, '..', `${path.basename(dir)}-publish-plan.json`);
  writeFileSync(file, JSON.stringify({ version: 1, plan: [entries] }));
  return file;
};

const refresh = (dir, line) => {
  git(dir, 'update-ref', 'refs/remotes/origin/main', 'main');
  git(dir, 'update-ref', `refs/remotes/origin/${line}`, line);
};

const guard = (ctx, branch) => {
  refresh(ctx.dir, ctx.line);
  const out = path.join(ctx.dir, '..', `${path.basename(ctx.dir)}-gate-output`);
  writeFileSync(out, '');
  const r = node(ctx.dir, 'check-release-line-state.mjs', ['--branch', branch, '--rc-line-from', 'origin/main', '--root', ctx.dir, '--github-output', out], { allowFail: true });
  if (r.status !== 0) throw new SceneFailure(`the guard failed for ${branch}:\n${r.stderr.trim()}`);
  const values = Object.fromEntries(readFileSync(out, 'utf8').split('\n').filter(Boolean).map((l) => l.split('=')));
  return { kind: values.kind, rcLine: values.rc_line };
};

const manifest = (ctx, branch, gate, expectedPath) => {
  const args = ['--kind', gate.kind, '--branch', branch, '--rc-line', gate.rcLine, '--rc-line-from', 'origin/main', '--root', ctx.dir, '--assume-published', ctx.assumed.join(',')];
  if (ctx.npmFixture) args.push('--npm-json', ctx.npmFixture);
  if (ctx.npmFixture && expectedPath === 'P') args.push('--publish-plan-json', fixturePublishPlan(ctx.dir, ctx.npmFixture));
  const r = node(ctx.dir, 'release-manifest.mjs', args, { allowFail: true });
  let parsed = null;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    // reported below
  }
  if (r.status !== 0 || !parsed) throw new SceneFailure(`the manifest (route ${expectedPath}) failed with exit ${r.status}:\n${r.stderr.trim()}`);
  if (parsed.path !== expectedPath) throw new SceneFailure(`the scene expected route ${expectedPath} but the manifest took route ${parsed.path}`);
  return parsed;
};

/** Plays the Version PR merge and the publish run of the current commit; returns the manifests before and after. */
const release = (ctx, branch, expectedVersion) => {
  const before = manifest(ctx, branch, guard(ctx, branch), 'V');
  changesetCli(ctx.dir, ['version']);
  commit(ctx.dir, `chore: version packages (rehearsal ${ctx.scene})`);
  const after = manifest(ctx, branch, guard(ctx, branch), 'P');
  if (after.apiVersion !== expectedVersion) throw new SceneFailure(`the fixed trio would be released as ${after.apiVersion}, expected ${expectedVersion}`);
  if (after.empty) throw new SceneFailure('the publish run would publish nothing');
  // From here on the versions count as published, and their tags exist in the copy only.
  git(ctx.dir, 'tag', after.dist.gitTag);
  for (const p of after.packages) {
    ctx.assumed.push(`${p.name}@${p.version}`);
    run(ctx.dir, 'git', ['tag', p.gitTag], { allowFail: true });
  }
  return { before, after };
};

export const mergeMainInto = (ctx, line) => {
  git(ctx.dir, 'checkout', '-q', line);
  refresh(ctx.dir, ctx.line);
  const merged = run(ctx.dir, 'git', ['merge', '--no-edit', '-q', 'main'], { allowFail: true });
  if (merged.status === 0) return;
  // Without MERGE_HEAD git refused or failed before merging anything: that is not a conflict.
  if (run(ctx.dir, 'git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { allowFail: true }).status !== 0) {
    throw new SceneFailure(`git could not merge main into ${line} (exit ${merged.status}):\n${`${merged.stderr}${merged.stdout}`.trim()}`);
  }
  const resolved = node(ctx.dir, 'release-line-merge.mjs', ['--root', ctx.dir], { allowFail: true });
  if (resolved.status === 1) throw new SceneFailure(`merging main into ${line} left conflicts that need a person:\n${resolved.stdout.trim()}`);
  if (resolved.status !== 0) throw new SceneFailure(`release-line-merge.mjs failed with exit ${resolved.status} while merging main into ${line}:\n${`${resolved.stderr}${resolved.stdout}`.trim()}`);
  git(ctx.dir, 'commit', '--no-edit', '-q');
};

const changesetFile = (dir, name, pkg, type) => writeFile(dir, `.changeset/${name}.md`, `---\n'${pkg}': ${type}\n---\n\nRehearsal change.\n`);

// ---------------------------------------------------------------------------
// the scenes

const bumpPatch = (version) => {
  const v = parseVersion(version);
  return `${v.core[0]}.${v.core[1]}.${v.core[2] + 1}`;
};

export const SCENARIOS = {
  /** 2.0.0: main leaves pre mode and RC_LINE moves to the line in the same commit (S0-2). */
  stable: (ctx) => {
    const expected = coreString(parseVersion(trioVersion(ctx.dir)));
    git(ctx.dir, 'checkout', '-q', 'main');
    changesetCli(ctx.dir, ['pre', 'exit']);
    setRcLine(ctx.dir, ctx.line);
    setTrigger(ctx.dir, ['main', ctx.line]);
    commit(ctx.dir, `chore: leave pre mode, RC_LINE=${ctx.line}`);
    return { branch: 'main', expected, ...release(ctx, 'main', expected) };
  },

  /** A patch on main. */
  patch: (ctx) => {
    git(ctx.dir, 'checkout', '-q', 'main');
    const expected = bumpPatch(trioVersion(ctx.dir));
    changesetFile(ctx.dir, 'rehearsal-patch', apiNameOf(ctx.dir), 'patch');
    commit(ctx.dir, 'chore: rehearsal patch changeset');
    return { branch: 'main', expected, ...release(ctx, 'main', expected) };
  },

  /** The RC line takes main in, is activated when needed and releases the next RC. */
  rc: (ctx) => {
    mergeMainInto(ctx, ctx.line);
    const base = lineBase(ctx.line);
    if (!readPreState(ctx.dir)) {
      changesetCli(ctx.dir, ['pre', 'enter', 'rc']);
      commit(ctx.dir, 'chore: activate the RC line (pre enter rc)');
    }
    const current = trioVersion(ctx.dir);
    const rcMatch = new RegExp(`^${base.replace(/\./g, '\\.')}-rc\\.(\\d+)$`).exec(current);
    const expected = rcMatch ? `${base}-rc.${Number(rcMatch[1]) + 1}` : `${base}-rc.0`;
    // The trio must move every time, whatever other changesets wait on the line.
    changesetFile(ctx.dir, 'rehearsal-rc', apiNameOf(ctx.dir), rcMatch ? 'patch' : 'minor');
    commit(ctx.dir, 'chore: rehearsal rc changeset');
    return { branch: ctx.line, expected, ...release(ctx, ctx.line, expected) };
  },

  /** The next minor: main takes the line in, leaves pre mode and RC_LINE moves on (S-3, S-4). */
  minor: (ctx) => {
    const lines = knownLinesOf(ctx.dir);
    const successor = lines[lines.indexOf(ctx.line) + 1];
    if (!successor) throw new RehearsalSetupError(`there is no line after ${ctx.line} in KNOWN_LINES; add the next line to .claude/scripts/release-line.sh before the minor stable release`);
    mergeMainInto(ctx, ctx.line);
    refresh(ctx.dir, ctx.line);
    git(ctx.dir, 'checkout', '-q', 'main');
    git(ctx.dir, 'merge', '--no-ff', '--no-edit', '-q', ctx.line);
    changesetCli(ctx.dir, ['pre', 'exit']);
    setRcLine(ctx.dir, successor);
    setTrigger(ctx.dir, ['main', successor]);
    commit(ctx.dir, `chore: leave pre mode, RC_LINE=${successor}`);
    const expected = lineBase(ctx.line);
    return { branch: 'main', expected, ...release(ctx, 'main', expected) };
  },
};

export const STAGES = { migration: ['stable', 'patch', 'rc', 'minor'], steady: ['patch', 'rc', 'minor'] };

const summarize = (scene, result) => {
  const { after } = result;
  return {
    scene,
    branch: result.branch,
    version: after.apiVersion,
    expected: result.expected,
    distTags: [...new Set(after.packages.map((p) => p.expectedTag))],
    distGitTag: after.dist.gitTag,
    githubRelease: after.dist.releaseFlags.join(' '),
    docker: after.dist.docker
      .filter((r) => r.startsWith('crowi/crowi:') && !r.endsWith('-slim'))
      .map((r) => r.split(':')[1])
      .join(', '),
    packages: after.packages.length,
    result: 'ok',
  };
};

/** Runs one scene in `ctx`; a failure comes back as `{ scene, result: 'FAILED', message }`. */
export const runScenario = (scene, ctx) => {
  ctx.scene = scene;
  try {
    const result = SCENARIOS[scene](ctx);
    const row = summarize(scene, result);
    writeFileSync(path.join(ctx.workdir, `${scene}.json`), `${JSON.stringify({ ...row, before: result.before, after: result.after }, null, 2)}\n`);
    return row;
  } catch (err) {
    if (err instanceof RehearsalSetupError) throw err;
    const row = { scene, result: 'FAILED', message: err.message };
    writeFileSync(path.join(ctx.workdir, `${scene}.json`), `${JSON.stringify(row, null, 2)}\n`);
    return row;
  }
};

const table = (rows) => {
  const cols = ['scene', 'version', 'distTags', 'distGitTag', 'githubRelease', 'docker', 'result'];
  const line = (cells) => `| ${cells.join(' | ')} |`;
  return [line(cols), line(cols.map(() => '---')), ...rows.map((r) => line(cols.map((c) => (Array.isArray(r[c]) ? r[c].join(',') : (r[c] ?? '')))))].join('\n');
};

export const rehearse = ({ line, workdir, source, fromLocal = false, npmFixture = process.env.RELEASE_REHEARSAL_NPM_FIXTURE }) => {
  prepare({ workdir, source, line, fromLocal });
  const { stage } = stageOf(workdir, line);
  const ctx = { dir: workdir, workdir, line, assumed: [], npmFixture: npmFixture ? path.resolve(npmFixture) : null };
  const rows = [];
  for (const scene of STAGES[stage]) {
    const row = runScenario(scene, ctx);
    rows.push(row);
    assertNoRemote(workdir);
    if (row.result !== 'ok') break; // later scenes build on this one
  }
  return { stage, rows };
};

const main = () => {
  let args;
  try {
    args = parseArgs(process.argv.slice(2), { switches: ['from-local'] });
    if (!args.line) throw new Error('--line <line> is required');
    const source = path.resolve(args.source ?? run(process.cwd(), 'git', ['rev-parse', '--show-toplevel']).stdout.trim());
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const workdir = path.resolve(args.workdir ?? path.join(source, '.reviews', 'release-rehearsal', stamp));
    const { stage, rows } = rehearse({ line: args.line, workdir, source, fromLocal: args['from-local'] === true });
    process.stdout.write(`release-rehearsal: ${stage} stage in ${workdir}\n\n${table(rows)}\n`);
    for (const r of rows.filter((x) => x.result !== 'ok')) process.stderr.write(`\n${r.scene}: ${r.message}\n`);
    return rows.every((r) => r.result === 'ok') ? 0 : 1;
  } catch (err) {
    process.stderr.write(`release-rehearsal: ${err.message}\n`);
    return 2;
  }
};

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) process.exit(main());

