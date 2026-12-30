/**
 * Prepares the Crowi a data import reads the target wiki with: the database, the models, the authorization snapshots,
 * the Config and the auth driver registry (and, when asked, the storage and search drivers), and nothing a server boot
 * would write.
 * It runs in a process of its own, with every replica stopped, because it changes Mongoose's process-wide index and
 * collection creation.
 */
import type { AuthDriver, CrowiPlugin, PluginContext, SearchDriver, StateCell, StorageDriver } from '@crowi/plugin-api';
import { resolvePlugins } from '@crowi/runner';
import mongoose from 'mongoose';
import Crowi from 'src/crowi';
import { createPluginContext, type PluginLookup } from 'src/plugin/plugin-context';
import type { PluginRegistries } from 'src/plugin/plugin-manager';
import { createStateCell } from 'src/plugin/plugin-state-cell';
import { DriverRegistry, makeAuthScope, makeSearchScope, makeStorageScope } from 'src/plugin/registries';
import { topoSortPlugins } from 'src/plugin/topo-sort';
import { ImportPlanError } from 'src/service/import/plan-file';
import { loadActivationSnapshot } from 'src/service/page-access/activation-arm';
import { assertBornModelHoldsNoLegacyData, loadCutoverSnapshot } from 'src/service/page-access/cutover-state';
import { ImportInstallationIdError } from 'src/util/import-installation-id';

const notReady = (reason: string) => new ImportPlanError('target-not-ready', reason);

/** The failure of a preparation step, under a fixed reason: the driver or plugin message never travels. */
async function preparing<T>(reason: string | ((err: unknown) => string), run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof ImportPlanError) throw err;
    throw notReady(typeof reason === 'string' ? reason : reason(err));
  }
}

const refuse = (): never => {
  throw new Error('a plugin cannot write or reach a model while a data import prepares to read');
};

/** The plugin context a server boot hands out, with everything that writes or reaches a model refused. */
function readOnlyPluginContext(plugin: CrowiPlugin, crowi: Crowi, lookup: PluginLookup): PluginContext {
  return {
    ...createPluginContext(plugin, crowi, lookup),
    setConfig: async () => refuse(),
    model: refuse,
    pageMetadata: { get: async () => refuse(), set: async () => refuse(), remove: async () => refuse() },
  };
}

/**
 * The registry a server boot would fill with the same plugins, running `registerAuth` and no other lifecycle hook.
 * `registerStorage` adds the storage drivers, for a caller that writes to the target, and `registerSearch` the search
 * drivers, for a caller that finishes an import. A search driver reaches its own models as it registers, under the
 * plugin's `modelAccess`.
 */
async function registerAuthDrivers(crowi: Crowi, projectDir: string) {
  const { config, plugins } = await resolvePlugins(projectDir);
  const auth = new DriverRegistry<AuthDriver>('auth');
  const storage = new DriverRegistry<StorageDriver>('storage');
  const search = new DriverRegistry<SearchDriver>('search');
  const stateCells = new Map<string, StateCell<unknown>>();
  const lookup: PluginLookup = {
    getLoadedPlugin: (name) => plugins.find((plugin) => plugin.name === name),
    getOrCreateStateCell<T>(pluginName: string, initial: T): StateCell<T> {
      const existing = stateCells.get(pluginName) as StateCell<T> | undefined;
      if (existing) return existing;
      const cell = createStateCell(initial);
      stateCells.set(pluginName, cell as StateCell<unknown>);
      return cell;
    },
  };
  const ordered = topoSortPlugins(plugins);
  for (const plugin of ordered) {
    plugin.registerAuth?.(makeAuthScope(auth, plugin.name), readOnlyPluginContext(plugin, crowi, lookup));
  }

  const registries: PluginRegistries = {
    storage,
    search,
    auth,
    notifier: new DriverRegistry('notifier'),
    feedDigest: new DriverRegistry('feedDigest'),
    feedChannel: new DriverRegistry('feedChannel'),
    mail: new DriverRegistry('mail'),
    active: { storage: null, search: null, mail: null, notifiers: [], auth: auth.list().flatMap(({ driverName }) => auth.get(driverName) ?? []) },
  };
  crowi.pluginRegistries = registries;

  const registerStorage = () => {
    for (const plugin of ordered) {
      plugin.registerStorage?.(makeStorageScope(storage, plugin.name), readOnlyPluginContext(plugin, crowi, lookup));
    }
    registries.active.storage = storage.get(config.storage.driver) ?? null;
  };
  const registerSearch = () => {
    for (const plugin of ordered) {
      const context = { ...readOnlyPluginContext(plugin, crowi, lookup), model: createPluginContext(plugin, crowi, lookup).model };
      plugin.registerSearch?.(makeSearchScope(search, plugin.name), context);
    }
    registries.active.search = search.get(config.search.driver) ?? null;
  };
  return { configuredStorageDriver: config.storage.driver, configuredSearchDriver: config.search.driver, registerStorage, registerSearch };
}

export async function prepareImportReadContext(input: {
  rootDir: string;
  projectDir: string;
  env: NodeJS.ProcessEnv;
  registerTargetStorage?: boolean;
  registerTargetSearch?: boolean;
}): Promise<{ crowi: Crowi; configuredStorageDriver: string; configuredSearchDriver: string }> {
  const crowi = await preparing('read-failure', async () => new Crowi(input.rootDir, input.env));
  // Set before any model is compiled: a compiled model creates its collection and indexes unless both are off.
  mongoose.set('autoIndex', false);
  mongoose.set('autoCreate', false);
  try {
    await preparing('read-failure', async () => {
      crowi.setupEncryption();
      await crowi.setupDatabase();
      await crowi.setupModels();
    });
    await preparing('activation', async () => {
      await loadActivationSnapshot(crowi);
      const { cutover } = await loadCutoverSnapshot(crowi);
      await assertBornModelHoldsNoLegacyData(crowi, cutover);
    });
    await preparing(
      (err) => (err instanceof ImportInstallationIdError && err.code === 'import-installation-id-invalid' ? 'identity' : 'read-failure'),
      async () => crowi.setupConfig(),
    );
    const { registerStorage, registerSearch, ...drivers } = await preparing('auth-registry', () => registerAuthDrivers(crowi, input.projectDir));
    if (input.registerTargetStorage) await preparing('storage', async () => registerStorage());
    if (input.registerTargetSearch) await preparing('search', async () => registerSearch());
    return { crowi, ...drivers };
  } catch (err) {
    await crowi.teardownForCli().catch(() => undefined);
    throw err;
  }
}
