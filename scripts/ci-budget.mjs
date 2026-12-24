#!/usr/bin/env node
// CI time budget (.github/ci-budget.json): the checks CI runs against it and
// the loosening rule Claude Code's write hooks share.
//
//   node scripts/ci-budget.mjs guidance
//   node scripts/ci-budget.mjs check-config
//   node scripts/ci-budget.mjs check-approval <base sha> <head sha>
//   node scripts/ci-budget.mjs check-step <label> [jest json file]
//
// check-step reads the step's start time (epoch seconds) from
// CI_BUDGET_TEST_START, which a step before the tests sets.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const BUDGET_PATH = '.github/ci-budget.json';
export const WORKFLOW_PATH = '.github/workflows/ci.yml';
export const APPROVAL_TRAILER = 'CI-Budget-Approved-By';

export const GUIDANCE = `The CI time budget (${BUDGET_PATH}) is a deliberate limit that keeps a full CI run under 15 minutes. Raising it is not the fix for a slow run.

What to do instead:
1. Find what got slower: the job summary lists each test step's time and the slowest api and web test files.
2. Make the slow tests cheaper: wait for a condition instead of sleeping for a fixed time, build shared fixtures once per file (beforeAll) instead of once per test, and drop cases that repeat what another test already covers.
3. Split a large test file. Jest gives each shard whole files, so one huge file cannot be balanced across the shards.
4. If the suite has really outgrown the runners, add a shard to the test-api matrix instead of raising a limit.

Raising a limit or adding a file allowance is the maintainer's decision. Ask them. The commit that does it needs a "${APPROVAL_TRAILER}: <approver>" line naming one of the budget's approvers, and AI coding agents are blocked from loosening the file.`;

const isPositiveNumber = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0;

/** Returns the problems with a budget object; empty when it is well formed. */
export function validateBudget(budget) {
  const errors = [];
  if (!budget || typeof budget !== 'object') return ['the budget is not a JSON object'];
  const { jobTimeoutMinutes, testStepMinutes, testFileSeconds, approvers } = budget;
  if (!isPositiveNumber(jobTimeoutMinutes)) errors.push('jobTimeoutMinutes must be a positive number');
  if (!isPositiveNumber(testStepMinutes?.warn) || !isPositiveNumber(testStepMinutes?.fail)) {
    errors.push('testStepMinutes.warn and testStepMinutes.fail must be positive numbers');
  } else {
    if (testStepMinutes.warn >= testStepMinutes.fail) errors.push('testStepMinutes.warn must be below testStepMinutes.fail');
    if (isPositiveNumber(jobTimeoutMinutes) && testStepMinutes.fail >= jobTimeoutMinutes) {
      errors.push('testStepMinutes.fail must be below jobTimeoutMinutes, so the explained failure comes before the job timeout');
    }
  }
  if (!isPositiveNumber(testFileSeconds?.warn)) errors.push('testFileSeconds.warn must be a positive number');
  const allowances = testFileSeconds?.allowances ?? {};
  if (typeof allowances !== 'object' || Array.isArray(allowances)) {
    errors.push('testFileSeconds.allowances must be an object');
  } else {
    for (const [file, seconds] of Object.entries(allowances)) {
      if (!isPositiveNumber(seconds)) errors.push(`testFileSeconds.allowances["${file}"] must be a positive number`);
    }
  }
  if (!Array.isArray(approvers) || approvers.length === 0 || !approvers.every((a) => typeof a === 'string' && a.trim())) {
    errors.push('approvers must be a non-empty list of names');
  }
  return errors;
}

/**
 * Lists every way `next` is looser than `prev`. Tightening is not listed. A
 * missing or malformed `next` counts as loosening, since it removes the limits.
 */
