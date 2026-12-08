import mongoose from 'mongoose';
import type { MigrationApplicationModel } from 'src/models/migration-application';
import { enableActivationArm, readActivationState } from 'src/models/authorization-activation-state';
import { ACTIVATION_CLOSURE_CHECKS, loadActivationSnapshot } from 'src/service/page-access/activation-arm';
import * as readinessModule from 'src/service/page-access/model-authority-readiness';
import type { ActivationClosure } from 'src/service/page-access/model-authority-readiness';
import { clearCollections, collectionOf } from 'src/test/authorization-fixtures';
import { ARM_IDS, CUTOVER_IDS, applyById, driveToFrozenEvidence, resetCutover } from 'src/test/cutover-fixtures';
import { crowi } from 'src/test/setup';
import { readCutoverState } from 'src/models/authorization-activation-state';
import { installPageWriteBoundary, setPageWriteBoundaryMode } from 'src/models/page-write-boundary';
import { deriveLiveCommandStatics } from 'src/service/page-access/page-write-registry';

import { MigrationCliApi } from '../cli-api';
import { createRegistry, MigrationRegistry } from '../registry';
import { runBootMigrations } from '../run-boot-migrations';
import { MigrationRunner } from '../runner';
import { defineMigration, type MigrationDefinition } from '../types';
import {
  ActivationMigrationError,
  assertArmMigrationReady,
  CUTOVER_READINESS,
  enableModelAuthority,
  enablePageMarkerProducers,
  enableRevisionStaging,
} from './authorization-activation';
import { allMigrations } from './index';

const IDS = ['authorization-enable-revision-staging', 'authorization-enable-page-marker-producers', 'authorization-enable-model-authority'];
const ACTIVATION = [enableRevisionStaging, enablePageMarkerProducers, enableModelAuthority];
const ALL_OFF = { 'revision-staging': false, 'page-marker-producers': false, 'model-authority': false };

const MigrationApplication = () => crowi.model('MigrationApplication') as MigrationApplicationModel;
const rows = () => collectionOf('authorizationactivationstates');
const activationCollectionExists = async () =>
  ((await mongoose.connection.db?.listCollections({ name: 'authorizationactivationstates' }).toArray()) ?? []).length > 0;

/** Make every closure check hold, so a case can isolate one other prerequisite. */
const allClosuresHold = () => {
  for (const closure of Object.keys(ACTIVATION_CLOSURE_CHECKS) as ActivationClosure[]) {
    jest.spyOn(ACTIVATION_CLOSURE_CHECKS, closure).mockResolvedValue(true);
  }
};
const modelAuthorityPrerequisitesHold = () => {
  allClosuresHold();
  jest.spyOn(readinessModule, 'assertModelAuthorityWriteReady').mockReturnValue({ ok: true });
  jest.spyOn(CUTOVER_READINESS, 'check').mockResolvedValue(true);
};

const rejection = async (run: () => Promise<unknown>): Promise<ActivationMigrationError> => {
  const error = await run().catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ActivationMigrationError);
  return error as ActivationMigrationError;
};

