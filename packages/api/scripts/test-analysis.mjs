#!/usr/bin/env node
// Runs the whole-program analysis tests (src/test/analysis-test-files.js),
// each in a fresh jest process, one after the other, so no two of them share
// a machine's memory. Every file runs even when an earlier one fails; the exit
// code is non-zero when any did.
//
// CROWI_TEST_ANALYSIS_JSON_OUTPUT_FILE: when set, the jest --json results of
// all the files are merged into this one file, for `ci-budget.mjs check-step`.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const apiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { ANALYSIS_TEST_FILES } = createRequire(import.meta.url)('../src/test/analysis-test-files.js');

const mergedOutput = process.env.CROWI_TEST_ANALYSIS_JSON_OUTPUT_FILE;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crowi-analysis-tests-'));

const env = { ...process.env, TZ: 'UTC' };
delete env.DEBUG;
// The sharded run's switch; left in place it would make jest skip the very
// files this run exists for.
delete env.CROWI_TEST_SKIP_ANALYSIS;
// globalTeardown fails a CI run that did not run every Redis smoke suite,
// unless it is told to hand its coverage to a file instead. Those suites
// belong to the sharded run, so this run's coverage is thrown away.
env.CROWI_TEST_REDIS_SMOKE_COVERAGE_FILE = path.join(tmpDir, 'redis-smoke-coverage.json');

const results = [];
let failed = false;
for (const [index, file] of ANALYSIS_TEST_FILES.entries()) {
  const outputFile = path.join(tmpDir, `result-${index}.json`);
  console.log(`\n--- ${file} ---`);
  const run = spawnSync(
    process.execPath,
    [
      '--no-sparkplug',
      '--max-old-space-size=8192',
      'node_modules/jest/bin/jest.js',
      '--runInBand',
      '--runTestsByPath',
      file,
      '--json',
      '--outputFile',
      outputFile,
    ],
    { cwd: apiRoot, env, stdio: 'inherit' },
  );
  if (run.status !== 0) {
    failed = true;
    console.error(`${file}: jest exited with ${run.status ?? run.signal}`);
  }
  if (fs.existsSync(outputFile)) results.push(JSON.parse(fs.readFileSync(outputFile, 'utf8')));
}

if (mergedOutput) {
  const sum = (key) => results.reduce((total, result) => total + (result[key] ?? 0), 0);
  const merged = {
    success: !failed,
    numTotalTestSuites: sum('numTotalTestSuites'),
    numFailedTestSuites: sum('numFailedTestSuites'),
    numTotalTests: sum('numTotalTests'),
    numFailedTests: sum('numFailedTests'),
    testResults: results.flatMap((result) => result.testResults ?? []),
  };
  fs.writeFileSync(mergedOutput, JSON.stringify(merged));
}
fs.rmSync(tmpDir, { recursive: true, force: true });
process.exitCode = failed ? 1 : 0;
