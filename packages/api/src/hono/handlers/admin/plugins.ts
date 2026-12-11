/**
 * RFC-0006 Phase 4 Batch 9 — `admin.plugins` resource Hono port.
 *
 * Replaces `packages/api/src/routes/ts-rest/admin/plugins.ts`. 6
 * admin-only endpoints (list / get config / put config / readiness
 * [feature-plugin-config-readiness] / clear all cache / clear plugin
 * cache).
 *
 * Auth:
 *   - Admin-only via broad `createJwtAdminRequired(crowi)` apply on
 *     `/admin/plugins/*` + the bare `/admin/plugins` path.
 *
 * Plugin npm names contain a `/` (e.g. `@crowi/plugin-storage-local`)
 * which collides with the Hono router's path-segment matching, so the
 * name is passed as a query string rather than a path parameter.
 */
import { adminPluginsRoutes, type ConfigReadinessIssue, type PluginInfo, type PluginVerificationResult } from '@crowi/api-contract';
import type { CrowiPlugin } from '@crowi/plugin-api';
import type { OpenAPIHono } from '@hono/zod-openapi';
import Debug from 'debug';

import type Crowi from 'src/crowi';
import { readCrowiConfigNamespace } from 'src/plugin/plugin-namespace';
import { type SerializedPluginField, serializeConfigSchema } from 'src/plugin/schema-serializer';

import type { CrowiHonoBindings } from '../../app';
import { createJwtAdminRequired } from '../../middleware/admin';
import { INTERNAL_ERROR_BODY } from '../_helpers/errors';

const debug = Debug('crowi:hono:handlers:admin:plugins');

const pluginNotFoundBody = (name: string) => ({
  error: {
    code: 'PLUGIN_NOT_FOUND' as const,
    message: `Plugin '${name}' is not loaded`,
  },
});

/**
 * Overlay a plugin's `configI18n[locale]` label/description translations onto
 * the schema-derived fields (案A — translations ship with the plugin). The
 * Zod `.describe()` text remains the default when a locale or a field entry
 * is absent.
 */
const localizeFields = (
  fields: SerializedPluginField[],
  i18n: CrowiPlugin['configI18n'],
  locale: string | undefined,
): (SerializedPluginField & { label?: string })[] => {
  const table = locale ? i18n?.[locale] : undefined;
  if (!table) return fields;
  return fields.map((field) => {
    const t = table[field.name];
    if (!t) return field;
    return {
      ...field,
      ...(t.label ? { label: t.label } : {}),
      ...(t.description ? { description: t.description } : {}),
    };
  });
};

/** The names of the auth drivers this plugin registered. */
const authDriverNamesOf = (crowi: Crowi, pluginName: string): string[] =>
  crowi
    .getPlugins()
    .auth.list()
    .filter((entry) => entry.plugin === pluginName)
    .map((entry) => entry.driverName);

/**
 * Drop an `externalRoles` annotation naming a driver the plugin did not register, so that a plugin cannot
 * pull another plugin's role list into its own form.
 */
const keepOwnExternalRoles = (fields: SerializedPluginField[], ownDrivers: readonly string[]): SerializedPluginField[] =>
  fields.map(({ externalRoles, ...field }) => (externalRoles && ownDrivers.includes(externalRoles.provider) ? { ...field, externalRoles } : field));

const collectRegistrySlots = (plugin: CrowiPlugin): string[] => {
  const slots: string[] = [];
  if (plugin.registerStorage) slots.push('storage');
  if (plugin.registerSearch) slots.push('search');
  if (plugin.registerAuth) slots.push('auth');
  if (plugin.registerNotifier) slots.push('notifier');
  if (plugin.registerMailSender) slots.push('mail');
  return slots;
};

const deriveSectionFromHooks = (plugin: CrowiPlugin): PluginInfo['adminPlacement']['section'] | undefined => {
  if (plugin.registerStorage) return 'storage';
  if (plugin.registerAuth) return 'auth';
  if (plugin.registerNotifier) return 'notification';
  if (plugin.registerMailSender) return 'mail';
  if (plugin.registerSearch) return 'search';
  if (plugin.registerRenderer) return 'renderer';
  return undefined;
};

const resolvePlacement = (plugin: CrowiPlugin): PluginInfo['adminPlacement'] => {
  const declared = plugin.adminPlacement;
  const derivedSection = deriveSectionFromHooks(plugin);
  return {
    section: declared?.section ?? derivedSection ?? 'settings',
    label: declared?.label ?? plugin.name,
    icon: declared?.icon,
  };
};

