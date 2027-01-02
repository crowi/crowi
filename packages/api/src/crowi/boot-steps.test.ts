import { type ChildProcessByStdio, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import path from 'node:path';
import type { Readable } from 'node:stream';
import mongoose from 'mongoose';
import type Crowi from 'src/crowi';
import { AuthorizationIndexError } from 'src/models/authorization-model-support';
import * as operationModel from 'src/models/authorization-operation';
import * as grantModule from 'src/models/page-access-grant';
import { readPolicyByScope } from 'src/models/page-access-policy';
import { RoleHealthError } from 'src/models/role';
import { ensureAccessPolicyBootstrap } from 'src/service/page-access/access-policy-bootstrap';
import { getPageWriteBoundaryMode, installPageWriteBoundary, setPageWriteBoundaryMode } from 'src/models/page-write-boundary';
import { getActivationSnapshot } from 'src/service/page-access/activation-arm';
import { setActivationSnapshot } from 'src/service/page-access/activation-snapshot';
import { getCutoverSnapshot } from 'src/service/page-access/cutover-state';
import { deriveLiveCommandStatics } from 'src/service/page-access/page-write-registry';
import { captureNativeCalls, clearCollections, collectionOf, hexOf } from 'src/test/authorization-fixtures';
import { crowi, MONGO_URI } from 'src/test/setup';

import { ALL_BOOT_STEPS, type BootStep, CLI_SKIP_STEPS, resolveBootOrder } from './boot-steps';

const stub = (name: string, after: string[] = []): BootStep => ({
  name,
  layer: 'core',
  after,
  run: () => undefined,
});

describe('resolveBootOrder', () => {
  it('returns the input unchanged when no step has `after`', () => {
    const steps = [stub('a'), stub('b'), stub('c')];
    const order = resolveBootOrder(steps).map((s) => s.name);
    expect(order).toEqual(['a', 'b', 'c']);
  });

  it('orders dependencies before dependents', () => {
    const steps = [stub('app', ['core']), stub('core'), stub('feature', ['app'])];
    const order = resolveBootOrder(steps).map((s) => s.name);
    expect(order.indexOf('core')).toBeLessThan(order.indexOf('app'));
    expect(order.indexOf('app')).toBeLessThan(order.indexOf('feature'));
  });

  it('throws on an `after` entry that is neither declared nor skipped', () => {
    const steps = [stub('a', ['missing'])];
    expect(() => resolveBootOrder(steps)).toThrow(/'a' requires 'missing'/);
  });

  it('throws on a cycle, naming the steps involved', () => {
    const steps = [stub('a', ['b']), stub('b', ['a'])];
    expect(() => resolveBootOrder(steps)).toThrow(/cycle detected: a → b → a$/);
  });

  it('throws on duplicate step names', () => {
    const steps = [stub('dup'), stub('dup')];
    expect(() => resolveBootOrder(steps)).toThrow(/declared twice/);
  });

  describe('skip', () => {
    it('excludes the skipped step from the output', () => {
      const steps = [stub('a'), stub('b'), stub('c')];
      const order = resolveBootOrder(steps, { skip: new Set(['b']) }).map((s) => s.name);
      expect(order).toEqual(['a', 'c']);
    });

    it('treats a dependency on a skipped step as already satisfied instead of erroring', () => {
      // `b` depends on `skipped`, which is declared in the input but excluded
      // via `skip` — this must NOT throw a "requires 'skipped'" error, and
      // `b` must still appear in the output (this is the semantic that
      // differs from `topoSortPlugins`'s `alreadyLoaded`, per AC-2).
      const steps = [stub('skipped'), stub('a'), stub('b', ['skipped'])];
      const order = resolveBootOrder(steps, { skip: new Set(['skipped']) }).map((s) => s.name);
      expect(order).toEqual(['a', 'b']);
    });

    it('does not error when a skipped name is not declared in the input at all', () => {
      const steps = [stub('a', ['not-in-batch'])];
      expect(() => resolveBootOrder(steps, { skip: new Set(['not-in-batch']) })).not.toThrow();
    });
  });
});

describe('ALL_BOOT_STEPS', () => {
  it('declares each runInitLayers step exactly once', () => {
    const names = ALL_BOOT_STEPS.map((s) => s.name);
    expect(names).toEqual([
      'encryption',
      'database',
      'renderCacheRetention',
      'models',
      'activationState',
      'cutoverState',
      'redis',
      'config',
      'artifactPolicy',
      'bootMigrations',
      'passkeyCapability',
      'securityEvents',
      'relationUniqueIndexes',
      'accessPolicyBootstrap',
      'seedOAuthClients',
      'renderer',
      'plugins',
      'mailer',
      'feedDelivery',
      'lru',
    ]);
  });

  it("resolveBootOrder(ALL_BOOT_STEPS) matches runInitLayers()'s current execution order (AC-3/AC-6)", () => {
    const order = resolveBootOrder(ALL_BOOT_STEPS).map((s) => s.name);
    expect(order).toEqual(ALL_BOOT_STEPS.map((s) => s.name));
  });

  it("resolveBootOrder(ALL_BOOT_STEPS, { skip: CLI_SKIP_STEPS }) matches initForCli()'s current execution order (AC-4/AC-6)", () => {
    const order = resolveBootOrder(ALL_BOOT_STEPS, { skip: CLI_SKIP_STEPS }).map((s) => s.name);
    expect(order).toEqual(['encryption', 'database', 'models', 'activationState', 'cutoverState', 'config', 'renderer', 'plugins']);
  });

  it('reports passkey availability after the index migrations, and never from the CLI', async () => {
    const names = resolveBootOrder(ALL_BOOT_STEPS).map((s) => s.name);
    expect(names.indexOf('passkeyCapability')).toBeGreaterThan(names.indexOf('bootMigrations'));
    expect(CLI_SKIP_STEPS.has('passkeyCapability')).toBe(true);
    const reportPasskeyCapabilityAtBoot = jest.fn(async () => undefined);
    await ALL_BOOT_STEPS.find((s) => s.name === 'passkeyCapability')!.run({ reportPasskeyCapabilityAtBoot } as never, { mode: 'server' });
    expect(reportPasskeyCapabilityAtBoot).toHaveBeenCalledTimes(1);
  });

  it("CLI_SKIP_STEPS names are all declared in ALL_BOOT_STEPS (no stale/typo'd entries)", () => {
    const names = new Set(ALL_BOOT_STEPS.map((s) => s.name));
    for (const skipped of CLI_SKIP_STEPS) {
      expect(names.has(skipped)).toBe(true);
    }
  });

  it('carries the pre-refactor `DEBUG=crowi:boot` phase label on every step via `debugLabel` (AC-11)', () => {
    // `runInitLayers()`'s `step()` timing wrapper used to be called with
    // literal `setupXxx`/`runXxx` labels (e.g. `step('setupEncryption', ...)`)
    // before this file existed. `debugLabel` must reproduce those exact
    // strings so `DEBUG=crowi:boot` output is unchanged post-refactor —
    // `bootStep.name` alone (the topo-sort/skip identifier, e.g.
    // `'encryption'`) is a different, shorter vocabulary and must not leak
    // into the debug label.
    const labels = Object.fromEntries(ALL_BOOT_STEPS.map((s) => [s.name, s.debugLabel]));
    expect(labels).toEqual({
      encryption: 'setupEncryption',
      database: 'setupDatabase',
      renderCacheRetention: 'ensureRenderCacheRetention',
      models: 'setupModels',
      activationState: 'loadActivationSnapshot',
      cutoverState: 'loadCutoverSnapshot',
      redis: 'setupRedisClient',
      config: 'setupConfig',
      artifactPolicy: 'checkArtifactPolicy',
      bootMigrations: 'runBootMigrations',
      passkeyCapability: 'reportPasskeyCapabilityAtBoot',
      securityEvents: 'prepareSecurityEvents',
      relationUniqueIndexes: 'ensureRelationUniqueIndexes',
      accessPolicyBootstrap: 'ensureAccessPolicyBootstrap',
      seedOAuthClients: 'seedOAuthClients',
      renderer: 'setupRenderer',
      plugins: 'setupPlugins',
      mailer: 'setupMailer',
      feedDelivery: 'feedDelivery',
      lru: 'setupLRU',
    });
  });

  it('AC-10: the relationUniqueIndexes step run() awaits crowi.ensureRelationUniqueIndexes()', async () => {
    const step = ALL_BOOT_STEPS.find((s) => s.name === 'relationUniqueIndexes');
    expect(step).toBeDefined();
    expect(step?.after).toEqual(['models', 'bootMigrations']);

    let resolveDeferred: (() => void) | undefined;
    const deferred = new Promise<void>((resolve) => {
      resolveDeferred = resolve;
    });
    let called = false;
    const fakeCrowi = {
      ensureRelationUniqueIndexes: () => {
        called = true;
        return deferred;
      },
    } as unknown as Crowi;

    let settled = false;
    const runPromise = Promise.resolve(step?.run(fakeCrowi, { mode: 'server' })).then(() => {
      settled = true;
    });

    // The step must have actually called the method (not skip it)…
    expect(called).toBe(true);
    // …and await its promise — it must NOT be settled before the fake resolves.
    await Promise.resolve();
    expect(settled).toBe(false);

    resolveDeferred?.();
    await runPromise;
    expect(settled).toBe(true);
  });

  it('feature-html-artifact-delivery-policy §S-1/S-3: the artifactPolicy step run() calls crowi.reportArtifactPolicyAtBoot() exactly once', () => {
    const step = ALL_BOOT_STEPS.find((s) => s.name === 'artifactPolicy');
    expect(step).toBeDefined();
    expect(step?.after).toEqual(['config']);
    expect(step?.debugLabel).toBe('checkArtifactPolicy');

    let callCount = 0;
    const fakeCrowi = {
      reportArtifactPolicyAtBoot: () => {
        callCount += 1;
      },
    } as unknown as Crowi;

    step?.run(fakeCrowi, { mode: 'server' });
    expect(callCount).toBe(1);
  });

  // Case: C-1 の `activationState` step が `models` の後に並び、CLI の起動でも省かれない
  it('runs the activationState step after models on the server and in the CLI and loads the snapshot through it', async () => {
    const step = ALL_BOOT_STEPS.find((s) => s.name === 'activationState');
    expect(step?.after).toEqual(['models']);
    expect(CLI_SKIP_STEPS.has('activationState')).toBe(false);
    for (const order of [resolveBootOrder(ALL_BOOT_STEPS), resolveBootOrder(ALL_BOOT_STEPS, { skip: CLI_SKIP_STEPS })]) {
      const names = order.map((s) => s.name);
      expect(names.indexOf('activationState')).toBeGreaterThan(names.indexOf('models'));
      // Before the plugins and the renderer, so nothing that can write a Page runs ahead of the snapshot.
      expect(names.indexOf('activationState')).toBeLessThan(names.indexOf('plugins'));
    }

    // The booted test Crowi went through the step; running it again reloads the same snapshot.
    expect(getActivationSnapshot(crowi).arms).toEqual({ 'revision-staging': false, 'page-marker-producers': false, 'model-authority': false });
    await step?.run(crowi, { mode: 'cli' });
    expect(getActivationSnapshot(crowi).arms['revision-staging']).toBe(false);
  });
});

// Case: AC-10 — the cutover snapshot is read once at boot, right after the arms, on the server and in the CLI alike.
describe('server/CLIの順序、modelのclosed後accessPolicyBootstrap成功、missing/破損/DB障害、model/armfalse拒否、frozen/armtrueはCLIだけ許可', () => {
  const ACTIVATION = 'authorizationactivationstates';
  const step = () => ALL_BOOT_STEPS.find((s) => s.name === 'cutoverState') as BootStep;
  const ALL_ON = { 'revision-staging': true, 'page-marker-producers': true, 'model-authority': true };
  const ARMS_OFF = { 'revision-staging': true, 'page-marker-producers': true, 'model-authority': false };
  const cutover = (mode: string, version = 3) => ({ mode, version, changedAt: new Date(), evidence: null });

  /** A Crowi with its own installed boundary view and boot-time arms, so closing it touches nothing shared. */
  const fakeCrowi = (arms: Record<string, boolean>) => {
    const models: Record<string, unknown> = { Page: mongoose.model('Page') };
    const fake = {
      model(name: string, value?: unknown) {
        if (value) models[name] = value;
        return models[name];
      },
    } as unknown as Crowi;
    installPageWriteBoundary(fake, { liveCommandStatics: deriveLiveCommandStatics() });
    setActivationSnapshot(fake, Object.freeze({ arms: Object.freeze({ ...arms }) }) as never);
    return fake;
  };

  beforeEach(async () => {
    await mongoose.connection.db?.dropCollection(ACTIVATION).catch(() => undefined);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await mongoose.connection.db?.dropCollection(ACTIVATION).catch(() => undefined);
  });

  it('runs right after the arms and before any migration or plugin, on the server and in the CLI', () => {
    expect(step().after).toEqual(['models', 'activationState']);
    expect(CLI_SKIP_STEPS.has('cutoverState')).toBe(false);
    for (const order of [resolveBootOrder(ALL_BOOT_STEPS), resolveBootOrder(ALL_BOOT_STEPS, { skip: CLI_SKIP_STEPS })]) {
      const names = order.map((s) => s.name);
      expect(names.indexOf('cutoverState')).toBe(names.indexOf('activationState') + 1);
      expect(names.indexOf('cutoverState')).toBeLessThan(names.indexOf('plugins'));
    }
    // The booted test Crowi went through it.
    expect(getCutoverSnapshot(crowi).mode).toBe('legacy');
  });

  it('reads a missing row as legacy at version 0 and keeps the view in compatibility', async () => {
    for (const mode of ['server', 'cli'] as const) {
      const fake = fakeCrowi(ARMS_OFF);
      await step().run(fake, { mode });
      expect(getCutoverSnapshot(fake)).toEqual({ mode: 'legacy', version: 0, changedAt: null, evidence: null });
      expect(getPageWriteBoundaryMode(fake)).toBe('compatibility');
    }
  });

  it('fails the boot on a corrupt cutover or a database failure instead of reading legacy', async () => {
    await collectionOf(ACTIVATION).insertOne({
      _id: 'global',
      arms: ARMS_OFF,
      cutover: { mode: 'shadow', version: 1, changedAt: null, evidence: null },
    } as never);
    const corrupt = fakeCrowi(ARMS_OFF);
    await expect(step().run(corrupt, { mode: 'server' })).rejects.toMatchObject({ code: 'cutover-state-corrupt' });
    expect(() => getCutoverSnapshot(corrupt)).toThrow(expect.objectContaining({ code: 'cutover-not-loaded' }));

    await collectionOf(ACTIVATION).deleteMany({});
    jest.spyOn(mongoose.model('AuthorizationActivationState'), 'find').mockImplementation(() => {
      throw new Error('mongo down: secret');
    });
    const failing = fakeCrowi(ARMS_OFF);
    const error = await Promise.resolve(step().run(failing, { mode: 'cli' })).catch((err: unknown) => err);
    expect(error).toMatchObject({ code: 'operation-failed' });
    expect(String((error as Error).message)).not.toContain('secret');
    expect(() => getCutoverSnapshot(failing)).toThrow(expect.objectContaining({ code: 'cutover-not-loaded' }));
  });

  it('refuses model with the arm off on the server and in the CLI', async () => {
    await collectionOf(ACTIVATION).insertOne({ _id: 'global', arms: ARMS_OFF, cutover: cutover('model') } as never);
    for (const mode of ['server', 'cli'] as const) {
      await expect(step().run(fakeCrowi(ARMS_OFF), { mode })).rejects.toMatchObject({ code: 'cutover-maintenance-required' });
    }
  });

  it('lets only the CLI start on frozen with the arm on, and closes its Page view', async () => {
    await collectionOf(ACTIVATION).insertOne({ _id: 'global', arms: ALL_ON, cutover: cutover('frozen') } as never);
    await expect(step().run(fakeCrowi(ALL_ON), { mode: 'server' })).rejects.toMatchObject({ code: 'cutover-maintenance-required' });
    const cli = fakeCrowi(ALL_ON);
    await step().run(cli, { mode: 'cli' });
    expect(getCutoverSnapshot(cli).mode).toBe('frozen');
    expect(getPageWriteBoundaryMode(cli)).toBe('closed');
  });

  it('starts a model server with its view closed, and the access-policy bootstrap still builds the Page indexes behind the closed view', async () => {
    await collectionOf(ACTIVATION).insertOne({ _id: 'global', arms: ALL_ON, cutover: cutover('model') } as never);
    const server = fakeCrowi(ALL_ON);
    await step().run(server, { mode: 'server' });
    expect(getCutoverSnapshot(server)).toMatchObject({ mode: 'model', version: 3 });
    expect(getPageWriteBoundaryMode(server)).toBe('closed');

    setPageWriteBoundaryMode(crowi, 'closed');
    try {
      await expect(crowi.ensureAccessPolicyBootstrap()).resolves.toBeUndefined();
    } finally {
      setPageWriteBoundaryMode(crowi, 'compatibility');
    }
  });
});

/** `packages/api`: the child's cwd, so `tsx` finds this package's tsconfig (`src/*` path alias) the way `pnpm dev` does. */
const API_PACKAGE_DIR = path.resolve(__dirname, '..', '..');
const BOOT_WORKER_PATH = path.join('src', 'test', 'authorization-boot-worker.ts');

interface BootWorkerReport {
  mode: 'cli' | 'server';
  /** Boot steps the worker ran, in execution order (empty for `cli`, which runs `initForCli()` as one call). */
  executed: string[];
  collections: string[];
  everyoneId: string | null;
  rootId: string | null;
  /** The cutover mode the booted process runs under. */
  authority: string;
}

/**
 * Boot a real Crowi in a separate OS process against this file's database. The jest worker owns the one global
 * Mongoose instance, so an in-process second boot would prove nothing about two servers starting together.
 */
function runBootWorker(mode: 'cli' | 'server'): Promise<BootWorkerReport> {
  return new Promise((resolve, reject) => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const tsxLoaderPath = require.resolve('tsx');
    const child: ChildProcessByStdio<null, Readable, Readable> = spawn(process.execPath, ['--import', tsxLoaderPath, BOOT_WORKER_PATH], {
      cwd: API_PACKAGE_DIR,
      env: { ...process.env, MONGO_URI, CROWI_BOOT_WORKER_MODE: mode },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', reject);
    child.once('close', (code) => {
      const report = stdout
        .split('\n')
        .reverse()
        .find((line) => line.startsWith('{"mode"'));
      if (code !== 0 || !report) reject(new Error(`boot worker (${mode}) exited with ${code}: ${stderr || stdout}`));
      else resolve(JSON.parse(report) as BootWorkerReport);
    });
  });
}

describe('the config step and the import installation id', () => {
  const rows = () => mongoose.connection.collection('configs');
  const filter = { ns: 'import', key: 'installationId' };

  afterAll(async () => {
    await rows().deleteMany(filter);
  });

  it('stops a server boot on a damaged row with the fixed code and without the stored value', async () => {
    const damaged: unknown[][] = [
      ['{"secret-value'],
      [1234567],
      [JSON.stringify('secret-value')],
      [JSON.stringify('a'.repeat(24)), JSON.stringify('b'.repeat(24))],
    ];
    for (const values of damaged) {
      await rows().deleteMany(filter);
      await rows().insertMany(values.map((value) => ({ ...filter, value })));
      const failure = await runBootWorker('server').catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(Error);
      const { message } = failure as Error;
      expect(message).toContain('import-installation-id-invalid');
      expect(message).not.toMatch(/secret-value|1234567|a{24}|b{24}/);
    }
  }, 120000);

  it('boots a database that has no row, creating it once, and keeps it across a restart', async () => {
    await rows().deleteMany(filter);
    await runBootWorker('server');
    const created = await rows().find(filter).toArray();
    expect(created).toHaveLength(1);
    await runBootWorker('server');
    expect(await rows().find(filter).toArray()).toEqual(created);
  }, 120000);
});

describe('accessPolicyBootstrap boot step (RFC-0026)', () => {
  const RBAC_COLLECTIONS = [
    'roles',
    'roleexternalkeys',
    'rolememberships',
    'pageaccesspolicies',
    'pageaccesssnapshotmanifests',
    'pageaccessgrants',
    'pagelinkclaims',
    'userauthorizationstates',
    'authorizationoperations',
  ] as const;

  /** Forget everything the bootstrap writes so a case can watch it write it again. */
  const wipeBootstrapRows = async () => {
    await clearCollections('roles', 'pageaccesspolicies', 'pageaccesssnapshotmanifests', 'pageaccessgrants');
  };

  afterEach(async () => {
    jest.restoreAllMocks();
    // Leave a healthy, freshly converged authorization state behind for the next case.
    await wipeBootstrapRows();
    await ensureAccessPolicyBootstrap(crowi);
    await mongoose.connection.db?.dropCollection('authorizationactivationstates').catch(() => undefined);
  });

  it('runs after the boot migrations and relation indexes, is skipped by the CLI, and awaits crowi.ensureAccessPolicyBootstrap()', async () => {
    const step = ALL_BOOT_STEPS.find((s) => s.name === 'accessPolicyBootstrap');
    expect(step?.after).toEqual(['models', 'bootMigrations', 'relationUniqueIndexes']);
    expect(CLI_SKIP_STEPS.has('accessPolicyBootstrap')).toBe(true);
    const names = ALL_BOOT_STEPS.map((s) => s.name);
    expect(names.indexOf('accessPolicyBootstrap')).toBe(names.indexOf('relationUniqueIndexes') + 1);

    let release: (() => void) | undefined;
    const deferred = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fake = { ensureAccessPolicyBootstrap: () => deferred } as unknown as Crowi;
    let settled = false;
    const run = Promise.resolve(step?.run(fake, { mode: 'server' })).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    release?.();
    await run;
    expect(settled).toBe(true);
  });

  it('observes no RBAC or Page collection and index writes before the gate and one ordered collection and catalog build after it', async () => {
    const created: string[] = [];
    const real = mongoose.Model.createCollection;
    jest.spyOn(mongoose.Model, 'createCollection').mockImplementation(async function (this: { collection: { name: string } }, ...args: unknown[]) {
      created.push(this.collection.name);
      return (real as (...a: unknown[]) => Promise<unknown>).apply(this, args);
    } as never);
    await ensureAccessPolicyBootstrap(crowi);
    // Exactly one build per collection, in the fixed order, Page last.
    expect(created).toEqual([
      'roles',
      'roleexternalkeys',
      'rolememberships',
      'pageaccesspolicies',
      'pageaccesssnapshotmanifests',
      'pageaccessgrants',
      'pagelinkclaims',
      'pagelinkshares',
      'userauthorizationstates',
      'authorizationoperations',
      'authorizationauditevents',
      'roleexternalkeywritestates',
      'pointeroperationgates',
      'accesschangeplans',
      'pagesearchworks',
      'batch_move_entries',
      'batch_move_pages',
      'pages',
    ]);
    // Model compile alone never builds anything: every schema has both automatic behaviors off.
    for (const name of [
      'Role',
      'RoleExternalKey',
      'RoleMembership',
      'PageAccessPolicy',
      'PageAccessSnapshotManifest',
      'PageAccessGrant',
      'PageLinkClaim',
      'UserAuthorizationState',
      'AuthorizationOperation',
      'Page',
    ]) {
      expect(mongoose.model(name).schema.options).toMatchObject({ autoIndex: false, autoCreate: false });
    }
  });

  it('leaves all nine RBAC collections absent after initForCli and creates every collection and catalog only through bootstrap after migrations and relation indexes', async () => {
    const db = mongoose.connection.db;
    if (!db) throw new Error('no db');
    for (const name of [...RBAC_COLLECTIONS, 'pages', 'authorizationactivationstates']) await db.dropCollection(name).catch(() => undefined);

    // The CLI boots through `initForCli()` itself, in its own process: it compiles and initializes every model
    // and must build no RBAC collection, no catalog and not even the Page collection.
    const cli = await runBootWorker('cli');
    expect(cli.mode).toBe('cli');
    for (const name of [...RBAC_COLLECTIONS, 'pages']) expect({ name, present: cli.collections.includes(name) }).toEqual({ name, present: false });
    const afterCli = (await db.listCollections().toArray()).map((c) => c.name);
    for (const name of [...RBAC_COLLECTIONS, 'pages']) expect({ name, present: afterCli.includes(name) }).toEqual({ name, present: false });

    // The CLI skips the bootstrap step, and a server boot orders it after the migrations and the relation indexes.
    const cliOrder = resolveBootOrder(ALL_BOOT_STEPS, { skip: CLI_SKIP_STEPS }).map((step) => step.name);
    expect(cliOrder).not.toContain('accessPolicyBootstrap');

    // Only a server boot creates them, running the real steps in that order: afterwards every collection exists with
    // its catalog, Page's indexes included.
    const server = await runBootWorker('server');
    expect(server.executed.indexOf('bootMigrations')).toBeGreaterThanOrEqual(0);
    expect(server.executed.indexOf('relationUniqueIndexes')).toBeGreaterThan(server.executed.indexOf('bootMigrations'));
    expect(server.executed.indexOf('accessPolicyBootstrap')).toBeGreaterThan(server.executed.indexOf('relationUniqueIndexes'));
    for (const name of [...RBAC_COLLECTIONS, 'pages']) expect({ name, present: server.collections.includes(name) }).toEqual({ name, present: true });
    // The CLI never creates the activation collection. This database holds no user, Page or installed setting, so
    // the server creates the row of a fresh install before reading it.
    expect(cli.collections).not.toContain('authorizationactivationstates');
    expect(server.collections).toContain('authorizationactivationstates');
    const pageIndexes = await collectionOf('pages').listIndexes().toArray();
    expect(pageIndexes.find((i) => JSON.stringify(i.key) === JSON.stringify({ path: 1 }))?.unique).toBe(true);
    expect(pageIndexes.some((i) => JSON.stringify(i.key) === JSON.stringify({ 'accessPolicyTransition.operationId': 1, _id: 1 }))).toBe(true);
  }, 120000);

  it('converges to the exact everyone manage root with zero active users on first and second boot', async () => {
    await wipeBootstrapRows();
    await collectionOf('users').deleteMany({});
    const first = await ensureAccessPolicyBootstrap(crowi);
    const second = await ensureAccessPolicyBootstrap(crowi);
    expect(hexOf(second.root.policyId)).toBe(hexOf(first.root.policyId));
    expect(second.root.kind).toBe('existing');
    const root = await readPolicyByScope(crowi, { kind: 'root' });
    expect(root).toMatchObject({ scopeKey: 'root', authorizationEpoch: 1 });
    const rows = await collectionOf('pageaccessgrants').find({ policyId: root?._id }).toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ principalType: 'role', principalId: hexOf(first.everyone.roleId), level: 'manage' });
  });

  it('starts two servers booting together on an empty database under the model authority, with one row between them', async () => {
    const installed = await collectionOf('configs').find({ ns: 'crowi' }).toArray();
    await collectionOf('users').deleteMany({});
    await collectionOf('pages').deleteMany({});
    await collectionOf('configs').deleteMany({ ns: 'crowi' });
    await mongoose.connection.db?.dropCollection('authorizationactivationstates').catch(() => undefined);
    try {
      const reports = await Promise.all([runBootWorker('server'), runBootWorker('server')]);
      expect(reports.map((report) => report.authority)).toEqual(['model', 'model']);
      const rows = await collectionOf('authorizationactivationstates').find({}).toArray();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        _id: 'global',
        arms: { 'revision-staging': true, 'page-marker-producers': true, 'model-authority': true },
        cutover: { mode: 'model', version: 0, evidence: null },
      });

      // The CLI on the same empty database writes nothing.
      await mongoose.connection.db?.dropCollection('authorizationactivationstates').catch(() => undefined);
      const cli = await runBootWorker('cli');
      expect(cli.authority).toBe('legacy');
      expect(cli.collections).not.toContain('authorizationactivationstates');
    } finally {
      if (installed.length > 0) await collectionOf('configs').insertMany(installed);
    }
  }, 120000);

  it('boots two fresh database processes concurrently treats namespace exists as success and converges on one catalog and one root', async () => {
    const db = mongoose.connection.db;
    if (!db) throw new Error('no db');
    for (const name of RBAC_COLLECTIONS) await db.dropCollection(name).catch(() => undefined);

    // Two genuinely separate server boots against the same empty RBAC namespace: whichever loses a
    // `createCollection` race sees code 48, which is success, and both must converge on one identity.
    const reports = await Promise.all([runBootWorker('server'), runBootWorker('server')]);
    for (const report of reports) {
      expect(report.executed).toContain('accessPolicyBootstrap');
      for (const name of RBAC_COLLECTIONS) expect({ name, present: report.collections.includes(name) }).toEqual({ name, present: true });
    }
    expect(reports[0].everyoneId).not.toBeNull();
    expect(reports[0].rootId).not.toBeNull();
    expect(reports[1].everyoneId).toBe(reports[0].everyoneId);
    expect(reports[1].rootId).toBe(reports[0].rootId);

    expect(await collectionOf('roles').countDocuments({ normalizedName: 'everyone' })).toBe(1);
    expect(await collectionOf('pageaccesspolicies').countDocuments({ scopeKey: 'root' })).toBe(1);
    const root = await readPolicyByScope(crowi, { kind: 'root' });
    expect(hexOf(root?._id as never)).toBe(reports[0].rootId);
    expect(await collectionOf('pageaccessgrants').countDocuments({ policyId: root?._id })).toBe(1);
    const roleIndexes = await collectionOf('roles').listIndexes().toArray();
    expect(roleIndexes.find((i) => JSON.stringify(i.key) === JSON.stringify({ normalizedName: 1 }))?.unique).toBe(true);
    const operationIndexes = await collectionOf('authorizationoperations').listIndexes().toArray();
    expect(operationIndexes.some((i) => JSON.stringify(i.key) === JSON.stringify({ state: 1, 'lease.until': 1, _id: 1 }))).toBe(true);
  }, 120000);

  it('runs four concurrent boots with one inserted and three matched upserts zero E11000 and one primary-reread everyone and root id', async () => {
    await wipeBootstrapRows();
    const CALLERS = 4;

    // Hold every caller at its upsert until all four have passed their existence check, so nobody can take the
    // "already exists" shortcut and the race really is one insert against three matched-not-inserted upserts.
    const gates = new Map<string, { arrive: () => Promise<void> }>();
    for (const collection of ['roles', 'pageaccesspolicies']) {
      let arrived = 0;
      let open!: () => void;
      const opened = new Promise<void>((resolve) => {
        open = resolve;
      });
      // A caller that never arrives fails the assertions below instead of hanging the file.
      setTimeout(open, 15000).unref();
      gates.set(collection, {
        arrive: async () => {
          if (++arrived >= CALLERS) open();
          await opened;
        },
      });
    }

    const outcomes: { collection: string; upserted: number; matched: number }[] = [];
    const failures: { collection: string; code: unknown }[] = [];
    const proto = mongoose.mongo.Collection.prototype as unknown as { updateOne: (...args: unknown[]) => Promise<unknown> };
    const real = proto.updateOne;
    jest.spyOn(proto, 'updateOne').mockImplementation(async function (this: { collectionName: string }, ...args: unknown[]) {
      const isUpsert = (args[2] as { upsert?: boolean } | undefined)?.upsert === true;
      const gate = isUpsert ? gates.get(this.collectionName) : undefined;
      if (gate) await gate.arrive();
      try {
        const result = (await real.apply(this, args)) as { upsertedCount: number; matchedCount: number };
        if (gate) outcomes.push({ collection: this.collectionName, upserted: result.upsertedCount, matched: result.matchedCount });
        return result;
      } catch (err) {
        failures.push({ collection: this.collectionName, code: (err as { code?: unknown }).code });
        throw err;
      }
    } as never);

    const results = await Promise.all(Array.from({ length: CALLERS }, () => ensureAccessPolicyBootstrap(crowi)));
    for (const collection of ['roles', 'pageaccesspolicies']) {
      const mine = outcomes.filter((o) => o.collection === collection);
      expect({ collection, inserted: mine.filter((o) => o.upserted === 1).length }).toEqual({ collection, inserted: 1 });
      expect({ collection, matchedNotInserted: mine.filter((o) => o.upserted === 0 && o.matched === 1).length }).toEqual({
        collection,
        matchedNotInserted: CALLERS - 1,
      });
    }
    expect(results.map((r) => r.everyone.kind).sort()).toEqual(['concurrent', 'concurrent', 'concurrent', 'inserted']);
    expect(results.map((r) => r.root.kind).sort()).toEqual(['duplicate-scope', 'duplicate-scope', 'duplicate-scope', 'inserted']);
    // Every caller reports the id it re-read from the primary, so all four agree.
    expect(new Set(results.map((r) => hexOf(r.everyone.roleId))).size).toBe(1);
    expect(new Set(results.map((r) => hexOf(r.root.policyId))).size).toBe(1);
    expect(failures.filter((f) => f.code === 11000)).toEqual([]);
    expect(await collectionOf('roles').countDocuments({ normalizedName: 'everyone' })).toBe(1);
    expect(await collectionOf('pageaccesspolicies').countDocuments({ scopeKey: 'root' })).toBe(1);
  });

  it('makes a simultaneous headed insert loser health-check the scope winner', async () => {
    await wipeBootstrapRows();
    const checked: string[] = [];
    const real = grantModule.readCurrentPolicyGrants;
    jest.spyOn(grantModule, 'readCurrentPolicyGrants').mockImplementation(async (c, head) => {
      checked.push(hexOf(head._id));
      return real(c, head);
    });
    await Promise.all(Array.from({ length: 3 }, () => ensureAccessPolicyBootstrap(crowi)));
    const winner = hexOf((await readPolicyByScope(crowi, { kind: 'root' }))?._id as never);
    // Whoever lost the insert (or arrived late) health-checked the WINNER's snapshot, never its own candidate.
    expect(new Set(checked)).toEqual(new Set([winner]));
  });

  it('rejects secondary fallback when duplicate winner or existing root health cannot read primary', async () => {
    // The winner and health rereads are all pinned to the primary...
    const seen: { model: string; mode?: string }[] = [];
    const original = mongoose.Query.prototype.exec;
    jest.spyOn(mongoose.Query.prototype, 'exec').mockImplementation(function (this: mongoose.Query<unknown, unknown>, ...args: unknown[]) {
      const self = this as unknown as { model: { modelName: string } };
      if (['Role', 'PageAccessPolicy', 'PageAccessSnapshotManifest', 'PageAccessGrant'].includes(self.model.modelName)) {
        seen.push({ model: self.model.modelName, mode: (this.getOptions().readPreference as { mode?: string } | undefined)?.mode });
      }
      return (original as (...a: unknown[]) => unknown).apply(this, args);
    } as never);
    await ensureAccessPolicyBootstrap(crowi);
    jest.restoreAllMocks();
    expect(seen.length).toBeGreaterThan(0);
    for (const read of seen) expect(read).toMatchObject({ mode: 'primary' });

    // ...and a primary that cannot be read stops boot with a sanitized error instead of falling back.
    jest
      .spyOn(mongoose.Query.prototype, 'exec')
      .mockRejectedValue(Object.assign(new Error('not primary and secondaryOk=false while reading root'), { code: 13435 }));
    const error = await ensureAccessPolicyBootstrap(crowi).catch((e: unknown) => e);
    jest.restoreAllMocks();
    expect(error).toBeInstanceOf(Error);
    expect(`${(error as Error).message}`).not.toMatch(/not primary|secondaryOk|root/i);
  });

  it('runs first second and concurrent everyone boot with a sanitized health error', async () => {
    // First boot is `afterEach`'s fresh state; a second boot is a no-op; a malformed row stops all of them alike.
    await ensureAccessPolicyBootstrap(crowi);
    const before = await collectionOf('roles').findOne({ normalizedName: 'everyone' });
    await collectionOf('roles').updateOne({ normalizedName: 'everyone' }, { $set: { protected: false } });
    await clearCollections('pageaccesspolicies', 'pageaccesssnapshotmanifests', 'pageaccessgrants');

    const outcomes = await Promise.all(Array.from({ length: 3 }, () => ensureAccessPolicyBootstrap(crowi).catch((e: unknown) => e)));
    for (const outcome of outcomes) {
      expect(outcome).toBeInstanceOf(RoleHealthError);
      // The code names the broken invariant; no row content, id or display name is carried.
      expect(JSON.stringify(outcome) + (outcome as Error).message).not.toMatch(/[0-9a-f]{24}|displayName|description/i);
      expect((outcome as RoleHealthError).code).toBe('everyone-protected');
    }
    // Nothing was repaired and no policy row was written on top of a broken identity.
    expect(await collectionOf('roles').findOne({ normalizedName: 'everyone' })).toMatchObject({ protected: false });
    expect(await collectionOf('pageaccesspolicies').countDocuments({})).toBe(0);
    await collectionOf('roles').replaceOne({ _id: before?._id }, before as never);
  });

  it('treats create collection code forty eight as success and stops before bootstrap rows on other create errors or index conflicts eighty five and eighty six', async () => {
    const failWith = (code: number) => Object.assign(new Error(`driver failure ${code}`), { code });
    for (const [label, install, expectFailure] of [
      ['create 48', () => jest.spyOn(mongoose.Model, 'createCollection').mockRejectedValueOnce(failWith(48)), false],
      ['create 13', () => jest.spyOn(mongoose.Model, 'createCollection').mockRejectedValueOnce(failWith(13)), true],
      ['index 85', () => jest.spyOn(mongoose.Model, 'createIndexes').mockRejectedValueOnce(failWith(85)), true],
      ['index 86', () => jest.spyOn(mongoose.Model, 'createIndexes').mockRejectedValueOnce(failWith(86)), true],
    ] as const) {
      await wipeBootstrapRows();
      const spy = install();
      const error = await ensureAccessPolicyBootstrap(crowi).catch((e: unknown) => e);
      spy.mockRestore();
      if (expectFailure) {
        expect({ label, error: error instanceof AuthorizationIndexError }).toEqual({ label, error: true });
        // Nothing was written: the gate is the collection and index build, and it failed first.
        expect(await collectionOf('roles').countDocuments({})).toBe(0);
        expect(await collectionOf('pageaccesspolicies').countDocuments({})).toBe(0);
        expect(await collectionOf('pageaccessgrants').countDocuments({})).toBe(0);
      } else {
        expect({ label, error }).toMatchObject({ label });
        expect(error).not.toBeInstanceOf(Error);
        expect(await collectionOf('pageaccesspolicies').countDocuments({ scopeKey: 'root' })).toBe(1);
      }
    }
  });

  it('boots successfully with a preexisting stray liker index while requiring every expected index including state lease until and id by key and options', async () => {
    const pages = collectionOf('pages');
    await pages.createIndex({ liker: 1 }, { name: 'liker_1' });
    await pages.createIndex({ seenUsers: 1 }, { name: 'seenUsers_1' });
    await expect(ensureAccessPolicyBootstrap(crowi)).resolves.toBeDefined();
    const names = (await pages.listIndexes().toArray()).map((i) => i.name);
    expect(names).toEqual(expect.arrayContaining(['liker_1', 'seenUsers_1']));
    await pages.dropIndex('liker_1');
    await pages.dropIndex('seenUsers_1');

    // An expected index that cannot be built is a controlled failure, not a silent pass.
    await wipeBootstrapRows();
    jest.spyOn(mongoose.Model, 'createIndexes').mockResolvedValue(undefined as never);
    await collectionOf('authorizationoperations').dropIndex('state_1_lease.until_1__id_1');
    const missing = await ensureAccessPolicyBootstrap(crowi).catch((e: unknown) => e);
    jest.restoreAllMocks();
    expect(missing).toBeInstanceOf(AuthorizationIndexError);
    expect((missing as AuthorizationIndexError).code).toBe('index-missing');
    expect(await collectionOf('roles').countDocuments({})).toBe(0);

    // An index with the right key but wrong options (non-unique `path`) is refused before any row is written.
    await pages.dropIndex('path_1');
    await pages.createIndex({ path: 1 }, { name: 'path_1' });
    const conflicting = await ensureAccessPolicyBootstrap(crowi).catch((e: unknown) => e);
    expect(conflicting).toBeInstanceOf(AuthorizationIndexError);
    expect([85, 86]).toContain((conflicting as AuthorizationIndexError).mongoCode);
    expect((conflicting as AuthorizationIndexError).indexes).toContain('path_1');
    expect(await collectionOf('roles').countDocuments({})).toBe(0);
    await pages.dropIndex('path_1');
    await pages.createIndex({ path: 1 }, { name: 'path_1', unique: true });
  });
});

