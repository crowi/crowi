import type Crowi from 'src/crowi';
import { isPageWriteBoundaryViewInstalled } from 'src/models/page-write-boundary';
import {
  assertPluginModelAccessReady,
  type LoadedPluginCapabilityInput,
  PAGE_WRITE_COMMANDS,
  PAGE_WRITE_SITES,
  type PageWriteCommand,
  type PageWriteSite,
  REVISION_READ_SITES,
  type RevisionReadSite,
} from './page-write-registry';

/**
 * What must be true before a write-protection arm can be switched on, and the runtime check that the
 * model authority itself can be. This module owns the arm names, the closed readiness result, the table
 * of what each arm requires, and `assertModelAuthorityWriteReady`. The activation gate (`activation-arm.ts`
 * and the activation migrations) owns the arm state: an operator enables each arm with a forward-only
 * migration applied while every API replica is stopped, and each replica reads the enabled arms once at boot.
 * The closed Page write mode under `model-authority` follows from that boot-time read.
 *
 * Imports run one way: the registry and the boundary come in here; nothing here is imported by either.
 */

export type ActivationArm = 'revision-staging' | 'page-marker-producers' | 'model-authority';

/** Enable order. The set of enabled arms is always a prefix of this list. */
export const ARM_ORDER: readonly ActivationArm[] = ['revision-staging', 'page-marker-producers', 'model-authority'];

export type ActivationReadiness =
  | Readonly<{ ok: true; arm: ActivationArm; state: 'enabled' }>
  | Readonly<{
      ok: false;
      arm: ActivationArm;
      reason: 'model-authority-write-not-ready' | 'required-closure-not-ready' | 'activation-conflict';
    }>;

/** The contract `activation-arm.ts` implements. Declared here only so callers and the gate agree on the shape. */
export interface ActivationReadinessGate {
  assertActivationReady(crowi: Crowi, arm: ActivationArm): Promise<ActivationReadiness>;
}

export type ActivationClosure =
  | 'page-write-source-gate'
  | 'revision-read-source-gate'
  | 'revision-reader-closure'
  | 'plugin-inventory'
  | 'creation-protocol'
  | 'recovery-repair-resumer'
  | 'marker-hidden-read-closure'
  | 'user-pinned-writers-interlocked'
  | 'all-page-write-sites-landed'
  | 'boundary-view-installed';

const REVISION_STAGING_CLOSURES = ['page-write-source-gate', 'revision-read-source-gate', 'revision-reader-closure', 'plugin-inventory'] as const;

/**
 * The closures each arm requires, judged by the migration that enables it against the build and plugins of
 * the process running that migration. `page-marker-producers` needs everything `revision-staging` does plus
 * the hierarchy leaf's creation protocol, the recovery-repair leaf's resumer, the read closure that hides
 * marker-held Pages, and every user-reachable pinned-field writer landed and interlocked. `model-authority`
 * needs every site landed, the plugin inventory and the installed boundary view; it does not need the
 * boundary to be closed — each replica closes it at boot once it reads the arm as enabled.
 */
export const ACTIVATION_REQUIRED_CLOSURES: Readonly<Record<ActivationArm, readonly ActivationClosure[]>> = {
  'revision-staging': REVISION_STAGING_CLOSURES,
  'page-marker-producers': [
    ...REVISION_STAGING_CLOSURES,
    'creation-protocol',
    'recovery-repair-resumer',
    'marker-hidden-read-closure',
    'user-pinned-writers-interlocked',
  ],
  'model-authority': ['all-page-write-sites-landed', 'plugin-inventory', 'boundary-view-installed'],
};

/** One loaded plugin as the readiness check sees it: its package and the model names it declared. */
export interface LoadedPluginCapability extends LoadedPluginCapabilityInput {
  readonly modelAccess: string[];
}

/** One plugin as the readiness check sees it: only its package name and its sorted `modelAccess` names are read. */
export const toPluginCapability = (plugin: { name: string; modelAccess?: readonly string[] }): LoadedPluginCapability => ({
  packageName: plugin.name,
  modelAccess: [...(plugin.modelAccess ?? [])].sort(),
});