export function loosenings(prev, next) {
  if (!next || validateBudget(next).length > 0) return ['the budget file is removed or malformed'];
  const found = [];
  const raised = (label, before, after) => {
    if (isPositiveNumber(before) && after > before) found.push(`${label} raised from ${before} to ${after}`);
  };
  raised('jobTimeoutMinutes', prev.jobTimeoutMinutes, next.jobTimeoutMinutes);
  raised('testStepMinutes.warn', prev.testStepMinutes?.warn, next.testStepMinutes.warn);
  raised('testStepMinutes.fail', prev.testStepMinutes?.fail, next.testStepMinutes.fail);
  raised('testFileSeconds.warn', prev.testFileSeconds?.warn, next.testFileSeconds.warn);
  // A file's line is its allowance, or the default line when it has none, so
  // adding or removing an allowance is compared by that effective line.
  const prevAllowances = prev.testFileSeconds?.allowances ?? {};
  const nextAllowances = next.testFileSeconds.allowances ?? {};
  for (const file of new Set([...Object.keys(prevAllowances), ...Object.keys(nextAllowances)])) {
    raised(
      `the line for ${file}`,
      prevAllowances[file] ?? prev.testFileSeconds?.warn,
      nextAllowances[file] ?? next.testFileSeconds.warn,
    );
  }
  for (const name of next.approvers) {
    if (!(prev.approvers ?? []).includes(name)) found.push(`approver added: ${name}`);
  }
  return found;
}

/**
 * Maps each job id in a workflow file to its `timeout-minutes`: a number, null
 * when unset, or 'unreadable' for a job written on one line (flow style or an
 * alias), whose timeout this line-based reader cannot see.
 */
