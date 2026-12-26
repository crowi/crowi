// The wiring of the release workflows, checked as text (no YAML parser): the
// release trigger, the gate and manifest steps, the pinned action, the dist-tag
// and GitHub Release flags, and the Docker tag step. Each assertion is one
// contract the release safety rules depend on.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { describe, test } from 'node:test';
import { readPushBranches } from './check-release-line-state.mjs';
import { REPO_ROOT, stripGitEnv } from './release-line-info.mjs';

const readWorkflow = (name) => readFileSync(path.join(REPO_ROOT, '.github/workflows', name), 'utf8');

/** The text of one top-level job (from `  <job>:` to the next two-space key). */
const jobBlock = (text, job) => {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l === `  ${job}:`);
  assert.notEqual(start, -1, `job ${job} not found`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^ {2}\S/.test(lines[i]) && !lines[i].startsWith('  #')) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
};

const rcLine = () => execFileSync('bash', [path.join(REPO_ROOT, '.claude/scripts/release-line.sh'), 'rc-line'], { env: stripGitEnv(), encoding: 'utf8' }).trim();
const stepStart = (text, name) => {
  const at = text.indexOf(`- name: ${name}`);
  assert.notEqual(at, -1, `step "${name}" not found`);
  return at;
};
const activeLines = (text) => text.split('\n').filter((l) => !l.trim().startsWith('#'));

