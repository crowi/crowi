import type { Http2Bindings, HttpBindings } from '@hono/node-server';
import { createAdaptorServer } from '@hono/node-server';
import Debug from 'debug';
import http from 'http';
import mongoose from 'mongoose';
import path, { sep } from 'path';
import { createClient } from 'redis';
import { reportArtifactPolicyAtBoot } from 'src/artifact/policy';
import { type AttachedCollab, attachCollabServer } from 'src/collab/attach';
import { ALL_BOOT_STEPS, CLI_NO_CONFIG_SKIP_STEPS, CLI_SKIP_STEPS, resolveBootOrder } from 'src/crowi/boot-steps';
import events from 'src/events';
import { registerMentionDispatch } from 'src/events/mention-dispatch';
import { registerPresencePageBroadcast } from 'src/events/presence-broadcast';
import { registerRenderCacheInvalidation } from 'src/events/render-cache';
import { buildHonoApp } from 'src/hono';
import { dispatchToHonoApp } from 'src/hono/path-rewrite';
import models from 'src/models';
import type { AttachedFeedDelivery } from 'src/feed-delivery/attach';
import type { FeedDeliveryServices } from 'src/service/feed-delivery';
import { type AttachedNotifications, attachNotificationsServer } from 'src/notifications/attach';
import { PluginManager, type PluginRegistries } from 'src/plugin';
import { reportPasskeyCapabilityAtBoot } from 'src/service/passkey-capability';
import { type AttachedPresence, attachPresenceServer } from 'src/presence/attach';
import { type AuthorizationInvalidationRuntime, createAuthorizationInvalidationRuntime } from 'src/service/page-access/realtime-invalidation';
import { startPagePolicyResumeTimer } from 'src/service/page-access/page-policy-resume-timer';
import { startUserHomeRollout } from 'src/service/page-access/user-home-rollout';
import { createRenderer, type Renderer } from 'src/renderer';
import { MailService } from 'src/service/mail';
import { installPageWriteBoundary } from 'src/models/page-write-boundary';
import { ensureRenderCacheRetention } from 'src/models/plugin-render-cache';
import { prepareSecurityEvents } from 'src/models/security-event';
import { ensureAccessPolicyBootstrap } from 'src/service/page-access/access-policy-bootstrap';
import { deriveLiveCommandStatics } from 'src/service/page-access/page-write-registry';
import { type BootLayer, type BootReporter, createBootReporter, formatFailMarker } from 'src/util/boot-reporter';
import { resetKeyProvider } from 'src/util/crypto';
import { type ArtifactDeliveryEnv, validateEnv } from 'src/util/env-schema';
import { createLogRecord, type LogRecord } from 'src/util/logger';
import { writeFatal } from 'src/util/logger-sink';
import { normalizeProcessFailureReason } from 'src/util/process-failure-reason';
import { buildRedisOpts, redisReconnectForever } from 'src/util/redis-opts';
import ConfigService from '../service/config';
import LRU from '../service/lru';

// `package.json` sits outside `rootDir` (tsconfig scopes emit to `./src`),
// so a static `import` would trip tsc's rootDir check under `tsc && tsc-alias`.
// eslint-disable-next-line @typescript-eslint/no-var-requires, @typescript-eslint/no-require-imports
const pkg = require('../../package.json');

type Models = { [K in keyof typeof models]: ReturnType<(typeof models)[K]> };

type Events = { [K in keyof typeof events]: InstanceType<(typeof events)[K]> };

const debug = Debug('crowi:crowi');
const bootDebug = Debug('crowi:boot');

/**
 * Best-effort synchronous stdout write for the `@@crowi:fail` marker. A
 * synchronous throw is caught and discarded so it can never skip the
 * fatal-record handoff that follows; a `false` return (backpressure) is
 * likewise ignored — no callback, `error` listener, or `drain` wait is
 * added, since the immediately-following fatal write terminates the
 * process before any of those could ever fire.
 */
function writeFailMarkerBestEffort(reason: string): void {
  try {
    process.stdout.write(`${formatFailMarker('api', reason)}\n`);
  } catch {
    // See this function's doc comment.
  }
}

/**
 * Emit a `crowi:boot` log after each init phase so we can tell which step
 * dominates a slow dev startup. Per-phase duration is read off `debug`'s
 * built-in `+Xms` (gap to the previous log on the same namespace); we
 * only need to name the phase here.
 */
async function step<T>(name: string, fn: () => T | Promise<T>): Promise<T> {
  const result = await fn();
  bootDebug(name);
  return result;
}

class Crowi {
  version: string;

  rootDir: string;

  pluginDir: string;

  publicDir: string;

  resourceDir: string;

  tmpDir: string;

  cacheDir: string;

  mongoose: any = null;

  // FIXME after service/config typed
  config: any;

  mailer: MailService | null = null;

  lru: any = {};

  // FIXME: {} をアサインしないで済む方法を捜す
  models: Models = {} as any as Models;

  events: Events = {} as any as Events;

  env: typeof process.env;

  baseUrl: string | null = null;

  node_env: string;

  port: number;

  redis: any = null;

  redisUrl: string | null;

  redisOpts: any;

  /**
   * `MONGO_URI` (or an alias), resolved + format-validated once by
   * `validateEnv()` in the constructor. Replaces the alias-resolution that
   * used to live inline in `setupDatabase()`.
   */
  mongoUri: string;

  /**
   * `CROWI_ENCRYPTION_KEY`, trimmed + format-validated once by
   * `validateEnv()` in the constructor; `null` when unset (or
   * whitespace-only — trimmed the same way `validateEnv()` decided whether
   * to run its own format check, so this can never disagree with the
   * validation result). `setupEncryption()` reads this instead of
   * `this.env.CROWI_ENCRYPTION_KEY` directly, so "is the key configured" has
   * exactly one answer instead of two independently-truthy checks.
   */
  encryptionKey: string | null = null;