describe('authorization recovery at boot', () => {
  afterEach(async () => {
    jest.restoreAllMocks();
    await clearCollections('authorizationoperations');
  });

  it('does not run authorization recovery sweep during boot', async () => {
    // No boot step is a sweep, and none of the boot modules reaches the operation service.
    expect(ALL_BOOT_STEPS.map((step) => step.name).filter((name) => /sweep|recover|repair|authorization-operation/i.test(name))).toEqual([]);
    for (const file of ['boot-steps.ts', 'index.ts']) {
      const source = fs.readFileSync(path.join(__dirname, file), 'utf8');
      expect({ file, imports: /authorization-operations|sweepAuthorizationOperations|reclaimExpiredLease/.test(source) }).toEqual({ file, imports: false });
    }

    // Behaviour: a crashed operation sits expired while the boot step that does touch authorization state runs.
    const expiredAt = new Date(Date.now() - 24 * 3600 * 1000);
    const inserted = await collectionOf('authorizationoperations').insertOne({
      kind: 'role-write',
      state: 'pending',
      actorKey: 'user:000000000000000000000001',
      command: 'boot-check',
      idempotencyKey: 'boot-check-key',
      requestFingerprint: 'f'.repeat(64),
      intent: { audit: null, invalidation: { kind: 'actor', userId: '000000000000000000000001' } },
      progress: { firstDurableStep: false },
      result: null,
      lease: { owner: 'dead-worker', until: expiredAt, token: 'dead-token' },
      createdAt: new Date(),
      updatedAt: new Date(),
      finishedAt: null,
    });
    const before = await collectionOf('authorizationoperations').findOne({ _id: inserted.insertedId });
    const scan = jest.spyOn(operationModel, 'findExpiredPendingOperations');
    const reclaim = jest.spyOn(operationModel, 'reclaimExpiredLease');
    const marked = jest.spyOn(operationModel, 'markRecoveryRequired');

    await ensureAccessPolicyBootstrap(crowi);

    // Boot neither looked for expired operations nor took one over.
    expect(scan).not.toHaveBeenCalled();
    expect(reclaim).not.toHaveBeenCalled();
    expect(marked).not.toHaveBeenCalled();
    expect(await collectionOf('authorizationoperations').findOne({ _id: inserted.insertedId })).toEqual(before);
  });

  it('attaches the feed delivery after the state its evaluation reads, and never in the CLI', () => {
    const names = ALL_BOOT_STEPS.map((step) => step.name);
    const step = ALL_BOOT_STEPS.find((candidate) => candidate.name === 'feedDelivery') as BootStep;
    expect(step.after).toEqual(['models', 'activationState', 'cutoverState', 'plugins']);
    expect(names.indexOf('feedDelivery')).toBe(names.indexOf('mailer') + 1);
    expect(CLI_SKIP_STEPS.has('feedDelivery')).toBe(true);
  });
});
