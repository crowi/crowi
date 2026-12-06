import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../..');
const writeHook = path.join(here, 'validate-ci-budget-write.js');
const bashHook = path.join(here, 'validate-bash.js');

const budget = {
  jobTimeoutMinutes: 20,
  testStepMinutes: { warn: 9, fail: 15 },
  testFileSeconds: { warn: 120, allowances: { 'packages/api/slow.test.ts': 300 } },
  approvers: ['sotarok'],
};
const budgetText = `${JSON.stringify(budget, null, 2)}\n`;

function withBudgetFile(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-budget-hook-'));
  const file = path.join(dir, '.github', 'ci-budget.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, budgetText);
  try {
    return fn(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const run = (hook, hookInput) =>
  spawnSync('node', [hook], {
    input: JSON.stringify(hookInput),
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: repoRoot },
  });

describe('validate-ci-budget-write.js', () => {
  test('blocks an Edit that raises a limit, with the guidance', () => {
    withBudgetFile((file) => {
      const result = run(writeHook, {
        tool_name: 'Edit',
        tool_input: { file_path: file, old_string: '"fail": 15', new_string: '"fail": 18' },
      });
      assert.equal(result.status, 2);
      assert.match(result.stderr, /testStepMinutes\.fail raised from 15 to 18/);
      assert.match(result.stderr, /Make the slow tests cheaper/);
    });
  });

  test('allows an Edit that tightens', () => {
    withBudgetFile((file) => {
      const result = run(writeHook, {
        tool_name: 'Edit',
        tool_input: { file_path: file, old_string: '"warn": 9', new_string: '"warn": 8' },
      });
      assert.equal(result.status, 0);
    });
  });

  test('blocks a Write that adds an allowance', () => {
    withBudgetFile((file) => {
      const next = structuredClone(budget);
      next.testFileSeconds.allowances['packages/api/new.test.ts'] = 200;
      const result = run(writeHook, { tool_name: 'Write', tool_input: { file_path: file, content: JSON.stringify(next) } });
      assert.equal(result.status, 2);
      assert.match(result.stderr, /the line for packages\/api\/new\.test\.ts raised from 120 to 200/);
    });
  });

  test('blocks a Write that breaks the JSON', () => {
    withBudgetFile((file) => {
      const result = run(writeHook, { tool_name: 'Write', tool_input: { file_path: file, content: '{' } });
      assert.equal(result.status, 2);
    });
  });

  test('ignores other files', () => {
    const result = run(writeHook, { tool_name: 'Write', tool_input: { file_path: '/tmp/other.json', content: '{}' } });
    assert.equal(result.status, 0);
  });
});

describe('validate-bash.js and the CI time budget', () => {
  const blocked = [
    `echo '{}' > .github/ci-budget.json`,
    `jq '.jobTimeoutMinutes = 30' .github/ci-budget.json | tee .github/ci-budget.json`,
    `sed -i '' 's/20/30/' .github/ci-budget.json`,
    `git checkout origin/main -- .github/ci-budget.json`,
    `cp /tmp/looser.json .github/ci-budget.json`,
    `mv .github/ci-budget.json /tmp/gone.json`,
  ];
  for (const command of blocked) {
    test(`blocks: ${command}`, () => {
      assert.equal(run(bashHook, { tool_input: { command } }).status, 2);
    });
  }

  const allowed = [
    'cat .github/ci-budget.json',
    'jq . .github/ci-budget.json 2>/dev/null',
    'git diff origin/main -- .github/ci-budget.json',
    'git add .github/ci-budget.json scripts/ci-budget.mjs',
    'node scripts/ci-budget.mjs check-config > /tmp/out.txt',
    'cp .github/ci-budget.json /tmp/budget-copy.json',
  ];
  for (const command of allowed) {
    test(`allows: ${command}`, () => {
      assert.equal(run(bashHook, { tool_input: { command } }).status, 0);
    });
  }
});