const hasReconfigureOrDependent = (plugin: CrowiPlugin, all: readonly CrowiPlugin[]): boolean => {
  if (plugin.reconfigure) return true;
  for (const other of all) {
    if (other.requires?.includes(plugin.name) && other.reconfigure) return true;
  }
  return false;
};

// `failure` is only ever passed for a plugin from `getFailedPlugins()`, so
// its presence alone determines `status: 'failed'` — no need to carry a
// redundant `status` literal alongside the error message.
const toPluginInfo = (plugin: CrowiPlugin, all: readonly CrowiPlugin[], failure?: { error: string }): PluginInfo => ({
  name: plugin.name,
  version: plugin.version,
  requires: plugin.requires,
  modelAccess: plugin.modelAccess,
  hasConfig: !!plugin.configSchema,
  registers: collectRegistrySlots(plugin),
  adminPlacement: resolvePlacement(plugin),
  supportsHotReload: hasReconfigureOrDependent(plugin, all),
  status: failure ? 'failed' : 'active',
  error: failure?.error,
});

// The admin form always resends every non-secret field's current value
// (not only the ones the operator actually edited — see `buildRequest` in
// `plugin-config-form.tsx`), so "changed" cannot be inferred from mere
// presence in `body.values`. `currentValueFor` reconstructs the value the
// form loaded (same `existing[key] ?? defaultValue ?? null` fallback as
// `getPluginConfigRoute`, except secrets — those are never echoed back, so
// their form baseline is always blank and the only fair comparison is
// against the raw stored value) so an unedited field compares equal and is
// excluded from `toWrite` below.
const currentValueFor = (field: SerializedPluginField, existing: Record<string, unknown>): unknown =>
  field.kind === 'secret' ? existing[field.name] : (existing[field.name] ?? field.defaultValue ?? null);

const isSameValue = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => v === b[i]);
  return false;
};

const readPluginNamespace = (crowi: Crowi, pluginName: string): Record<string, unknown> => {
  const crowiNs = readCrowiConfigNamespace(crowi.getConfig());
  const prefix = `plugin:${pluginName}:`;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(crowiNs)) {
    if (key.startsWith(prefix)) {
      out[key.slice(prefix.length)] = value;
    }
  }
  return out;
};

