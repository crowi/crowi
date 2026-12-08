import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  approvalStatus,
  approvalsIn,
  BUDGET_PATH,
  checkJobTimeouts,
  loosenings,
  parseJobTimeouts,
  stepReport,
  testFileDurations,
  validateBudget,
  WORKFLOW_PATH,
} from './ci-budget.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const budget = () => ({
  jobTimeoutMinutes: 20,
  testStepMinutes: { warn: 9, fail: 15 },
  testFileSeconds: { warn: 120, allowances: { 'packages/api/slow.test.ts': 300 } },
  approvers: ['sotarok'],
});

describe('the committed budget', () => {
  test('is well formed', () => {
    const committed = JSON.parse(fs.readFileSync(path.join(root, BUDGET_PATH), 'utf8'));
    assert.deepEqual(validateBudget(committed), []);
  });

  test('every job in ci.yml stays within it', () => {
    const committed = JSON.parse(fs.readFileSync(path.join(root, BUDGET_PATH), 'utf8'));
    assert.deepEqual(checkJobTimeouts(fs.readFileSync(path.join(root, WORKFLOW_PATH), 'utf8'), committed), []);
  });
});

describe('validateBudget', () => {
  test('rejects a step failure line at or past the job timeout', () => {
    const b = budget();
    b.testStepMinutes.fail = 20;
    assert.match(validateBudget(b).join('\n'), /below jobTimeoutMinutes/);
  });

  test('rejects an empty approver list', () => {
    const b = budget();
    b.approvers = [];
    assert.match(validateBudget(b).join('\n'), /approvers/);
  });
});

describe('loosenings', () => {
  test('lists raised limits, new or raised allowances and new approvers', () => {
    const next = budget();
    next.jobTimeoutMinutes = 30;
    next.testStepMinutes.fail = 18;
    next.testFileSeconds.allowances['packages/api/slow.test.ts'] = 400;
    next.testFileSeconds.allowances['packages/api/new.test.ts'] = 200;
    next.approvers.push('someone');
    assert.deepEqual(loosenings(budget(), next), [
      'jobTimeoutMinutes raised from 20 to 30',
      'testStepMinutes.fail raised from 15 to 18',
      'the line for packages/api/slow.test.ts raised from 300 to 400',
      'the line for packages/api/new.test.ts raised from 120 to 200',
      'approver added: someone',
    ]);
  });

  test('compares allowances by the effective line: adding one below the default tightens', () => {
    const next = budget();
    next.testFileSeconds.allowances['packages/api/fast.test.ts'] = 60;
    assert.deepEqual(loosenings(budget(), next), []);
  });

  test('removing an allowance below the default loosens', () => {
    const prev = budget();
    prev.testFileSeconds.allowances['packages/api/fast.test.ts'] = 60;
    assert.deepEqual(loosenings(prev, budget()), ['the line for packages/api/fast.test.ts raised from 60 to 120']);
  });

  test('does not list tightening: lower limits, removed allowances or approvers', () => {
    const next = budget();
    next.jobTimeoutMinutes = 18;
    next.testFileSeconds.warn = 90;
    next.testFileSeconds.allowances = {};
    assert.deepEqual(loosenings(budget(), next), []);
  });

  test('treats a removed or malformed budget as loosening', () => {
    assert.equal(loosenings(budget(), null).length, 1);
    assert.equal(loosenings(budget(), { jobTimeoutMinutes: 20 }).length, 1);
  });
});

