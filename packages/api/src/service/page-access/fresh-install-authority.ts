import { resolvePlugins } from '@crowi/runner';
import mongoose from 'mongoose';
import type Crowi from 'src/crowi';
import { ensureActivationRow, ensureBornModelActivationRow, hasActivationRow } from 'src/models/authorization-activation-state';
import { guarded } from 'src/models/authorization-model-support';
import { isPageWriteBoundaryViewInstalled } from 'src/models/page-write-boundary';
import { createLogger } from 'src/util/logger';
import { runActivationClosureCheck } from './activation-arm';
import {
  ACTIVATION_REQUIRED_CLOSURES,
  type ActivationClosure,
  ARM_ORDER,
  evaluateModelAuthorityWriteReadiness,
  type LoadedPluginCapability,
  type ModelAuthorityWriteReadiness,
} from './model-authority-readiness';
import { assertPluginModelAccessReady, PAGE_WRITE_COMMANDS, PAGE_WRITE_SITES, REVISION_READ_SITES } from './page-write-registry';

/**
 * A wiki installed on an empty database starts under the model authority: the legacy ACL migration and the cutover
 * exist to carry legacy Pages and users over, and an empty database has none. Decided once, by the server's
 * `activationState` boot step, before the arms and the cutover are read, so the very first process already runs
 * under the model authority and the installer creates the first user and Pages through the model paths.
 */

const MODULE = 'fresh-install-authority';

export type FreshInstallOutcome = 'row-exists' | 'not-pristine' | 'born-model' | 'legacy-not-ready';

/**
 * The plugins this process will load, read from `crowi.config.json` the way `PluginManager.bootstrap` reads it but
 * without activating any: the boot step runs before the plugins are set up, and `modelAccess` is a static declaration.
 * Deliberately a plain mutable object so tests can swap the reader with `jest.spyOn`.
 */
export const FRESH_INSTALL_PLUGIN_INVENTORY = {
  read: async (_crowi: Crowi): Promise<LoadedPluginCapability[]> => {
    const { plugins } = await resolvePlugins(process.cwd());
    return plugins.map((plugin) => ({ packageName: plugin.name, modelAccess: [...(plugin.modelAccess ?? [])].sort() }));
  },
};

/**
 * No user, no Page (live or trashed: both are rows of the one collection), and the installer has not run. The raw
 * collections are counted: the Page model a Crowi hands out is the write boundary view, which needs the snapshot this
 * step has not loaded yet.
 */
async function isPristineDatabase(): Promise<boolean> {
  return guarded(MODULE, async () => {
    const one = { limit: 1 };
    if ((await mongoose.model('User').collection.countDocuments({}, one)) > 0) return false;
    if ((await mongoose.model('Page').collection.countDocuments({}, one)) > 0) return false;
    return (await mongoose.model('Config').collection.countDocuments({ ns: 'crowi' }, one)) === 0;
  });
}

async function readPluginInventory(crowi: Crowi): Promise<LoadedPluginCapability[] | null> {
  try {
    return await FRESH_INSTALL_PLUGIN_INVENTORY.read(crowi);
  } catch {
    return null;
  }
}

type UnreadyPrerequisite = ActivationClosure | Extract<ModelAuthorityWriteReadiness, { ok: false }>['reason'];

/**
 * The first prerequisite of the three arms and of the model authority's writes that does not hold for this build, or
 * null. The cutover's own prerequisites reduce to the empty database: there is no legacy ACL to reconcile and no index
 * to rebuild, and a search driver that cannot filter by authorization is refused per request.
 */
async function firstUnreadyPrerequisite(crowi: Crowi): Promise<UnreadyPrerequisite | null> {
  const plugins = await readPluginInventory(crowi);
  const closures = new Set(ARM_ORDER.flatMap((arm) => ACTIVATION_REQUIRED_CLOSURES[arm]));
  for (const closure of closures) {
    // The table's own check reads the loaded plugins, which do not exist yet at this point of the boot.
    if (closure === 'plugin-inventory') {
      if (plugins === null || !assertPluginModelAccessReady(plugins).ok) return closure;
      continue;
    }
    if (!(await runActivationClosureCheck(crowi, closure))) return closure;
  }
  const write = evaluateModelAuthorityWriteReadiness({
    plugins,
    sites: PAGE_WRITE_SITES,
    commands: PAGE_WRITE_COMMANDS,
    readers: REVISION_READ_SITES,
    boundaryViewInstalled: isPageWriteBoundaryViewInstalled(crowi),
  });
  return write.ok ? null : write.reason;
}

/**
 * Create the activation row of a fresh install, before the boot reads it. Does nothing when the row exists or the
 * database holds any user, Page or installed setting (an upgraded wiki keeps the legacy authority until its operator
 * runs the migration). On an empty database: every arm on and the cutover at model when every prerequisite holds,
 * otherwise the ordinary all-off row and a warning naming the prerequisite.
 */
export async function establishFreshInstallAuthority(crowi: Crowi): Promise<FreshInstallOutcome> {
  if (await hasActivationRow(crowi)) return 'row-exists';
  if (!(await isPristineDatabase())) return 'not-pristine';
  const unready = await firstUnreadyPrerequisite(crowi);
  if (unready !== null) {
    createLogger('crowi:authorization:fresh-install').warn('fresh install starts under the legacy authority: a prerequisite does not hold', {
      prerequisite: unready,
    });
    await ensureActivationRow(crowi);
    return 'legacy-not-ready';
  }
  await ensureBornModelActivationRow(crowi);
  return 'born-model';
}