export const registerAdminPluginsRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(app: E, crowi: Crowi) => {
  app.use('/admin/plugins/*', createJwtAdminRequired(crowi));
  app.use('/admin/plugins', createJwtAdminRequired(crowi));

  return app
    .openapi(adminPluginsRoutes.listPluginsRoute, async (c) => {
      const manager = crowi.pluginManager;
      if (!manager) return c.json({ plugins: [] }, 200);
      // `all` (used for `hasReconfigureOrDependent`'s "any dependent
      // implements reconfigure" walk) is intentionally the successfully
      // activated set only — a plugin that failed activation never
      // registered a driver, so it cannot be a reconfigure-relevant
      // dependency target either.
      const all = manager.getLoadedPlugins();
      const activePlugins = all.map((p) => toPluginInfo(p, all));
      const failedPlugins = manager.getFailedPlugins().map((f) => toPluginInfo(f.plugin, all, { error: f.error }));
      return c.json({ plugins: [...activePlugins, ...failedPlugins] }, 200);
    })
    .openapi(adminPluginsRoutes.getPluginConfigRoute, async (c) => {
      const { name, locale } = c.req.valid('query');
      const manager = crowi.pluginManager;
      const plugin = manager?.getLoadedPlugin(name);
      if (!plugin) return c.json(pluginNotFoundBody(name), 404);

      if (!plugin.configSchema) {
        return c.json({ name: plugin.name, fields: [], values: {} }, 200);
      }

      const serialized = keepOwnExternalRoles(serializeConfigSchema(plugin.configSchema), authDriverNamesOf(crowi, plugin.name));
      const fields = localizeFields(serialized, plugin.configI18n, locale);
      const ns = readPluginNamespace(crowi, plugin.name);
      const values: Record<string, unknown> = {};
      for (const field of fields) {
        if (field.kind === 'secret') {
          const raw = ns[field.name];
          values[field.name] = { hasValue: typeof raw === 'string' && raw.length > 0 };
        } else {
          values[field.name] = ns[field.name] ?? field.defaultValue ?? null;
        }
      }
      return c.json({ name: plugin.name, fields, values }, 200);
    })
    .openapi(adminPluginsRoutes.getPluginReadinessRoute, async (c) => {
      const manager = crowi.pluginManager;
      if (!manager) return c.json({ issues: [] }, 200);
      // `getReadinessIssues()` already did the candidate filtering +
      // config evaluation and returns only field names (never a value) —
      // this projects each internal issue onto the wire `ConfigReadinessIssue`:
      // a plugin issue resolves its `adminPlacement` (same helper
      // `listPlugins` uses) into `label` + the plugin-edit href, a core
      // issue copies the declaration's own `label`/`href` straight
      // through (feature-core-config-readiness-and-mail).
      const issues = manager
        .getReadinessIssues()
        .map((issue): ConfigReadinessIssue | null => {
          if (issue.source === 'core') {
            return { id: issue.id, source: 'core', label: issue.label, href: issue.href, fields: issue.fields };
          }
          const plugin = manager.getLoadedPlugin(issue.pluginName);
          if (!plugin) return null;
          return {
            id: issue.id,
            source: 'plugin',
            label: resolvePlacement(plugin).label,
            href: `/admin/plugins/edit?name=${encodeURIComponent(issue.pluginName)}`,
            fields: issue.fields,
          };
        })
        .filter((issue): issue is ConfigReadinessIssue => issue !== null);
      return c.json({ issues }, 200);
    })
    .openapi(adminPluginsRoutes.updatePluginConfigRoute, async (c) => {
      const { name } = c.req.valid('query');
      const body = c.req.valid('json');
      const manager = crowi.pluginManager;
      const plugin = manager?.getLoadedPlugin(name);
      if (!plugin) return c.json(pluginNotFoundBody(name), 404);

      if (!plugin.configSchema) {
        return c.json(
          {
            error: {
              code: 'PLUGIN_CONFIG_VALIDATION_FAILED' as const,
              message: 'Plugin does not declare any configurable values',
              issues: [],
            },
          },
          422,
        );
      }

      const fields = serializeConfigSchema(plugin.configSchema);
      const fieldsByName = new Map(fields.map((f) => [f.name, f]));

      const existing = readPluginNamespace(crowi, plugin.name);
      const merged: Record<string, unknown> = { ...existing };
      const toWrite: Record<string, unknown> = {};

      for (const [key, value] of Object.entries(body.values)) {
        const field = fieldsByName.get(key);
        if (!field) continue;
        if (field.kind === 'secret' && value === undefined) continue;
        merged[key] = value;
        if (isSameValue(value, currentValueFor(field, existing))) continue;
        toWrite[key] = value;
      }

      // A save that rewrites ANY member of a `configAtomicGroups` group
      // changes the group's identity as a whole (the group is written
      // together below), even when the changed field itself isn't
      // `@sensitive` — e.g. swapping just `clientId` to a different OAuth
      // project keeps the stored secret but pairs it with a client it was
      // never issued for. Gate on group membership rather than
      // `field.kind === 'secret'` so that case isn't missed. Runs here,
      // ahead of `safeParse`, because an unconfirmed save that is also
      // invalid must surface the confirmation requirement first — though
      // both leave nothing written, so the two orders are observationally
      // identical.
      const atomicGroups = plugin.configAtomicGroups ?? [];
      const touchedGroups = atomicGroups.filter((group) => group.keys.some((key) => key in toWrite));

      if (touchedGroups.length > 0 && !body.confirmLinkedIdentities) {
        const driverNames = authDriverNamesOf(crowi, plugin.name);
        const count = driverNames.length > 0 ? await crowi.model('UserIdentity').countDocuments({ provider: { $in: driverNames } }) : 0;
        if (count > 0) {
          return c.json(
            {
              error: {
                code: 'LINKED_IDENTITIES_EXIST' as const,
                message: `${count} user(s) are linked through this provider. Changing its credentials may prevent them from signing in.`,
                count,
              },
            },
            409,
          );
        }
      }

      const parsed = plugin.configSchema.safeParse(merged);
      if (!parsed.success) {
        return c.json(
          {
            error: {
              code: 'PLUGIN_CONFIG_VALIDATION_FAILED' as const,
              message: 'Plugin config failed validation',
              issues: parsed.error.issues.map((i) => ({
                path: i.path.map((p): string | number => (typeof p === 'symbol' ? String(p) : p)),
                message: i.message,
              })),
            },
          },
          422,
        );
      }

      const configService = crowi.getConfigService();

      // feature-plugin-config-live-verification — materialize the
      // verification plan HERE: after `safeParse` (the plan needs
      // `parsed.data` as the changed plugin's override — see
      // `createVerificationPlan`'s doc), but strictly BEFORE any of the
      // saves below touch Mongo or the config cache. Skipped entirely for
      // a no-op save (`toWrite` empty — nothing atomic or ordinary to
      // persist): a plan that will never be executed is just wasted
      // safeParse/deep-freeze work, and the pre-save-snapshot invariant is
      // moot when there is no save.
      // `manager` is guaranteed defined here — `plugin` above only resolves
      // via `manager?.getLoadedPlugin(name)`, so a truthy `plugin` implies a
      // truthy `manager`; TS can't see that dependency, hence the `!`.
      const verificationPlan =
        Object.keys(toWrite).length > 0 ? manager!.createVerificationPlan([`plugin:${plugin.name}`], { [plugin.name]: parsed.data }) : null;

      // RFC-0014 phase 4 — fields belonging to a `configAtomicGroups` group
      // leave the ordinary per-key write path entirely. A group is touched
      // as a whole whenever ANY of its members is in the request (computed
      // above, ahead of the confirmation gate), and the values written are
      // taken from the VALIDATED merge (`parsed.data`), not from the
      // request: that is what supplies an omitted secret from the
      // currently-stored value, so saving only the client id can never
      // blank the secret next to it.
      const atomicFieldNames = new Set(atomicGroups.flatMap((group) => group.keys));

      const writes: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(toWrite)) {
        if (atomicFieldNames.has(key)) continue;
        writes[`plugin:${plugin.name}:${key}`] = value;
      }

      try {
        for (const group of touchedGroups) {
          const values: Record<string, string> = {};
          for (const key of group.keys) {
            values[key] = String((parsed.data as Record<string, unknown>)[key] ?? '');
          }
          // Throws on a failed write, and deliberately runs BEFORE the
          // ordinary writes and the reconfigure below: nothing may observe
          // a credential group that was not persisted.
          await configService.saveConfigAtomicGroup('crowi', plugin.name, group.name, values);
        }
        if (Object.keys(writes).length > 0) {
          await configService.saveConfig('crowi', writes);
        }
      } catch (err) {
        debug('Error saving plugin config:', (err as Error).message);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }

      let hotReloaded = false;
      let reconfigureFailed = false;
      // feature-plugin-config-live-verification — `[]` (not omitted) on
      // every 200: a rolling-deploy old-api-replica peer never sends this
      // field at all (the contract field is optional for THAT reason), but
      // this handler always includes it, empty when verification never ran
      // (no-op save, or no affected plugin declares `verifyConfig`).
      let verificationResults: PluginVerificationResult[] = [];
      if (Object.keys(writes).length > 0 || touchedGroups.length > 0) {
        const result = await manager!.reconfigureAffected([`plugin:${plugin.name}`]);
        hotReloaded = result.attempted > 0 && result.succeeded === result.attempted;
        reconfigureFailed = result.attempted > result.succeeded;

        // Verification runs only on this existing `didPersist` success path
        // — after reconfigure, matching the design's ordering (save →
        // reconfigure → verify) — and never on a no-op/409/422/atomic-500
        // path (`verificationPlan` is `null` there, see above).
        if (verificationPlan) {
          const outcomes = await manager!.verifyAffectedConfig(verificationPlan);
          verificationResults = outcomes.map(
            ({ pluginName, result: outcome }): PluginVerificationResult =>
              outcome.status === 'ok' ? { plugin: pluginName, status: 'ok' } : { plugin: pluginName, status: 'failed', reason: outcome.reason },
          );
        }
      }

      return c.json({ ok: true as const, hotReloaded, reconfigureFailed, verificationResults }, 200);
    })
    .openapi(adminPluginsRoutes.clearRenderCacheAllRoute, async (c) => {
      const renderer = crowi.renderer;
      if (!renderer) return c.json(INTERNAL_ERROR_BODY, 500);
      try {
        const removedCount = await renderer.cache.invalidateAll();
        return c.json({ ok: true as const, clearedAt: new Date().toISOString(), removedCount }, 200);
      } catch (err) {
        debug('clearRenderCacheAll failed:', (err as Error).message);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    })
    .openapi(adminPluginsRoutes.clearRenderCachePluginRoute, async (c) => {
      const { name } = c.req.valid('query');
      const renderer = crowi.renderer;
      const manager = crowi.pluginManager;
      if (!renderer) return c.json(INTERNAL_ERROR_BODY, 500);
      if (manager && !manager.getLoadedPlugin(name)) return c.json(pluginNotFoundBody(name), 404);
      try {
        const removedCount = await renderer.cache.invalidatePlugin(name);
        return c.json({ ok: true as const, clearedAt: new Date().toISOString(), removedCount }, 200);
      } catch (err) {
        debug('clearRenderCachePlugin failed:', (err as Error).message);
        return c.json(INTERNAL_ERROR_BODY, 500);
      }
    });
};
