import type { CrowiPlugin, PageAccessAccessor, PageMetadataAccessor, PluginContext, PluginLogger, StateCell } from '@crowi/plugin-api';
import Debug from 'debug';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { isObjectId } from 'src/models/authorization-model-support';
import { readCurrentPolicy } from 'src/models/page-access-policy';
import { compareLevel } from 'src/models/page-permission-level';
import { createPluginMetadataNamespace } from 'src/models/plugin-metadata-namespace';
import { readEveryoneRole } from 'src/models/role';
import { readEffectiveBindings } from 'src/service/page-access/default-overlay';
import { getPagePluginMetadata, removePagePluginMetadata, setPagePluginMetadata } from 'src/service/page-access/plugin-page-metadata';
import { decideLegacyPoint } from 'src/service/page-authorization';
import { readRequestAuthority } from 'src/service/page-authorization-evaluator';
import { authorizationModelNamesList, isAuthorizationModel } from './authorization-models';
import { credentialVaultModelNamesList, isCredentialVaultModel } from './credential-vault-models';
import { formatPluginConfigKey, pluginConfigKeyPrefix } from './plugin-namespace';

/**
 * Closure over the registry of loaded plugins, used by
 * `PluginContext.dependencyConfig` to resolve another plugin's
 * configSchema. Decoupled from the PluginManager so we don't create a
 * circular import.
 */
export interface PluginLookup {
  getLoadedPlugin(name: string): CrowiPlugin | undefined;

  /**
   * Backs `PluginContext.state()`. Returns the single `StateCell` owned
   * by `pluginName`, creating it with `initial` on the first call —
   * every subsequent call (from any `PluginContext` instance built for
   * this plugin) returns the same cell and ignores `initial`. Keyed by
   * plugin name (not by `ctx` instance) so the activation-time `ctx`
   * and every later `reconfigure(ctx)` share one cell.
   */
  getOrCreateStateCell<T>(pluginName: string, initial: T): StateCell<T>;
}

/**
 * Build a `PluginContext` instance for a single plugin. The runtime
 * passes this object to every `register*` callback and to the
 * `onInstall` / `onUninstall` lifecycle hooks; from the plugin's POV
 * it's the only handle on core state.
 *
 * Each plugin gets its own context with `name` already closed over so
 * config / pageMetadata reads are scoped without the plugin needing
 * to thread the name everywhere.
 */
