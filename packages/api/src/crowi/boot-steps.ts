import type Crowi from 'src/crowi';
import { attachFeedDelivery } from 'src/feed-delivery/attach';
import { runBootMigrations } from 'src/migration/run-boot-migrations';
import { setPageWriteBoundaryMode } from 'src/models/page-write-boundary';
import { getActivationSnapshot, loadActivationSnapshot } from 'src/service/page-access/activation-arm';
import {
  assertActivationRowCoversPolicyData,
  assertBornModelHoldsNoLegacyData,
  assertCutoverBootConsistency,
  loadCutoverSnapshot,
} from 'src/service/page-access/cutover-state';
import { establishFreshInstallAuthority } from 'src/service/page-access/fresh-install-authority';
import type { BootLayer } from 'src/util/boot-reporter';
import { runOAuthClientSeed } from 'src/util/oauth-client-seed';

/** `accessRepair`: the CLI process is `crowi-admin access-repair`, which has to start on the damage it repairs. */
export type BootContext = { mode: 'server' | 'cli'; accessRepair?: boolean };

/**
 * A single boot step, declarative enough that `runInitLayers()` (the
 * server's `init()`) and `initForCli()` (`@crowi/admin-cli`'s lightweight
 * init) can both derive their sequence from the same `ALL_BOOT_STEPS` array
 * via `resolveBootOrder()` instead of hand-listing steps twice — see
 * `.feature-state/specs/feature-boot-sequence-declarative.md`.
 */
export interface BootStep {
  name: string;
  /** Display-only grouping consumed by `runInitLayers()`'s reporter.beginLayer/endLayer. Does not affect ordering. */
  layer: BootLayer;
  /** Names of steps that must run before this one (backward references only — see `ALL_BOOT_STEPS`' ordering note below). */
  after?: string[];
  /**
   * Label `runInitLayers()`'s `step()` timing wrapper passes to `bootDebug`
   * (the `DEBUG=crowi:boot` phase name). Optional — falls back to `name`.
   * Set on every `ALL_BOOT_STEPS` entry below to reproduce the exact
   * `setupXxx`/`runXxx` labels the old hand-written `step('setupEncryption',
   * ...)` calls emitted before this file existed, so pre-existing
   * `DEBUG=crowi:boot` output is unchanged (AC-11). A newly added step with
   * no prior debug label can simply omit this and let it default to `name`.
   */
  debugLabel?: string;
  run: (crowi: Crowi, ctx: BootContext) => void | Promise<void>;
}

/**
 * The full boot sequence, in `runInitLayers()`'s current execution order.
 *
 * Ordering note: every `after` entry here references a step that appears
 * *earlier* in this array. `resolveBootOrder()`'s DFS pushes a node only
 * once all of its `after` deps are already pushed, so as long as every dep
 * is a backward reference, iterating the array top-level and visiting each
 * name in turn reproduces this exact array order in the output — the
 * topological sort is a no-op on an already-sorted input. Do not add a
 * forward reference (an `after` naming a step that appears later in this
 * array); doing so would make `resolveBootOrder(ALL_BOOT_STEPS)` reorder
 * relative to this list, silently changing `runInitLayers()`'s behaviour.
 */
