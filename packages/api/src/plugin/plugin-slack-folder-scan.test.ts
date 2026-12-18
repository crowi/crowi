import type { CrowiPlugin } from '@crowi/plugin-api';
import { resolveFolderCount } from '@crowi/plugin-slack';
import { createPluginContext, type PluginLookup } from './plugin-context';

const lookup: PluginLookup = {
  getLoadedPlugin: () => undefined,
  getOrCreateStateCell: (_name, initial) => {
    let current = initial;
    return { get: () => current, withValue: async (fn) => fn(current), set: (next) => void (current = next) };
  },
};

describe('resolveFolderCount against a real MongoDB through the plugin model boundary', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const setup = require('src/test/setup') as typeof import('src/test/setup');
  const fixtures = require('src/test/authorization-fixtures') as typeof import('src/test/authorization-fixtures');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const PREFIX = '/ac-slack-folder';
  const plugin = { name: '@crowi/plugin-slack', version: '0.0.0', modelAccess: ['Page'] } as CrowiPlugin;

  const clean = () => fixtures.collectionOf('pages').deleteMany({ path: { $regex: `^${PREFIX}` } });
  const count = (folder: string) => resolveFolderCount(createPluginContext(plugin, setup.crowi, lookup), folder);
  const everyoneReadable = { grant: 1, status: 'published', redirectTo: null };

  beforeEach(clean);
  afterAll(clean);

  it('counts only live pages below the folder, ignoring rows the page model never wrote these fields on', async () => {
    const other = fixtures.newId();
    await fixtures.insertRawPage({ path: `${PREFIX}/a/legacy`, grant: 1 });
    await fixtures.insertRawPage({ path: `${PREFIX}/a/published`, ...everyoneReadable });
    await fixtures.insertRawPage({ path: `${PREFIX}/a/deep/er/page`, ...everyoneReadable });
    await fixtures.insertRawPage({ path: `${PREFIX}/a/deep/portal/`, ...everyoneReadable });
    await fixtures.insertRawPage({ path: `${PREFIX}/a/draft`, ...everyoneReadable, status: 'draft' });
    await fixtures.insertRawPage({ path: `${PREFIX}/a/renaming`, ...everyoneReadable, status: 'renaming' });
    await fixtures.insertRawPage({ path: `${PREFIX}/a/moved`, ...everyoneReadable, redirectTo: `${PREFIX}/elsewhere` });
    await fixtures.insertRawPage({ path: `${PREFIX}/a/marked`, ...everyoneReadable, accessPolicyTransition: { operationId: other } });
    await fixtures.insertRawPage({ path: `${PREFIX}/a/history-marked`, ...everyoneReadable, historyTransition: { operationId: other } });
    await fixtures.insertRawPage({ path: `${PREFIX}/a`, ...everyoneReadable });
    await fixtures.insertRawPage({ path: `${PREFIX}/a/`, ...everyoneReadable });
    await fixtures.insertRawPage({ path: `${PREFIX}/a2/sibling`, ...everyoneReadable });
    await fixtures.insertRawPage({ path: `${PREFIX}/a/owner-only`, ...everyoneReadable, grant: 4 });

    expect(await count(`${PREFIX}/a/`)).toBe(4);
  });

  it('keeps scanning across 50-row batches past restricted pages and stops above the limit', async () => {
    for (let i = 0; i < 52; i++) {
      await fixtures.insertRawPage({ path: `${PREFIX}/b/a${String(i).padStart(2, '0')}`, ...everyoneReadable, grant: 4 });
    }
    await fixtures.insertRawPage({ path: `${PREFIX}/b/z1`, ...everyoneReadable });
    await fixtures.insertRawPage({ path: `${PREFIX}/b/z2`, ...everyoneReadable });
    expect(await count(`${PREFIX}/b/`)).toBe(2);

    for (let i = 0; i < 12; i++) {
      await fixtures.insertRawPage({ path: `${PREFIX}/c/p${String(i).padStart(2, '0')}`, ...everyoneReadable });
    }
    expect(await count(`${PREFIX}/c/`)).toBe(11);
    expect(await count(`${PREFIX}/none/`)).toBe(0);
  });
});