  /**
   * RFC-0014 phase 1 §5 — fully resolved federated-auth trusted origins
   * (`AUTH_PUBLIC_API_URL` / `AUTH_PUBLIC_WEB_URL`, `CLIENT_URL` /
   * same-origin fallback chain already applied by `validateEnv()`), or
   * `null` when unresolvable. Public (like `redisUrl` / `mongoUri` /
   * `encryptionKey`) so tests can override it directly for the shared
   * singleton `crowi` (`src/test/setup.ts`), which normally boots with none
   * of the three source env vars set; handler code reads it via
   * `getFederatedAuthPublicUrls()` instead — see that method's doc comment.
   */
  federatedAuthPublicUrls: { apiUrl: string; webUrl: string } | null = null;

  /**
   * The artifact/Crowi origin
   * pair `validateEnv()` resolved once at construction (`CROWI_ARTIFACT_ORIGIN`
   * / `CLIENT_URL`, already cross-validated — see `util/env-schema.ts`'s
   * `resolveArtifactDeliveryOrigins`). Process-fixed, like `redisUrl` /
   * `mongoUri`. Public so tests can override it directly for the shared
   * singleton `crowi` (`src/test/setup.ts`); handler / policy code reads it
   * via `getArtifactDeliveryEnv()` instead — never the request's Host /
   * Origin header, for the same reason `getBaseUrl()` never does.
   */
  artifactDeliveryEnv: ArtifactDeliveryEnv = { artifactOrigin: null, crowiOrigin: null };

  /**
   * `warn`-severity findings from the constructor's one-time
   * `validateEnv()` call (item #25 / feature-boot-env-validation). Flushed
   * as a consolidated report by `emitEnvValidationWarnings()`, called from
   * both boot entry points (`runInitLayers()` and `initForCli()`) so
   * neither path drifts from the other.
   */
  envValidationWarnings: string[] = [];

  /**
   * PluginManager + resolved registries. Available after `setupPlugins`
   * runs in `init()`. `null` until then so a half-booted process is
   * obvious in stack traces.
   */
  pluginManager: PluginManager | null = null;

  pluginRegistries: PluginRegistries | null = null;

  /**
   * Markdown renderer pipeline + registry. Available after
   * `setupRenderer` runs in `init()` (between `setupModels` and
   * `setupPlugins` — so PluginManager can layer external plugins on
   * top of the core registrations).
   */
  renderer: Renderer | null = null;

  /**
   * Hocuspocus engine attach handle (RFC-0003 Phase 9 same-process).
   * Built lazily in `start()` after the http.Server is listening so
   * the `'upgrade'` event can be wired before any client connects.
   * `null` outside of the running server (= `init()` finished but
   * `start()` hasn't run yet, or after `shutdown()`).
   */
  collabAttachment: AttachedCollab | null = null;

  /**
   * RFC-0026 — the production delivery of authorization invalidations to live collab and presence connections. Built
   * in `start()`: both attachments are registered with it and it is started before the server listens. A process that
   * never starts the server (the CLI, most tests) has none, and the default invalidation port answers that the port
   * is not registered.
   */
  authorizationInvalidation: AuthorizationInvalidationRuntime | null = null;

  /** The background pass over the existing user pages, started once the server listens (`start()` only). */
  userHomeRollout: ReturnType<typeof startUserHomeRollout> | null = null;

  /** The timer that continues page policy changes a stopped process left unfinished (`start()` only). */
  pagePolicyResumeTimer: { shutdown(): Promise<void> } | null = null;

  /**
   * Presence WebSocket attach handle (RFC-0005). Built in `start()`
   * alongside `collabAttachment`; wires the `/presence` ws noServer
   * handler so page viewers get the live-presence row. `null` outside
   * of the running server.
   */
  presenceAttachment: AttachedPresence | null = null;

  /**
   * Notifications realtime invalidation WebSocket attach handle. Built
   * in `start()` next to `collabAttachment` / `presenceAttachment`;
   * wires the `/notifications/<userId>` ws noServer handler so the
   * NotificationBell can drop its 30-second polling loop in favour of
   * Redis-pub/sub-driven invalidation. `null` outside of the running
   * server.
   */
  notificationsAttachment: AttachedNotifications | null = null;

  feedDeliveryAttachment: AttachedFeedDelivery | null = null;

  /** Composed by `buildHonoApp`; the feed delivery scheduler reads it at each tick. */
  feedDeliveryServices: FeedDeliveryServices | null = null;

  /**
   * Docker-style boot progress reporter (feature-boot-progress-ui). Spans
   * `init()` (core/config/services layers) and `start()` (server layer), so it
   * lives on the instance rather than a local. `null` for the CLI lightweight
   * init (`initForCli`) which keeps the legacy quiet UX.
   */
  bootReporter: BootReporter | null = null;

  /**
   * Set by `initForCli()` before any boot step runs. Lets a step shared by
   * both boot entry points — currently only `setupPlugins()` — tell them
   * apart, so `@crowi/admin-cli` can keep its own stdout reserved for command
   * output (`--json | jq` piping) instead of mixing in boot noise, without
   * touching `init()`'s (the server's) unrelated boot UI
   * (feature-admin-cli-quiet-output). Stays `false` for the server.
   */
  cliContext = false;

  initialized = false;

  /**
   * In-flight fire-and-forget side effects (EventEmitter listeners +
   * Mongoose `post('save')` hooks that start an un-awaited DB/redis write).
   * `trackSideEffect` adds the promise here and removes it on settle;
   * `drainSideEffects` awaits the set until it is empty.
   *
   * Tracking costs a Set add/delete per side effect on the request path.
   * `drainSideEffects` is awaited (with a deadline) by the shutdown path in
   * `util/server-lifecycle.ts`, and by the test harness before disconnecting
   * Mongo so settling writes do not race the close.
   */
  private inFlightSideEffects = new Set<Promise<unknown>>();

