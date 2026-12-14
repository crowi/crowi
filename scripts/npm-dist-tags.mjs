#!/usr/bin/env node
// The npm dist-tags of a release: what was published, moving `latest` while main
// is in pre mode, and a read-only check that the tags ended up as the release
// rules say.
//
//   node scripts/npm-dist-tags.mjs record --manifest <file> --published-json <json> --out <file>
//   node scripts/npm-dist-tags.mjs apply --record <file> [--summary <file>]
//   node scripts/npm-dist-tags.mjs verify --record <file> [--summary <file>]
//   node scripts/npm-dist-tags.mjs find-artifact --list <file> --name <name> [--head-sha <sha>] --github-output <file>
//
// record: runs in release.yml after a publish. Cross-checks the action's
//   `published-packages` (what was published) against the manifest (what was
//   planned before publish) by name@version and writes both, with the release
//   kind, into the file uploaded with the dist-version artifact. A mismatch is
//   written into the record, not turned into an exit code: the Release run must
//   stay green so Docker builds, and the verify job turns it red.
// apply: main in pre mode only. Points `latest` at each published package whose
//   changesets tag is not `latest`. npm's publish record has lagged the CLI's
//   success by up to ~9 minutes, so it first waits (one shared deadline) until
//   the exact version is on the registry.
// verify: compares the registry's dist-tags with the expected tags, polling for
//   the same lag, and prints fix commands for what is wrong.
// find-artifact: tells "the Release run uploaded no artifact" (it published
//   nothing) from a listing that failed or is malformed.
//
// The registry is read over HTTP, not with `npm view`: for a package with no
// `latest` dist-tag, `npm view <name> dist-tags` / `versions` exit 0 with empty
// output. The npm CLI is used only for `npm dist-tag add`, which needs its OIDC
// exchange.
//
// Exit 0: everything holds, 1: a failure (reported), 2: bad usage or input.

import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareVersions, parseArgs, parseVersion } from './release-line-info.mjs';

export class UsageError extends Error {}

export const DEADLINE_MS = 15 * 60 * 1000;
export const POLL_MS = 30 * 1000;
export const CALL_MS = 60 * 1000;
const READBACK_TRIES = 6;
const WRITE_TRIES = 3;
const REGISTRY = 'https://registry.npmjs.org';

/** The abbreviated packument as { state: 'ok', tags, versions: { [v]: { deprecated } } } | { state: 'missing' } | { state: 'error', error }. */
export const normalizePackument = (doc) => {
  if (!doc || typeof doc !== 'object' || !doc.versions || typeof doc.versions !== 'object') return { state: 'error', error: 'the registry answered without a versions map' };
  const tags = doc['dist-tags'] && typeof doc['dist-tags'] === 'object' ? doc['dist-tags'] : {};
  const versions = Object.fromEntries(Object.entries(doc.versions).map(([v, m]) => [v, { deprecated: m?.deprecated || null }]));
  return { state: 'ok', tags, versions };
};