export const ALL_BOOT_STEPS: BootStep[] = [
  {
    name: 'encryption',
    layer: 'core',
    debugLabel: 'setupEncryption',
    run: (crowi) => crowi.setupEncryption(),
  },
  {
    name: 'database',
    layer: 'core',
    debugLabel: 'setupDatabase',
    run: async (crowi) => {
      await crowi.setupDatabase();
    },
  },
  {
    name: 'renderCacheRetention',
    layer: 'core',
    // Before `models`: registering the model starts building its indexes, which would conflict with the TTL index an
    // earlier version left.
    after: ['database'],
    debugLabel: 'ensureRenderCacheRetention',
    run: (crowi) => crowi.ensureRenderCacheRetention(),
  },
  {
    name: 'models',
    layer: 'core',
    debugLabel: 'setupModels',
    run: (crowi) => crowi.setupModels(),
  },
  {
    name: 'activationState',
    layer: 'core',
    // Every process that can write Pages — the server and the admin CLI alike — runs under the arms it reads
    // here. The CLI keeps this step: its own Page rewrites must obey the same arms. A failed read stops boot
    // rather than reading as "disabled". Before reading, a server on an empty database creates the row of a
    // fresh install (born under the model authority when its build is ready); the CLI never writes here, so on
    // any other database this is a read only.
    after: ['models'],
    debugLabel: 'loadActivationSnapshot',
    run: async (crowi, ctx) => {
      if (ctx.mode === 'server') await establishFreshInstallAuthority(crowi);
      await loadActivationSnapshot(crowi);
    },
  },
  {
    name: 'cutoverState',
    layer: 'core',
    // Right after the arms and before any migration or plugin: the authority and the Page write mode of this
    // process are fixed here for its lifetime. A server needs the cutover and the model-authority arm to agree;
    // the CLI may also resume a frozen cutover whose arm is already on. A deployment born under the model authority
    // that has since been loaded with legacy Pages is refused in both, so nothing reads them as migrated; only
    // `crowi-admin access-repair` starts, since a damaged Page trips the same check and that command mends it. A database holding
    // policy data without the activation row is refused in both too, so it is never read as legacy. With the arm on, the stable Page view is
    // closed before any plugin can take it. A failed or corrupt read stops boot rather than reading as legacy.
    after: ['models', 'activationState'],
    debugLabel: 'loadCutoverSnapshot',
    run: async (crowi, ctx) => {
      const { cutover } = await loadCutoverSnapshot(crowi);
      const { arms } = getActivationSnapshot(crowi);
      assertCutoverBootConsistency(cutover, arms, ctx.mode);
      if (!(ctx.mode === 'cli' && ctx.accessRepair)) await assertBornModelHoldsNoLegacyData(crowi, cutover);
      await assertActivationRowCoversPolicyData(crowi);
      if (arms['model-authority']) setPageWriteBoundaryMode(crowi, 'closed');
    },
  },
  {
    name: 'redis',
    layer: 'core',
    debugLabel: 'setupRedisClient',
    run: (crowi) => crowi.setupRedisClient(),
  },
  {
    name: 'config',
    layer: 'config',
    after: ['models'],
    debugLabel: 'setupConfig',
    run: (crowi) => crowi.setupConfig(),
  },
  {
    name: 'artifactPolicy',
    layer: 'config',
    // Right after `config` so
    // the resolver reads the freshly-loaded in-memory `crowi` namespace;
    // before `bootMigrations` per this file's own array-order-is-execution-
    // order contract (an earlier position than `bootMigrations` is fine —
    // this step never touches the DB beyond the config already loaded).
    after: ['config'],
    debugLabel: 'checkArtifactPolicy',
    run: (crowi) => {
      crowi.reportArtifactPolicyAtBoot();
    },
  },
  {
    name: 'bootMigrations',
    layer: 'config',
    after: ['config'],
    debugLabel: 'runBootMigrations',
    run: async (crowi) => {
      await runBootMigrations(crowi);
    },
  },
  {
    name: 'passkeyCapability',
    layer: 'config',
    // After the migrations, so the count of stored keys is read from indexed data.
    after: ['config', 'models', 'bootMigrations'],
    debugLabel: 'reportPasskeyCapabilityAtBoot',
    run: async (crowi) => {
      await crowi.reportPasskeyCapabilityAtBoot();
    },
  },
  {
    name: 'securityEvents',
    layer: 'config',
    after: ['models'],
    debugLabel: 'prepareSecurityEvents',
    run: (crowi) => crowi.prepareSecurityEvents(),
  },
  {
    name: 'relationUniqueIndexes',
    layer: 'config',
    // Only reachable once every blocking preflight migration has been
    // confirmed clean by `bootMigrations` above — building the `Like` /
    // `Seen` unique index against not-yet-migrated data would race
    // concurrent writers into duplicate `{page,user}` rows.
    after: ['models', 'bootMigrations'],
    debugLabel: 'ensureRelationUniqueIndexes',
    run: async (crowi) => {
      await crowi.ensureRelationUniqueIndexes();
    },
  },
  {
    name: 'accessPolicyBootstrap',
    layer: 'config',
    // Owns every RBAC collection and the Page collection's index build (their
    // schemas set `autoIndex`/`autoCreate` off), so it must run after the boot
    // migrations have cleaned the data an index could be built against. It only
    // ever starts on a server boot: the CLI must not change collections as a
    // side effect of starting up.
    after: ['models', 'bootMigrations', 'relationUniqueIndexes'],
    debugLabel: 'ensureAccessPolicyBootstrap',
    run: async (crowi) => {
      await crowi.ensureAccessPolicyBootstrap();
    },
  },
  {
    name: 'seedOAuthClients',
    layer: 'config',
    // Idempotent upsert ($setOnInsert) — runs after setupModels so the
    // OAuthClient model is registered; disjoint from the migrations above.
    after: ['models'],
    debugLabel: 'seedOAuthClients',
    run: (crowi) => runOAuthClientSeed(crowi),
  },
  {
    name: 'renderer',
    layer: 'services',
    // Renderer must boot BEFORE plugins so PluginManager.activate() can hand
    // plugins a registry that already has the core 4 transforms (TOC /
    // wikilinks / mentions / codeBlockLanguages) registered.
    after: ['config', 'models'],
    debugLabel: 'setupRenderer',
    // CLI mode skips the page-save side-effect listeners (mention dispatch /
    // render-cache invalidation) — a bulk migration's updatePage writes must
    // not @-ping users or race the CLI's teardown connection close.
    run: (crowi, ctx) => crowi.setupRenderer(ctx.mode === 'cli' ? { registerPageEventListeners: false } : undefined),
  },
  {
    name: 'plugins',
    layer: 'services',
    // Plugins must boot AFTER config/models are ready (so PluginContext can
    // read config and access models) and after the renderer (see above).
    after: ['config', 'models', 'renderer'],
    debugLabel: 'setupPlugins',
    run: (crowi) => crowi.setupPlugins(),
  },
  {
    name: 'mailer',
    layer: 'services',
    // Migrating to plugin-provided drivers; any conflict should fail
    // noisily after plugins have booted.
    after: ['plugins'],
    debugLabel: 'setupMailer',
    run: (crowi) => crowi.setupMailer(),
  },
  {
    name: 'feedDelivery',
    layer: 'services',
    debugLabel: 'feedDelivery',
    // Evaluation reads the authorization state the process booted with, and the send goes through a plugin.
    after: ['models', 'activationState', 'cutoverState', 'plugins'],
    run: async (crowi) => {
      crowi.feedDeliveryAttachment = await attachFeedDelivery(crowi);
    },
  },
  {
    name: 'lru',
    layer: 'services',
    debugLabel: 'setupLRU',
    run: (crowi) => crowi.setupLRU(),
  },
];