  constructor(rootdir: string, env: typeof process.env) {
    this.version = pkg.version;

    this.env = env;

    // Single validation pass for every Crowi-owned env var (item #25).
    // Throws (all `fail`-severity problems at once) before anything else
    // runs; `warnings` are stashed and flushed later via
    // `emitEnvValidationWarnings()` so they don't get lost before a
    // `bootReporter` exists. `this.env` itself is untouched — only the
    // handful of derived fields below are replaced.
    const envResult = validateEnv(env);
    this.envValidationWarnings = envResult.warnings;

    this.baseUrl = envResult.values.baseUrl;
    this.node_env = envResult.values.nodeEnv;
    this.port = envResult.values.port;
    this.redisUrl = envResult.values.redisUrl;
    this.mongoUri = envResult.values.mongoUri;
    this.encryptionKey = envResult.values.encryptionKey;
    this.federatedAuthPublicUrls = envResult.values.federatedAuthPublicUrls;
    this.artifactDeliveryEnv = envResult.values.artifactDelivery;

    const redisRejectUnauthorized = this.env.REDIS_REJECT_UNAUTHORIZED !== '0';
    this.redisOpts = this.buildRedisOpts(this.redisUrl, redisRejectUnauthorized);

    this.rootDir = rootdir;
    this.pluginDir = path.join(this.rootDir, 'node_modules') + sep;
    this.publicDir = path.join(this.rootDir, 'public') + sep;
    this.resourceDir = path.join(this.rootDir, 'resource') + sep;
    this.tmpDir = path.join(this.rootDir, 'tmp') + sep;
    this.cacheDir = path.join(this.tmpDir, 'cache');

    this.setupEvents();
  }

  async init() {
    const initStart = Date.now();
    // Baseline log so the first phase's `+Xms` measures its own duration
    // rather than reading +0ms (debug's default when there's no prior log
    // on the namespace).
    bootDebug('init start');

    // Boot progress reporter — owns stdout (debug-independent) so operators
    // see layered spinner/✓ progress without `DEBUG=crowi:*`. Degrades to
    // structured plain lines on non-TTY (prod / `| cat`) or when DEBUG is set.
    // Silenced under jest: each of the 100+ test files boots Crowi, so the
    // per-layer `[boot] … ok` lines would otherwise flood the test output.
    const reporter = createBootReporter({ quiet: Boolean(process.env.JEST_WORKER_ID) });
    this.bootReporter = reporter;

    // A step throwing (DB/Redis down is the common dev case) rejects out of
    // init(); without this guard the spinner interval keeps redrawing the same
    // line — corrupting the machine-readable fatal record `exitOnError` hands
    // off, and the terminal display around it — and the hidden cursor never
    // comes back. Stop the spinner before the rejection propagates.
    // `dispose()` is idempotent, so `exitOnError` calling it again is
    // harmless.
    try {
      await this.runInitLayers(reporter);
    } catch (err) {
      reporter.dispose();
      throw err;
    }

    bootDebug(`init complete in ${Date.now() - initStart}ms`);
    this.initialized = true;
  }

  /**
   * Runs `ALL_BOOT_STEPS` (see `boot-steps.ts`) in `resolveBootOrder()`'s
   * output order — the topological sort of each step's `after` deps, which
   * (because every `after` in `ALL_BOOT_STEPS` is a backward reference) is
   * exactly the array's declaration order. `reporter.beginLayer`/`endLayer`
   * is display-only grouping layered on top: it fires whenever
   * `bootStep.layer` changes between consecutive steps, not something that
   * feeds back into ordering (RFC feature-boot-sequence-declarative).
   */
  private async runInitLayers(reporter: BootReporter): Promise<void> {
    this.emitEnvValidationWarnings();

    const ordered = resolveBootOrder(ALL_BOOT_STEPS);
    let currentLayer: BootLayer | null = null;
    for (const bootStep of ordered) {
      if (bootStep.layer !== currentLayer) {
        if (currentLayer) reporter.endLayer();
        reporter.beginLayer(bootStep.layer);
        currentLayer = bootStep.layer;
      }
      await step(bootStep.debugLabel ?? bootStep.name, () => bootStep.run(this, { mode: 'server' }));
    }
    if (currentLayer) reporter.endLayer();
  }

  /**
   * Lightweight init for the `@crowi/admin-cli` operator CLI. Brings up
   * just what's needed to read Config + reach storage drivers — Redis
   * / mailer / search / LRU / the boot-time AWS migration are
   * all skipped (the migration belongs to `init()` so the long-running
   * server runs it once; the CLI shouldn't mutate Mongo as a side
   * effect of starting up).
   *
   * `setupConfig` works without Redis because `service/config.ts:setupPubSub`
   * short-circuits unless the boot Redis connection was actually
   * established (`crowi.redis`).
   *
   * The CLI follows up with `teardownForCli()` to disconnect Mongo so
   * the Node process exits cleanly.
   *
   * `withoutConfig` also skips `CLI_NO_CONFIG_SKIP_STEPS`, for a command that must
   * run when encrypted Config rows cannot be decrypted.
   */
  async initForCli(options: { withoutConfig?: boolean; accessRepair?: boolean } = {}) {
    this.cliContext = true;
    this.emitEnvValidationWarnings();
    // `CLI_SKIP_STEPS` (boot-steps.ts) is the single, named place that
    // records what the CLI omits — redis / bootMigrations / seedOAuthClients
    // / mailer / lru / relationUniqueIndexes. The remaining steps
    // (encryption, database, models, config, renderer, plugins) run in the
    // same order `runInitLayers()` would run them, minus the skipped ones;
    // the `renderer` step itself reads `ctx.mode === 'cli'` to skip the
    // page-save side-effect listeners (mention dispatch / render-cache
    // invalidation) — a migration's `updatePage` writes must not @-ping
    // users or race the teardown connection close.
    const ordered = resolveBootOrder(ALL_BOOT_STEPS, { skip: options.withoutConfig ? CLI_NO_CONFIG_SKIP_STEPS : CLI_SKIP_STEPS });
    for (const bootStep of ordered) {
      await bootStep.run(this, { mode: 'cli', accessRepair: options.accessRepair });
    }
    this.initialized = true;
  }