describe('parseJobTimeouts / checkJobTimeouts', () => {
  const workflow = [
    'on:',
    '  push:',
    'jobs:',
    '  test:',
    '    timeout-minutes: 20',
    '    steps:',
    '      - run: echo',
    '        timeout-minutes: 99',
    '  build: # comment',
    '    runs-on: ubuntu-latest',
    '  slow:',
    '    timeout-minutes: 45',
  ].join('\n');

  test('reads job-level timeouts only, not step-level ones', () => {
    assert.deepEqual(
      [...parseJobTimeouts(workflow)],
      [
        ['test', 20],
        ['build', null],
        ['slow', 45],
      ],
    );
  });

  test('rejects a job written on one line or with a non-literal timeout', () => {
    const text = [
      'jobs:',
      '  ok: &anchor',
      '    timeout-minutes: 20',
      '  inline: {runs-on: ubuntu-latest, timeout-minutes: 360}',
      '  expr:',
      '    timeout-minutes: ${{ inputs.minutes }}',
    ].join('\n');
    assert.deepEqual(checkJobTimeouts(text, budget()), [
      'job "inline" must be written in block style with a literal timeout-minutes, so its timeout can be checked',
      'job "expr" must be written in block style with a literal timeout-minutes, so its timeout can be checked',
    ]);
  });

  test('keeps reading jobs after a comment at column 0, and reads quoted job ids', () => {
    const text = [
      'jobs:',
      '  ok:',
      '    timeout-minutes: 20',
      '# a comment written at the start of the line',
      '  after-comment:',
      '    timeout-minutes: 360',
      "  'quoted':",
      '    runs-on: ubuntu-latest',
      '  "quoted-inline": {timeout-minutes: 360}',
    ].join('\n');
    assert.deepEqual(checkJobTimeouts(text, budget()), [
      'job "after-comment" sets timeout-minutes: 360, above the budget of 20',
      'job "quoted" sets no timeout-minutes (budget: 20)',
      'job "quoted-inline" must be written in block style with a literal timeout-minutes, so its timeout can be checked',
    ]);
  });

  test('flags jobs without a timeout and jobs above the budget', () => {
    assert.deepEqual(checkJobTimeouts(workflow, budget()), [
      'job "build" sets no timeout-minutes (budget: 20)',
      'job "slow" sets timeout-minutes: 45, above the budget of 20',
    ]);
  });
});

describe('approvalStatus', () => {
  const prevText = JSON.stringify(budget());
  const loosened = () => {
    const next = budget();
    next.jobTimeoutMinutes = 25;
    return JSON.stringify(next);
  };

  test('passes a change that only tightens', () => {
    const next = budget();
    next.testStepMinutes.warn = 8;
    assert.equal(approvalStatus({ prevText, nextText: JSON.stringify(next), commitMessages: '' }).ok, true);
  });

  test('rejects loosening without an approval line', () => {
    const status = approvalStatus({ prevText, nextText: loosened(), commitMessages: 'ci: raise the limit\n' });
    assert.equal(status.ok, false);
    assert.deepEqual(status.loosened, ['jobTimeoutMinutes raised from 20 to 25']);
  });

  test('accepts loosening approved by an approver of the previous budget', () => {
    const commitMessages = 'ci: raise the limit\n\nCI-Budget-Approved-By: sotarok\n';
    assert.equal(approvalStatus({ prevText, nextText: loosened(), commitMessages }).ok, true);
  });

  test('ignores approval by a name the change itself adds', () => {
    const next = budget();
    next.jobTimeoutMinutes = 25;
    next.approvers.push('agent');
    const status = approvalStatus({ prevText, nextText: JSON.stringify(next), commitMessages: 'CI-Budget-Approved-By: agent' });
    assert.equal(status.ok, false);
  });

  test('needs no approval for the first budget file', () => {
    assert.equal(approvalStatus({ prevText: null, nextText: prevText, commitMessages: '' }).ok, true);
  });

  test('rejects deleting the budget file', () => {
    assert.equal(approvalStatus({ prevText, nextText: null, commitMessages: '' }).ok, false);
  });

  test('approvalsIn reads the line anywhere in a squashed message', () => {
    assert.deepEqual(approvalsIn('feat: x (#1)\n\n* ci: raise\n\nCI-Budget-Approved-By: sotarok\n'), ['sotarok']);
  });
});

