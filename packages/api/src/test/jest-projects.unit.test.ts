import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

import { NO_DB_TEST_FILES } from './no-db-test-files';

const apiRoot = path.resolve(__dirname, '../..');
const jestBin = require.resolve('jest/bin/jest');

function listTests(project: string): string[] {
  const stdout = execFileSync(process.execPath, [jestBin, '--listTests', '--json', '--selectProjects', project], {
    cwd: apiRoot,
    env: { ...process.env, CROWI_TEST_SKIP_ANALYSIS: '0' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return (JSON.parse(stdout) as string[]).map((file) => path.relative(apiRoot, file));
}

describe('jest project membership', () => {
  it('runs every test file in exactly one project, and each no-DB file in `unit`', () => {
    const byProject = ['common', 'server', 'unit', 'redis-smoke'].map((project) => ({ project, files: listTests(project) }));
    const listed = byProject.flatMap(({ files }) => files);
    const all = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--', 'src/*.test.ts', 'common/*.test.ts'], {
      cwd: apiRoot,
      encoding: 'utf8',
    })
      .split('\n')
      .filter((file) => file !== '' && existsSync(path.join(apiRoot, file)));

    expect([...listed].sort()).toEqual(all.sort());
    expect(byProject.find(({ project }) => project === 'unit')?.files).toEqual(expect.arrayContaining(NO_DB_TEST_FILES));
  }, 60000);
});
