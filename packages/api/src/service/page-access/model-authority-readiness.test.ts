import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';
import { installPageWriteBoundary, isPageWriteBoundaryClosed, isPageWriteBoundaryViewInstalled } from 'src/models/page-write-boundary';
import mongoose from 'mongoose';
import type Crowi from 'src/crowi';
import type { PageModel } from 'src/models/page';
import { crowi } from 'src/test/setup';
import * as readinessModule from './model-authority-readiness';
import {
  ACTIVATION_REQUIRED_CLOSURES,
  assertModelAuthorityWriteReady,
  evaluateModelAuthorityWriteReadiness,
  type ModelAuthorityReadinessInputs,
  readLoadedPluginCapabilities,
} from './model-authority-readiness';
import { deriveLiveCommandStatics, PAGE_WRITE_COMMANDS, PAGE_WRITE_SITES, REVISION_READ_SITES } from './page-write-registry';

const SRC = path.resolve(__dirname, '../..');

/** The specifiers a file imports at run time: a type-only import, or one whose every name is `type`, is erased. */
function runtimeImports(relativeToSrc: string): string[] {
  const file = path.join(SRC, relativeToSrc);
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, true);
  const specifiers: string[] = [];
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const clause = statement.importClause;
      const erased =
        !!clause &&
        (clause.isTypeOnly ||
          (!clause.name &&
            !!clause.namedBindings &&
            ts.isNamedImports(clause.namedBindings) &&
            clause.namedBindings.elements.length > 0 &&
            clause.namedBindings.elements.every((element) => element.isTypeOnly)));
      if (!erased) specifiers.push(statement.moduleSpecifier.text);
    }
    if (ts.isExportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier) && !statement.isTypeOnly) {
      specifiers.push(statement.moduleSpecifier.text);
    }
  }
  return specifiers;
}

/** A Crowi of its own holding the raw Page model, as `setupModels` does before its installer runs. */
const crowiWithRawPage = (): Crowi => {
  const models: Record<string, unknown> = { Page: mongoose.model('Page') };
  return {
    model(name: string, value?: unknown) {
      if (value) models[name] = value;
      return models[name];
    },
  } as unknown as Crowi;
};

const green: ModelAuthorityReadinessInputs = {
  plugins: [],
  sites: [{ key: 'site', landed: true }],
  commands: [{ id: 'command', landed: true }],
  readers: [{ key: 'reader', landed: true }],
  boundaryViewInstalled: true,
};