describe('check-approval against a git history', () => {
  const script = path.join(root, 'scripts/ci-budget.mjs');
  // A git hook (pre-push runs this file) exports GIT_DIR, and git prefers it
  // over cwd: without dropping it, the fixture's `git init` re-initialises the
  // real repository and marks its shared config bare. Same list as
  // .claude/scripts/git-test-env.sh.
  const gitEnv = { ...process.env };
  for (const name of [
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
  ]) {
    delete gitEnv[name];
  }
  const sh = (cwd, cmd, args) => execFileSync(cmd, args, { cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  function withRepo(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-budget-git-'));
    try {
      sh(dir, 'git', ['init', '-q', '-b', 'main']);
      sh(dir, 'git', ['config', 'user.email', 'test@example.com']);
      sh(dir, 'git', ['config', 'user.name', 'test']);
      sh(dir, 'git', ['config', 'commit.gpgsign', 'false']);
      fs.mkdirSync(path.join(dir, '.github'));
      const commit = (b, message) => {
        fs.writeFileSync(path.join(dir, BUDGET_PATH), JSON.stringify(b));
        sh(dir, 'git', ['add', '.']);
        sh(dir, 'git', ['commit', '-q', '--no-verify', '-m', message]);
        return sh(dir, 'git', ['rev-parse', 'HEAD']);
      };
      const first = commit(budget(), 'add the budget');
      sh(dir, 'git', ['update-ref', 'refs/remotes/origin/main', first]);
      return fn({ dir, first, commit });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  const check = (dir, base, head) => spawnSync('node', [script, 'check-approval', base, head], { cwd: dir, env: gitEnv, encoding: 'utf8' });

  test('falls back to the branch point with main when the base is all zeros or missing', () => {
    withRepo(({ dir, commit }) => {
      const loose = budget();
      loose.jobTimeoutMinutes = 30;
      const head = commit(loose, 'ci: raise the limit');
      for (const base of ['0000000000000000000000000000000000000000', 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef']) {
        const result = check(dir, base, head);
        assert.equal(result.status, 1, result.stdout);
        assert.match(result.stdout, /branch point with origin\/main/);
        assert.match(result.stdout, /without approval/);
      }
    });
  });

  test('fails on main when the replaced commit is missing, instead of comparing nothing', () => {
    withRepo(({ dir, commit }) => {
      const loose = budget();
      loose.jobTimeoutMinutes = 30;
      const head = commit(loose, 'ci: raise the limit');
      sh(dir, 'git', ['update-ref', 'refs/remotes/origin/main', head]);
      const result = check(dir, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', head);
      assert.equal(result.status, 1, result.stdout);
      assert.match(result.stdout, /found no base commit/);
    });
  });

  test('passes a loosening carrying an approval line', () => {
    withRepo(({ dir, first, commit }) => {
      const loose = budget();
      loose.jobTimeoutMinutes = 30;
      const head = commit(loose, 'ci: raise the limit\n\nCI-Budget-Approved-By: sotarok');
      assert.equal(check(dir, first, head).status, 0);
    });
  });
});

describe('stepReport', () => {
  const files = [
    { file: 'packages/api/slow.test.ts', seconds: 250 },
    { file: 'packages/api/new.test.ts', seconds: 130 },
    { file: 'packages/api/fast.test.ts', seconds: 5 },
  ];

  test('stays quiet within the warning line', () => {
    const report = stepReport({ label: 'api 1/2', elapsedSeconds: 8 * 60, budget: budget() });
    assert.equal(report.failed, false);
    assert.deepEqual(report.annotations, []);
  });

  test('warns past the warning line without failing', () => {
    const report = stepReport({ label: 'api 1/2', elapsedSeconds: 10 * 60, budget: budget() });
    assert.equal(report.failed, false);
    assert.equal(report.annotations[0].level, 'warning');
  });

  test('fails past the failure line and says not to raise the limit', () => {
    const report = stepReport({ label: 'api 1/2', elapsedSeconds: 16 * 60, budget: budget() });
    assert.equal(report.failed, true);
    assert.equal(report.annotations[0].level, 'error');
    assert.match(report.annotations[0].message, /deliberate/);
  });

  test('warns on a file over the default line but not on one within its allowance', () => {
    const report = stepReport({ label: 'api 1/2', elapsedSeconds: 60, budget: budget(), files });
    assert.deepEqual(
      report.annotations.map((a) => a.file),
      ['packages/api/new.test.ts'],
    );
    assert.match(report.summary, /\| `packages\/api\/new.test.ts` \| 130 \(over\) \| 120 \|/);
  });
});

test('testFileDurations makes paths repo-relative and sorts slowest first', () => {
  const durations = testFileDurations(
    {
      testResults: [
        { name: '/work/crowi/packages/api/a.test.ts', startTime: 0, endTime: 2000 },
        { name: '/work/crowi/packages/api/b.test.ts', startTime: 0, endTime: 9000 },
      ],
    },
    '/work/crowi',
  );
  assert.deepEqual(durations, [
    { file: 'packages/api/b.test.ts', seconds: 9 },
    { file: 'packages/api/a.test.ts', seconds: 2 },
  ]);
});

test('testFileDurations cuts paths from another machine at the workspace folder', () => {
  const durations = testFileDurations(
    { testResults: [{ name: '/home/runner/work/crowi/crowi/packages/api/a.test.ts', startTime: 0, endTime: 1000 }] },
    '/Users/me/crowi',
  );
  assert.equal(durations[0].file, 'packages/api/a.test.ts');
});