/**
 * Boot steps `initForCli()` (`@crowi/admin-cli`'s lightweight init) omits:
 * Redis / mailer / search / LRU / the render-cache TTL index change / the
 * security event collection / the boot-time migration framework /
 * the relation unique-index build — the migration (and the index build that depends on it being clean) belongs to
 * the long-running server so it runs the DB-mutating work exactly once; the
 * CLI shouldn't mutate Mongo as a side effect of starting up. Named here as
 * a single set so "what does the CLI skip" is readable in one place instead
 * of re-derived from which steps `initForCli()` happens to call.
 */
export const CLI_SKIP_STEPS: ReadonlySet<string> = new Set([
  'renderCacheRetention',
  'redis',
  // The CLI never delivers
  // artifacts and reserves stdout for command output, not boot notes.
  'artifactPolicy',
  'bootMigrations',
  // A server diagnostic, like `artifactPolicy`.
  'passkeyCapability',
  'securityEvents',
  'relationUniqueIndexes',
  'accessPolicyBootstrap',
  'seedOAuthClients',
  'mailer',
  // The CLI never sends digests.
  'feedDelivery',
  'lru',
]);

/**
 * `initForCli({ withoutConfig: true })`: nothing reads the Config collection, so a deployment whose
 * `CROWI_ENCRYPTION_KEY` was lost or changed still boots. `plugins` needs the config and `renderer`
 * is only there for them, so both go with it.
 */