describe('migration/authorization-activation', () => {
  beforeEach(async () => {
    await mongoose.connection.db?.dropCollection('authorizationactivationstates').catch(() => undefined);
    await MigrationApplication().deleteMany({ migrationId: { $in: IDS } });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await clearCollections('authorizationactivationstates');
    await MigrationApplication().deleteMany({ migrationId: { $in: IDS } });
    await loadActivationSnapshot(crowi);
  });

  // Case: D-2 の登録順、CLI facade の plan / apply / status / list、boot と initForCli の activation 書込ゼロ、前提未達でも pending=true
  describe('D-2 definitions and registration', () => {
    it('defines three explicit-only blocking preflight migrations with fixed ids and orders, registered in order', () => {
      expect(ACTIVATION.map((def) => [def.id, def.order, def.layer, def.severity, def.explicitOnly, def.fromVersion, def.toVersion])).toEqual([
        [IDS[0], 100, 'preflight', 'blocking', true, '2.1', '2.1'],
        [IDS[1], 101, 'preflight', 'blocking', true, '2.1', '2.1'],
        [IDS[2], 102, 'preflight', 'blocking', true, '2.1', '2.1'],
      ]);
      for (const def of ACTIVATION) expect(allMigrations).toContain(def);
      const ordered = createRegistry()
        .all()
        .map((def) => def.id)
        .filter((id) => IDS.includes(id));
      expect(ordered).toEqual(IDS);
      // The only other explicit-only migrations are the cutover's.
      expect(allMigrations.filter((def) => def.layer === 'preflight' && def.explicitOnly).map((def) => def.id)).toEqual([
        ...IDS,
        ...Object.values(CUTOVER_IDS),
      ]);
    });

    it('lists them through the CLI facade with the explicitOnly mark and leaves other summaries unmarked', () => {
      const listed = new MigrationCliApi(crowi).list();
      for (const id of IDS) expect(listed.find((row) => row.id === id)).toMatchObject({ id, layer: 'preflight', severity: 'blocking', explicitOnly: true });
      const cutoverIds: string[] = Object.values(CUTOVER_IDS);
      for (const row of listed.filter((r) => !IDS.includes(r.id) && !cutoverIds.includes(r.id))) expect('explicitOnly' in row).toBe(false);
    });
  });

  // Case: D-2 の登録順、CLI facade の plan / apply / status / list、boot と initForCli の activation 書込ゼロ、前提未達でも pending=true
  describe('D-2 boot and read-only commands write nothing', () => {
    it('neither probes nor gates boot, and boot, the snapshot step, plan, status and list create no activation state', async () => {
      const probes = ACTIVATION.map((def) => jest.spyOn(def, 'isPending'));
      const result = await runBootMigrations(crowi, { registry: new MigrationRegistry([...ACTIVATION]), policy: 'block' });
      expect(result).toMatchObject({ pendingBlockingIds: [], pendingCosmeticIds: [] });
      for (const probe of probes) expect(probe).not.toHaveBeenCalled();
      for (const probe of probes) probe.mockRestore();

      await loadActivationSnapshot(crowi);
      const api = new MigrationCliApi(crowi, new MigrationRegistry([...ACTIVATION]));
      api.list();
      await api.plan();
      await api.status();
      expect(await activationCollectionExists()).toBe(false);
      expect(await MigrationApplication().countDocuments({ migrationId: { $in: IDS } })).toBe(0);
    });

    it('stays pending while prerequisites are unmet and is not pending once the arm is on', async () => {
      const runner = new MigrationRunner(crowi);
      for (const def of ACTIVATION) expect(await runner.isPending(def)).toBe(true);
      await enableActivationArm(crowi, 'revision-staging');
      expect(await runner.isPending(enableRevisionStaging)).toBe(false);
      expect(await runner.isPending(enablePageMarkerProducers)).toBe(true);
    });

    // Case: D-2 の `detect` が未適用・有効済みの arm の両方で前提の判定結果を報告し、何も書かない
    it('detect reports the arm state and its prerequisite verdicts for disabled and enabled arms and writes nothing', async () => {
      const runner = new MigrationRunner(crowi);
      jest.spyOn(ACTIVATION_CLOSURE_CHECKS, 'revision-reader-closure').mockResolvedValue(false);
      const disabled = await runner.detect(enableRevisionStaging);
      expect(disabled?.summary).toMatch(/^arm revision-staging is disabled; prerequisites do not hold \(closures not ready: .*revision-reader-closure/);
      expect(disabled?.counts).toMatchObject({ enabled: 0, prerequisitesReady: 0 });
      jest.restoreAllMocks();
      // The closures and the write readiness hold in this build; the cutover's own prerequisites do not until the
      // cutover recorded its evidence.
      const authority = await runner.detect(enableModelAuthority);
      expect(authority?.summary).toMatch(/prerequisites do not hold \(cutover prerequisites not ready\)$/);
      expect(await activationCollectionExists()).toBe(false);

      await enableActivationArm(crowi, 'revision-staging');
      const before = await rows().findOne({});
      allClosuresHold();
      const enabled = await runner.detect(enableRevisionStaging);
      expect(enabled).toEqual({
        summary: 'arm revision-staging is enabled; prerequisites hold',
        counts: { enabled: 1, prerequisitesReady: 1, closuresNotReady: 0 },
      });
      jest.restoreAllMocks();
      // After a later build or plugin change the same report shows the prerequisite no longer holds.
      jest.spyOn(ACTIVATION_CLOSURE_CHECKS, 'plugin-inventory').mockResolvedValue(false);
      expect((await runner.detect(enableRevisionStaging))?.summary).toMatch(/^arm revision-staging is enabled; prerequisites do not hold/);
      expect(await rows().findOne({})).toEqual(before);
    });
  });

  describe('D-2 explicitOnly in the CLI facade', () => {
    const ordinary = () => {
      const state = { pending: true, detects: 0 };
      const def: MigrationDefinition = defineMigration({
        id: 'frt-ordinary-preflight',
        fromVersion: '2.1',
        toVersion: '2.1',
        layer: 'preflight',
        severity: 'blocking',
        description: 'ordinary',
        isPending: async () => state.pending,
        detect: async () => {
          state.detects += 1;
          return { summary: 'ordinary detail' };
        },
        stages: [{ name: 'noop', fn: async () => ({ name: 'noop' }) }],
      });
      return { def, state };
    };

    afterEach(async () => {
      await MigrationApplication().deleteMany({ migrationId: 'frt-ordinary-preflight' });
    });

    // Case: D-2 の `explicitOnly` は引数なし apply の対象外・`--id` 指定時だけ適用、`pendingPreflight` に数えない、`MigrationSummary.explicitOnly` が載る
    it('skips them in a bare apply, does not count them as pending preflight, and applies one named by id', async () => {
      allClosuresHold();
      const { def } = ordinary();
      const api = new MigrationCliApi(crowi, new MigrationRegistry([def, ...ACTIVATION]));

      expect((await api.status()).pendingPreflight).toBe(1);
      expect((await api.apply({})).map((o) => o.id)).toEqual(['frt-ordinary-preflight']);
      expect(await activationCollectionExists()).toBe(false);

      expect(await api.apply({ id: IDS[0] })).toEqual([{ id: IDS[0], result: 'applied', durationMs: expect.any(Number) }]);
      expect((await readActivationState(crowi)).arms).toEqual({ ...ALL_OFF, 'revision-staging': true });
      expect((await MigrationApplication().latestFor(IDS[0]))?.result).toBe('applied');
    });

    // Case: D-2 の `MigrationCliApi.plan` が有効済みの `explicitOnly` でも `detect` を呼んで判定結果を返し、通常の定義は pending のときだけ `detect` を呼ぶ
    it('plan calls detect for an explicit-only migration even when applied, and for an ordinary one only when pending', async () => {
      const { def, state } = ordinary();
      const api = new MigrationCliApi(crowi, new MigrationRegistry([def, ...ACTIVATION]));
      await enableActivationArm(crowi, 'revision-staging');

      const entries = await api.plan();
      expect(entries.find((e) => e.id === IDS[0])).toMatchObject({
        pending: false,
        explicitOnly: true,
        detail: { summary: expect.stringMatching(/is enabled/) },
      });
      expect(entries.find((e) => e.id === IDS[1])).toMatchObject({
        pending: true,
        explicitOnly: true,
        detail: { summary: expect.stringMatching(/is disabled/) },
      });
      expect(entries.find((e) => e.id === 'frt-ordinary-preflight')).toMatchObject({ pending: true, detail: { summary: 'ordinary detail' } });
      expect(state.detects).toBe(1);

      state.pending = false;
      const again = await api.plan();
      expect(again.find((e) => e.id === 'frt-ordinary-preflight')).toMatchObject({ pending: false, detail: null });
      expect(state.detects).toBe(1);
    });
  });

  // Case: C-2 の検査順: 先行 arm 不足、未成立 closure（closure 名だけが載る）、`model-authority` の書き込み準備の不成立（`model-authority-write-not-ready` と判定 reason）、leaf 10 未接続（既定の `CUTOVER_READINESS.check`）の拒否と、拒否時の行非変更。`jest.spyOn(...).mockResolvedValue(true)` で未接続の closure と `CUTOVER_READINESS.check` を true にした 3 arm の順次成功
  describe('C-2 prerequisite order and refusal', () => {
    it('refuses a later arm while an earlier one is off, without naming a closure or evaluating anything after it', async () => {
      allClosuresHold();
      const write = jest.spyOn(readinessModule, 'assertModelAuthorityWriteReady');
      const cutover = jest.spyOn(CUTOVER_READINESS, 'check');
      const error = await rejection(() => assertArmMigrationReady(crowi, 'page-marker-producers'));
      expect(error).toMatchObject({ migrationId: IDS[1], arm: 'page-marker-producers', reason: 'required-closure-not-ready', closures: [] });
      await enableActivationArm(crowi, 'revision-staging');
      expect(await rejection(() => assertArmMigrationReady(crowi, 'model-authority'))).toMatchObject({ reason: 'required-closure-not-ready', closures: [] });
      for (const closure of Object.keys(ACTIVATION_CLOSURE_CHECKS) as ActivationClosure[]) {
        expect({ closure, calls: jest.mocked(ACTIVATION_CLOSURE_CHECKS[closure]).mock.calls.length }).toEqual({ closure, calls: 0 });
      }
      expect(write).not.toHaveBeenCalled();
      expect(cutover).not.toHaveBeenCalled();
    });

    it('stops at the first closure that does not hold and names only that one', async () => {
      // A required closure of revision-staging that does not hold; every closure after it is never evaluated.
      const required = readinessModule.ACTIVATION_REQUIRED_CLOSURES['revision-staging'];
      jest.spyOn(ACTIVATION_CLOSURE_CHECKS, 'revision-reader-closure').mockResolvedValue(false);
      const later = required.slice(required.indexOf('revision-reader-closure') + 1);
      const spies = later.map((closure) => jest.spyOn(ACTIVATION_CLOSURE_CHECKS, closure).mockResolvedValue(false));
      const error = await rejection(() => assertArmMigrationReady(crowi, 'revision-staging'));
      expect(error).toMatchObject({ reason: 'required-closure-not-ready', closures: ['revision-reader-closure'], writeReadinessReason: null });
      expect(error.message).toBe(`${IDS[0]}: arm revision-staging not enabled (required-closure-not-ready) closures=revision-reader-closure`);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();

      // For model-authority, a failing closure stops before the write readiness and the cutover check.
      await enableActivationArm(crowi, 'revision-staging');
      await enableActivationArm(crowi, 'page-marker-producers');
      jest.restoreAllMocks();
      const [first, ...rest] = readinessModule.ACTIVATION_REQUIRED_CLOSURES['model-authority'];
      jest.spyOn(ACTIVATION_CLOSURE_CHECKS, first).mockResolvedValue(true);
      jest.spyOn(ACTIVATION_CLOSURE_CHECKS, rest[0]).mockResolvedValue(false);
      const after = rest.slice(1).map((closure) => jest.spyOn(ACTIVATION_CLOSURE_CHECKS, closure).mockResolvedValue(true));
      const write = jest.spyOn(readinessModule, 'assertModelAuthorityWriteReady');
      const cutover = jest.spyOn(CUTOVER_READINESS, 'check');
      expect(await rejection(() => assertArmMigrationReady(crowi, 'model-authority'))).toMatchObject({ closures: [rest[0]] });
      for (const spy of after) expect(spy).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(cutover).not.toHaveBeenCalled();
    });

    it('refuses model-authority on write readiness before calling the cutover check', async () => {
      await enableActivationArm(crowi, 'revision-staging');
      await enableActivationArm(crowi, 'page-marker-producers');
      allClosuresHold();
      jest.spyOn(readinessModule, 'assertModelAuthorityWriteReady').mockReturnValue({ ok: false, reason: 'plugin-inventory-unavailable' });
      const cutover = jest.spyOn(CUTOVER_READINESS, 'check');
      expect(await rejection(() => assertArmMigrationReady(crowi, 'model-authority'))).toMatchObject({
        reason: 'model-authority-write-not-ready',
        writeReadinessReason: 'plugin-inventory-unavailable',
      });
      expect(cutover).not.toHaveBeenCalled();
    });

    it('refuses model-authority on write readiness with only the reason enum, then on the unconnected cutover check', async () => {
      await enableActivationArm(crowi, 'revision-staging');
      await enableActivationArm(crowi, 'page-marker-producers');
      allClosuresHold();
      const original = crowi.pluginManager;
      (crowi as unknown as { pluginManager: unknown }).pluginManager = {
        getLoadedPlugins: () => [{ name: '@evil/plugin', modelAccess: ['Page'], config: { token: 'secret-token' } }],
      };
      try {
        const error = await rejection(() => assertArmMigrationReady(crowi, 'model-authority'));
        expect(error).toMatchObject({ reason: 'model-authority-write-not-ready', writeReadinessReason: 'plugin-model-access-not-allowlisted', closures: [] });
        expect(`${error.message} ${JSON.stringify(error)}`).not.toMatch(/@evil|secret|plugin\(s\)/);
      } finally {
        (crowi as unknown as { pluginManager: unknown }).pluginManager = original;
      }

      jest.spyOn(readinessModule, 'assertModelAuthorityWriteReady').mockReturnValue({ ok: true });
      // The real cutover check refuses while the cutover is not frozen with its complete evidence.
      expect(await rejection(() => assertArmMigrationReady(crowi, 'model-authority'))).toMatchObject({
        reason: 'required-closure-not-ready',
        closures: [],
        writeReadinessReason: null,
      });
      expect((await readActivationState(crowi)).arms['model-authority']).toBe(false);
    });

    it('changes no row when a stage refuses, records a sanitized failure, and enables all three arms in order once prerequisites hold', async () => {
      await enableActivationArm(crowi, 'revision-staging');
      await rows().updateOne({ _id: 'global' } as never, { $set: { cutover: { sentinel: 'leaf-10' } } });
      const before = await rows().findOne({});
      const api = new MigrationCliApi(crowi, new MigrationRegistry([...ACTIVATION]));

      jest.spyOn(ACTIVATION_CLOSURE_CHECKS, 'creation-protocol').mockResolvedValue(false);
      await expect(api.apply({ id: IDS[1] })).rejects.toBeInstanceOf(ActivationMigrationError);
      jest.restoreAllMocks();
      expect(await rows().findOne({})).toEqual(before);
      const failed = await MigrationApplication().latestFor(IDS[1]);
      expect(failed?.result).toBe('failed');
      expect(failed?.error).toMatch(
        /^authorization-enable-page-marker-producers: arm page-marker-producers not enabled \(required-closure-not-ready\) closures=[a-z,-]+$/,
      );

      modelAuthorityPrerequisitesHold();
      for (const id of IDS) await api.apply({ id });
      expect(await rows().findOne({})).toEqual({
        _id: 'global',
        arms: { 'revision-staging': true, 'page-marker-producers': true, 'model-authority': true },
        cutover: { sentinel: 'leaf-10' },
      });
    });
  });

  // Case: C-2 / C-5 の応答喪失・履歴記録前中断からの再実行、failed 履歴、dry-run の行・index・履歴非変更
  describe('C-2 / C-5 re-runs, history and dry-run', () => {
    it('converges after a lost response or an interruption before the history was written, without changing a past arm', async () => {
      allClosuresHold();
      const api = new MigrationCliApi(crowi, new MigrationRegistry([...ACTIVATION]));

      // The arm was enabled but the run died before recording: the re-run sees it on and records detected-clean.
      await enableActivationArm(crowi, 'revision-staging');
      expect(await api.apply({ id: IDS[0] })).toEqual([{ id: IDS[0], result: 'detected-clean', durationMs: expect.any(Number) }]);
      expect((await readActivationState(crowi)).arms['revision-staging']).toBe(true);

      // A failed attempt followed by a successful one keeps the earlier arm.
      jest.spyOn(ACTIVATION_CLOSURE_CHECKS, 'creation-protocol').mockResolvedValue(false);
      await expect(api.apply({ id: IDS[1] })).rejects.toBeInstanceOf(ActivationMigrationError);
      jest.spyOn(ACTIVATION_CLOSURE_CHECKS, 'creation-protocol').mockResolvedValue(true);
      expect((await api.apply({ id: IDS[1] }))[0].result).toBe('applied');
      expect((await readActivationState(crowi)).arms).toEqual({ ...ALL_OFF, 'revision-staging': true, 'page-marker-producers': true });

      // Recorded as applied and on: a further re-run is the consistent no-op and appends no history.
      const count = await MigrationApplication().countDocuments({ migrationId: IDS[1] });
      expect((await api.apply({ id: IDS[1] }))[0]).toMatchObject({ result: 'applied', durationMs: 0 });
      expect(await MigrationApplication().countDocuments({ migrationId: IDS[1] })).toBe(count);
    });

    it('a stage whose conditional write loses to a state it cannot accept fails as activation-conflict', async () => {
      allClosuresHold();
      const stage = enableRevisionStaging.stages[0];
      const runner = new MigrationRunner(crowi);
      // The conditional write matches nothing and the re-read still finds the arm off.
      await rows().insertOne({ _id: 'global', arms: ALL_OFF } as never);
      const exec = mongoose.Query.prototype.exec;
      jest.spyOn(mongoose.Query.prototype, 'exec').mockImplementation(async function (this: mongoose.Query<unknown, unknown>, ...args: unknown[]) {
        if (this.op === 'updateOne' && this.getFilter()['arms.revision-staging'] === false) return { matchedCount: 0, modifiedCount: 0 };
        return (exec as (...a: unknown[]) => unknown).apply(this, args);
      } as never);
      const error = await rejection(() => stage.fn(runner.context));
      expect(error).toMatchObject({ reason: 'activation-conflict', arm: 'revision-staging' });
      jest.restoreAllMocks();
      expect((await readActivationState(crowi)).arms).toEqual(ALL_OFF);
    });

    it('dry-run writes no row, collection, index or history', async () => {
      allClosuresHold();
      const api = new MigrationCliApi(crowi, new MigrationRegistry([...ACTIVATION]));
      const outcomes = await api.apply({ id: IDS[0], dryRun: true });
      expect(outcomes.map((o) => o.id)).toEqual([IDS[0]]);
      expect(await activationCollectionExists()).toBe(false);
      expect(await MigrationApplication().countDocuments({ migrationId: { $in: IDS } })).toBe(0);

      // The stage itself also refuses to write under dry-run.
      const runner = new MigrationRunner(crowi, { dryRun: true });
      expect(await enableRevisionStaging.stages[0].fn(runner.context)).toEqual({ name: 'enable-revision-staging', transformed: 0 });
      expect(await activationCollectionExists()).toBe(false);
    });
  });

  // Case: AC-17 — the real cutover readiness and this build's real closures, in order.
  describe('real CUTOVER_READINESSのfalse/true、本buildの実closureでarm100→101→102が順に成功、先行arm/registry/reader/plugin/boundary不足と各closureのspy=falseで当該armと後続arm/cutoverを拒否、closedをreadiness入力にしない', () => {
    afterEach(async () => {
      jest.restoreAllMocks();
      setPageWriteBoundaryMode(crowi, 'compatibility');
      await resetCutover(crowi);
      await loadActivationSnapshot(crowi);
    });

    it('enables 100, 101 and 102 in order on the real closures once the cutover is frozen with complete evidence, with no spy', async () => {
      expect(await CUTOVER_READINESS.check(crowi)).toBe(false);
      expect(await applyById(crowi, ARM_IDS.revisionStaging)).toBe('applied');
      expect(await applyById(crowi, ARM_IDS.pageMarkerProducers)).toBe('applied');
      // Before the evidence the gate refuses on the cutover readiness alone.
      await expect(applyById(crowi, ARM_IDS.modelAuthority)).rejects.toMatchObject({ reason: 'required-closure-not-ready', closures: [] });

      await driveToFrozenEvidence(crowi);
      expect((await readCutoverState(crowi)).mode).toBe('frozen');
      expect(await CUTOVER_READINESS.check(crowi)).toBe(true);
      expect(await applyById(crowi, ARM_IDS.modelAuthority)).toBe('applied');
      expect((await readActivationState(crowi)).arms).toEqual({ 'revision-staging': true, 'page-marker-producers': true, 'model-authority': true });
      expect(await applyById(crowi, CUTOVER_IDS.cutover)).toBe('applied');
      expect((await readCutoverState(crowi)).mode).toBe('model');
    });

    it('refuses an arm and every later arm and the cutover while an earlier arm, a closure or the boundary view is missing', async () => {
      // No earlier arm: 101 and 102 refuse.
      await expect(applyById(crowi, ARM_IDS.pageMarkerProducers)).rejects.toBeInstanceOf(ActivationMigrationError);
      await expect(applyById(crowi, ARM_IDS.modelAuthority)).rejects.toBeInstanceOf(ActivationMigrationError);

      // Each closure one at a time: its arm refuses, and nothing after it can be enabled.
      for (const closure of Object.keys(ACTIVATION_CLOSURE_CHECKS) as ActivationClosure[]) {
        const spy = jest.spyOn(ACTIVATION_CLOSURE_CHECKS, closure).mockResolvedValue(false);
        const arm = (['revision-staging', 'page-marker-producers', 'model-authority'] as const).find((candidate) =>
          readinessModule.ACTIVATION_REQUIRED_CLOSURES[candidate].includes(closure),
        );
        if (arm === 'revision-staging') await expect(applyById(crowi, ARM_IDS.revisionStaging)).rejects.toMatchObject({ closures: [closure] });
        spy.mockRestore();
      }
      await applyById(crowi, ARM_IDS.revisionStaging);
      jest.spyOn(ACTIVATION_CLOSURE_CHECKS, 'user-pinned-writers-interlocked').mockResolvedValue(false);
      await expect(applyById(crowi, ARM_IDS.pageMarkerProducers)).rejects.toMatchObject({ closures: ['user-pinned-writers-interlocked'] });
      await expect(applyById(crowi, ARM_IDS.modelAuthority)).rejects.toBeInstanceOf(ActivationMigrationError);
      jest.restoreAllMocks();
      await applyById(crowi, ARM_IDS.pageMarkerProducers);
      await driveToFrozenEvidence(crowi);

      // A registry entry, a reader, the plugin inventory or the boundary view taken away refuses 102, and the cutover with it.
      for (const closure of ['all-page-write-sites-landed', 'plugin-inventory', 'boundary-view-installed'] as const) {
        jest.spyOn(ACTIVATION_CLOSURE_CHECKS, closure).mockResolvedValue(false);
        await expect(applyById(crowi, ARM_IDS.modelAuthority)).rejects.toMatchObject({ closures: [closure] });
        await expect(applyById(crowi, CUTOVER_IDS.cutover)).rejects.toMatchObject({ code: 'cutover-order-invalid' });
        jest.restoreAllMocks();
      }
      jest.spyOn(readinessModule, 'assertModelAuthorityWriteReady').mockReturnValue({ ok: false, reason: 'revision-readers-not-landed', keys: ['x'] });
      await expect(applyById(crowi, ARM_IDS.modelAuthority)).rejects.toMatchObject({ reason: 'model-authority-write-not-ready' });
      jest.restoreAllMocks();
      expect((await readActivationState(crowi)).arms['model-authority']).toBe(false);
    });

    it('never reads the closed mode as a readiness input: a closed or an open view decides the same', async () => {
      await applyById(crowi, ARM_IDS.revisionStaging);
      await applyById(crowi, ARM_IDS.pageMarkerProducers);
      await driveToFrozenEvidence(crowi);
      const open = await CUTOVER_READINESS.check(crowi);
      setPageWriteBoundaryMode(crowi, 'closed');
      const closed = await CUTOVER_READINESS.check(crowi);
      setPageWriteBoundaryMode(crowi, 'compatibility');
      expect({ open, closed }).toEqual({ open: true, closed: true });
      expect(readinessModule.ACTIVATION_REQUIRED_CLOSURES['model-authority'].some((closure) => /closed/.test(closure))).toBe(false);
      // A separately installed view, closed or not, answers the boundary closure the same way.
      const models: Record<string, unknown> = { Page: mongoose.model('Page') };
      const own = { model: (name: string, value?: unknown) => (value ? (models[name] = value) : models[name]) } as never;
      installPageWriteBoundary(own, { liveCommandStatics: deriveLiveCommandStatics() });
      expect(await ACTIVATION_CLOSURE_CHECKS['boundary-view-installed'](own)).toBe(true);
    });
  });
});
