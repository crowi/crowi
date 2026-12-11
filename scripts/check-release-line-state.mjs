#!/usr/bin/env node
// Guards the release state of the branch about to be released (rules K and G
// of feature-release-from-line). It runs in `release.yml`'s gate job before
// anything is installed, and in `release-line-state.yml` on every push and pull
// request, so a merge that mixes up the pre mode, the fixed trio's version or
// the release trigger is caught when the PR opens and not when a release
// publishes the wrong thing.
//
//   node scripts/check-release-line-state.mjs --branch <branch> \
//     (--rc-line <value> | --rc-line-from <ref>) [--root <dir>] [--github-output <file>]
//
// Exit 0: the state is fine (or the branch is not a release branch), 1: a rule
// is violated, 2: bad usage or RC_LINE could not be read.

import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { git, isLine, lineBase, parseArgs, parseVersion, pendingChangesets, readPreState, readRcLineFromRef, trioNames, workspacePackages } from './release-line-info.mjs';

/** K: `main`, `line` (the RC line named by main's RC_LINE) or '' (release does nothing). */
export const branchKind = ({ branch, rcLine, isLine: isKnownLine }) => {
  if (branch === 'main') return 'main';
  if (rcLine && branch === rcLine && isKnownLine) return 'line';
  return '';
};

/**
 * The branches of a workflow's `on.push.branches`, read from the YAML text
 * (inline `[a, b]` or a block list). Returns null when there is none.
 */