/** The loaded-plugin inventory, or null when there is no plugin manager (a Crowi that has not booted plugins). */
export function readLoadedPluginCapabilities(crowi: Crowi): LoadedPluginCapability[] | null {
  if (crowi.pluginManager === null) return null;
  return crowi.pluginManager.getLoadedPlugins().map(toPluginCapability);
}

export type ModelAuthorityWriteReadiness =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'plugin-inventory-unavailable' }
  | { readonly ok: false; readonly reason: 'plugin-model-access-not-allowlisted'; readonly message: string }
  | { readonly ok: false; readonly reason: 'page-write-sites-not-landed'; readonly keys: readonly string[] }
  | { readonly ok: false; readonly reason: 'page-write-commands-not-landed'; readonly ids: readonly string[] }
  | { readonly ok: false; readonly reason: 'revision-readers-not-landed'; readonly keys: readonly string[] }
  | { readonly ok: false; readonly reason: 'boundary-view-not-installed' };

/** Everything the readiness verdict reads, so the verdict can be evaluated without a running Crowi. */
export interface ModelAuthorityReadinessInputs {
  readonly plugins: readonly LoadedPluginCapability[] | null;
  /**
   * `landed` on an expected-present entry means its final protocol is wired; on an expected-absent entry
   * (a tombstone) it means the site really is gone. Either way an entry that is not landed blocks readiness.
   */
  readonly sites: readonly Pick<PageWriteSite, 'key' | 'landed'>[];
  readonly commands: readonly Pick<PageWriteCommand, 'id' | 'landed'>[];
  readonly readers: readonly Pick<RevisionReadSite, 'key' | 'landed'>[];
  readonly boundaryViewInstalled: boolean;
}

/** The verdict itself: pure, and closed — an absent plugin inventory is a failure, never an empty one. */
export function evaluateModelAuthorityWriteReadiness(inputs: ModelAuthorityReadinessInputs): ModelAuthorityWriteReadiness {
  if (inputs.plugins === null) return { ok: false, reason: 'plugin-inventory-unavailable' };
  const plugins = assertPluginModelAccessReady(inputs.plugins);
  if (!plugins.ok) return { ok: false, reason: plugins.reason, message: plugins.message };

  const unlandedSites = inputs.sites.filter((site) => !site.landed).map((site) => site.key);
  if (unlandedSites.length > 0) return { ok: false, reason: 'page-write-sites-not-landed', keys: unlandedSites };

  const unlandedCommands = inputs.commands.filter((command) => !command.landed).map((command) => command.id);
  if (unlandedCommands.length > 0) return { ok: false, reason: 'page-write-commands-not-landed', ids: unlandedCommands };

  const unlandedReaders = inputs.readers.filter((site) => !site.landed).map((site) => site.key);
  if (unlandedReaders.length > 0) return { ok: false, reason: 'revision-readers-not-landed', keys: unlandedReaders };

  if (!inputs.boundaryViewInstalled) return { ok: false, reason: 'boundary-view-not-installed' };
  return { ok: true };
}

/**
 * Whether the model authority can take over Page writes: every registered writer and reader is on its
 * final protocol, no unknown plugin holds Page or Revision access, and `crowi.model('Page')` is the
 * installed boundary view. It reads typed registry state and the runtime interposition only — it does
 * not parse source, and it does not require the boundary to be closed. A caller that runs before the
 * plugins are loaded passes the inventory it read itself.
 */
export function assertModelAuthorityWriteReady(
  crowi: Crowi,
  options: { plugins?: readonly LoadedPluginCapability[] | null } = {},
): ModelAuthorityWriteReadiness {
  return evaluateModelAuthorityWriteReadiness({
    plugins: options.plugins !== undefined ? options.plugins : readLoadedPluginCapabilities(crowi),
    sites: PAGE_WRITE_SITES,
    commands: PAGE_WRITE_COMMANDS,
    readers: REVISION_READ_SITES,
    boundaryViewInstalled: isPageWriteBoundaryViewInstalled(crowi),
  });
}