export function createPluginContext(plugin: CrowiPlugin, crowi: Crowi, lookup: PluginLookup): PluginContext {
  const log: PluginLogger = (() => {
    const debug = Debug(`crowi:plugin:${plugin.name}`);
    return {
      debug: (msg, ...args) => debug(msg, ...args),
      info: (msg, ...args) => debug(`[info] ${msg}`, ...args),
      warn: (msg, ...args) => console.warn(`[crowi:plugin:${plugin.name}] ${msg}`, ...args),
      error: (msg, ...args) => console.error(`[crowi:plugin:${plugin.name}] ${msg}`, ...args),
    };
  })();

  return {
    config<T>(): T {
      const schema = plugin.configSchema;
      if (!schema) {
        throw new Error(`Plugin '${plugin.name}' called config() but did not declare a configSchema.`);
      }
      const ns = readPluginConfigNamespace(crowi, plugin.name);
      const result = schema.safeParse(ns);
      if (!result.success) {
        throw new Error(`Plugin '${plugin.name}' config validation failed: ${result.error.message}`);
      }
      return result.data as T;
    },

    dependencyConfig<T>(dependencyName: string): T {
      if (!plugin.requires?.includes(dependencyName)) {
        throw new Error(`Plugin '${plugin.name}' tried to read dependency config of '${dependencyName}', but did not list it in 'requires'.`);
      }
      const dep = lookup.getLoadedPlugin(dependencyName);
      if (!dep) {
        // The PluginManager already validates `requires` at load
        // time, so this branch only fires on a programming bug.
        throw new Error(`Dependency plugin '${dependencyName}' is not loaded — PluginManager invariant broken.`);
      }
      // Declaring `requires` is only the caller's side of the contract —
      // the dependency itself must explicitly opt in to being read by
      // dependents (feature-plugin-capability-hardening). Without this,
      // any plugin could self-declare `requires: ['@crowi/plugin-aws']`
      // and read AWS credentials it was never meant to see.
      if (dep.exposesConfigToDependents !== true) {
        throw new Error(
          `Plugin '${plugin.name}' tried to read dependency config of '${dependencyName}', but the dependency did not declare 'exposesConfigToDependents'.`,
        );
      }
      const schema = dep.configSchema;
      if (!schema) {
        throw new Error(`Dependency plugin '${dependencyName}' did not declare a configSchema.`);
      }
      const ns = readPluginConfigNamespace(crowi, dependencyName);
      const result = schema.safeParse(ns);
      if (!result.success) {
        throw new Error(`Dependency plugin '${dependencyName}' config validation failed: ${result.error.message}`);
      }
      return result.data as T;
    },

    appInfo() {
      // Read `app:title` from the in-memory config cache (the same `crowi`
      // namespace readPluginConfigNamespace walks). Trim, and default an
      // empty/missing title to the seed 'Crowi' so the AppInfo contract
      // always hands plugins a non-empty name (no per-plugin fallback).
      const all = crowi.getConfig();
      const crowiNs = (all && typeof all === 'object' ? (all as { crowi?: Record<string, unknown> }).crowi : undefined) ?? {};
      const raw = crowiNs['app:title'];
      // `getBaseUrl()` is `CLIENT_URL || null`; collapse a missing/blank
      // origin to '' so the AppInfo contract stays non-null (no sensible
      // default exists for a URL — consumers check for empty).
      const base = crowi.getBaseUrl();
      return {
        title: typeof raw === 'string' && raw.trim() ? raw.trim() : 'Crowi',
        baseUrl: typeof base === 'string' && base.trim() ? base.trim() : '',
      };
    },

    async setConfig(key: string, value: unknown): Promise<void> {
      await crowi.getConfigService().saveConfigValue('crowi', formatPluginConfigKey(plugin.name, key), value);
    },

    pageMetadata: makePageMetadataAccessor(plugin.name, crowi),

    pageAccess: makePageAccessAccessor(crowi),

    model(name: string): unknown {
      // Re-checked here (not just at boot in `assertValidModelAccess()`)
      // as defense-in-depth: a credential-vault model name must never be
      // returned even if a plugin somehow bypassed boot validation with
      // one declared in `modelAccess` (feature-plugin-capability-hardening).
      if (isCredentialVaultModel(name)) {
        throw new Error(
          `Plugin '${plugin.name}' called model('${name}'), but credential-bearing core models cannot be granted to plugins. Denied models: ${credentialVaultModelNamesList()}.`,
        );
      }
      // Same deny-first rule for the authorization models: they decide who may
      // read and write pages, so a plugin never receives one even when it lists
      // the name in `modelAccess`. This is misuse prevention for plugin authors,
      // not isolation from code running in the same process.
      if (isAuthorizationModel(name)) {
        throw new Error(
          `Plugin '${plugin.name}' called model('${name}'), but authorization models cannot be granted to plugins. Denied models: ${authorizationModelNamesList()}.`,
        );
      }
      if (!plugin.modelAccess?.includes(name)) {
        throw new Error(`Plugin '${plugin.name}' called model('${name}') but did not declare it in 'modelAccess'.`);
      }
      // crowi.model has a strongly-typed signature elsewhere; the
      // plugin contract intentionally types this loosely so plugins
      // can narrow at the call site. For `Page` this resolves to the
      // stable boundary view installed with the model, never the raw Model.
      // biome-ignore lint/suspicious/noExplicitAny: Crowi.model<K> requires a literal
      return (crowi.model as any)(name);
    },

    log,

    state: <T>(initial: T) => lookup.getOrCreateStateCell(plugin.name, initial),
  };
}