  /**
   * Reverse of `initForCli`. Closes any connection the CLI helper opened
   * so the Node process exits without dangling handles. Defensive about
   * Redis (we never opened it in CLI mode, but a future helper might).
   */
  async teardownForCli() {
    // Its timer would keep this whole instance alive in a process that goes on, such as a jest worker.
    if (this.feedDeliveryAttachment) {
      await this.feedDeliveryAttachment.shutdown();
      this.feedDeliveryAttachment = null;
    }
    if (this.redis) {
      try {
        await this.redis.quit();
      } catch {
        // best-effort — process is exiting anyway
      }
      this.redis = null;
    }
    if (this.mongoose) {
      await this.mongoose.disconnect();
      this.mongoose = null;
    }
  }

  /**
   * Track a fire-and-forget side effect so the test harness can drain it
   * before tearing the connection down. The promise is removed from the
   * in-flight set once it settles (resolve OR reject); we deliberately do
   * NOT re-throw or alter the rejection — the caller keeps its own
   * `.catch` and error-swallowing posture unchanged. This is purely
   * drain bookkeeping.
   *
   * INVARIANT: a tracked side effect MUST be a finite chain. Never track
   * work that re-schedules itself (recurring / periodic timers, retry
   * loops with no terminal condition) — `drainSideEffects()` loops until
   * the set empties, so a self-rescheduling effect makes the drain
   * (`afterEach` + the test response barrier in `test/setup.ts`) never
   * settle, and every HTTP test then hangs until jest's `testTimeout`.
   * Multi-level fan-out is fine (each level settles); unbounded
   * re-arming is not.
   */
  trackSideEffect(p: Promise<unknown>): void {
    this.inFlightSideEffects.add(p);
    p.finally(() => {
      this.inFlightSideEffects.delete(p);
    });
  }

  /**
   * Wait until every tracked side effect has settled. Loops because a
   * side effect can spawn a second-level fire-and-forget while draining
   * (Activity `post('save')` → Notification fan-out; `userEvent`
   * 'activated' → user-page creation → page events → backlink/watch/
   * mention), and those are tracked too. Resolves once the set is empty.
   *
   * Called by the shutdown path (`util/server-lifecycle.ts`, under a
   * deadline) and by the test-teardown drain hook.
   */
  async drainSideEffects(): Promise<void> {
    while (this.inFlightSideEffects.size > 0) {
      await Promise.allSettled([...this.inFlightSideEffects]);
    }
  }

  setupRenderer(options: { registerPageEventListeners?: boolean } = {}) {
    this.renderer = createRenderer(this);
    // The page-save side-effect listeners below are skipped in CLI mode
    // (`initForCli`): a bulk migration that rewrites page bodies via
    // `updatePage` would otherwise fire mention notifications (wrong — nobody
    // should be @-pinged by a syntax migration) and per-page render-cache
    // invalidation (pointless in a one-shot process — and it races the CLI's
    // `teardownForCli` connection close, logging spurious "client was closed"
    // warnings). Deliberate cache rebuilds use `crowi-admin rebuild renderer`.
    if (options.registerPageEventListeners ?? true) {
      // Register cache invalidation listeners on pageEvent. Needs to
      // happen here (not in setupEvents) because the listener captures
      // the renderer.cache handle constructed one line above.
      registerRenderCacheInvalidation(this);
      // feature-live-page-content-sync (RFC-0003 §v2.1): fan a
      // `page-updated` signal out over the presence channel on every
      // new-body save so readers soft-refresh in place. Registered here
      // (not `setupEvents`) so it is skipped in CLI mode alongside
      // render-cache — a bulk migration must not broadcast a storm of
      // page-updated frames.
      registerPresencePageBroadcast(this);
      // RFC-0002 Phase 8: dispatch `@username` mention notifications on
      // page save. Wired here (not in `setupEvents`) because the dispatcher
      // reads `Revision.meta.mentions[]` produced by the renderer pipeline,
      // so it must register after `setupRenderer` has run.
      registerMentionDispatch(this);
    }
    // Eagerly initialise heavy ESM-only deps (jiti + shiki +
    // remark-*). The first pipeline run otherwise pays ~200ms cold-
    // load latency; we move that cost to boot time. Fire-and-forget —
    // a warmup failure is logged inside `Renderer.warmup` and does
    // not block boot.
    if (this.renderer) {
      void this.renderer.warmup();
    }
  }

  /**
   * Markdown renderer (parse → transform pipeline + extension registry).
   * Throws if accessed before `setupRenderer` ran.
   */
  getRenderer(): Renderer {
    if (!this.renderer) {
      throw new Error('Renderer has not been booted yet — call init() first.');
    }
    return this.renderer;
  }

