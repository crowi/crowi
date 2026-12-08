import type { SearchDriver } from '@crowi/plugin-api';
import { crowi } from 'src/test/setup';
import { inspectCutoverSearchConfiguration, matchesSearchReceipt, runCutoverSearchBarrier } from './cutover-search';
import { CutoverError } from './cutover-state';

/**
 * I: the search barrier of the cutover, against the active driver of the plugin registry. Each case replaces the
 * registry this Crowi reads with one driver entry, so the barrier sees exactly the backend the case describes.
 */

const RUN_ID = 'ab'.repeat(16);

type Entry = { driverName: string; plugin: string };

function useSearch(entry: Entry | null, driver: Partial<SearchDriver> | null, listed = true): void {
  const real = crowi.getPlugins();
  const registry = {
    ...real.search,
    list: () => (entry && listed ? [{ ...entry }] : []),
    get: (name: string) => (entry && name === entry.driverName ? (driver as SearchDriver) : undefined),
  };
  jest.spyOn(crowi, 'getPlugins').mockReturnValue({ ...real, search: registry as never, active: { ...real.active, search: driver as SearchDriver | null } });
}

const ES: Entry = { driverName: 'elasticsearch', plugin: '@crowi/plugin-search-elasticsearch' };
const OS: Entry = { driverName: 'opensearch', plugin: '@crowi/plugin-search-opensearch' };
const MONGO: Entry = { driverName: 'mongo', plugin: '@crowi/plugin-search-mongo' };

describe('cutover search barrier', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  // Case: AC-18
  describe('ES/OS await rebuild、Mongo live no-rebuild、未設定none、設定済unready/unavailable/unsupported拒否', () => {
    it.each([ES, OS])('awaits the rebuild of a persistent index ($driverName) and returns its receipt', async (entry) => {
      let finished = false;
      const rebuild = jest.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        finished = true;
      });
      useSearch(entry, { supportsAuthorizationFilter: true, isIndexingAvailable: async () => true, rebuild } as never);
      const receipt = await runCutoverSearchBarrier(crowi, RUN_ID);
      expect(rebuild).toHaveBeenCalledTimes(1);
      expect(finished).toBe(true);
      expect(receipt).toMatchObject({ kind: 'rebuilt', driverName: entry.driverName, pluginName: entry.plugin });
      expect(receipt.generation).toMatch(/^[0-9a-f]{32}$/);
      expect(await matchesSearchReceipt(crowi, receipt)).toBe(true);
    });

    it('never rebuilds the live Mongo driver and records it as mongo-live', async () => {
      useSearch(MONGO, { supportsAuthorizationFilter: true } as never);
      const receipt = await runCutoverSearchBarrier(crowi, RUN_ID);
      expect(receipt).toMatchObject({ kind: 'mongo-live', driverName: 'mongo', pluginName: MONGO.plugin });
    });

    it('records none when no search driver is configured, and a later configured driver does not match that receipt', async () => {
      useSearch(null, null);
      const receipt = await runCutoverSearchBarrier(crowi, RUN_ID);
      expect(receipt).toMatchObject({ kind: 'none', driverName: null, pluginName: null });
      jest.restoreAllMocks();
      useSearch(MONGO, { supportsAuthorizationFilter: true } as never);
      expect(await matchesSearchReceipt(crowi, receipt)).toBe(false);
    });

    it('refuses a configured driver that is not ready, cannot answer, cannot filter, has no rebuild or is not in the inventory', async () => {
      const cases: Array<[Entry, Partial<SearchDriver>, boolean, string]> = [
        [ES, { supportsAuthorizationFilter: true, isIndexingAvailable: async () => false, rebuild: async () => undefined }, true, 'search-driver-not-ready'],
        [
          ES,
          {
            supportsAuthorizationFilter: true,
            isIndexingAvailable: async () => {
              throw new Error('connect ECONNREFUSED 10.0.0.1:9200');
            },
            rebuild: async () => undefined,
          },
          true,
          'search-driver-not-ready',
        ],
        [OS, { supportsAuthorizationFilter: false, rebuild: async () => undefined }, true, 'search-driver-unsupported'],
        [{ driverName: 'custom', plugin: '@acme/plugin-search' }, { supportsAuthorizationFilter: true }, true, 'search-driver-unsupported'],
        [ES, { supportsAuthorizationFilter: true, rebuild: async () => undefined }, false, 'search-driver-unresolved'],
      ];
      for (const [entry, driver, listed, code] of cases) {
        jest.restoreAllMocks();
        useSearch(entry, driver, listed);
        expect(await inspectCutoverSearchConfiguration(crowi)).toEqual({ kind: 'blocked', code });
        const thrown = await runCutoverSearchBarrier(crowi, RUN_ID).catch((err: unknown) => err);
        expect(thrown).toBeInstanceOf(CutoverError);
        expect(thrown).toMatchObject({ code: 'search-barrier-failed' });
        expect(JSON.stringify(thrown)).not.toContain('ECONNREFUSED');
      }
    });

    it('fails the barrier without the driver message when the rebuild rejects', async () => {
      useSearch(ES, {
        supportsAuthorizationFilter: true,
        isIndexingAvailable: async () => true,
        rebuild: async () => {
          throw new Error('bulk failed: https://elastic:changeme@search.internal:9200');
        },
      } as never);
      const thrown = await runCutoverSearchBarrier(crowi, RUN_ID).catch((err: unknown) => err);
      expect(thrown).toMatchObject({ code: 'search-barrier-failed' });
      expect(String((thrown as Error).message)).not.toContain('changeme');
      expect(JSON.stringify(thrown)).not.toContain('changeme');
    });
  });
});
