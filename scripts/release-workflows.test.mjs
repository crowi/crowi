// The wiring of the release workflows, checked as text (no YAML parser): the
// release trigger, the gate and manifest steps, the pinned action, the dist-tag
// and GitHub Release flags, and the Docker tag step. Each assertion is one
// contract the release safety rules depend on.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

  test('"Point latest" only runs for main while RC_LINE is empty', () => {
    const at = stepStart(release, 'Point latest at the published versions');
    const step = release.slice(at, at + 400);
    assert.match(step, /needs\.gate\.outputs\.kind == 'main'/);
    assert.match(step, /needs\.gate\.outputs\.rc_line == ''/);
  });

  test('"Point latest" keeps waiting when the registry does not list the new version yet', () => {
    // The step runs under `bash -e`: a failing `npm view` inside an assignment
    // must not end the step before the wait loop retries.
    const at = stepStart(release, 'Point latest at the published versions');
    const lines = release.slice(at).split('\n');
    const runAt = lines.findIndex((l) => l.trim() === 'run: |');
    const body = [];
    for (const l of lines.slice(runAt + 1)) {
      if (l.trim() !== '' && !l.startsWith('          ')) break;
      body.push(l.slice(10));
    }
    const dir = mkdtempSync(path.join(tmpdir(), 'point-latest-'));
    mkdirSync(path.join(dir, 'packages/api'), { recursive: true });
    writeFileSync(path.join(dir, 'packages/api/package.json'), JSON.stringify({ name: '@crowi/api', version: '9.9.9-rc.1' }));
    const bin = path.join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, 'npm'),
      `#!/bin/bash
case "$1" in
  view)
    if [ "$3" = version ]; then
      n=$(cat "${dir}/views" 2>/dev/null || echo 0); echo $((n + 1)) > "${dir}/views"
      [ "$n" -ge 1 ] || { echo 'E404' >&2; exit 1; }
      echo 9.9.9-rc.1
    else
      echo 9.9.9-rc.0
    fi ;;
  dist-tag) echo "$3" >> "${dir}/moved" ;;
esac
`,
      { mode: 0o755 },
    );
    writeFileSync(path.join(bin, 'sleep'), '#!/bin/bash\n', { mode: 0o755 });
    try {
      execFileSync('bash', ['-e', '-c', body.join('\n')], {
        cwd: dir,
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
        stdio: 'pipe',
      });
      assert.equal(readFileSync(path.join(dir, 'moved'), 'utf8').trim(), '@crowi/api@9.9.9-rc.1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