export function parseJobTimeouts(workflowText) {
  const jobs = new Map();
  let inJobs = false;
  let current = null;
  for (const line of workflowText.split('\n')) {
    // A comment's indentation carries no structure in YAML.
    if (/^\s*(#.*)?$/.test(line)) continue;
    if (/^\S/.test(line)) {
      inJobs = /^jobs:\s*$/.test(line);
      current = null;
      continue;
    }
    if (!inJobs) continue;
    if (/^ {2}\S/.test(line)) {
      // A job key, quoted or not. Any other line at this depth is something
      // this reader cannot follow, so it is kept as an unreadable job.
      const job = line.match(/^ {2}(?:'([^']+)'|"([^"]+)"|([A-Za-z0-9_-]+)):(\s.*)?$/);
      current = job ? (job[1] ?? job[2] ?? job[3]) : line.trim();
      jobs.set(current, job && /^\s*(&[\w-]+)?\s*(#.*)?$/.test(job[4] ?? '') ? null : 'unreadable');
      continue;
    }
    const timeout = current && jobs.get(current) !== 'unreadable' && line.match(/^ {4}timeout-minutes:(.*)$/);
    if (timeout) {
      const value = timeout[1].match(/^\s*(\d+)\s*(#.*)?$/);
      jobs.set(current, value ? Number(value[1]) : 'unreadable');
    }
  }
  return jobs;
}

/** Returns the problems with the workflow's job timeouts against the budget. */
export function checkJobTimeouts(workflowText, budget) {
  const jobs = parseJobTimeouts(workflowText);
  if (jobs.size === 0) return [`no jobs found in ${WORKFLOW_PATH}`];
  const errors = [];
  for (const [job, minutes] of jobs) {
    if (minutes === null) errors.push(`job "${job}" sets no timeout-minutes (budget: ${budget.jobTimeoutMinutes})`);
    else if (minutes === 'unreadable') {
      errors.push(`job "${job}" must be written in block style with a literal timeout-minutes, so its timeout can be checked`);
    } else if (minutes > budget.jobTimeoutMinutes) {
      errors.push(`job "${job}" sets timeout-minutes: ${minutes}, above the budget of ${budget.jobTimeoutMinutes}`);
    }
  }
  return errors;
}

/** The approver names that `CI-Budget-Approved-By:` lines in these commit messages give. */
export function approvalsIn(commitMessages) {
  const names = [];
  const re = new RegExp(`^${APPROVAL_TRAILER}:\\s*(\\S+)\\s*$`, 'gim');
  for (const match of commitMessages.matchAll(re)) names.push(match[1]);
  return names;
}

/**
 * Decides whether a change from `prevText` to `nextText` (the budget file's
 * contents; null when absent) is allowed. A budget file that did not exist
 * before is the first one and needs no approval.
 */
export function approvalStatus({ prevText, nextText, commitMessages }) {
  if (prevText === null) return { ok: true, loosened: [] };
  const prev = JSON.parse(prevText);
  let next = null;
  try {
    next = nextText === null ? null : JSON.parse(nextText);
  } catch {}
  const loosened = loosenings(prev, next);
  if (loosened.length === 0) return { ok: true, loosened };
  const approvedBy = approvalsIn(commitMessages).find((name) => (prev.approvers ?? []).includes(name));
  return { ok: Boolean(approvedBy), loosened, approvedBy: approvedBy ?? null, approvers: prev.approvers ?? [] };
}

// A result read outside the checkout it came from (a downloaded CI artifact)
// names paths on the CI machine, so those are cut at the workspace folder.
const toRepoPath = (file, root) => {
  const relative = (path.isAbsolute(file) ? path.relative(root, file) : file).split(path.sep).join('/');
  if (!relative.startsWith('../')) return relative;
  const match = relative.match(/\/((?:packages|apps)\/.*)$/);
  return match ? match[1] : relative;
};

/** Per-file durations from jest's --json output, slowest first. */
export function testFileDurations(jestResult, root) {
  return (jestResult.testResults ?? [])
    .filter((r) => typeof r.startTime === 'number' && typeof r.endTime === 'number')
    .map((r) => ({ file: toRepoPath(r.name, root), seconds: (r.endTime - r.startTime) / 1000 }))
    .sort((a, b) => b.seconds - a.seconds);
}

const minutes = (seconds) => `${(seconds / 60).toFixed(1)} min`;

/**
 * Builds the step report: the summary markdown, the annotations to print, and
 * whether the step is over its failure limit.
 */
export function stepReport({ label, elapsedSeconds, budget, files = null }) {
  const { warn, fail } = budget.testStepMinutes;
  const annotations = [];
  let status = 'within budget';
  if (elapsedSeconds > fail * 60) {
    status = `**over the ${fail} min limit**`;
    annotations.push({
      level: 'error',
      message: `${label}: the tests took ${minutes(elapsedSeconds)}, over the ${fail} min CI time budget. The limit is deliberate; make the tests cheaper instead of raising it. Run \`node scripts/ci-budget.mjs guidance\` or read ${BUDGET_PATH}.`,
    });
  } else if (elapsedSeconds > warn * 60) {
    status = `over the ${warn} min warning line`;
    annotations.push({
      level: 'warning',
      message: `${label}: the tests took ${minutes(elapsedSeconds)}, over the ${warn} min warning line of the CI time budget (failure at ${fail} min). See the slowest files in the job summary.`,
    });
  }
  const lines = [`### CI time budget: ${label}`, '', `Tests took ${minutes(elapsedSeconds)}: ${status} (warning ${warn} min, failure ${fail} min).`];
  if (files) {
    const { warn: fileWarn, allowances = {} } = budget.testFileSeconds;
    const limitFor = (file) => allowances[file] ?? fileWarn;
    for (const { file, seconds } of files) {
      if (seconds > limitFor(file)) {
        annotations.push({
          level: 'warning',
          file,
          message: `${file} took ${Math.round(seconds)}s, over its ${limitFor(file)}s line in the CI time budget. Make it cheaper or split it; see ${BUDGET_PATH}.`,
        });
      }
    }
    lines.push('', '| Slowest test files | Seconds | Line |', '| --- | ---: | ---: |');
    for (const { file, seconds } of files.slice(0, 10)) {
      const over = seconds > limitFor(file) ? ' (over)' : '';
      lines.push(`| \`${file}\` | ${Math.round(seconds)}${over} | ${limitFor(file)} |`);
    }
  }
  return { summary: `${lines.join('\n')}\n`, annotations, failed: elapsedSeconds > fail * 60 };
}

const escapeAnnotation = (text) => text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');

function printAnnotation({ level, file, message }) {
  const props = [file ? `file=${file}` : null, 'title=CI time budget'].filter(Boolean).join(',');
  console.log(`::${level} ${props}::${escapeAnnotation(message)}`);
}

function readBudget(root) {
  const budget = JSON.parse(fs.readFileSync(path.join(root, BUDGET_PATH), 'utf8'));
  const errors = validateBudget(budget);
  if (errors.length > 0) throw new Error(`${BUDGET_PATH} is malformed:\n- ${errors.join('\n- ')}`);
  return budget;
}

const gitShow = (root, sha, file) => {
  try {
    return execFileSync('git', ['show', `${sha}:${file}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
};

const git = (root, args) => {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
};

/**
 * The commit to compare with: the given one when this checkout has it. A
 * branch's first push has none (all zeros) and a force push can leave it
 * unreachable, so either way the branch point with main stands in; skipping
 * the check there would let a loosening through unreviewed.
 */
function resolveBase(root, givenBase, head) {
  const newBranch = !givenBase || /^0+$/.test(givenBase);
  if (!newBranch && git(root, ['cat-file', '-e', `${givenBase}^{commit}`]) !== null) return givenBase;
  const mergeBase = git(root, ['merge-base', 'origin/main', head]);
  // On main itself the branch point is the pushed commit, which compares
  // nothing: a replaced commit there cannot be checked, so it fails.
  if (!mergeBase || (!newBranch && mergeBase === git(root, ['rev-parse', `${head}^{commit}`]))) return null;
  console.log(`ci-budget: comparing with the branch point with origin/main (${mergeBase})`);
  return mergeBase;
}

function main(argv) {
  const root = process.cwd();
  const [command, ...args] = argv;
  switch (command) {
    case 'guidance':
      console.log(GUIDANCE);
      return 0;
    case 'check-config': {
      const budget = readBudget(root);
      const errors = checkJobTimeouts(fs.readFileSync(path.join(root, WORKFLOW_PATH), 'utf8'), budget);
      if (errors.length === 0) {
        console.log(`ci-budget: every job in ${WORKFLOW_PATH} is within ${budget.jobTimeoutMinutes} min`);
        return 0;
      }
      console.log(`ci-budget: ${WORKFLOW_PATH} does not match ${BUDGET_PATH}:\n- ${errors.join('\n- ')}\n\n${GUIDANCE}`);
      return 1;
    }
    case 'check-approval': {
      const [givenBase, head] = args;
      if (!head) {
        console.error('usage: ci-budget.mjs check-approval <base> <head>');
        return 2;
      }
      const base = resolveBase(root, givenBase, head);
      if (!base) {
        console.log(`ci-budget: found no base commit for ${head} (given "${givenBase ?? ''}", and no branch point with origin/main)`);
        return 1;
      }
      const commitMessages = execFileSync('git', ['log', '--format=%B', `${base}..${head}`], { cwd: root, encoding: 'utf8' });
      const status = approvalStatus({
        prevText: gitShow(root, base, BUDGET_PATH),
        nextText: gitShow(root, head, BUDGET_PATH),
        commitMessages,
      });
      if (status.loosened.length === 0) {
        console.log('ci-budget: the budget is not loosened');
        return 0;
      }
      const changes = status.loosened.map((c) => `- ${c}`).join('\n');
      if (status.ok) {
        console.log(`ci-budget: loosening approved by ${status.approvedBy}:\n${changes}`);
        return 0;
      }
      console.log(
        `ci-budget: this change loosens ${BUDGET_PATH} without approval:\n${changes}\n\nA commit in this change needs a "${APPROVAL_TRAILER}: <name>" line naming one of: ${status.approvers.join(', ')}.\n\n${GUIDANCE}`,
      );
      return 1;
    }
    case 'check-step': {
      const [label, jestJson] = args;
      const start = Number(process.env.CI_BUDGET_TEST_START);
      if (!label || !Number.isFinite(start) || start <= 0) {
        console.log('ci-budget: CI_BUDGET_TEST_START is not set (the tests did not start); skipping');
        return 0;
      }
      const budget = readBudget(root);
      let files = null;
      if (jestJson && fs.existsSync(jestJson)) {
        try {
          files = testFileDurations(JSON.parse(fs.readFileSync(jestJson, 'utf8')), root);
        } catch (error) {
          console.log(`ci-budget: could not read ${jestJson}: ${error.message}`);
        }
      }
      const report = stepReport({ label, elapsedSeconds: Date.now() / 1000 - start, budget, files });
      if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, report.summary);
      console.log(report.summary);
      for (const annotation of report.annotations) printAnnotation(annotation);
      if (report.failed) console.log(`\n${GUIDANCE}`);
      return report.failed ? 1 : 0;
    }
    default:
      console.error('usage: ci-budget.mjs guidance | check-config | check-approval <base> <head> | check-step <label> [jest json]');
      return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
