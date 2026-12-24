import { MAX_AGE_MS, perFileDbName, staleTestDbs } from './stale-test-dbs';

describe('staleTestDbs', () => {
  const now = Date.UTC(2026, 0, 2);
  const old = now - MAX_AGE_MS - 1;

  it('picks the databases of runs that ended long ago, for every package that shares the server', () => {
    const names = [
      perFileDbName('3', '0123abcd', old),
      `crowi_collab_test_1_t${old.toString(36)}_0123abcd`,
      `crowi_plugin_search_mongo_test_1_t${old.toString(36)}_0123abcd`,
    ];
    expect(staleTestDbs(names, now)).toEqual(names);
  });

  it('leaves a run in progress, names without a time, and everything that is not a per-file database', () => {
    const names = [perFileDbName('3', '0123abcd', now - 60_000), 'crowi_test_3_0123abcd', 'crowi_dev', 'crowi_e2e', 'admin', 'local', 'config'];
    expect(staleTestDbs(names, now)).toEqual([]);
  });
});
