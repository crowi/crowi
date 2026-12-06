import { randomBytes } from 'node:crypto';
import type { SearchDriver } from '@crowi/plugin-api';
import type Crowi from 'src/crowi';
import { CutoverError, type CutoverIndexReceipt } from 'src/models/authorization-activation-state';
import { openSearchMaintenanceContext } from 'src/service/page-search-work';
import { runSearchRebuild } from 'src/util/search-rebuild';

/**
 * I: the search index barrier of the cutover. With the replicas stopped, a persistent index is rebuilt into a new
 * concrete index from the migrated Pages and the alias is switched only after every document was acknowledged and the
 * index refreshed (the drivers enforce that and reject otherwise). The live Mongo driver keeps no index and is not
 * rebuilt; no configured driver keeps search unavailable, as it already is. Anything else — a driver that is not
 * ready, cannot filter by authorization, or has no rebuild — is a blocker, never a guess.
 *
 * The receipt's generation is an opaque id of this run's barrier, not a backend version: it holds only while the same
 * backend and index settings stay in place through the stopped maintenance.
 */

/** The Mongo driver: queried live against the primary, so it has nothing to rebuild. */
const MONGO_LIVE = { driverName: 'mongo', pluginName: '@crowi/plugin-search-mongo' } as const;

export type CutoverSearchConfiguration =
  | { kind: 'none' }
  | { kind: 'mongo-live'; driverName: string; pluginName: string }
  | { kind: 'persistent'; driverName: string; pluginName: string; driver: SearchDriver }
  | { kind: 'blocked'; code: 'search-driver-unresolved' | 'search-driver-not-ready' | 'search-driver-unsupported' };

const opaqueGeneration = (): string => randomBytes(16).toString('hex');

/** Which search backend this process would run the barrier against, judged on the active driver alone. Read-only. */
export async function inspectCutoverSearchConfiguration(crowi: Crowi): Promise<CutoverSearchConfiguration> {
  const plugins = crowi.getPlugins();
  const driver = plugins.active.search;
  if (!driver) return { kind: 'none' };
  const entry = plugins.search.list().find((candidate) => plugins.search.get(candidate.driverName) === driver);
  if (!entry) return { kind: 'blocked', code: 'search-driver-unresolved' };
  if (driver.supportsAuthorizationFilter !== true) return { kind: 'blocked', code: 'search-driver-unsupported' };
  if (typeof driver.isIndexingAvailable === 'function') {
    const ready = await driver.isIndexingAvailable().catch(() => false);
    if (ready !== true) return { kind: 'blocked', code: 'search-driver-not-ready' };
  }
  if (typeof driver.rebuild !== 'function') {
    if (entry.driverName === MONGO_LIVE.driverName && entry.plugin === MONGO_LIVE.pluginName) {
      return { kind: 'mongo-live', driverName: entry.driverName, pluginName: entry.plugin };
    }
    return { kind: 'blocked', code: 'search-driver-unsupported' };
  }
  return { kind: 'persistent', driverName: entry.driverName, pluginName: entry.plugin, driver };
}

/**
 * Run the barrier and hand back its receipt. A persistent index is rebuilt through the maintenance rebuild in an
 * isolated new index; its failure (or any refused alias switch) is `search-barrier-failed`, with no driver text.
 */
export async function runCutoverSearchBarrier(crowi: Crowi, runId: string): Promise<NonNullable<CutoverIndexReceipt>> {
  if (!/^[0-9a-f]{32,128}$/.test(runId)) throw new CutoverError('cutover-order-invalid', { reason: 'run-id' });
  const configuration = await inspectCutoverSearchConfiguration(crowi);
  switch (configuration.kind) {
    case 'none':
      return Object.freeze({ kind: 'none', driverName: null, pluginName: null, generation: opaqueGeneration() });
    case 'mongo-live':
      return Object.freeze({ kind: 'mongo-live', driverName: configuration.driverName, pluginName: configuration.pluginName, generation: opaqueGeneration() });
    case 'blocked':
      throw new CutoverError('search-barrier-failed', { reason: configuration.code });
    case 'persistent': {
      try {
        await runSearchRebuild(crowi, openSearchMaintenanceContext({ isolation: 'isolated-index' }));
      } catch {
        throw new CutoverError('search-barrier-failed', { reason: 'rebuild-failed' });
      }
      return Object.freeze({ kind: 'rebuilt', driverName: configuration.driverName, pluginName: configuration.pluginName, generation: opaqueGeneration() });
    }
  }
}

/** Whether the active backend is still the one a receipt was made against (same kind, driver and plugin). */
export async function matchesSearchReceipt(crowi: Crowi, receipt: CutoverIndexReceipt): Promise<boolean> {
  const configuration = await inspectCutoverSearchConfiguration(crowi);
  if (configuration.kind === 'blocked') return false;
  if (configuration.kind === 'none') return receipt.kind === 'none';
  const kind = configuration.kind === 'persistent' ? 'rebuilt' : 'mongo-live';
  return receipt.kind === kind && receipt.driverName === configuration.driverName && receipt.pluginName === configuration.pluginName;
}