/**
 * Pull the `plugin:<name>:*` rows out of the in-memory Config cache
 * and return them as a flat object keyed by the part after the second
 * colon (matching the plugin's `configSchema` shape).
 */
function readPluginConfigNamespace(crowi: Crowi, pluginName: string): Record<string, unknown> {
  const all = crowi.getConfig();
  const crowiNs = (all && typeof all === 'object' ? (all as { crowi?: Record<string, unknown> }).crowi : undefined) ?? {};
  const prefix = pluginConfigKeyPrefix(pluginName);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(crowiNs)) {
    if (key.startsWith(prefix)) {
      out[key.slice(prefix.length)] = value;
    }
  }
  return out;
}

/**
 * The plugin's Page metadata accessor. Every call goes through the metadata commands under this plugin's own
 * namespace — minted here, from the loaded plugin's package name — so a plugin reads and writes exactly one field per
 * Page and can name neither a path nor another plugin's slot.
 */
function makePageMetadataAccessor(pluginName: string, crowi: Crowi): PageMetadataAccessor {
  const namespace = createPluginMetadataNamespace(pluginName);
  return {
    get: <T>(pageId: string): Promise<T | null> => getPagePluginMetadata<T>(crowi, pageId, namespace),
    set: <T>(pageId: string, value: T): Promise<void> => setPagePluginMetadata(crowi, pageId, namespace, value),
    remove: (pageId: string): Promise<void> => removePagePluginMetadata(crowi, pageId, namespace),
  };
}

const LIVE_STATUSES = new Set<unknown>([undefined, null, 'published']);

/**
 * Whether every signed-in user may read one Page, under the authority this process runs under. Legacy: the legacy point
 * decision of an actor who is nobody in particular (a live, unmarked PUBLIC real Page). Model: a live, unmarked real
 * Page whose pointer names a policy whose verified bindings give `everyone` READ or more and hold no user below READ.
 * Every failure is `false`.
 */
export async function isPageReadableByEveryone(crowi: Crowi, pageId: string): Promise<boolean> {
  try {
    if (!/^[0-9a-f]{24}$/i.test(pageId)) return false;
    const row = (await crowi.model('Page').collection.findOne({ _id: new Types.ObjectId(pageId) }, { readPreference: 'primary' })) as Record<
      string,
      unknown
    > | null;
    if (!row) return false;
    if (readRequestAuthority(crowi).mode === 'legacy') {
      return decideLegacyPoint(row as unknown as Parameters<typeof decideLegacyPoint>[0], new Types.ObjectId(), 'read') === 'allow';
    }
    if ((row.redirectTo ?? null) !== null || (row.accessPolicyTransition ?? null) !== null || (row.historyTransition ?? null) !== null) return false;
    if (!LIVE_STATUSES.has(row.status)) return false;
    if (!isObjectId(row.effectiveAccessPolicyId)) return false;
    const [everyone, head] = await Promise.all([readEveryoneRole(crowi), readCurrentPolicy(crowi, row.effectiveAccessPolicyId)]);
    if (!everyone || !head) return false;
    const everyoneHex = everyone._id.toHexString();
    const bindings = await readEffectiveBindings(crowi, head);
    const everyoneReads = bindings.some(
      (binding) => binding.principalType === 'role' && binding.principalId === everyoneHex && compareLevel(binding.level, 'read') >= 0,
    );
    // An exact user binding replaces that user's Roles, so a user held below READ means not everyone may read.
    return everyoneReads && !bindings.some((binding) => binding.principalType === 'user' && compareLevel(binding.level, 'read') < 0);
  } catch {
    return false;
  }
}

function makePageAccessAccessor(crowi: Crowi): PageAccessAccessor {
  return { isReadableByEveryone: (pageId: string) => isPageReadableByEveryone(crowi, pageId) };
}