describe('release.yml', () => {
  const release = readWorkflow('release.yml');

  test('the push trigger is main and the RC line, written statically (I-5)', () => {
    const line = rcLine();
    assert.deepEqual(readPushBranches(release), line === '' ? ['main'] : ['main', line]);
  });

  test('gate runs the guard against main\'s RC_LINE and release needs it', () => {
    const gate = jobBlock(release, 'gate');
    assert.match(gate, /check-release-line-state\.mjs --branch "\$BRANCH" --rc-line-from origin\/main/);
    assert.match(gate, /permissions:\n\s+contents: read/);
    assert.match(gate, /kind: \$\{\{ steps\.guard\.outputs\.kind \}\}/);
    assert.match(gate, /rc_line: \$\{\{ steps\.guard\.outputs\.rc_line \}\}/);
    const rel = jobBlock(release, 'release');
    assert.match(rel, /needs: gate/);
    assert.match(rel, /if: needs\.gate\.outputs\.kind != ''/);
  });

  test('nothing shallow: no git fetch in the release job has --depth, and FETCH_HEAD is never read', () => {
    const rel = activeLines(jobBlock(release, 'release')).join('\n');
    for (const line of rel.split('\n').filter((l) => /git fetch/.test(l))) assert.doesNotMatch(line, /--depth/, line);
    assert.doesNotMatch(rel, /FETCH_HEAD/);
    assert.match(release.slice(release.indexOf('  release:')), /fetch-depth: 0/);
  });

  test('the manifest step passes the gate\'s rc_line and runs before the App token and changesets/action', () => {
    const manifest = stepStart(release, 'Check what this run would release');
    assert.ok(manifest < stepStart(release, 'Create bot App token'));
    assert.ok(manifest < stepStart(release, 'Create Release PR or Publish'));
    assert.ok(stepStart(release, 'Check the distribution version is free') < manifest);
    const step = release.slice(manifest, stepStart(release, 'Create bot App token'));
    assert.match(step, /RC_LINE: \$\{\{ needs\.gate\.outputs\.rc_line \}\}/);
    assert.match(step, /KIND: \$\{\{ needs\.gate\.outputs\.kind \}\}/);
    assert.match(step, /--rc-line "\$RC_LINE" --rc-line-from origin\/main/);
    assert.match(step, /--summary "\$GITHUB_STEP_SUMMARY"/);
    assert.match(step, /dev-\*:refs\/remotes\/origin\/dev-\*/);
  });

  test('branch names reach the shell through env variables only', () => {
    for (const line of activeLines(release).filter((l) => /github\.(ref_name|head_ref|base_ref)/.test(l))) {
      assert.match(line, /^\s+[A-Z_]+: \$\{\{ github\.ref_name \}\}$/, `a branch name outside an env mapping: ${line.trim()}`);
    }
  });

  test('changesets/action is pinned to a 40-digit commit and publish carries no --tag', () => {
    assert.match(release, /uses: changesets\/action@[0-9a-f]{40} # v2/);
    assert.doesNotMatch(release, /changesets\/action@v\d/);
    for (const line of activeLines(release).filter((l) => /changeset publish/.test(l))) assert.doesNotMatch(line, /--tag/);
  });

  test('the aggregate GitHub Release flags are an array that keeps a prerelease out of Latest', () => {
    assert.match(release, /FLAGS=\(--prerelease --latest=false\)/);
    assert.match(release, /FLAGS=\(--latest\)/);
    assert.match(release, /"\$\{FLAGS\[@\]\}"/);
    assert.doesNotMatch(release, /PRE_FLAG/);
  });

  test('the record takes the action\'s published-packages output through env and goes into the dist-version artifact', () => {
    const at = stepStart(release, 'Record the published packages');
    const step = release.slice(at, stepStart(release, 'Upload distribution version artifact'));
    assert.match(step, /PUBLISHED: \$\{\{ steps\.changesets\.outputs\['published-packages'\] \}\}/);
    assert.match(step, /continue-on-error: true/);
    assert.match(step, /npm-dist-tags\.mjs record --manifest "\$RUNNER_TEMP\/release-manifest\.json" --published-json "\$PUBLISHED" --out release-record\.json/);
    assert.doesNotMatch(activeLines(release).join('\n'), /publishedPackages/);
    const upload = release.slice(stepStart(release, 'Upload distribution version artifact'));
    assert.match(upload, /dist-version\.txt/);
    assert.match(upload, /release-record\.json/);
    assert.match(upload, /if-no-files-found: warn/);
    assert.ok(at < stepStart(release, 'Upload distribution version artifact'));
  });

  test('the manifest step writes its file with --out, outside the checkout, and through no pipe', () => {
    const at = stepStart(release, 'Check what this run would release');
    const step = activeLines(release.slice(at, stepStart(release, 'Create bot App token'))).join('\n');
    assert.match(step, /--out "\$RUNNER_TEMP\/release-manifest\.json"/);
    assert.doesNotMatch(step, /\|\s*tee|release-manifest\.mjs[^\n]*\|/);
  });
});

describe('ci.yml and release-line-state.yml', () => {
  test('ci.yml runs on every dev-N.M line by glob and names none of them', () => {
    const ci = readWorkflow('ci.yml');
    assert.match(ci, /push:\n\s+branches: \[[^\]]*'dev-\[0-9\]\*'[^\]]*\]/);
    assert.match(ci, /pull_request:\n\s+branches: \[[^\]]*'dev-\[0-9\]\*'[^\]]*\]/);
    assert.doesNotMatch(ci, /dev-2\.1/);
  });

  test('release-line-state.yml has no paths-ignore, runs on main and the lines, and calls the guard from main\'s RC_LINE', () => {
    const wf = readWorkflow('release-line-state.yml');
    assert.doesNotMatch(activeLines(wf).join('\n'), /paths-ignore/);
    assert.match(wf, /push:\n\s+branches: \[main, 'dev-\[0-9\]\*'\]/);
    assert.match(wf, /pull_request:\n\s+branches: \[main, 'dev-\[0-9\]\*'\]/);
    assert.match(wf, /types: \[opened, synchronize, reopened, ready_for_review, converted_to_draft\]/, 'marking a draft ready runs the check');
    assert.match(wf, /if: \$\{\{ !\(github\.event_name == 'pull_request' && github\.event\.pull_request\.draft && startsWith\(github\.head_ref, 'dev-'\)\) \}\}/, 'only a line\'s draft PR is skipped');
    assert.match(wf, /check-release-line-state\.mjs --branch "\$BRANCH" --rc-line-from origin\/main/);
    assert.match(wf, /BRANCH: \$\{\{ github\.event_name == 'pull_request' && github\.base_ref \|\| github\.ref_name \}\}/);
    assert.match(wf, /permissions:\n\s+contents: read/);
  });

  test('release-line-state.yml sets a timeout inside the CI time budget', () => {
    const wf = readWorkflow('release-line-state.yml');
    const timeout = Number(/timeout-minutes: (\d+)/.exec(wf)?.[1]);
    const budget = JSON.parse(readFileSync(path.join(REPO_ROOT, '.github/ci-budget.json'), 'utf8')).jobTimeoutMinutes;
    assert.ok(Number.isInteger(timeout) && timeout > 0 && timeout <= budget, `timeout-minutes ${timeout} must be within ${budget}`);
  });

  test('the CI time budget config check passes', () => {
    const out = execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts/ci-budget.mjs'), 'check-config'], { cwd: REPO_ROOT, env: stripGitEnv(), encoding: 'utf8' });
    assert.match(out, /within/);
  });
});

