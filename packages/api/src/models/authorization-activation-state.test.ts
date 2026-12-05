import mongoose from 'mongoose';
import { clearCollections, collectionOf } from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import {
  ActivationStateError,
  advanceCutover,
  beginCutoverEvidence,
  type CutoverEvidence,
  enableActivationArm,
  ensureActivationRow,
  ensureAuthorizationActivationStateIndexes,
  readActivationState,
  readCutoverState,
  recordCutoverReconciliation,
  rollbackCutover,
} from './authorization-activation-state';
import { AuthorizationIndexError, AuthorizationModelOperationalError } from './authorization-model-support';

const rows = () => collectionOf('authorizationactivationstates');
const ALL_OFF = { 'revision-staging': false, 'page-marker-producers': false, 'model-authority': false };

describe('authorization activation state', () => {
  beforeEach(async () => {
    await mongoose.connection.db?.dropCollection('authorizationactivationstates').catch(() => undefined);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await clearCollections('authorizationactivationstates');
  });

  // Case: D-1 / C-1 の未作成・正常 prefix・欠損 / 不正値 / 順序破損、primary read、読取障害、副 index を持たない（`_id` だけ）ことの確認、collection 作成時の code 48 の扱いと ensure 前の行非作成
  describe('D-1 / C-1 reading the single row', () => {
    it('reads a missing row as every arm off without creating the collection', async () => {
      expect(await readActivationState(crowi)).toEqual({ arms: ALL_OFF });
      const names = (await mongoose.connection.db?.listCollections().toArray())?.map((c) => c.name) ?? [];
      expect(names).not.toContain('authorizationactivationstates');
    });

    it('returns a frozen arms-only DTO for every valid prefix and never exposes cutover or the row id', async () => {
      const prefixes = [
        ALL_OFF,
        { ...ALL_OFF, 'revision-staging': true },
        { 'revision-staging': true, 'page-marker-producers': true, 'model-authority': false },
        { 'revision-staging': true, 'page-marker-producers': true, 'model-authority': true },
      ];
      for (const arms of prefixes) {
        await rows().deleteMany({});
        await rows().insertOne({ _id: 'global', arms, cutover: { sentinel: 'leaf-10' } } as never);
        const state = await readActivationState(crowi);
        expect(state).toEqual({ arms });
        expect(Object.keys(state)).toEqual(['arms']);
        expect(Object.isFrozen(state)).toBe(true);
        expect(Object.isFrozen(state.arms)).toBe(true);
      }
    });

    it('rejects a missing, non-boolean, extra, out-of-order arm or a row under another id as corruption without repairing it', async () => {
      const corrupt: Record<string, unknown>[] = [
        { _id: 'global' },
        { _id: 'global', arms: 'on' },
        { _id: 'global', arms: { 'revision-staging': true, 'page-marker-producers': false } },
        { _id: 'global', arms: { ...ALL_OFF, 'revision-staging': 'true' } },
        { _id: 'global', arms: { ...ALL_OFF, 'revision-staging': 1 } },
        { _id: 'global', arms: { ...ALL_OFF, 'fleet-homogeneity': true } },
        { _id: 'global', arms: { ...ALL_OFF, 'page-marker-producers': true } },
        { _id: 'global', arms: { 'revision-staging': true, 'page-marker-producers': false, 'model-authority': true } },
        { _id: 'other', arms: ALL_OFF },
      ];
      for (const row of corrupt) {
        await rows().deleteMany({});
        await rows().insertOne(row as never);
        const error = await readActivationState(crowi).catch((e: unknown) => e);
        expect([row, error instanceof ActivationStateError && (error as ActivationStateError).code]).toEqual([row, 'activation-state-corrupt']);
        // Corruption is reported, never rewritten.
        expect(await rows().findOne({})).toEqual(row);
      }

      // Two rows — the right one and a stray — are corruption as well.
      await rows().deleteMany({});
      await rows().insertMany([{ _id: 'global', arms: ALL_OFF } as never, { _id: 'stray', arms: ALL_OFF } as never]);
      await expect(readActivationState(crowi)).rejects.toMatchObject({ code: 'activation-state-corrupt' });
    });

    it('reads from the primary and maps a driver failure to a redacted error instead of all-off', async () => {
      const modes: (string | undefined)[] = [];
      const exec = mongoose.Query.prototype.exec;
      jest.spyOn(mongoose.Query.prototype, 'exec').mockImplementation(function (this: mongoose.Query<unknown, unknown>, ...args: unknown[]) {
        if ((this as unknown as { model: { modelName: string } }).model.modelName === 'AuthorizationActivationState') {
          modes.push((this.getOptions().readPreference as { mode?: string } | undefined)?.mode);
        }
        return (exec as (...a: unknown[]) => unknown).apply(this, args);
      } as never);
      await readActivationState(crowi);
      jest.restoreAllMocks();
      expect(modes).toEqual(['primary']);

      const secret = 'connection refused for mongodb://admin:hunter2@db/crowi { arms: 1 }';
      jest.spyOn(mongoose.Query.prototype, 'exec').mockRejectedValue(Object.assign(new Error(secret), { code: 6 }));
      const error = await readActivationState(crowi).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(AuthorizationModelOperationalError);
      expect(`${(error as Error).message} ${JSON.stringify(error)}`).not.toMatch(/hunter2|mongodb:|refused|arms/);
    });
  });

  // Case: D-1 / C-1 の未作成・正常 prefix・欠損 / 不正値 / 順序破損、primary read、読取障害、副 index を持たない（`_id` だけ）ことの確認、collection 作成時の code 48 の扱いと ensure 前の行非作成
  describe('collection and index bootstrap', () => {
    it('declares no index beyond _id and treats an existing collection (code 48) as success', async () => {
      await ensureAuthorizationActivationStateIndexes(crowi);
      const indexes = await rows().listIndexes().toArray();
      expect(indexes.map((i) => i.key)).toEqual([{ _id: 1 }]);

      jest.spyOn(mongoose.Model, 'createCollection').mockRejectedValueOnce(Object.assign(new Error('exists'), { code: 48 }));
      await expect(ensureActivationRow(crowi)).resolves.toBeUndefined();
      expect(await rows().findOne({ _id: 'global' } as never)).toEqual({ _id: 'global', arms: ALL_OFF });
    });

    it('writes no row when the collection or index build fails', async () => {
      for (const install of [
        () => jest.spyOn(mongoose.Model, 'createCollection').mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 13 })),
        () => jest.spyOn(mongoose.Model, 'createIndexes').mockRejectedValueOnce(Object.assign(new Error('conflict'), { code: 85 })),
      ]) {
        const spy = install();
        const ensureError = await ensureActivationRow(crowi).catch((e: unknown) => e);
        spy.mockRestore();
        expect(ensureError).toBeInstanceOf(AuthorizationIndexError);
        const enableSpy = install();
        const enableError = await enableActivationArm(crowi, 'revision-staging').catch((e: unknown) => e);
        enableSpy.mockRestore();
        expect(enableError).toBeInstanceOf(AuthorizationIndexError);
        expect(await rows().countDocuments({})).toBe(0);
      }
    });
  });

  // Case: D-1 / C-1 の `ensureActivationRow` が全 false で作成し既存行（cutover だけを持つ行を含む）を変えない、`_id: 'global'` 以外の行を破損として拒否、C-2 の単独 / 重複適用、別 arm と任意 cutover sentinel の保存、競合後の再読、無効化経路なし
  describe('C-2 ensureActivationRow and enableActivationArm', () => {
    it('creates the row with every arm off and leaves an existing row, including a cutover-only row, untouched', async () => {
      await ensureActivationRow(crowi);
      expect(await rows().findOne({})).toEqual({ _id: 'global', arms: ALL_OFF });
      await ensureActivationRow(crowi);
      expect(await rows().countDocuments({})).toBe(1);

      await rows().deleteMany({});
      await rows().insertOne({ _id: 'global', cutover: { state: 'leaf-10-owned' } } as never);
      await ensureActivationRow(crowi);
      expect(await rows().findOne({})).toEqual({ _id: 'global', cutover: { state: 'leaf-10-owned' } });

      await rows().deleteMany({});
      const enabled = { _id: 'global', arms: { ...ALL_OFF, 'revision-staging': true }, cutover: { v: 3 } };
      await rows().insertOne(enabled as never);
      await ensureActivationRow(crowi);
      expect(await rows().findOne({})).toEqual(enabled);
    });

    it('converges concurrent ensures on one row', async () => {
      await Promise.all(Array.from({ length: 4 }, () => ensureActivationRow(crowi)));
      expect(await rows().find({}).toArray()).toEqual([{ _id: 'global', arms: ALL_OFF }]);
    });

    it('enables arms in order, sets only its own field, and keeps another arm and any cutover sentinel', async () => {
      await rows().insertOne({ _id: 'global', arms: ALL_OFF, cutover: { sentinel: { nested: [1, 2] }, version: 7 } } as never);
      await enableActivationArm(crowi, 'revision-staging');
      expect(await rows().findOne({})).toEqual({
        _id: 'global',
        arms: { ...ALL_OFF, 'revision-staging': true },
        cutover: { sentinel: { nested: [1, 2] }, version: 7 },
      });
      await enableActivationArm(crowi, 'page-marker-producers');
      await enableActivationArm(crowi, 'model-authority');
      expect(await rows().findOne({})).toEqual({
        _id: 'global',
        arms: { 'revision-staging': true, 'page-marker-producers': true, 'model-authority': true },
        cutover: { sentinel: { nested: [1, 2] }, version: 7 },
      });
    });

    it('treats a repeated or duplicated enable as idempotent and never turns an arm off', async () => {
      await enableActivationArm(crowi, 'revision-staging');
      await enableActivationArm(crowi, 'revision-staging');
      await Promise.all([enableActivationArm(crowi, 'page-marker-producers'), enableActivationArm(crowi, 'page-marker-producers')]);
      expect((await readActivationState(crowi)).arms).toEqual({ ...ALL_OFF, 'revision-staging': true, 'page-marker-producers': true });
    });

    it('re-reads once after a lost write and reports a conflict when the arm is not on', async () => {
      // An out-of-order request matches nothing and the re-read finds the arm still off.
      await expect(enableActivationArm(crowi, 'model-authority')).rejects.toMatchObject({ code: 'activation-conflict' });
      expect((await readActivationState(crowi)).arms).toEqual(ALL_OFF);

      // A write that lost to another writer which already enabled the arm converges on that result.
      const exec = mongoose.Query.prototype.exec;
      let first = true;
      jest.spyOn(mongoose.Query.prototype, 'exec').mockImplementation(async function (this: mongoose.Query<unknown, unknown>, ...args: unknown[]) {
        const filter = this.getFilter();
        if (first && this.op === 'updateOne' && filter['arms.revision-staging'] === false) {
          first = false;
          // Another applier gets there first, so this conditional write matches nothing.
          await rows().updateOne({ _id: 'global' } as never, { $set: { 'arms.revision-staging': true } });
        }
        return (exec as (...a: unknown[]) => unknown).apply(this, args);
      } as never);
      await expect(enableActivationArm(crowi, 'revision-staging')).resolves.toBeUndefined();
      expect(first).toBe(false);
      expect((await readActivationState(crowi)).arms['revision-staging']).toBe(true);
    });

    it('rejects a corrupt row before writing, so an enable never repairs it or adds a row beside a stray one', async () => {
      const corrupt = { _id: 'global', arms: { 'revision-staging': false, 'page-marker-producers': true, 'model-authority': false }, cutover: { v: 1 } };
      await rows().insertOne(corrupt as never);
      await expect(enableActivationArm(crowi, 'revision-staging')).rejects.toMatchObject({ code: 'activation-state-corrupt' });
      expect(await rows().find({}).toArray()).toEqual([corrupt]);

      await rows().deleteMany({});
      await rows().insertOne({ _id: 'other', arms: ALL_OFF } as never);
      await expect(enableActivationArm(crowi, 'revision-staging')).rejects.toMatchObject({ code: 'activation-state-corrupt' });
      expect(await rows().find({}).toArray()).toEqual([{ _id: 'other', arms: ALL_OFF }]);
    });

    it('offers no path that turns an arm off', async () => {
      const module = await import('./authorization-activation-state');
      expect(Object.keys(module).sort()).toEqual([
        'ActivationStateError',
        'CUTOVER_MODE_ORDER',
        'CutoverError',
        'advanceCutover',
        'beginCutoverEvidence',
        'enableActivationArm',
        'ensureActivationRow',
        'ensureAuthorizationActivationStateIndexes',
        'ensureBornModelActivationRow',
        'hasActivationRow',
        'isBornModelCutover',
        'readActivationAndCutover',
        'readActivationState',
        'readCutoverState',
        'recordCutoverReconciliation',
        'rollbackCutover',
        'validateCutoverEvidence',
      ]);
      await enableActivationArm(crowi, 'revision-staging');
      await expect(enableActivationArm(crowi, 'bogus' as never)).rejects.toMatchObject({ code: 'validation-failed' });
      expect((await readActivationState(crowi)).arms['revision-staging']).toBe(true);
    });
  });

  // Case: AC-1 — the cutover sub-document on the same singleton.
  describe('未作成/field不在/null/不正行、初期化、隣接遷移、CAS miss/ack喪失、別arm保存、compare/frozen arm=falseのrollbackとevidence破棄、arm=true/model/版不一致rollback拒否', () => {
    const RUN = 'a'.repeat(32);
    const DIGEST = 'b'.repeat(64);
    const complete = (frozenVersion: number, runId = RUN): CutoverEvidence => ({
      runId,
      complete: true,
      frozenVersion,
      source: { startedAt: new Date('2026-10-01T00:00:00Z'), maxUpdatedAt: null, pageCount: 3, aclDigest: DIGEST },
      target: { policyDigest: DIGEST, claimDigest: DIGEST },
      index: { kind: 'mongo-live', driverName: 'mongo', pluginName: '@crowi/plugin-search-mongo', generation: 'c'.repeat(32) },
      afterIndexZero: true,
    });
    const ARMS_ON = { 'revision-staging': true, 'page-marker-producers': true, 'model-authority': true };

    it('reads no row, a row without the field, and the field itself; refuses null, an unknown mode, a bad version and bad evidence', async () => {
      expect(await readCutoverState(crowi)).toEqual({ mode: 'legacy', version: 0, changedAt: null, evidence: null });
      await rows().insertOne({ _id: 'global', arms: ALL_OFF } as never);
      expect(await readCutoverState(crowi)).toEqual({ mode: 'legacy', version: 0, changedAt: null, evidence: null });
      for (const cutover of [
        null,
        { mode: 'shadow', version: 1, changedAt: null, evidence: null },
        { mode: 'compare', version: -1, changedAt: null, evidence: null },
        { mode: 'compare', version: 1.5, changedAt: null, evidence: null },
        { mode: 'frozen', version: 2, changedAt: null, evidence: { runId: 'short' } },
        { mode: 'frozen', version: 2, changedAt: null, evidence: { ...complete(2), afterIndexZero: false } },
        { mode: 'compare', version: 1, changedAt: null, evidence: null, extra: true },
      ]) {
        await rows().deleteMany({});
        await rows().insertOne({ _id: 'global', arms: ALL_OFF, cutover } as never);
        await expect(readCutoverState(crowi)).rejects.toMatchObject({ code: 'cutover-state-corrupt' });
      }
    });

    it('initializes the field once, moves only to the adjacent mode, and keeps the arms and the evidence', async () => {
      await enableActivationArm(crowi, 'revision-staging');
      const compare = await advanceCutover(crowi, { expectedMode: 'legacy', expectedVersion: 0, to: 'compare' });
      expect(compare).toMatchObject({ mode: 'compare', version: 1, evidence: null });
      expect(compare.changedAt).toBeInstanceOf(Date);
      expect((await readActivationState(crowi)).arms['revision-staging']).toBe(true);
      await expect(advanceCutover(crowi, { expectedMode: 'compare', expectedVersion: 1, to: 'model' })).rejects.toMatchObject({
        code: 'cutover-order-invalid',
      });
      await expect(advanceCutover(crowi, { expectedMode: 'compare', expectedVersion: 1, to: 'legacy' })).rejects.toMatchObject({
        code: 'cutover-order-invalid',
      });
      const frozen = await advanceCutover(crowi, { expectedMode: 'compare', expectedVersion: 1, to: 'frozen' });
      expect(frozen).toMatchObject({ mode: 'frozen', version: 2 });
      await beginCutoverEvidence(crowi, { expectedVersion: 2, runId: RUN, startedAt: new Date() });
      await recordCutoverReconciliation(crowi, { expectedVersion: 2, runId: RUN, evidence: complete(2) });
      // Into model only with the arm on and the complete evidence of the named run.
      await expect(advanceCutover(crowi, { expectedMode: 'frozen', expectedVersion: 2, to: 'model', evidenceRunId: RUN })).rejects.toMatchObject({
        code: 'cutover-conflict',
      });
      await rows().updateOne({ _id: 'global' } as never, { $set: { arms: ARMS_ON } });
      await expect(advanceCutover(crowi, { expectedMode: 'frozen', expectedVersion: 2, to: 'model', evidenceRunId: 'd'.repeat(32) })).rejects.toMatchObject({
        code: 'cutover-conflict',
      });
      const model = await advanceCutover(crowi, { expectedMode: 'frozen', expectedVersion: 2, to: 'model', evidenceRunId: RUN });
      expect(model).toMatchObject({ mode: 'model', version: 3, evidence: complete(2) });
      expect((await readActivationState(crowi)).arms).toEqual(ARMS_ON);
    });

    it('treats a lost answer as success only when the row already holds that very transition, and anything else as a conflict', async () => {
      await advanceCutover(crowi, { expectedMode: 'legacy', expectedVersion: 0, to: 'compare' });
      // The same transition again (its answer was lost): the row is already at version 1 in compare.
      expect(await advanceCutover(crowi, { expectedMode: 'legacy', expectedVersion: 0, to: 'compare' })).toMatchObject({ mode: 'compare', version: 1 });
      // A stale version that is not this transition's result.
      await advanceCutover(crowi, { expectedMode: 'compare', expectedVersion: 1, to: 'frozen' });
      await expect(advanceCutover(crowi, { expectedMode: 'legacy', expectedVersion: 0, to: 'compare' })).rejects.toMatchObject({ code: 'cutover-conflict' });
      // An older run's evidence write cannot land over a newer run.
      await beginCutoverEvidence(crowi, { expectedVersion: 2, runId: RUN, startedAt: new Date() });
      await beginCutoverEvidence(crowi, { expectedVersion: 2, runId: 'e'.repeat(32), startedAt: new Date() });
      await expect(recordCutoverReconciliation(crowi, { expectedVersion: 2, runId: RUN, evidence: complete(2) })).rejects.toMatchObject({
        code: 'cutover-conflict',
      });
    });

    it('rolls compare or frozen back to legacy with the arm off, discarding the evidence and keeping the arms; refuses the arm on, model and a stale version', async () => {
      await enableActivationArm(crowi, 'revision-staging');
      await advanceCutover(crowi, { expectedMode: 'legacy', expectedVersion: 0, to: 'compare' });
      await advanceCutover(crowi, { expectedMode: 'compare', expectedVersion: 1, to: 'frozen' });
      await beginCutoverEvidence(crowi, { expectedVersion: 2, runId: RUN, startedAt: new Date() });
      await expect(rollbackCutover(crowi, { expectedMode: 'frozen', expectedVersion: 1 })).rejects.toMatchObject({ code: 'cutover-conflict' });
      const back = await rollbackCutover(crowi, { expectedMode: 'frozen', expectedVersion: 2 });
      expect(back).toMatchObject({ mode: 'legacy', version: 3, evidence: null });
      expect((await readActivationState(crowi)).arms['revision-staging']).toBe(true);
      // A lost answer of the same rollback reads back as done.
      expect(await rollbackCutover(crowi, { expectedMode: 'frozen', expectedVersion: 2 })).toMatchObject({ mode: 'legacy', version: 3 });

      await advanceCutover(crowi, { expectedMode: 'legacy', expectedVersion: 3, to: 'compare' });
      expect(await rollbackCutover(crowi, { expectedMode: 'compare', expectedVersion: 4 })).toMatchObject({ mode: 'legacy', version: 5 });

      await advanceCutover(crowi, { expectedMode: 'legacy', expectedVersion: 5, to: 'compare' });
      await advanceCutover(crowi, { expectedMode: 'compare', expectedVersion: 6, to: 'frozen' });
      await rows().updateOne({ _id: 'global' } as never, { $set: { arms: ARMS_ON } });
      await expect(rollbackCutover(crowi, { expectedMode: 'frozen', expectedVersion: 7 })).rejects.toMatchObject({ code: 'cutover-order-invalid' });
      await expect(rollbackCutover(crowi, { expectedMode: 'model', expectedVersion: 7 })).rejects.toMatchObject({ code: 'cutover-order-invalid' });
      expect((await readCutoverState(crowi)).mode).toBe('frozen');
    });
  });
});
