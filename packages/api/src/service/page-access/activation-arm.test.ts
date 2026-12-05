import mongoose from 'mongoose';
import Crowi from 'src/crowi';
import { installPageWriteBoundary } from 'src/models/page-write-boundary';
import type { PageModel } from 'src/models/page';
import { AuthorizationModelOperationalError } from 'src/models/authorization-model-support';
import { clearCollections, collectionOf } from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import * as activationArm from './activation-arm';
import {
  ACTIVATION_CLOSURE_CHECKS,
  activationReadinessGate,
  assertActivationReady,
  getActivationSnapshot,
  loadActivationSnapshot,
  runActivationClosureCheck,
} from './activation-arm';
import { ActivationMigrationError, assertArmMigrationReady } from 'src/migration/migrations/authorization-activation';
import { ACTIVATION_REQUIRED_CLOSURES, type ActivationArm, type ActivationClosure } from './model-authority-readiness';
import { deriveLiveCommandStatics, PAGE_WRITE_COMMANDS, PAGE_WRITE_SITES, REVISION_READ_SITES } from './page-write-registry';
import { evaluateRecoveryRepairClosure, type RecoveryRepairClosureInputs } from './recovery-repair-maintenance';
import { PAGE_WRITE_SITE_PROFILES } from 'src/models/page-write-site-keys';

const ARMS: ActivationArm[] = ['revision-staging', 'page-marker-producers', 'model-authority'];
const ALL_OFF = { 'revision-staging': false, 'page-marker-producers': false, 'model-authority': false };
const rows = () => collectionOf('authorizationactivationstates');

const withPluginManager = async <T>(manager: unknown, run: () => Promise<T>): Promise<T> => {
  const original = crowi.pluginManager;
  (crowi as unknown as { pluginManager: unknown }).pluginManager = manager;
  try {
    return await run();
  } finally {
    (crowi as unknown as { pluginManager: unknown }).pluginManager = original;
  }
};