  async setupPlugins() {
    this.pluginManager = new PluginManager(this);
    this.pluginRegistries = await this.pluginManager.bootstrap();
    const loaded = this.pluginManager.getLoadedPlugins();
    const summary = `[crowi] Loaded ${loaded.length} plugin(s): ${loaded.map((p) => `${p.name}@${p.version}`).join(', ')}`;

    if (this.cliContext) {
      // `@crowi/admin-cli` (feature-admin-cli-quiet-output): never put this on
      // stdout — a CLI command's stdout is the operator's actual output
      // (`crowi-admin migrate plan --json | jq` must not see boot noise).
      // dev still surfaces it, just on stderr so a terminal keeps seeing it
      // while `2>/dev/null` / a pipe stays clean; prod suppresses it outright
      // (an operator running crowi-admin wants pure command output only).
      if (this.node_env !== 'production') {
        console.error(summary);
      }
      return;
    }

    // Route through `bootNote` so the summary clears/re-draws the in-progress
    // `services` spinner instead of corrupting it (plain console.log outside
    // boot / in plain mode).
    this.bootNote(() => console.log(summary));
  }

  /**
   * Active storage / search / auth / notifier drivers resolved from
   * `crowi.config.json`. Throws if accessed before `setupPlugins` ran.
   */
  getPlugins(): PluginRegistries {
    if (!this.pluginRegistries) {
      throw new Error('PluginManager has not been bootstrapped yet — call init() first.');
    }
    return this.pluginRegistries;
  }

  isInitialized() {
    return this.initialized;
  }

  isPageId(pageId) {
    if (!pageId) {
      return false;
    }

    if (typeof pageId === 'string' && pageId.match(/^[\da-f]{24}$/)) {
      return true;
    }
  }

  setConfig(config) {
    this.config.update(config);
  }

  getConfig() {
    return this.config.get();
  }

  getConfigService(): ConfigService {
    return this.config;
  }

  /**
   * The site's public origin (the web app), used to build absolute URLs
   * in emails (invite / activation / reset / email-change links) and for
   * CORS. Sourced solely from the `CLIENT_URL` env — no fallback.
   *
   * Deliberately NOT derived from the incoming request: trusting the
   * Host / Origin header here would let an attacker poison reset /
   * activation links in a victim's inbox (host-header injection). When
   * `CLIENT_URL` is unset this returns `null` and mail links fall back to
   * relative paths — the constructor's env validation warns about that at
   * boot (`env-schema.ts`'s `CLIENT_URL_DESCRIPTOR.warnWhenUnset`).
   */
  getBaseUrl() {
    return this.env.CLIENT_URL || null;
  }

  /**
   * RFC-0014 phase 1 §5 — the trusted `{ apiUrl, webUrl }` origin pair every
   * federated-auth (OAuth2/OIDC) redirect URI / handoff audience is built
   * from. Resolved ONCE by `validateEnv()` in the constructor (the
   * `AUTH_PUBLIC_API_URL` / `AUTH_PUBLIC_WEB_URL` / `CLIENT_URL` fallback
   * chain — see `util/env-schema.ts#resolveFederatedAuthPublicUrls`) and
   * returned verbatim here.
   *
   * `null` means federated auth is disabled: unlike `getBaseUrl()`
   * (`CLIENT_URL`, required for e.g. mail links but never boot-fails when
   * unset), an unresolvable pair here is likewise NOT a boot failure —
   * `hono/handlers/federated-auth.ts` treats `null` as "hide every
   * provider from the list, 404 on /start" rather than aborting boot for
   * every deployment that has not configured a federated-auth plugin.
   *
   * Deliberately NOT derived from the request Host/Origin/forwarded
   * headers — same rationale as `getBaseUrl()`.
   */
  getFederatedAuthPublicUrls(): { apiUrl: string; webUrl: string } | null {
    return this.federatedAuthPublicUrls;
  }

  /**
   * The artifact/Crowi origin
   * pair resolved ONCE by `validateEnv()` in the constructor
   * (`util/env-schema.ts#resolveArtifactDeliveryOrigins`), returned verbatim.
   * `src/artifact/policy.ts`'s `resolveArtifactPolicyState` reads this method
   * (not the field directly) so tests can `jest.spyOn` it to exercise a
   * booted harness's Mode A / `CLIENT_URL`-unset paths.
   *
   * Deliberately NOT derived from the request Host/Origin/forwarded headers
   * — same rationale as `getBaseUrl()` / `getFederatedAuthPublicUrls()`.
   */
  getArtifactDeliveryEnv(): ArtifactDeliveryEnv {
    return this.artifactDeliveryEnv;
  }

  /**
   * The address the api server itself is listening on (`this.port`, default
   * 4301). Used for the boot reporter's `🚀 API ready` banner and the
   * `@@crowi:ready api <url>` marker that `scripts/dev.mjs` keys on.
   *
   * Deliberately NOT `getBaseUrl()`: that is `CLIENT_URL` / `app:url`, the
   * public site origin, which in dev is the web app on :4302 — using it here
   * would mislabel the api as the web port.
   */
  getApiReadyUrl(): string {
    return `http://localhost:${this.port}`;
  }

  /**
   * Emit a boot-time line (warning / error / info such as the plugin summary)
   * without corrupting the live progress spinner. When the reporter is active
   * it clears the current spinner line, runs `write`, then re-draws; otherwise
   * (no reporter / plain mode) it just runs `write`. Keeps the existing
   * console.warn/error/log visibility intact (these are not gated on DEBUG).
   */
  bootNote(write: () => void): void {
    if (this.bootReporter) {
      this.bootReporter.note(write);
    } else {
      write();
    }
  }

  /**
   * Flush the constructor's `validateEnv()` warnings (if any) as a single
   * consolidated report via `bootNote()`. Called once at the top of each
   * boot entry point (`runInitLayers()` for `init()`, and `initForCli()`)
   * so both paths report the same findings — `validateEnv()` itself only
   * ever runs once, in the constructor.
   */
  private emitEnvValidationWarnings(): void {
    if (this.envValidationWarnings.length === 0) return;
    this.bootNote(() => {
      console.warn(`[crowi] env validation: ${this.envValidationWarnings.length} warning(s)`);
      this.envValidationWarnings.forEach((w) => console.warn(`  - ${w}`));
    });
  }