describe('model authority readiness', () => {
  let raw: PageModel;

  beforeAll(() => {
    raw = crowi.model('Page');
  });

  afterEach(() => {
    crowi.model('Page', raw);
  });

  const withPluginManager = <T>(manager: unknown, run: () => T): T => {
    const original = crowi.pluginManager;
    (crowi as unknown as { pluginManager: unknown }).pluginManager = manager;
    try {
      return run();
    } finally {
      (crowi as unknown as { pluginManager: unknown }).pluginManager = original;
    }
  };

  it('keeps runtime imports one way through shared keys profiles while allowing erased PageModel PageDocument and Crowi type imports', () => {
    // The profile data is a leaf: no imports at all.
    expect(runtimeImports('models/page-write-site-keys.ts')).toEqual([]);
    // The writer's runtime dependencies are that leaf and the plugin metadata namespace (itself import-free); PageModel,
    // PageDocument and Crowi are erased type imports.
    expect(runtimeImports('models/page-write-site.ts').sort()).toEqual(['./page-write-site-keys', './plugin-metadata-namespace']);
    expect(runtimeImports('models/plugin-metadata-namespace.ts')).toEqual([]);
    const writerSource = fs.readFileSync(path.join(SRC, 'models/page-write-site.ts'), 'utf8');
    expect(writerSource).toMatch(/import type \{ PageDocument, PageModel \} from '\.\/page'/);
    expect(writerSource).toMatch(/import type Crowi from 'src\/crowi'/);

    // The registry reads the profile data and (for the revision inventory) its own data module; nothing of the runtime graph above it.
    const registry = runtimeImports('service/page-access/page-write-registry.ts');
    expect(registry).toEqual(['src/models/page-write-site-keys', './revision-read-registry-data']);
    // The boundary uses the writer's error type and never imports the registry or readiness.
    const boundary = runtimeImports('models/page-write-boundary.ts');
    expect(boundary).toEqual(['./page-write-site']);
    // Readiness sits above both and nothing imports it back.
    const readiness = runtimeImports('service/page-access/model-authority-readiness.ts');
    expect(readiness).toEqual(expect.arrayContaining(['src/models/page-write-boundary', './page-write-registry']));
    for (const lower of [
      'models/page-write-site-keys.ts',
      'models/page-write-site.ts',
      'models/page-write-boundary.ts',
      'service/page-access/page-write-registry.ts',
      'service/page-access/revision-read-registry-data.ts',
    ]) {
      expect(runtimeImports(lower).filter((specifier) => /model-authority-readiness|activation-arm/.test(specifier))).toEqual([]);
    }
    // The registry and the boundary do not know each other.
    expect(registry.some((specifier) => /page-write-boundary/.test(specifier))).toBe(false);
    expect(boundary.some((specifier) => /page-write-registry/.test(specifier))).toBe(false);
  });

  it('rejects activation when an unknown loaded plugin declares Page or Revision model access', () => {
    const verdict = withPluginManager(
      { getLoadedPlugins: () => [{ name: '@evil/plugin', modelAccess: ['Revision', 'Page'], config: { token: 'secret-value' } }] },
      () => assertModelAuthorityWriteReady(crowi),
    );
    expect(verdict).toMatchObject({ ok: false, reason: 'plugin-model-access-not-allowlisted' });
    // The operator-facing message names the plugin package and nothing else about it.
    const message = (verdict as { message: string }).message;
    expect(message).toContain('@evil/plugin');
    expect(message).not.toContain('secret-value');

    // A plugin that declares neither, and a first-party one that is allowlisted, do not trip this check.
    const clean = withPluginManager(
      {
        getLoadedPlugins: () => [
          { name: '@vendor/other', modelAccess: ['User'] },
          { name: '@crowi/plugin-slack', modelAccess: ['Page'] },
        ],
      },
      () => assertModelAuthorityWriteReady(crowi),
    );
    expect(clean).not.toMatchObject({ reason: 'plugin-model-access-not-allowlisted' });
  });

  it('reads typed landed and liveness state plugin inventory and installed crowi Page interposition without requiring closed mode', () => {
    // Nothing installed: the runtime self-check says the view is missing.
    const bare = crowiWithRawPage();
    expect(isPageWriteBoundaryViewInstalled(bare)).toBe(false);
    expect(evaluateModelAuthorityWriteReadiness({ ...green, boundaryViewInstalled: isPageWriteBoundaryViewInstalled(bare) })).toEqual({
      ok: false,
      reason: 'boundary-view-not-installed',
    });

    // The booted Crowi holds the view in compatibility mode: that is enough. Closed follows from the arm state each
    // replica reads at boot.
    expect(isPageWriteBoundaryViewInstalled(crowi)).toBe(true);
    expect(isPageWriteBoundaryClosed(crowi)).toBe(false);
    expect(evaluateModelAuthorityWriteReadiness({ ...green, boundaryViewInstalled: isPageWriteBoundaryViewInstalled(crowi) })).toEqual({ ok: true });

    // Landed and liveness come from the typed registry: every entry of this release has landed and no dead command is left.
    const real = withPluginManager({ getLoadedPlugins: () => [] }, () => assertModelAuthorityWriteReady(crowi));
    expect(real).toEqual({ ok: true });
    expect(PAGE_WRITE_COMMANDS.every((command) => command.liveness === 'live' && command.landed)).toBe(true);
  });

  it('keeps readiness false for every unwired writer or reader every reappearing expected-absent site and missing stable Page view interposition', () => {
    expect(evaluateModelAuthorityWriteReadiness({ ...green, sites: [...green.sites, { key: 'unwired-writer', landed: false }] })).toEqual({
      ok: false,
      reason: 'page-write-sites-not-landed',
      keys: ['unwired-writer'],
    });
    // A tombstone whose site reappeared is not landed either.
    expect(evaluateModelAuthorityWriteReadiness({ ...green, sites: [{ key: 'reappeared-tombstone', landed: false }] })).toMatchObject({
      reason: 'page-write-sites-not-landed',
      keys: ['reappeared-tombstone'],
    });
    expect(evaluateModelAuthorityWriteReadiness({ ...green, commands: [{ id: 'dead-command', landed: false }] })).toEqual({
      ok: false,
      reason: 'page-write-commands-not-landed',
      ids: ['dead-command'],
    });
    expect(evaluateModelAuthorityWriteReadiness({ ...green, readers: [{ key: 'unwired-reader', landed: false }] })).toEqual({
      ok: false,
      reason: 'revision-readers-not-landed',
      keys: ['unwired-reader'],
    });
    expect(evaluateModelAuthorityWriteReadiness({ ...green, boundaryViewInstalled: false })).toEqual({ ok: false, reason: 'boundary-view-not-installed' });
    expect(evaluateModelAuthorityWriteReadiness({ ...green, plugins: null })).toEqual({ ok: false, reason: 'plugin-inventory-unavailable' });

    // Every entry of the shipped registries is judged: nothing in the real inventory is exempt, so a missing view
    // alone keeps the shipped inventory red.
    expect(REVISION_READ_SITES.every((site) => site.landed)).toBe(true);
    const real = evaluateModelAuthorityWriteReadiness({
      plugins: [],
      sites: PAGE_WRITE_SITES,
      commands: PAGE_WRITE_COMMANDS,
      readers: REVISION_READ_SITES,
      boundaryViewInstalled: false,
    });
    expect(real.ok).toBe(false);
  });

  it('returns green from assertModelAuthorityWriteReady only when registry plugin and installed boundary inputs are green', () => {
    expect(evaluateModelAuthorityWriteReadiness(green)).toEqual({ ok: true });
    // Each input alone turns it red.
    expect(evaluateModelAuthorityWriteReadiness({ ...green, plugins: [{ packageName: '@vendor/x', modelAccess: ['Page'] }] })).toMatchObject({
      ok: false,
      reason: 'plugin-model-access-not-allowlisted',
    });
    expect(evaluateModelAuthorityWriteReadiness({ ...green, sites: [{ key: 's', landed: false }] }).ok).toBe(false);
    expect(evaluateModelAuthorityWriteReadiness({ ...green, boundaryViewInstalled: false }).ok).toBe(false);
    // The public function composes the same verdict from the real registry, the plugin inventory and the runtime view.
    const verdict = withPluginManager({ getLoadedPlugins: () => [] }, () => assertModelAuthorityWriteReady(crowi));
    expect(verdict.ok).toBe(true);
  });

  it('returns plugin inventory unavailable for a null manager and projects a fake manager to sorted package capabilities without an injection API', () => {
    expect(withPluginManager(null, () => readLoadedPluginCapabilities(crowi))).toBeNull();
    expect(withPluginManager(null, () => assertModelAuthorityWriteReady(crowi))).toEqual({ ok: false, reason: 'plugin-inventory-unavailable' });

    const projected = withPluginManager(
      {
        getLoadedPlugins: () => [
          { name: '@crowi/plugin-b', modelAccess: ['Revision', 'Page'], other: 'ignored' },
          { name: '@crowi/plugin-a' },
          { name: '@crowi/plugin-c', modelAccess: [] },
        ],
      },
      () => readLoadedPluginCapabilities(crowi),
    );
    expect(projected).toEqual([
      { packageName: '@crowi/plugin-b', modelAccess: ['Page', 'Revision'] },
      { packageName: '@crowi/plugin-a', modelAccess: [] },
      { packageName: '@crowi/plugin-c', modelAccess: [] },
    ]);
    // There is no injection API: the only way in is the manager the Crowi already holds.
    expect(Object.keys(readinessModule).filter((name) => /inject|setLoadedPlugins|setPluginInventory/i.test(name))).toEqual([]);
  });

  // Case: D-3 の名残除去後の required closure 表（`fleet-homogeneity` を含まない）と reason union（`fleet-not-homogeneous` を含まない）、write readiness の既存回帰
  it('exports the closed activation result interface and required closure table without implementing assertActivationReady', () => {
    expect('assertActivationReady' in readinessModule).toBe(false);
    expect(Object.keys(ACTIVATION_REQUIRED_CLOSURES).sort()).toEqual(['model-authority', 'page-marker-producers', 'revision-staging']);

    const staging = ACTIVATION_REQUIRED_CLOSURES['revision-staging'];
    expect(staging).toEqual(['page-write-source-gate', 'revision-read-source-gate', 'revision-reader-closure', 'plugin-inventory']);
    // The marker-producing arm needs everything staging does, plus the creation protocol, the recovery resumer, the read closure and the interlock.
    expect(ACTIVATION_REQUIRED_CLOSURES['page-marker-producers']).toEqual([
      ...staging,
      'creation-protocol',
      'recovery-repair-resumer',
      'marker-hidden-read-closure',
      'user-pinned-writers-interlocked',
    ]);
    expect(ACTIVATION_REQUIRED_CLOSURES['model-authority']).toEqual(['all-page-write-sites-landed', 'plugin-inventory', 'boundary-view-installed']);
    // No arm requires a runtime proof about other replicas: the arms are enabled while every replica is stopped.
    for (const closures of Object.values(ACTIVATION_REQUIRED_CLOSURES)) expect(closures).not.toContain('fleet-homogeneity');

    // The readiness result the gate returns is a closed union: a value, never an open record.
    const results: readinessModule.ActivationReadiness[] = [
      { ok: true, arm: 'revision-staging', state: 'enabled' },
      { ok: false, arm: 'model-authority', reason: 'model-authority-write-not-ready' },
      { ok: false, arm: 'page-marker-producers', reason: 'required-closure-not-ready' },
      { ok: false, arm: 'revision-staging', reason: 'activation-conflict' },
    ];
    expect(results.map((result) => result.ok)).toEqual([true, false, false, false]);
    // @ts-expect-error the runtime fleet proof is gone, and so is its reason
    const removed: readinessModule.ActivationReadiness = { ok: false, arm: 'model-authority', reason: 'fleet-not-homogeneous' };
    expect(removed.ok).toBe(false);
    // The source declares the interface and never defines the function.
    const text = fs.readFileSync(path.join(SRC, 'service/page-access/model-authority-readiness.ts'), 'utf8');
    expect(text).toMatch(/interface ActivationReadinessGate/);
    expect(text).not.toMatch(/(async )?function assertActivationReady|const assertActivationReady/);
  });

  it('requires the installed stable view and registry derived live command static allowlist while keeping closed mode a post readiness condition', () => {
    const own = crowiWithRawPage();
    const before = evaluateModelAuthorityWriteReadiness({ ...green, boundaryViewInstalled: isPageWriteBoundaryViewInstalled(own) });
    expect(before).toEqual({ ok: false, reason: 'boundary-view-not-installed' });

    // The view is installed with the allowlist the registry derives from the live commands, and starts in compatibility.
    const allowlist = deriveLiveCommandStatics();
    const { view, controller } = installPageWriteBoundary(own, { liveCommandStatics: allowlist });
    expect(own.model('Page')).toBe(view);
    expect(controller.mode).toBe('compatibility');
    const after = evaluateModelAuthorityWriteReadiness({ ...green, boundaryViewInstalled: isPageWriteBoundaryViewInstalled(own) });
    expect(after).toEqual({ ok: true });

    // Closing the boundary changes nothing about readiness: closed follows from the arm state a replica reads at boot.
    controller.setMode('closed');
    expect(evaluateModelAuthorityWriteReadiness({ ...green, boundaryViewInstalled: isPageWriteBoundaryViewInstalled(own) })).toEqual({ ok: true });
    expect(ACTIVATION_REQUIRED_CLOSURES['model-authority']).toContain('boundary-view-installed');
    expect(ACTIVATION_REQUIRED_CLOSURES['model-authority'].some((closure) => /closed/.test(closure))).toBe(false);
  });

  // Case: AC-32 — this build declares every Revision reader and Page write site landed.
  describe('実registryで未landed reader/site一覧が空、registry fixtureで1件戻すとreasonに現れる', () => {
    it('finds no reader, site or command left unlanded in the shipped registries', () => {
      expect(REVISION_READ_SITES.filter((site) => !site.landed).map((site) => site.key)).toEqual([]);
      expect(PAGE_WRITE_SITES.filter((site) => !site.landed).map((site) => site.key)).toEqual([]);
      expect(PAGE_WRITE_COMMANDS.filter((command) => !command.landed).map((command) => command.id)).toEqual([]);
    });

    it('names the one entry a fixture takes back', () => {
      const readers = REVISION_READ_SITES.map((site, i) => (i === 0 ? { key: site.key, landed: false } : { key: site.key, landed: site.landed }));
      expect(
        evaluateModelAuthorityWriteReadiness({ plugins: [], sites: PAGE_WRITE_SITES, commands: PAGE_WRITE_COMMANDS, readers, boundaryViewInstalled: true }),
      ).toEqual({ ok: false, reason: 'revision-readers-not-landed', keys: [REVISION_READ_SITES[0].key] });
      const sites = PAGE_WRITE_SITES.map((site, i) => (i === 0 ? { key: site.key, landed: false } : { key: site.key, landed: site.landed }));
      expect(
        evaluateModelAuthorityWriteReadiness({ plugins: [], sites, commands: PAGE_WRITE_COMMANDS, readers: REVISION_READ_SITES, boundaryViewInstalled: true }),
      ).toEqual({ ok: false, reason: 'page-write-sites-not-landed', keys: [PAGE_WRITE_SITES[0].key] });
    });
  });
});
