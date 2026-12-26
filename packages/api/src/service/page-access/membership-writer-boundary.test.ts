/**
 * The guard on Roles an external provider owns sits in `membershipPreflight`, so it holds only while that
 * is the sole way to a membership write.
 */
import fs from 'node:fs';
import path from 'node:path';

const SOURCE_ROOT = path.resolve(__dirname, '..', '..');
const DEFINING_MODULES = ['models/user-authorization-state.ts', 'models/role-membership.ts'];
const ADMIN_OPERATIONS = 'service/page-access/admin-operations.ts';

const productionSources = (): { file: string; source: string }[] =>
  (fs.readdirSync(SOURCE_ROOT, { recursive: true }) as string[])
    .map((entry) => entry.split(path.sep).join('/'))
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts') && !file.endsWith('.test-d.ts') && !file.startsWith('test/'))
    .filter((file) => !DEFINING_MODULES.includes(file))
    .map((file) => ({ file, source: fs.readFileSync(path.join(SOURCE_ROOT, file), 'utf8').replace(/\/\*[\s\S]*?\*\/|(?<![:'"`])\/\/.*$/gm, '') }));

describe('membership writers', () => {
  const sources = productionSources();

  it.each(['compareAndSetRoleIds', 'addRoleMembership', 'removeRoleMembership'])('only the admin operations call %s', (name) => {
    const reference = new RegExp(`\\b${name}\\b`);
    expect(sources.filter(({ source }) => reference.test(source)).map(({ file }) => file)).toEqual([ADMIN_OPERATIONS]);
  });
});