  getEnv() {
    return this.env;
  }

  buildRedisOpts(redisUrl: string | null, redisRejectUnauthorized: boolean) {
    // Thin wrapper kept for back-compat with existing `crowi.buildRedisOpts`
    // callers; the actual translation lives in `util/redis-opts.ts` so
    // the collab process can pull the same helper through `api-dist.ts`.
    return buildRedisOpts(redisUrl, redisRejectUnauthorized);
  }

  // getter/setter of model instance
  //
  model<T extends keyof Models>(name: T, model?: Models[T]): Models[T] {
    if (model) {
      return (this.models[name] = model);
    }

    return this.models[name];
  }

  // getter/setter of event instance
  event<T extends keyof Events>(name: T, event?: Events[T]): Events[T] {
    if (event) {
      return (this.events[name] = event);
    }

    return this.events[name];
  }

  /**
   * React to CROWI_ENCRYPTION_KEY at boot. The base64/32-byte format check
   * itself already ran (and would have aborted boot) in `validateEnv()` —
   * see the constructor — so reaching here means the key is either unset or
   * well-formed. When unset we log a warning and let Config fall back to
   * plaintext at-rest storage — same behaviour as pre-encryption
   * deployments — so a missing key never blocks boot.
   */
  setupEncryption() {
    // Read `this.encryptionKey` — the constructor's `validateEnv()` output —
    // not `this.env.CROWI_ENCRYPTION_KEY` directly, so "is the key
    // configured" has exactly one answer instead of two independent reads of
    // `process.env` that could in principle drift. `this.encryptionKey` is
    // already trimmed and already validated (a malformed value, whitespace-
    // only included, throws in the constructor before this method ever
    // runs), so `null` here unambiguously means "genuinely unset".
    const raw = this.encryptionKey;
    if (!raw) {
      // `note()` clears the live boot spinner before warning so the line
      // isn't corrupted (no-op passthrough outside boot / in plain mode).
      this.bootNote(() => {
        console.warn('[crowi] CROWI_ENCRYPTION_KEY is not set — sensitive Config values will be stored as plaintext (legacy mode).');
        console.warn('[crowi] Generate a 32-byte key with: openssl rand -base64 32');
      });
      return;
    }
    // Drop any cached key from a previous init in long-lived test processes.
    resetKeyProvider();
    debug('CROWI_ENCRYPTION_KEY is configured (sensitive Config values will be encrypted at rest)');
  }

  async setupDatabase() {
    // Set strictQuery to true for schema consistency and query safety
    mongoose.set('strictQuery', true);

    // Alias resolution (MONGOLAB_URI / MONGODB_URI / MONGOHQ_URL / MONGO_URI)
    // + format validation already happened once in `validateEnv()` — see the
    // constructor's `this.mongoUri`.
    try {
      // mongoose 7 removed the callback form of connect(); it is promise-only.
      await mongoose.connect(this.mongoUri);
      this.mongoose = mongoose;
      return mongoose;
    } catch (e) {
      debug('DB Connect Error: ', e);
      debug('DB Connect Error: ', this.mongoUri);
      // Fold the underlying driver message (ECONNREFUSED / auth / DNS) into
      // the thrown error so the root cause is visible with DEBUG off — the
      // raw `e` only ever reached the silenced debug line above. `cause`
      // keeps the original error for anything that inspects it.
      const err = e as Error;
      throw new Error(`Cannot connect to Database Server: ${err.message}`, { cause: e });
    }
  }

  async setupRedisClient() {
    if (this.redisOpts) {
      // Bound ONLY the initial (boot) connection. The client's default
      // reconnectStrategy always returns a retry delay, so `connect()`
      // never rejects — a configured-but-unreachable Redis retried forever
      // and the degrade catch below was unreachable (boot hung). Once the
      // connection has been established at least once, fall back to the
      // default backoff unchanged: steady-state reconnect policy belongs
      // to feature-multi-instance-redis-correctness, not this boot guard.
      const BOOT_CONNECT_MAX_RETRIES = 10;
      let established = false;
      const socket = (this.redisOpts.socket ?? {}) as Record<string, unknown>;
      const redisClient = createClient({
        ...this.redisOpts,
        socket: {
          ...socket,
          reconnectStrategy: (retries: number) => {
            // `retries` is zero-based (0 after the first failed attempt), so
            // `retries + 1` = connection attempts made so far.
            if (!established && retries + 1 >= BOOT_CONNECT_MAX_RETRIES) {
              return new Error(`Redis unreachable after ${retries + 1} boot connection attempts`);
            }
            return redisReconnectForever(retries);
          },
        },
      });
      redisClient.on('ready', () => {
        established = true;
      });
      redisClient.on('error', (err) => debug('Redis client error:', (err as Error).message));
      try {
        await redisClient.connect();
        this.redis = redisClient;
        debug('Redis client connected successfully');
      } catch (error) {
        debug('Failed to connect to Redis:', (error as Error).message);
        this.bootNote(() => console.warn('Redis connection failed. Continuing without Redis...'));
        this.redis = null;
      }
    }
  }

  /**
   * Keep rendered embeds on disk for as long as the stale windows can use them, on a database an earlier version
   * created too. It is only a cache: a failure is reported and boot goes on with the old, shorter retention.
   */
  async ensureRenderCacheRetention(): Promise<void> {
    try {
      const db = mongoose.connection.db;
      if (db && (await ensureRenderCacheRetention(db))) debug('render cache TTL index moved to the current retention');
    } catch (err) {
      this.bootNote(() => console.warn(`[crowi] could not update the render cache retention; continuing: ${(err as Error).message}`));
    }
  }

