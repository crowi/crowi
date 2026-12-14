#!/usr/bin/env node
// Resolves the release-state conflicts that merging main into an RC line
// produces (rules R-1 to R-5 of feature-release-from-line), and only those:
// `.changeset/pre.json`, the consumed changesets under `.changeset/pre/`, the
// `version` line of package.json and the CHANGELOG.md of each package. The rules
// do not look at the branch (it is the RC line, merging main in); anything else
// is reported and left alone, never guessed.
//
//   node scripts/release-line-merge.mjs [--root <dir>]
//
// Run it in the middle of `git merge origin/main` on the RC line. It `git add`s
// what it resolved and never commits. Exit 0: nothing is left unresolved,
// 1: something is left (listed), 2: not in a merge on an RC line.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareVersions, git, gitEnv, isLine, parseArgs, parseVersion } from './release-line-info.mjs';

// ---------------------------------------------------------------------------
// R-4: CHANGELOG.md

/** Splits a changelog into the text before the first `## ` heading and its sections (headings in code fences do not count). */
const splitChangelog = (text) => {
  const lines = text.split('\n');
  let fenced = false;
  const head = [];
  const sections = [];
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (!fenced && /^## \S/.test(line)) sections.push({ heading: line.trim(), lines: [line] });
    else if (sections.length) sections.at(-1).lines.push(line);
    else head.push(line);
  }
  return {
    head: head.join('\n').trimEnd(),
    sections: sections.map((s) => ({ heading: s.heading, text: s.lines.join('\n').trimEnd() })),
  };
};

/**
 * Orders the sections of `ours` and `theirs` newest-first on top of `base`'s:
 * [head of ours, ours' new sections, theirs' new sections, base's sections].
 * It only does so when both sides merely added sections to the same base (no
 * edited old section, no repeated heading, the same heading on both sides is
 * not new twice); otherwise null, and the merge is left to a person.
 * A missing `base` (the file was added on both sides) counts as empty, which
 * needs the text before the first section to agree.
 */
export const mergeChangelogs = (base, ours, theirs) => {
  const o = splitChangelog(ours);
  const t = splitChangelog(theirs);
  const b = base === null || base === undefined ? { head: o.head, sections: [] } : splitChangelog(base);
  if (o.head !== t.head || o.head !== b.head) return null;
  const unique = (sections) => new Set(sections.map((s) => s.heading)).size === sections.length;
  if (![o, t, b].every((x) => unique(x.sections))) return null;
  const baseHeadings = new Set(b.sections.map((s) => s.heading));
  const rest = (x) => x.sections.filter((s) => baseHeadings.has(s.heading));
  const same = (x) => {
    const r = rest(x);
    return r.length === b.sections.length && r.every((s, i) => s.heading === b.sections[i].heading && s.text === b.sections[i].text);
  };
  if (!same(o) || !same(t)) return null;
  const fresh = (x) => x.sections.filter((s) => !baseHeadings.has(s.heading));
  const oursNew = fresh(o);
  const theirsNew = fresh(t);
  if (oursNew.some((s) => theirsNew.some((u) => u.heading === s.heading))) return null;
  const parts = [o.head, ...oursNew.map((s) => s.text), ...theirsNew.map((s) => s.text), ...b.sections.map((s) => s.text)].filter((p) => p !== '');
  return `${parts.join('\n\n')}\n`;
};

// ---------------------------------------------------------------------------
// R-3: package.json

const VERSION_LINE = /^(\s*"version"\s*:\s*)"[^"]*"/m;
const versionOf = (text) => {
  try {
    return JSON.parse(text).version;
  } catch {
    return undefined;
  }
};
const withVersion = (text, version) => text.replace(VERSION_LINE, `$1"${version}"`);