export const realRegistry = async (name, timeoutMs) => {
  try {
    const res = await fetch(`${REGISTRY}/${name.replace('/', '%2f')}`, {
      cache: 'no-store',
      headers: { accept: 'application/vnd.npm.install-v1+json', 'cache-control': 'no-cache' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 404) return { state: 'missing' };
    if (!res.ok) return { state: 'error', error: `HTTP ${res.status}` };
    return normalizePackument(await res.json());
  } catch (err) {
    return { state: 'error', error: err?.name === 'TimeoutError' ? 'timed out' : String(err?.message ?? err) };
  }
};

export const realNpm = (args, timeoutMs) => {
  const r = spawnSync('npm', args, { encoding: 'utf8', timeout: timeoutMs });
  return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: `${r.stderr ?? ''}${r.error ? r.error.message : ''}` };
};

export const realClock = { now: () => Date.now(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };

export const npmErrorCode = (text) => /\bcode (E[A-Z0-9]+)/.exec(text)?.[1] ?? /\b(E[45]\d\d)\b/.exec(text)?.[1] ?? null;

const isNewer = (a, b) => {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  return Boolean(pa && pb && compareVersions(pa, pb) > 0);
};
const isStable = (v) => (parseVersion(v)?.pre.length ?? 1) === 0;
const channel = (v) => parseVersion(v)?.pre[0];
const spec = (p) => `${p.name}@${p.version}`;

const parseJson = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** Time left for one call: capped by CALL_MS and by the deadline; 0 once the deadline has passed. */
const budget = (clock, deadline) => Math.max(0, Math.min(CALL_MS, deadline - clock.now()));

// ---------------------------------------------------------------------------
// record

/** Compares the manifest's plan with the action's `published-packages` output. */
export const buildRecord = ({ manifest, publishedText }) => {
  const plan = manifest.path === 'P' && !manifest.empty ? manifest.packages : [];
  const problems = [];
  const actual = parseJson(publishedText ?? '');
  const actualValid = Array.isArray(actual) && actual.every((a) => typeof a?.name === 'string' && typeof a?.version === 'string');
  const published = actualValid ? actual : [];
  if (!actualValid) problems.push(`the action's published-packages output is not a list of { name, version }: ${String(publishedText).slice(0, 200)}`);
  else if (published.length === 0) problems.push('publish reported success but the action listed no published packages');
  const planned = new Map(plan.map((p) => [spec(p), p]));
  const actualSpecs = new Set(published.map(spec));
  for (const a of published) {
    if (!planned.has(spec(a))) problems.push(`${spec(a)} was published but is not in the pre-publish plan, so its dist-tag is unknown; it is neither moved nor checked`);
  }
  for (const p of plan) {
    if (!actualSpecs.has(spec(p))) problems.push(`${spec(p)} was planned but the action did not report it published; check npm for a partial publish`);
  }
  const packages = plan.filter((p) => actualSpecs.has(spec(p))).map((p) => ({ name: p.name, version: p.version, tag: p.tag, noStableOnNpm: Boolean(p.noStableOnNpm) }));
  return { schema: 1, kind: manifest.kind, rcLine: manifest.rcLine ?? '', preState: manifest.preState ?? null, packages, problems };
};

/** main-pre: main in pre mode with no RC line. main-stable: main otherwise. line: the RC line. */
export const releaseMode = (record) => {
  if (record.kind === 'line') return 'line';
  if (record.kind === 'main') return record.rcLine === '' && record.preState?.mode === 'pre' ? 'main-pre' : 'main-stable';
  throw new UsageError(`unknown release kind '${record.kind}'`);
};

// ---------------------------------------------------------------------------
// the rules

/**
 * The tags one published package must have. `want: 'version'` means the tag points
 * at this version, `want: 'stable'` that it points at a version with no prerelease.
 */
export const expectedTags = (record, p) => {
  const mode = releaseMode(record);
  if (mode === 'main-pre') {
    const checks = [{ tag: 'latest', want: 'version' }];
    if (p.tag !== 'latest') checks.push({ tag: p.tag, want: 'version' });
    return checks;
  }
  if (mode === 'main-stable') return [{ tag: 'latest', want: 'version' }];
  // RC line: a package whose history is only this channel's prereleases goes to `latest` (changesets' only-pre rule).
  if (p.tag === 'latest') return [{ tag: 'latest', want: 'version' }];
  const checks = [{ tag: p.tag, want: 'version' }];
  if (!p.noStableOnNpm) checks.push({ tag: 'latest', want: 'stable' });
  return checks;
};

/**
 * Whether `v`, newer than this release, may hold the tag the check expects this
 * version on: anything for `latest` while main is in pre mode, otherwise only a
 * version of the same kind (a stable for a stable, the same pre channel for a prerelease).
 */
export const allowedNewer = (mode, check, p, v) => {
  if (!isNewer(v, p.version)) return false;
  if (mode === 'main-pre' && check.tag === 'latest') return true;
  return isStable(p.version) ? isStable(v) : !isStable(v) && channel(v) === channel(p.version);
};

const newestLiveAllowed = (mode, check, p, pack) =>
  Object.keys(pack.versions)
    .filter((v) => !pack.versions[v].deprecated && allowedNewer(mode, check, p, v))
    .sort((a, b) => compareVersions(b, a))[0] ?? null;

/** 'ok' | 'superseded' (a newer version allowed on that tag holds it) | 'deprecated' (this version is) | 'wrong'. */
export const judge = (mode, p, check, pack) => {
  const seen = pack.tags[check.tag];
  if (check.want === 'stable') return seen && isStable(seen) ? 'ok' : 'wrong';
  if (pack.versions[p.version]?.deprecated) return 'deprecated';
  if (seen === p.version) return 'ok';
  return seen && allowedNewer(mode, check, p, seen) ? 'superseded' : 'wrong';
};

/**
 * A command that fixes one wrong tag, from one packument read: only for a version
 * that is on npm and not deprecated, never moving a tag back past a newer allowed
 * version, and never putting an RC on `latest` from an RC line.
 */
export const fixCommand = (mode, p, check, pack) => {
  if (check.want === 'stable') {
    const target = Object.keys(pack.versions)
      .filter((v) => isStable(v))
      .sort((a, b) => compareVersions(b, a))
      .find((v) => !pack.versions[v].deprecated);
    return target ? { command: `npm dist-tag add ${p.name}@${target} ${check.tag}`, reason: '' } : { command: null, reason: 'no stable version that is not deprecated; fix by hand' };
  }
  const own = pack.versions[p.version];
  if (!own) return { command: null, reason: 'this version is not on npm' };
  if (own.deprecated) return { command: null, reason: 'this version is deprecated' };
  if (mode === 'line' && check.tag === 'latest' && !isStable(p.version)) return { command: null, reason: 'an RC line never gets a command that puts its RC on latest; decide by hand' };
  const newer = newestLiveAllowed(mode, check, p, pack);
  if (newer) return { command: null, reason: `a newer version ${newer} is on npm; decide by hand` };
  return { command: `npm dist-tag add ${spec(p)} ${check.tag}`, reason: '' };
};

// ---------------------------------------------------------------------------
// apply

const FAILURES = new Set(['plan', 'not-visible', 'auth', 'write-error', 'read-error', 'readback-mismatch', 'wrong-tag']);

/**
 * Moves `latest` for main in pre mode. Returns rows `{ package, result, detail, command }`;
 * a row whose result is in FAILURES fails the run.
 */
export const apply = async ({ record, npm = realNpm, registry = realRegistry, clock = realClock, deadlineMs = DEADLINE_MS, pollMs = POLL_MS }) => {
  const mode = releaseMode(record);
  if (mode !== 'main-pre') throw new UsageError(`apply only runs for main in pre mode; this release is ${mode}`);
  const deadline = clock.now() + deadlineMs;
  const latest = { tag: 'latest', want: 'version' };
  const rows = record.problems.map((detail) => ({ package: '-', result: 'plan', detail }));
  const row = (p, result, detail = '', command = '') => rows.push({ package: spec(p), result, detail, command });

  // Each package moves through: waiting (not yet on the registry) -> write -> readback -> done.
  // A cycle first writes every package that is ready, then reads back, so one
  // package's read-back lag never keeps another from being written.
  const states = record.packages.filter((p) => p.tag !== 'latest').map((p) => ({ p, phase: 'waiting', writes: 0, reads: 0, seen: undefined, error: null, failure: null }));
  const command = (st) => `npm dist-tag add ${spec(st.p)} latest`;
  const done = (st, ...args) => {
    st.phase = 'done';
    row(st.p, ...args);
  };

  const write = async (st) => {
    const t = budget(clock, deadline);
    if (t === 0) return;
    st.writes++;
    const r = await npm(['dist-tag', 'add', spec(st.p), 'latest', '--fetch-retries=0', `--fetch-timeout=${t}`], t);
    if (r.code === 0) {
      st.phase = 'readback';
      return;
    }
    const code = npmErrorCode(`${r.stdout}${r.stderr}`);
    st.failure = `${code ?? 'error'} ${r.stderr.trim().split('\n').slice(-1)[0] ?? ''}`.trim();
    if (code === 'E401' || code === 'E403') return done(st, 'auth', `${code}: check "Allow npm dist-tag" in the package's trusted publisher on npmjs.com`, command(st));
    if (st.writes >= WRITE_TRIES) done(st, 'write-error', st.failure, command(st));
  };

  for (;;) {
    for (const st of states.filter((x) => x.phase === 'waiting' || x.phase === 'write')) {
      if (st.phase === 'write') {
        await write(st);
        continue;
      }
      const t = budget(clock, deadline);
      if (t === 0) break;
      const pack = await registry(st.p.name, t);
      if (pack.state === 'error') st.error = pack.error;
      if (pack.state !== 'ok' || !pack.versions[st.p.version]) continue;
      const { p } = st;
      if (pack.versions[p.version].deprecated) {
        done(st, 'skipped-deprecated', `deprecated: ${pack.versions[p.version].deprecated}`);
        continue;
      }
      if (pack.tags.latest === p.version) {
        done(st, 'already');
        continue;
      }
      const newer = newestLiveAllowed(mode, latest, p, pack);
      if (newer) {
        done(st, 'skipped-newer', `${newer} is already on npm (latest is ${pack.tags.latest ?? '(none)'})`);
        continue;
      }
      st.phase = 'write';
      await write(st);
    }
    for (const st of states.filter((x) => x.phase === 'readback')) {
      const t = budget(clock, deadline);
      if (t === 0) break;
      const after = await registry(st.p.name, t);
      st.reads++;
      if (after.state === 'ok') st.seen = after.tags.latest;
      if (st.seen === st.p.version) done(st, 'moved', `latest -> ${st.p.version}`);
      else if (st.reads >= READBACK_TRIES) done(st, 'readback-mismatch', `npm accepted the move but latest reads ${st.seen ?? '(unread)'}`, command(st));
    }
    if (states.every((st) => st.phase === 'done')) break;
    const left = deadline - clock.now();
    if (left <= 0) break;
    await clock.sleep(Math.min(pollMs, left));
  }

  for (const st of states) {
    if (st.phase === 'waiting') {
      row(st.p, 'not-visible', `not confirmed on the registry within ${Math.round(deadlineMs / 60000)} min${st.error ? ` (last error ${st.error})` : ''}; check it and move latest by hand`);
    } else if (st.phase === 'write') {
      row(st.p, 'write-error', st.failure ?? 'the deadline passed before the write', command(st));
    } else if (st.phase === 'readback') {
      row(st.p, 'readback-mismatch', `npm accepted the move but latest reads ${st.seen ?? '(unread)'} at the deadline`, command(st));
    }
  }
  return rows;
};

// ---------------------------------------------------------------------------
// verify

export const verify = async ({ record, registry = realRegistry, clock = realClock, deadlineMs = DEADLINE_MS, pollMs = POLL_MS }) => {
  const mode = record.packages.length ? releaseMode(record) : null;
  const deadline = clock.now() + deadlineMs;
  const rows = record.problems.map((detail) => ({ package: '-', result: 'plan', detail }));
  const last = new Map(record.packages.map((p) => [spec(p), { p, pack: null, error: 'not read before the deadline' }]));
  const verdictsOf = (p, pack) => expectedTags(record, p).map((check) => ({ check, verdict: judge(mode, p, check, pack), seen: pack.tags[check.tag] }));
  const passes = ({ p, pack, error }) => !error && pack && !verdictsOf(p, pack).some((v) => v.verdict === 'wrong');

  let pending = record.packages;
  while (pending.length > 0) {
    for (const p of pending) {
      const t = budget(clock, deadline);
      if (t === 0) break;
      const read = await registry(p.name, t);
      const entry = last.get(spec(p));
      if (read.state === 'ok') Object.assign(entry, { pack: read, error: null });
      else entry.error = read.state === 'missing' ? 'the package is not on npm' : read.error;
    }
    pending = pending.filter((p) => !passes(last.get(spec(p))));
    const left = deadline - clock.now();
    if (pending.length === 0 || left <= 0) break;
    await clock.sleep(Math.min(pollMs, left));
  }

  // Reported from what was read; no lookups after the deadline.
  for (const entry of last.values()) {
    const { p, pack, error } = entry;
    if (!pack) {
      rows.push({ package: spec(p), result: 'read-error', detail: `could not read the registry (${error})` });
      continue;
    }
    const verdicts = verdictsOf(p, pack);
    const notes = verdicts.filter((v) => v.verdict === 'superseded').map((v) => `${v.check.tag} is ${v.seen}`);
    if (verdicts.some((v) => v.verdict === 'deprecated')) notes.push(`${p.version} is deprecated, its own tags are not checked`);
    const wrong = verdicts.filter((v) => v.verdict === 'wrong');
    if (wrong.length === 0) {
      const result = verdicts.some((v) => v.verdict === 'deprecated') ? 'skipped-deprecated' : notes.length ? 'superseded' : 'ok';
      rows.push({ package: spec(p), result, detail: notes.join(', ') });
      continue;
    }
    for (const v of wrong) {
      const want = v.check.want === 'stable' ? 'a stable version' : p.version;
      // A failed last read leaves only an older view of the registry: report it, but suggest nothing.
      const fix = error ? { command: null, reason: `the last read failed (${error})` } : fixCommand(mode, p, v.check, pack);
      rows.push({ package: spec(p), result: 'wrong-tag', detail: `${v.check.tag} is ${v.seen ?? '(none)'}, expected ${want}${fix.reason ? `; ${fix.reason}` : ''}`, command: fix.command ?? '' });
    }
  }
  return rows;
};

// ---------------------------------------------------------------------------
// find-artifact

/** true when the run uploaded a live artifact of that name, false when it uploaded none; throws on anything else. */
export const findArtifact = (list, { name, headSha }) => {
  if (!list || !Array.isArray(list.artifacts)) throw new UsageError('the artifact listing has no artifacts array');
  const found = list.artifacts.filter((a) => a?.name === name);
  if (found.length === 0) return false;
  const live = found.filter((a) => !a.expired);
  if (live.length === 0) throw new UsageError(`the artifact ${name} has expired`);
  if (headSha && !live.some((a) => a.workflow_run?.head_sha === headSha)) throw new UsageError(`the artifact ${name} belongs to a different commit than ${headSha}`);
  return true;
};

// ---------------------------------------------------------------------------
// output

export const isFailure = (row) => FAILURES.has(row.result);

export const renderRows = (title, rows) => {
  const cell = (s) => String(s ?? '').replaceAll('|', '\\|');
  const lines = [`## ${title}`, '', '| package | result | detail | fix |', '|---|---|---|---|'];
  for (const r of rows) lines.push(`| ${cell(r.package)} | ${cell(r.result)} | ${cell(r.detail)} | ${r.command ? `\`${r.command}\`` : ''} |`);
  if (rows.length === 0) lines.push('| - | nothing to do | | |');
  return `${lines.join('\n')}\n\n`;
};

const report = (title, rows, args) => {
  if (args.summary) appendFileSync(args.summary, renderRows(title, rows));
  for (const r of rows) {
    const line = `${r.package} ${r.result}${r.detail ? `: ${r.detail}` : ''}${r.command ? ` -- run: ${r.command}` : ''}`;
    process.stdout.write(isFailure(r) ? `::error::${line}\n` : `${line}\n`);
  }
  return rows.some(isFailure) ? 1 : 0;
};

const readJson = (file, what) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new UsageError(`cannot read ${what} ${file}: ${err.message}`);
  }
};

const readRecord = (file) => {
  if (!existsSync(file)) throw new UsageError(`${file} is missing: the Release run's "Record the published packages" step failed, so the dist-tags of this release were not checked; check them by hand`);
  const record = readJson(file, 'the release record');
  if (record?.schema !== 1 || !Array.isArray(record.packages) || !Array.isArray(record.problems)) throw new UsageError(`${file} is not a release record`);
  return record;
};

export const run = async (argv, deps = {}) => {
  const [command, ...rest] = argv;
  const args = parseArgs(rest);
  if (command === 'record') {
    if (!args.manifest || args['published-json'] === undefined || !args.out) throw new UsageError('usage: record --manifest <file> --published-json <json> --out <file>');
    let record;
    try {
      record = buildRecord({ manifest: readJson(args.manifest, 'the manifest'), publishedText: args['published-json'] });
    } catch (err) {
      record = { schema: 1, kind: null, rcLine: '', preState: null, packages: [], problems: [`the release record could not be built: ${err.message}`] };
    }
    writeFileSync(args.out, `${JSON.stringify(record, null, 2)}\n`);
    for (const p of record.problems) process.stdout.write(`::error::${p}\n`);
    return 0;
  }
  if (command === 'apply') {
    if (!args.record) throw new UsageError('usage: apply --record <file> [--summary <file>]');
    return report('npm latest moved to the published versions', await apply({ record: readRecord(args.record), ...deps }), args);
  }
  if (command === 'verify') {
    if (!args.record) throw new UsageError('usage: verify --record <file> [--summary <file>]');
    return report('npm dist-tags of the release', await verify({ record: readRecord(args.record), ...deps }), args);
  }
  if (command === 'find-artifact') {
    if (!args.list || !args.name || !args['github-output']) throw new UsageError('usage: find-artifact --list <file> --name <name> [--head-sha <sha>] --github-output <file>');
    const present = findArtifact(readJson(args.list, 'the artifact listing'), { name: args.name, headSha: args['head-sha'] });
    appendFileSync(args['github-output'], `present=${present}\n`);
    process.stdout.write(present ? `the run uploaded ${args.name}\n` : `the run uploaded no ${args.name} artifact: it published nothing\n`);
    return 0;
  }
  throw new UsageError('usage: npm-dist-tags.mjs <record|apply|verify|find-artifact> ...');
};

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    process.exit(await run(process.argv.slice(2)));
  } catch (err) {
    process.stderr.write(`npm-dist-tags: ${err.message}\n`);
    process.exit(2);
  }
}