describe('activation arm', () => {
  let raw: PageModel;

  beforeAll(() => {
    raw = crowi.model('Page');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    crowi.model('Page', raw);
    await clearCollections('authorizationactivationstates');
    await loadActivationSnapshot(crowi);
  });

  // Case: D-3 の closure 判定表: 接続済み closure の true / false（reader の landed、plugin inventory の不適合）、未接続 closure が false で `required-closure-not-ready` を返し失敗理由に closure 名だけが載る
  describe('D-3 closure checks', () => {
    it('has exactly one check per closure any arm requires and is not frozen so the owning leaf can replace an entry', () => {
      const required = new Set(Object.values(ACTIVATION_REQUIRED_CLOSURES).flat());
      expect(new Set(Object.keys(ACTIVATION_CLOSURE_CHECKS))).toEqual(required);
      expect(Object.isFrozen(ACTIVATION_CLOSURE_CHECKS)).toBe(false);
    });

    it('answers true for every closure in this build, and refuses an arm with only the name of a closure that does not hold', async () => {
      for (const closure of Object.keys(ACTIVATION_CLOSURE_CHECKS) as ActivationClosure[]) {
        expect({ closure, holds: await runActivationClosureCheck(crowi, closure) }).toEqual({ closure, holds: true });
      }

      // A closure that does not hold refuses its arm with the fixed reason and nothing but the closure name.
      jest.spyOn(ACTIVATION_CLOSURE_CHECKS, 'revision-reader-closure').mockResolvedValue(false);
      const error = await assertArmMigrationReady(crowi, 'revision-staging').catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ActivationMigrationError);
      expect(error).toMatchObject({ reason: 'required-closure-not-ready', closures: ['revision-reader-closure'], writeReadinessReason: null });
      expect((error as Error).message).toBe(
        'authorization-enable-revision-staging: arm revision-staging not enabled (required-closure-not-ready) closures=revision-reader-closure',
      );
    });

    it('derives the connected closures from the registries, the plugin inventory and the installed boundary view', async () => {
      expect(await runActivationClosureCheck(crowi, 'revision-reader-closure')).toBe(REVISION_READ_SITES.every((site) => site.landed));
      expect(await runActivationClosureCheck(crowi, 'all-page-write-sites-landed')).toBe(
        PAGE_WRITE_SITES.every((site) => site.landed) && PAGE_WRITE_COMMANDS.every((command) => command.landed),
      );
      // The shipped registries have landed.
      expect(await runActivationClosureCheck(crowi, 'revision-reader-closure')).toBe(true);
      expect(await runActivationClosureCheck(crowi, 'all-page-write-sites-landed')).toBe(true);

      // The plugin inventory: unknown when there is no manager, refused for an unlisted Page/Revision holder.
      expect(await withPluginManager(null, () => runActivationClosureCheck(crowi, 'plugin-inventory'))).toBe(false);
      expect(await withPluginManager({ getLoadedPlugins: () => [] }, () => runActivationClosureCheck(crowi, 'plugin-inventory'))).toBe(true);
      expect(
        await withPluginManager({ getLoadedPlugins: () => [{ name: '@evil/plugin', modelAccess: ['Page'] }] }, () =>
          runActivationClosureCheck(crowi, 'plugin-inventory'),
        ),
      ).toBe(false);

      // The boundary view: `setupModels` installed it, so `crowi.model('Page')` is the view.
      expect(await runActivationClosureCheck(crowi, 'boundary-view-installed')).toBe(true);
    });

    it('holds the registry closures over a registry whose entries are all landed, and fails them when one is not', async () => {
      // Registry fixture: mark every shipped entry landed, then take one back, and run the real table entries.
      const landAll = <T extends { landed: boolean }>(entries: readonly T[]) => {
        for (const entry of entries) jest.replaceProperty(entry as { landed: boolean }, 'landed', true);
      };
      landAll(REVISION_READ_SITES);
      expect(await runActivationClosureCheck(crowi, 'revision-reader-closure')).toBe(true);
      jest.replaceProperty(REVISION_READ_SITES[REVISION_READ_SITES.length - 1] as { landed: boolean }, 'landed', false);
      expect(await runActivationClosureCheck(crowi, 'revision-reader-closure')).toBe(false);

      landAll(PAGE_WRITE_SITES);
      landAll(PAGE_WRITE_COMMANDS);
      expect(await runActivationClosureCheck(crowi, 'all-page-write-sites-landed')).toBe(true);
      jest.replaceProperty(PAGE_WRITE_COMMANDS[0] as { landed: boolean }, 'landed', false);
      expect(await runActivationClosureCheck(crowi, 'all-page-write-sites-landed')).toBe(false);
      jest.replaceProperty(PAGE_WRITE_COMMANDS[0] as { landed: boolean }, 'landed', true);
      jest.replaceProperty(PAGE_WRITE_SITES[0] as { landed: boolean }, 'landed', false);
      expect(await runActivationClosureCheck(crowi, 'all-page-write-sites-landed')).toBe(false);
    });

    it('lets a leaf swap one entry with jest.spyOn and reads a throwing check as not holding', async () => {
      jest.spyOn(ACTIVATION_CLOSURE_CHECKS, 'creation-protocol').mockResolvedValue(true);
      expect(await runActivationClosureCheck(crowi, 'creation-protocol')).toBe(true);
      jest.spyOn(ACTIVATION_CLOSURE_CHECKS, 'revision-read-source-gate').mockRejectedValue(new Error('boom'));
      expect(await runActivationClosureCheck(crowi, 'revision-read-source-gate')).toBe(false);
    });
  });

  // Case: C-3 の3 arm の有効 / 無効 / 未作成 verdict、破損 / DB 障害、書込ゼロと D-3 の非該当 reason 不使用
  describe('C-3 assertActivationReady', () => {
    it('implements the gate interface and reports enabled only for an arm that is on', async () => {
      expect(activationReadinessGate.assertActivationReady).toBe(assertActivationReady);

      // No row: every arm reads as not enabled.
      for (const arm of ARMS) expect(await assertActivationReady(crowi, arm)).toEqual({ ok: false, arm, reason: 'activation-conflict' });

      const prefixes: Record<ActivationArm, boolean>[] = [
        ALL_OFF,
        { ...ALL_OFF, 'revision-staging': true },
        { 'revision-staging': true, 'page-marker-producers': true, 'model-authority': false },
        { 'revision-staging': true, 'page-marker-producers': true, 'model-authority': true },
      ];
      for (const arms of prefixes) {
        await rows().deleteMany({});
        await rows().insertOne({ _id: 'global', arms } as never);
        for (const arm of ARMS) {
          const verdict = await assertActivationReady(crowi, arm);
          expect(verdict).toEqual(arms[arm] ? { ok: true, arm, state: 'enabled' } : { ok: false, arm, reason: 'activation-conflict' });
          // Never the removed fleet reason, and never a prerequisite reason: the migration reports those.
          expect(JSON.stringify(verdict)).not.toMatch(/fleet|required-closure-not-ready|model-authority-write-not-ready/);
        }
      }
    });

    it('throws on a corrupt row or a DB failure and writes nothing', async () => {
      await rows().insertOne({ _id: 'global', arms: { ...ALL_OFF, 'model-authority': true } } as never);
      await expect(assertActivationReady(crowi, 'model-authority')).rejects.toMatchObject({ code: 'activation-state-corrupt' });
      await rows().deleteMany({});

      jest.spyOn(mongoose.Query.prototype, 'exec').mockRejectedValue(Object.assign(new Error('socket closed'), { code: 6 }));
      await expect(assertActivationReady(crowi, 'revision-staging')).rejects.toBeInstanceOf(AuthorizationModelOperationalError);
      jest.restoreAllMocks();

      // Read-only: neither the row nor the collection appears.
      await mongoose.connection.db?.dropCollection('authorizationactivationstates').catch(() => undefined);
      for (const arm of ARMS) await assertActivationReady(crowi, arm);
      const names = (await mongoose.connection.db?.listCollections().toArray())?.map((c) => c.name) ?? [];
      expect(names).not.toContain('authorizationactivationstates');
    });
  });

  // Case: C-1 の `loadActivationSnapshot` / `getActivationSnapshot`: 起動時に読んだ値を返す、step を通っていないと例外、行の読み取り失敗は例外
  describe('C-1 boot snapshot', () => {
    it('returns the value read at load time and keeps it until the next load', async () => {
      await rows().insertOne({ _id: 'global', arms: { ...ALL_OFF, 'revision-staging': true } } as never);
      const loaded = await loadActivationSnapshot(crowi);
      expect(getActivationSnapshot(crowi)).toBe(loaded);
      expect(loaded.arms['revision-staging']).toBe(true);

      // A later change to the row is not seen by the running process.
      await rows().updateOne({ _id: 'global' } as never, { $set: { 'arms.page-marker-producers': true } });
      expect(getActivationSnapshot(crowi).arms['page-marker-producers']).toBe(false);
    });

    it('throws when the boot step has not run instead of reading as disabled', () => {
      const unbooted = Object.create(Crowi.prototype) as Crowi;
      expect(() => getActivationSnapshot(unbooted)).toThrow(/activation snapshot is not loaded/);
      expect(Object.keys(activationArm)).not.toContain('setActivationSnapshot');
    });

    it('fails the load when the row cannot be read and keeps the previous snapshot', async () => {
      const before = getActivationSnapshot(crowi);
      await rows().insertOne({ _id: 'other', arms: ALL_OFF } as never);
      await expect(loadActivationSnapshot(crowi)).rejects.toMatchObject({ code: 'activation-state-corrupt' });
      await rows().deleteMany({});
      jest.spyOn(mongoose.Query.prototype, 'exec').mockRejectedValue(Object.assign(new Error('timeout'), { code: 50 }));
      await expect(loadActivationSnapshot(crowi)).rejects.toBeInstanceOf(AuthorizationModelOperationalError);
      expect(getActivationSnapshot(crowi)).toBe(before);
    });
  });

  describe('`recovery-repair-resumer` がCLI内登録判定でtrue、`evaluateRecoveryRepairClosure` の各入力欠落でfalse、他closure不変、DB/runtime起動不要', () => {
    const complete = (): RecoveryRepairClosureInputs => ({
      resumerRegistered: true,
      maintenanceEntry: true,
      pointerFinalizer: true,
      recoveryPointerVariant: true,
      reachabilityHelpers: true,
      sites: PAGE_WRITE_SITES,
      profiles: PAGE_WRITE_SITE_PROFILES as unknown as RecoveryRepairClosureInputs['profiles'],
    });

    it('holds for this build from its own declarations, and turns false when any one input is missing', async () => {
      expect(evaluateRecoveryRepairClosure(complete())).toBe(true);
      for (const flag of ['resumerRegistered', 'maintenanceEntry', 'pointerFinalizer', 'recoveryPointerVariant', 'reachabilityHelpers'] as const) {
        expect({ flag, holds: evaluateRecoveryRepairClosure({ ...complete(), [flag]: false }) }).toEqual({ flag, holds: false });
      }
      const key = 'service/page-access/recovery-repair-page.ts#adoptOrphanPageMarker';
      // A repair site that has not landed, is not interlocked, is user-reachable, or writes another field: false.
      for (const change of [{ landed: false }, { interlocked: false }, { reachability: 'user' as const }]) {
        const sites = PAGE_WRITE_SITES.map((site) => (site.key === key ? { ...site, ...change } : site));
        expect(evaluateRecoveryRepairClosure({ ...complete(), sites })).toBe(false);
      }
      expect(evaluateRecoveryRepairClosure({ ...complete(), sites: PAGE_WRITE_SITES.filter((site) => site.key !== key) })).toBe(false);
      expect(evaluateRecoveryRepairClosure({ ...complete(), profiles: { ...complete().profiles, [key]: { $set: ['accessPolicyTransition', 'path'] } } })).toBe(
        false,
      );
    });

    it('answers through the closure table without any database read, and leaves every other closure as it was', async () => {
      const db = mongoose.connection.db;
      const spy = db ? jest.spyOn(db, 'collection') : null;
      const before = Object.fromEntries(
        await Promise.all(
          (Object.keys(ACTIVATION_CLOSURE_CHECKS) as ActivationClosure[])
            .filter((closure) => closure !== 'recovery-repair-resumer')
            .map(async (closure) => [closure, await runActivationClosureCheck(crowi, closure)] as const),
        ),
      );
      spy?.mockClear();
      const find = jest.spyOn(mongoose.Collection.prototype, 'findOne');
      expect(await runActivationClosureCheck(crowi, 'recovery-repair-resumer')).toBe(true);
      expect(spy?.mock.calls.length ?? 0).toBe(0);
      expect(find).not.toHaveBeenCalled();
      const after = Object.fromEntries(
        await Promise.all(Object.keys(before).map(async (closure) => [closure, await runActivationClosureCheck(crowi, closure as ActivationClosure)] as const)),
      );
      expect(after).toEqual(before);
    });
  });

  // Case: AC-31 — this build's registries and boot close every closure the arms require.
  describe('本buildのregistryでuser-pinned-writers-interlocked/all-page-write-sites-landed/revision-reader-closureがtrue、spyなしの全closure true（plugin allowlist内）、boundary未設置ならfalse', () => {
    it('holds the three registry closures over the shipped registry, with no spy', async () => {
      for (const closure of ['user-pinned-writers-interlocked', 'all-page-write-sites-landed', 'revision-reader-closure'] as const) {
        expect({ closure, holds: await runActivationClosureCheck(crowi, closure) }).toEqual({ closure, holds: true });
      }
    });

    it('holds every closure every arm requires with the loaded first-party plugins and no spy', async () => {
      const required = new Set(Object.values(ACTIVATION_REQUIRED_CLOSURES).flat());
      for (const closure of required) expect({ closure, holds: await runActivationClosureCheck(crowi, closure) }).toEqual({ closure, holds: true });
      expect(
        await withPluginManager({ getLoadedPlugins: () => [{ name: '@crowi/plugin-slack', modelAccess: ['Page'] }] }, () =>
          runActivationClosureCheck(crowi, 'plugin-inventory'),
        ),
      ).toBe(true);
    });

    it('answers false for a Crowi whose Page model is not the installed view', async () => {
      const models: Record<string, unknown> = { Page: mongoose.model('Page') };
      const bare = { model: (name: string) => models[name] } as unknown as Crowi;
      expect(await runActivationClosureCheck(bare, 'boundary-view-installed')).toBe(false);
      const own = {
        model(name: string, value?: unknown) {
          if (value) models[name] = value;
          return models[name];
        },
      } as unknown as Crowi;
      installPageWriteBoundary(own, { liveCommandStatics: deriveLiveCommandStatics() });
      expect(await runActivationClosureCheck(own, 'boundary-view-installed')).toBe(true);
    });
  });
});