  /**
   * An event is recorded between ending the old session and answering with the new one. Creating the collection there
   * can take seconds on a busy disk, long enough for another request to be refused and sign the user out.
   */
  async prepareSecurityEvents(): Promise<void> {
    try {
      await prepareSecurityEvents(this);
    } catch (err) {
      this.bootNote(() => console.warn(`[crowi] could not prepare the security event log; continuing: ${(err as Error).message}`));
    }
  }

  async setupModels() {
    const keys = Object.keys(models) as (keyof typeof models)[];
    keys.forEach((key) => {
      this.model(key, models[key](this));
      // Before any other factory or plugin can take the Page model: every holder gets the one stable view, which
      // starts in compatibility mode and is closed only by the cutover boot step.
      if (key === 'Page') installPageWriteBoundary(this, { liveCommandStatics: deriveLiveCommandStatics() });
    });
  }

  /**
   * Build the `Like` / `Seen` `{page,user}` unique index. Both models
   * register with `autoIndex: false` specifically so nothing builds this
   * index before the cutover migration's data is safe to enforce
   * uniqueness against. This method is the ONLY caller of both
   * statics outside that migration's own `prepare-target-index` stage; it
   * is invoked from the `relationUniqueIndexes` boot step
   * (`boot-steps.ts`), placed immediately after `bootMigrations` so it is
   * only reached once every blocking preflight migration — including this
   * one — has been confirmed clean.
   */
  async ensureRelationUniqueIndexes(): Promise<void> {
    await this.model('Like').ensureUniqueIndex();
    await this.model('Seen').ensureUniqueIndex();
  }

  /**
   * Create every authorization collection and index and converge on the
   * protected `everyone` Role and the fully-headed root policy. Delegates to the
   * fixed-effect coordinator only, so the `accessPolicyBootstrap` boot step can be
   * observed on a fake `Crowi` the same way `relationUniqueIndexes` is.
   */
  async ensureAccessPolicyBootstrap(): Promise<void> {
    await ensureAccessPolicyBootstrap(this);
  }

  /**
   * Boot-time artifact policy
   * status note. Delegates to `src/artifact/policy.ts`'s
   * `reportArtifactPolicyAtBoot(this)`; the `artifactPolicy` boot step
   * (`boot-steps.ts`) calls this method rather than importing that module
   * directly so `boot-steps.test.ts` can observe the call on a fake `Crowi`,
   * same as `relationUniqueIndexes` calling `ensureRelationUniqueIndexes()`.
   */
  reportArtifactPolicyAtBoot(): void {
    reportArtifactPolicyAtBoot(this);
  }

  /** Whether passkeys are usable and how many stored keys belong to another public URL. Never fails the boot. */
  reportPasskeyCapabilityAtBoot(): Promise<void> {
    return reportPasskeyCapabilityAtBoot(this);
  }

  setupEvents() {
    return Object.entries(events).forEach(([key, Event]: any[]) => {
      this.event(key, new Event(this));
    });
  }

  getMongo() {
    return this.mongoose;
  }

  /**
   * True when the Mongoose connection is in the `connected` state
   * (`readyState === 1`). Used to guard fire-and-forget deferred writes:
   * a side effect scheduled by a synchronous `emit()` / `post('save')`
   * can fire after the harness has begun tearing the connection down
   * (`connecting=2` / `disconnecting=3` / `disconnected=0`), at which
   * point the write would throw a teardown-noise `MongoNotConnectedError`
   * / `MongoPoolClosedError`. We skip the write instead. In normal
   * operation `readyState === 1` always holds, so production behaviour is
   * unchanged.
   */
  isMongoConnected(): boolean {
    return this.mongoose?.connection?.readyState === 1;
  }

  getIo(): any {
    // return this.io
    return null;
  }

  /** The active search driver from the plugin registry, or `null` if none is configured / registered. */
  getSearcher() {
    if (!this.pluginRegistries) return null;
    return this.pluginRegistries.active.search;
  }

  getMailer(): MailService {
    if (!this.mailer) {
      this.mailer = new MailService(this);
    }
    return this.mailer;
  }

  async setupConfig() {
    this.config = new ConfigService(this);
    await this.config.setupPubSub();

    return this.config.load();
  }

  setupMailer() {
    // The MailService resolves the active sender lazily from the plugin
    // registry on each send, so there is no transport state to build
    // here — just construct the service. Kept as a boot step so the
    // boot sequence reads uniformly and future eager checks have a home.
    this.mailer = new MailService(this);

    // Absolute links in emails (invite / activation / reset / email-change)
    // require a public origin, sourced solely from CLIENT_URL — without it
    // links fall back to relative paths and don't work. The warning for
    // that used to live here as its own `console.warn`, firing mid-boot
    // (the `services` layer); it now lives in `env-schema.ts`
    // (`CLIENT_URL_DESCRIPTOR.warnWhenUnset`) so it surfaces as part of the
    // one consolidated env-validation report emitted at the top of boot
    // (AC-12) instead of a second, separately-timed warning here.
  }

  setupLRU() {
    this.lru = new LRU(this);
  }