export const readPushBranches = (text) => {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => /^on:\s*$/.test(l));
  if (start === -1) return null;
  let i = start + 1;
  const end = (() => {
    for (let j = start + 1; j < lines.length; j++) if (/^\S/.test(lines[j]) && !lines[j].startsWith('#')) return j;
    return lines.length;
  })();
  while (i < end && !/^ {2}push:\s*$/.test(lines[i])) i++;
  if (i >= end) return null;
  i++;
  for (; i < end; i++) {
    const l = lines[i];
    if (/^ {2}\S/.test(l)) return null; // left `push:` without finding branches
    const inline = /^ {4}branches:\s*\[(.*)\]\s*$/.exec(l);
    if (inline) {
      return inline[1]
        .split(',')
        .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
        .filter(Boolean);
    }
    if (/^ {4}branches:\s*$/.test(l)) {
      const out = [];
      for (let j = i + 1; j < end; j++) {
        const item = /^ {6}-\s*(.+?)\s*(?:#.*)?$/.exec(lines[j]);
        if (!item) break;
        out.push(item[1].replace(/^['"]|['"]$/g, ''));
      }
      return out;
    }
  }
  return null;
};

/**
 * Rewrites `on.push.branches` of a workflow's YAML text to `branches` (a block
 * list, the form release.yml uses). Throws when the text has no push branches
 * list in either form, so a caller never believes it changed a trigger it did not.
 */
export const setPushBranches = (text, branches) => {
  if (readPushBranches(text) === null) throw new Error('the workflow has no on.push.branches list to rewrite');
  const items = branches.map((b) => `      - ${b}`).join('\n');
  const inline = /^( {4}branches:)[ \t]*\[[^\]]*\][ \t]*$/m;
  const block = /^( {4}branches:[ \t]*)\n(?: {6}-[^\n]*\n?)+/m;
  const pushAt = text.search(/^ {2}push:[ \t]*$/m);
  const head = text.slice(0, pushAt);
  let tail = text.slice(pushAt);
  tail = inline.test(tail) ? tail.replace(inline, `$1\n${items}`) : tail.replace(block, (_, key) => `${key.trimEnd()}\n${items}\n`);
  return head + tail;
};

const sameVersion = (versions) => versions.every((v) => v === versions[0]);

/**
 * Pure rule check. `input`: { branch, rcLine, kind, preState, trio: [{ name, version }],
 * pending: [{ file, packages: [{ name, type }] }], pushBranches, base, hasRcTags }.
 * Returns violations `{ rule, where, message }`.
 */
export const checkReleaseLineState = (input) => {
  const { kind, rcLine, preState, trio, pending = [], pushBranches, base, hasRcTags = false } = input;
  const out = [];
  const add = (rule, where, message) => out.push({ rule, where, message });
  if (kind === '') return out;

  const expectedTrigger = ['main', ...(rcLine ? [rcLine] : [])].sort();
  const actualTrigger = pushBranches ? [...pushBranches].sort() : null;
  if (!actualTrigger || actualTrigger.join(',') !== expectedTrigger.join(',')) {
    add(
      'G-T',
      '.github/workflows/release.yml',
      `on.push.branches is [${(pushBranches ?? []).join(', ')}] but must be exactly [${expectedTrigger.join(', ')}] (main and RC_LINE=${rcLine || '(empty)'}); a commit that changes RC_LINE changes the trigger too`,
    );
  }

  const versions = trio.map((p) => p.version);
  const trioText = trio.map((p) => `${p.name}@${p.version}`).join(', ');

  if (kind === 'main' && rcLine === '') {
    if (!preState) add('G-M1', '.changeset/pre.json', 'RC_LINE is empty, so main must still be in pre mode, but .changeset/pre.json is missing; when pre mode ends, RC_LINE moves to the successor line in the same commit');
    else if (preState.mode !== 'pre') add('G-M1', '.changeset/pre.json', `RC_LINE is empty, so main must still be in pre mode, but pre.json mode is '${preState.mode}'; when pre mode ends, RC_LINE moves to the successor line in the same commit`);
  }

  if (kind === 'main' && rcLine !== '') {
    if (preState?.mode === 'pre') {
      add('G-M2', '.changeset/pre.json', `RC_LINE=${rcLine}, so main publishes stable versions only, but pre.json is in pre mode (tag ${preState.tag})`);
    } else if (!preState) {
      if (!sameVersion(versions)) add('G-M2', 'packages', `the fixed trio must share one version, got ${trioText}`);
      else if (versions.some((v) => parseVersion(v)?.pre.length)) add('G-M2', 'packages', `main is stable but the fixed trio has a prerelease version: ${trioText}`);
    }
  }

  if (kind === 'line') {
    if (!preState) add('G-L1', '.changeset/pre.json', `${input.branch} is the RC line, so it needs .changeset/pre.json (run \`pnpm changeset pre enter rc\` once after merging main's stable release)`);
    else if (preState.mode !== 'pre') add('G-L1', '.changeset/pre.json', `pre.json mode must be 'pre', got '${preState.mode}'`);
    else if (preState.tag !== 'rc') add('G-L1', '.changeset/pre.json', `pre.json tag must be 'rc', got '${preState.tag}'`);

    const isRc = (v) => {
      const p = parseVersion(v);
      return p !== null && `${p.core.join('.')}` === base && p.pre[0] === 'rc' && p.pre.length === 2 && typeof p.pre[1] === 'number';
    };
    const baseParsed = parseVersion(base);
    const isOldStable = (v) => {
      const p = parseVersion(v);
      return p !== null && p.pre.length === 0 && (p.core[0] < baseParsed.core[0] || (p.core[0] === baseParsed.core[0] && p.core[1] < baseParsed.core[1]));
    };
    if (!sameVersion(versions)) {
      add('G-L2', 'packages', `the fixed trio must share one version, got ${trioText}`);
    } else if (!isRc(versions[0]) && !isOldStable(versions[0])) {
      add('G-L2', 'packages', `the fixed trio is at ${versions[0]} but ${input.branch} needs ${base}-rc.<n>, or a stable version below ${base} right after activation`);
    } else if (hasRcTags && !isRc(versions[0])) {
      add('G-L2b', 'packages', `v${base}-rc.* tags exist, so a release candidate was published, but the fixed trio is back at ${versions[0]}; take main's merge with the line's versions`);
    }

    const trioSet = new Set(trio.map((p) => p.name));
    for (const cs of pending) {
      const major = cs.packages.filter((p) => trioSet.has(p.name) && p.type === 'major');
      if (major.length) add('G-L3', `.changeset/${cs.file}`, `a major bump of ${major.map((p) => p.name).join(', ')} on the RC line would publish the next major's -rc.0 instead of ${base}-rc.<n>; write the feature as minor`);
    }
  }
  return out;
};

/** Reads the checkout at `root` into the input of `checkReleaseLineState`. */
export const collectState = (root, { branch, rcLine, kind }) => {
  const pkgs = workspacePackages(root);
  const trio = trioNames(root).map((name) => ({ name, version: pkgs.find((p) => p.name === name)?.version ?? '(missing)' }));
  const workflow = path.join(root, '.github', 'workflows', 'release.yml');
  const pushBranches = existsSync(workflow) ? readPushBranches(readFileSync(workflow, 'utf8')) : null;
  const state = { branch, rcLine, kind, preState: readPreState(root), trio, pending: pendingChangesets(root), pushBranches };
  if (kind === 'line') {
    state.base = lineBase(branch);
    const tags = git(root, ['tag', '--list', `v${state.base}-rc.*`], { allowFail: true });
    state.hasRcTags = Boolean(tags?.trim());
  }
  return state;
};

const main = () => {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`check-release-line-state: ${err.message}\n`);
    return 2;
  }
  if (!args.branch || (args['rc-line'] === undefined) === (args['rc-line-from'] === undefined)) {
    process.stderr.write('usage: check-release-line-state.mjs --branch <branch> (--rc-line <value> | --rc-line-from <ref>) [--root <dir>] [--github-output <file>]\n');
    return 2;
  }
  const root = path.resolve(args.root ?? '.');
  let rcLine;
  try {
    rcLine = args['rc-line'] ?? readRcLineFromRef(args['rc-line-from'], { cwd: root });
  } catch (err) {
    process.stderr.write(`check-release-line-state: cannot read RC_LINE: ${err.stderr || err.message}\n`);
    return 2;
  }
  const kind = branchKind({ branch: args.branch, rcLine, isLine: isLine(args.branch) });
  if (args['github-output']) appendFileSync(args['github-output'], `kind=${kind}\nrc_line=${rcLine}\n`);
  if (kind === '') {
    process.stdout.write(`release-line-state: ${args.branch} is not a release branch (RC_LINE=${rcLine})\n`);
    return 0;
  }
  let violations;
  try {
    violations = checkReleaseLineState(collectState(root, { branch: args.branch, rcLine, kind }));
  } catch (err) {
    process.stderr.write(`check-release-line-state: cannot read the release state: ${err.message}\n`);
    return 2;
  }
  if (violations.length) {
    for (const v of violations) process.stderr.write(`${v.rule} ${v.where}: ${v.message}\n`);
    return 1;
  }
  process.stdout.write(`release-line-state: ${args.branch} ok (kind=${kind}, RC_LINE=${rcLine})\n`);
  return 0;
};

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) process.exit(main());