const mergeFile = (ours, base, theirs) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'merge-file-'));
  try {
    const files = { ours, base, theirs };
    for (const [name, content] of Object.entries(files)) writeFileSync(path.join(dir, name), content);
    const r = spawnSync('git', ['merge-file', '-p', '-L', 'ours', '-L', 'base', '-L', 'theirs', 'ours', 'base', 'theirs'], { cwd: dir, env: gitEnv(), encoding: 'utf8' });
    if (r.status === null || r.status < 0 || r.status > 127) throw new Error(`git merge-file failed: ${r.stderr}`);
    return { text: r.stdout, conflicts: r.status };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/**
 * `version` goes to the semver-higher of the two sides (a prerelease is below
 * the release of the same core), the rest is a 3-way merge. Returns
 * `{ status: 'resolved' | 'conflict', text, reason?, oursVersion, theirsVersion, version }`;
 * a conflict still carries the text with markers.
 */
export const resolvePackageJson = ({ base, ours, theirs }) => {
  const oursVersion = versionOf(ours);
  const theirsVersion = versionOf(theirs);
  if (!parseVersion(oursVersion) || !parseVersion(theirsVersion)) {
    return { status: 'conflict', text: ours, reason: `cannot read the versions (${oursVersion} / ${theirsVersion})`, oursVersion, theirsVersion };
  }
  const version = compareVersions(oursVersion, theirsVersion) >= 0 ? oursVersion : theirsVersion;
  const o = withVersion(ours, version);
  const t = withVersion(theirs, version);
  if (base === null || base === undefined) {
    return o === t
      ? { status: 'resolved', text: o, oursVersion, theirsVersion, version }
      : { status: 'conflict', text: o, reason: 'the file was added on both sides with different content', oursVersion, theirsVersion, version };
  }
  const merged = mergeFile(o, withVersion(base, version), t);
  return merged.conflicts === 0
    ? { status: 'resolved', text: merged.text, oursVersion, theirsVersion, version }
    : { status: 'conflict', text: merged.text, reason: `${merged.conflicts} conflict(s) besides the version`, oursVersion, theirsVersion, version };
};

// ---------------------------------------------------------------------------
// the merge

const carryName = (pkgName) => `carry-${pkgName.replace(/^@/, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase()}.md`;

const stage = (root, n, file) => git(root, ['show', `:${n}:${file}`], { allowFail: true });

/** The unmerged paths of the index: `{ file, xy }`. */
const conflicts = (root) =>
  git(root, ['status', '--porcelain=v2', '-z'])
    .split('\0')
    .filter((e) => e.startsWith('u '))
    .map((e) => {
      const parts = e.split(' ');
      return { xy: parts[1], file: parts.slice(10).join(' ') };
    });

const PACKAGE_JSON = /^(packages|apps)\/[^/]+\/package\.json$/;
const CHANGELOG = /^(packages|apps)\/[^/]+\/CHANGELOG\.md$/;
const PRE_CHANGESET = /^\.changeset\/pre\/[^/]+\.md$/;

/**
 * Resolves what the rules cover in the merge in progress at `root`.
 * Returns `{ resolved: [{ file, rule }], unresolved: [{ file, reason }] }`.
 */
export const resolveMerge = (root) => {
  const resolved = [];
  const unresolved = [];
  const add = (file) => git(root, ['add', '--', file]);
  for (const { xy, file } of conflicts(root)) {
    const abs = path.join(root, file);
    if (file === '.changeset/pre.json') {
      if (stage(root, 2, file) === null) unresolved.push({ file, reason: 'R-1: this branch deleted pre.json, which is not resolved automatically' });
      else {
        git(root, ['checkout', '--ours', '--', file]);
        add(file);
        resolved.push({ file, rule: 'R-1' });
      }
    } else if (PRE_CHANGESET.test(file)) {
      if (xy === 'UD' && stage(root, 2, file) !== null) {
        git(root, ['checkout', '--ours', '--', file]);
        add(file);
        resolved.push({ file, rule: 'R-2' });
      } else unresolved.push({ file, reason: `R-2: a consumed changeset with conflict state ${xy}` });
    } else if (PACKAGE_JSON.test(file)) {
      const ours = stage(root, 2, file);
      const theirs = stage(root, 3, file);
      if (ours === null || theirs === null) {
        unresolved.push({ file, reason: 'R-3: package.json was deleted on one side' });
        continue;
      }
      const r = resolvePackageJson({ base: stage(root, 1, file), ours, theirs });
      writeFileSync(abs, r.text);
      if (r.status === 'conflict') {
        unresolved.push({ file, reason: `R-3: ${r.reason}; the file holds conflict markers` });
        continue;
      }
      add(file);
      resolved.push({ file, rule: 'R-3' });
      if (r.version === r.theirsVersion && compareVersions(r.theirsVersion, r.oursVersion) > 0 && (parseVersion(r.oursVersion)?.pre.length ?? 0) > 0) {
        const name = JSON.parse(r.text).name;
        const carry = path.join('.changeset', carryName(name));
        writeFileSync(path.join(root, carry), `---\n'${name}': patch\n---\n\nCarry the changes released in ${r.oursVersion} over ${r.theirsVersion}.\n`);
        add(carry);
        resolved.push({ file: carry, rule: 'R-3b' });
      }
    } else if (CHANGELOG.test(file)) {
      const merged = stage(root, 2, file) !== null && stage(root, 3, file) !== null ? mergeChangelogs(stage(root, 1, file), stage(root, 2, file), stage(root, 3, file)) : null;
      if (merged === null) unresolved.push({ file, reason: 'R-4: the changelogs changed in a way that is not just new sections on both sides' });
      else {
        writeFileSync(abs, merged);
        add(file);
        resolved.push({ file, rule: 'R-4' });
      }
    } else {
      unresolved.push({ file, reason: 'R-5: not release state, resolve by hand' });
    }
  }
  return { resolved, unresolved };
};

const main = () => {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`release-line-merge: ${err.message}\n`);
    return 2;
  }
  const root = path.resolve(args.root ?? '.');
  if (git(root, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { allowFail: true }) === null) {
    process.stderr.write('release-line-merge: no merge is in progress (run `git merge origin/main` on the RC line first)\n');
    return 2;
  }
  const branch = (git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFail: true }) ?? '').trim();
  if (!branch || branch === 'main' || !isLine(branch)) {
    process.stderr.write(`release-line-merge: '${branch || '(detached)'}' is not a release line other than main\n`);
    return 2;
  }
  const { resolved, unresolved } = resolveMerge(root);
  for (const r of resolved) process.stdout.write(`resolved ${r.file} (${r.rule})\n`);
  for (const u of unresolved) process.stdout.write(`unresolved ${u.file} (${u.reason})\n`);
  process.stdout.write(`release-line-merge: ${resolved.length} resolved, ${unresolved.length} unresolved\n`);
  return unresolved.length ? 1 : 0;
};

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) process.exit(main());