  start = async (): Promise<http.Server> => {
    if (!this.initialized) {
      throw new Error('Must call init() before start().');
    }

    // RFC-0006 Phase 6 Sub-batch D — Hono is the sole HTTP host.
    //
    // `buildHonoApp(crowi)` returns the `/api/*` route surface.
    // Routes are registered at their un-prefixed paths
    // (`/app/info`, `/pages/:id`, ...) to keep each inferred chain
    // type shallow for the `CrowiApiClient` typed client (see
    // `packages/api-contract/src/client.ts`); the `/api` prefix is
    // stripped by `stripApiPrefix` on the boundary so production
    // URLs match.
    //
    // We use `createAdaptorServer` instead of `serve` so the
    // WebSocket `'upgrade'` handlers (collab / presence) can be
    // wired **before** `server.listen()` runs — the upstream
    // `serve()` helper listens immediately, which would race the
    // first WS client against the upgrade hook.
    // The server layer spans build → attach (collab/presence/notifications) →
    // listen. The reporter was created in `init()`; if `start()` is somehow
    // called without it (defensive), make a fresh one so the banner/marker
    // still emit.
    const reporter = this.bootReporter ?? createBootReporter({ quiet: Boolean(process.env.JEST_WORKER_ID) });
    this.bootReporter = reporter;
    reporter.beginLayer('server');

    const honoApp = buildHonoApp(this);
    // RFC-0014 phase 1 §8 (AC-8) — `@hono/node-server`'s `FetchCallback` is
    // `(request, env) => ...`, where `env` is `{ incoming, outgoing }`
    // (`node:http`'s `IncomingMessage`/`ServerResponse`). Propagating `env`
    // through to `honoApp.fetch` is what lets `getConnInfo(c)`
    // (`@hono/node-server/conninfo`) read `c.env.incoming` — dropping it (a
    // 1-arg callback) silently breaks any handler/middleware that relies on
    // conninfo. `dispatchToHonoApp` (`src/hono/path-rewrite.ts`) is the ONE
    // shared implementation of this call — `src/test/setup.ts`'s supertest
    // listener uses the same function, not a hand-copied duplicate.
    const fetchFn = (request: Request, env: HttpBindings | Http2Bindings): Response | Promise<Response> => dispatchToHonoApp(honoApp, request, env);

    const server = createAdaptorServer({
      fetch: fetchFn,
      createServer: http.createServer,
      port: this.port,
    });

    // RFC-0003 Phase 9 — attach Hocuspocus to the http.Server
    // **before** `listen()` so the `'upgrade'` event handler is wired
    // when the first WebSocket client races the listen callback. The
    // attach is async because it builds the editor-cap counter
    // (Redis SCARD round-trip when configured); we await it here so
    // the boot sequence stays serial and `start()` resolves only
    // when the api is fully ready to accept WebSocket upgrades.
    this.collabAttachment = await attachCollabServer(server as http.Server, this);

    // RFC-0005 — attach the `/presence` WebSocket alongside `/collab`.
    // Same `noServer` pattern; both upgrade handlers path-filter so
    // they coexist on the one http.Server listener.
    this.presenceAttachment = await attachPresenceServer(server as http.Server, this);

    // Notifications realtime invalidation — third `ws noServer`
    // handler alongside collab + presence. Path-filters on
    // `/notifications/*`, so it coexists with the other two on the
    // same http.Server listener. Redis subscriber is built lazily
    // inside; when `crowi.redis === null` the handler still attaches
    // and accepts connections but no pub/sub fan-out runs.
    this.notificationsAttachment = await attachNotificationsServer(server as http.Server, this);

    // RFC-0026 — authorization invalidations reach both realtime attachments through one runtime, ready (or
    // reported unavailable) before the first connection can arrive.
    const invalidation = createAuthorizationInvalidationRuntime(this);
    invalidation.register({ collab: this.collabAttachment, presence: this.presenceAttachment });
    await invalidation.start();
    this.authorizationInvalidation = invalidation;

    // Promisify `server.listen` so `start()` resolves only after the
    // socket is actually bound. Callers (the bin entry, smoke tests)
    // can then `await crowi.start()` and assume the api accepts
    // connections — without this the previous async chain returned
    // before listen() finished its background bind.
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        rejectListen(err);
      };
      const onListening = () => {
        server.off('error', onError);
        // Close the server layer (✓ + duration), then emit the human banner
        // and the machine-readable readiness marker. The marker is the only
        // contract `scripts/dev.mjs` depends on; it is emitted TTY or not.
        reporter.endLayer();
        reporter.finish('api', this.getApiReadyUrl());
        resolveListen();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.port);
    });

    // Not awaited: it walks every user while the server already serves.
    this.userHomeRollout = startUserHomeRollout(this);
    this.pagePolicyResumeTimer = startPagePolicyResumeTimer(this);

    return server as http.Server;
  };

  // Arrow property so `this` stays bound when passed as
  // `.catch(crowi.exitOnError)` from `app.ts` (the bare method would lose
  // `this` and the dispose() below would throw).
  exitOnError = (err: unknown): void => {
    // Tear the boot reporter down *first*: stop the spinner interval and
    // restore the cursor so the machine-readable fatal record handed off
    // below isn't overwritten / the terminal isn't left cursorless.
    // Idempotent — the init()/start() try-path may already have disposed.
    this.bootReporter?.dispose();
    const reason = normalizeProcessFailureReason(err);
    // Machine-readable failure marker (own stdout line, mirrors the readiness
    // marker). `scripts/dev.mjs` watches for this to tear the whole dev tree
    // (api · web · deps) down — otherwise `tsx watch` survives the crash and
    // web keeps serving against a dead api. Harmless in prod (a grep-able line
    // before exit).
    writeFailMarkerBestEffort(reason);
    // Reduced record derived ONLY from the execution-free `reason` above
    // until the guarded full-record attempt below (if any) replaces it;
    // `finally` hands off exactly one of the two, so a factory failure can
    // never skip the handoff.
    let record: LogRecord = {
      timestamp: '1970-01-01T00:00:00.000Z',
      level: 'error',
      namespace: 'crowi:process',
      message: 'fatal API startup error',
      data: { reduced: true, reason },
    };
    try {
      record = createLogRecord('error', 'crowi:process', 'fatal API startup error', { error: err });
    } catch {
      // Factory failure keeps the reduced record derived above — `err` is
      // never read a second time.
    } finally {
      writeFatal(record);
    }
  };
}

export default Crowi;