describe('docker.yml', () => {
  test('the npm dist-tag check is read-only, can go red, and nothing waits for it', () => {
    const docker = readWorkflow('docker.yml');
    const job = jobBlock(docker, 'npm-dist-tags');
    assert.match(job, /needs: resolve/);
    assert.match(job, /if: github\.event_name == 'workflow_run' && needs\.resolve\.outputs\.should-build == 'true'/);
    assert.doesNotMatch(job, /continue-on-error/);
    assert.doesNotMatch(job, /id-token|write/);
    assert.match(job, /npm-dist-tags\.mjs verify --record dist-version\/release-record\.json/);
    for (const other of ['build', 'build-web', 'merge', 'announce']) {
      const needs = /needs: (.+)/.exec(jobBlock(docker, other))?.[1] ?? '';
      assert.doesNotMatch(needs, /npm-dist-tags/, `${other} must not wait for the npm dist-tag check`);
    }
  });

  test('resolve accepts only a successful Release that a push or a manual run started in this repository', () => {
    const resolve = jobBlock(readWorkflow('docker.yml'), 'resolve');
    const condition = /^ {4}if: >-\n((?: {6}.*\n)+)/m.exec(resolve)?.[1].replace(/\s+/g, ' ').trim();
    assert.equal(
      condition,
      "github.event_name == 'workflow_dispatch' || " +
        "(github.event.workflow_run.conclusion == 'success' && " +
        "(github.event.workflow_run.event == 'push' || github.event.workflow_run.event == 'workflow_dispatch') && " +
        'github.event.workflow_run.head_repository.id == github.event.repository.id)',
    );
    assert.doesNotMatch(readWorkflow('docker.yml'), /allow-unsafe-pr-checkout/);
  });

  test('resolve tells "no artifact" from a failed listing or download: only a listing without it skips the build', () => {
    const resolve = jobBlock(readWorkflow('docker.yml'), 'resolve');
    assert.doesNotMatch(activeLines(resolve).join('\n'), /continue-on-error/);
    assert.match(resolve, /npm-dist-tags\.mjs find-artifact --list "\$RUNNER_TEMP\/artifacts\.json" --name dist-version --head-sha "\$RUN_HEAD_SHA"/);
    assert.match(resolve, /if: github\.event_name == 'workflow_run' && steps\.find\.outputs\.present == 'true'/);
    assert.match(resolve, /PRESENT: \$\{\{ steps\.find\.outputs\.present \}\}/);
    assert.doesNotMatch(resolve, /DOWNLOAD_OUTCOME/);
    assert.match(resolve, /for wait in \d+ \d+ \d+; do\n\s+if gh api "repos\/\$GITHUB_REPOSITORY\/actions\/runs\/\$RUN_ID\/artifacts/, 'the listing is retried');
    assert.match(resolve, /could not list the artifacts of Release run \$RUN_ID after 3 tries/);
  });

  test('the merge job takes the tag rule from main and passes the existing tags', () => {
    const docker = readWorkflow('docker.yml');
    assert.equal((docker.match(/- name: Compute image tags/g) ?? []).length, 1, 'the step exists in the merge job only');
    const at = docker.indexOf('- name: Compute image tags');
    const step = docker.slice(at, at + 1600);
    assert.match(step, /git fetch --no-tags origin \+refs\/heads\/main:refs\/remotes\/origin\/main/);
    assert.match(step, /git show origin\/main:scripts\/release-tags\.mjs > "\$RUNNER_TEMP\/release-tags\.mjs"/);
    assert.match(step, /node "\$RUNNER_TEMP\/release-tags\.mjs" .*--existing-tags-from-git/);
    assert.doesNotMatch(step.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n'), /node scripts\/release-tags\.mjs/);
    const merge = jobBlock(docker, 'merge');
    assert.match(merge, /fetch-depth: 0/);
    assert.match(merge, /Compute image tags/);
  });
});