export const CLI_NO_CONFIG_SKIP_STEPS: ReadonlySet<string> = new Set([...CLI_SKIP_STEPS, 'config', 'renderer', 'plugins']);

/**
 * Topologically sort `steps` by their `after` edges. Mirrors
 * `plugin/topo-sort.ts`'s `topoSortPlugins()` (DFS + `visiting`/`visited` +
 * `trail`-based cycle reporting) with the vocabulary read as `after`/`skip`
 * instead of `requires`/`alreadyLoaded` — kept as a deliberate duplicate
 * rather than a shared helper (see spec 未確定事項 1: two call sites don't
 * justify the abstraction yet).
 *
 * `options.skip` removes the named steps from the output while treating
 * any other step's `after` reference to a skipped name as already
 * satisfied — this is *not* the same as `topoSortPlugins`'s
 * `alreadyLoaded`, which only ever describes names outside the input set.
 * Here a skipped name IS declared in `steps`; it is simply never visited
 * into the output. This is what lets `initForCli()` omit `redis` /
 * `bootMigrations` / `relationUniqueIndexes` / `seedOAuthClients` / `mailer`
 * / `lru` without the steps that (harmlessly, for the other boot path)
 * reference them via `after` failing to resolve.
 *
 * @throws on a duplicate step name.
 * @throws on an `after` entry that resolves to neither a declared step nor
 *         a skipped name.
 * @throws on a cycle, naming the steps involved.
 */
export function resolveBootOrder(steps: BootStep[], options: { skip?: ReadonlySet<string> } = {}): BootStep[] {
  const skip = options.skip ?? new Set<string>();

  const byName = new Map<string, BootStep>();
  for (const s of steps) {
    if (byName.has(s.name)) {
      throw new Error(`Boot step '${s.name}' declared twice.`);
    }
    byName.set(s.name, s);
  }

  // Validate `after` references resolve — either declared in this batch or
  // explicitly named in `skip` (in which case the dependent's edge is
  // considered satisfied without the dependency ever running).
  for (const s of steps) {
    for (const dep of s.after ?? []) {
      if (!byName.has(dep) && !skip.has(dep)) {
        throw new Error(`Boot step '${s.name}' requires '${dep}', which is not declared.`);
      }
    }
  }

  const visited = new Set<string>();
  const visiting = new Set<string>();
  const order: BootStep[] = [];

  const visit = (name: string, trail: string[]): void => {
    if (visited.has(name)) return;
    if (visiting.has(name)) {
      // Report only the cycle itself, from the first re-encounter of `name`
      // — not the acyclic prefix in `trail` that merely led into it.
      const cycle = trail.slice(trail.indexOf(name));
      throw new Error(`Boot step dependency cycle detected: ${[...cycle, name].join(' → ')}`);
    }
    if (skip.has(name)) {
      // Excluded from the output — but mark visited so any step depending
      // on it treats the edge as already satisfied, same as `alreadyLoaded`
      // in `topoSortPlugins`.
      visited.add(name);
      return;
    }
    const step = byName.get(name);
    if (!step) return; // validated above — reachable only via a skip-only dep name that isn't declared here
    visiting.add(name);
    for (const dep of step.after ?? []) {
      visit(dep, [...trail, name]);
    }
    visiting.delete(name);
    visited.add(name);
    order.push(step);
  };

  for (const s of steps) {
    visit(s.name, []);
  }

  return order;
}
