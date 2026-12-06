import mongoose from 'mongoose';
import { clearCollections, collectionOf, newId } from 'src/test/authorization-fixtures';
import { crowi } from '../test/setup';
import {
  beginAuthorizationOperationRow,
  claimOperationForRepair,
  listPendingPathPrefixOperations,
  mintRecoveryMaintenanceCapability,
  readAuthorizationOperationPrimary,
  reclaimExpiredLease,
  recordProgress,
  renewLease,
  scanRecoveryRequiredOperations,
  terminalize,
} from './authorization-operation';

const operations = () => collectionOf('authorizationoperations');

const envelope = (over: Record<string, unknown> = {}) => ({
  kind: 'membership-change',
  actorKey: 'user:000000000000000000000001',
  command: 'add-member',
  idempotencyKey: `key-${newId().toHexString()}`,
  requestFingerprint: 'f'.repeat(64),
  intent: { roleId: newId() },
  ...over,
});

describe('AuthorizationOperation', () => {
  afterEach(async () => {
    await clearCollections('authorizationoperations');
  });

  it('stores the envelope unique key and state lease until id sweep index and preserves an unknown pending kind', async () => {
    const Operation = mongoose.model('AuthorizationOperation');

    // Both indexes exist with the exact key specs: the idempotency key, and the deterministic sweep continuation.
    const indexes = await operations().listIndexes().toArray();
    const unique = indexes.find((i) => JSON.stringify(i.key) === JSON.stringify({ actorKey: 1, command: 1, idempotencyKey: 1 }));
    expect(unique?.unique).toBe(true);
    expect(indexes.find((i) => JSON.stringify(i.key) === JSON.stringify({ state: 1, 'lease.until': 1, _id: 1 }))?.unique).toBeFalsy();

    // Envelope defaults: pending, no progress, no result, no lease, not finished.
    const created = await Operation.create(envelope());
    const stored = await operations().findOne({ _id: created._id });
    expect(stored).toMatchObject({ state: 'pending', progress: null, result: null, lease: null, finishedAt: null, kind: 'membership-change' });

    // The (actor, command, idempotency key) triple is unique.
    const fixed = envelope({ idempotencyKey: 'same-key-for-both-rows' });
    await Operation.create(fixed);
    await expect(Operation.create(fixed)).rejects.toMatchObject({ code: 11000 });
    await expect(Operation.create({ ...fixed, command: 'other-command' })).resolves.toBeDefined();

    // A kind this code does not know is kept verbatim and stays pending.
    const unknown = await Operation.create(envelope({ kind: 'a-future-kind', progress: { step: 3 } }));
    const reread = await operations().findOne({ _id: unknown._id });
    expect(reread).toMatchObject({ kind: 'a-future-kind', state: 'pending', progress: { step: 3 } });

    // A lease is a whole subdocument or nothing.
    await expect(Operation.create(envelope({ lease: { owner: 'x' } }))).rejects.toThrow();
    const leased = await Operation.create(envelope({ lease: { owner: 'worker', until: new Date(Date.now() + 1000), token: 'tok' } }));
    expect((await operations().findOne({ _id: leased._id }))?.lease).toMatchObject({ owner: 'worker', token: 'tok' });
  });

  it('D-7 の marker なし・live lease の回復待ちも scan される', async () => {
    const live = { owner: 'worker', until: new Date(Date.now() + 60_000), token: 'tok' };
    const expired = { owner: 'worker', until: new Date(Date.now() - 60_000), token: 'tok' };
    const rows = [
      // Flagged, still leased, no Page marker anywhere: listed.
      { ...envelope(), state: 'pending', progress: { recovery: 'required', recoveryCode: 'actor-generation-advanced' }, lease: live },
      // Flagged and expired: listed.
      { ...envelope(), state: 'pending', progress: { recovery: 'required', recoveryCode: 'corrupt-evidence' }, lease: expired },
      // Not flagged, or finished: not listed.
      { ...envelope(), state: 'pending', progress: { firstDurableStep: true }, lease: expired },
      { ...envelope(), state: 'failed', progress: { recovery: 'required' }, lease: null },
    ];
    const ids = [];
    for (const row of rows) ids.push((await operations().insertOne({ ...row, _id: newId() })).insertedId);
    const listed = await scanRecoveryRequiredOperations(crowi);
    expect(listed.items.map((op) => op._id.toHexString()).sort()).toEqual([ids[0], ids[1]].map((id) => id.toHexString()).sort());
    expect(listed.next).toBeNull();

    // An exclusive `_id` cursor pages through the flagged set, and an out-of-range page size is refused before any query.
    const page = await scanRecoveryRequiredOperations(crowi, { limit: 1 });
    expect(page.items).toHaveLength(1);
    const rest = await scanRecoveryRequiredOperations(crowi, { after: page.next as mongoose.Types.ObjectId, limit: 1 });
    expect(rest.items).toHaveLength(1);
    expect(rest.next).toBeNull();
    await expect(scanRecoveryRequiredOperations(crowi, { limit: 201 })).rejects.toThrow();
  });

  describe('recovery repair claims (D-3 / D-4)', () => {
    const begin = (over: Record<string, unknown> = {}) =>
      beginAuthorizationOperationRow(crowi, {
        kind: 'page-transition',
        actorKey: 'repair-actor',
        command: 'recovery.repoint-page.child',
        idempotencyKey: `child-${newId().toHexString()}`,
        requestFingerprint: 'c'.repeat(64),
        intent: { audit: null, invalidation: { kind: 'page', pageId: newId().toHexString() } },
        owner: 'child-owner',
        ...over,
      } as never);
    const expire = (id: mongoose.Types.ObjectId) => operations().updateOne({ _id: id }, { $set: { 'lease.until': new Date(Date.now() - 1000) } });

    describe('相関とflag解除の同CAS、同Yでflag無しexpired再取得、DB時計境界', () => {
      it('stores the correlation and clears the recovery flag in the one claim, takes an expired row back for the same repair, and decides expiry on the database clock', async () => {
        const id = newId();
        const repair = newId();
        await operations().insertOne({
          ...envelope(),
          _id: id,
          state: 'pending',
          progress: { firstDurableStep: true, recovery: 'required', recoveryCode: 'corrupt-evidence' },
          lease: { owner: 'w', until: new Date(Date.now() - 1000), token: 'old' },
        });
        const claimed = await claimOperationForRepair(crowi, { id, repairOperationId: repair, owner: 'y1', capability: mintRecoveryMaintenanceCapability() });
        expect(claimed.kind).toBe('claimed');
        const row = await operations().findOne({ _id: id });
        expect(row?.progress).toEqual({ firstDurableStep: true, repairOperationId: repair, repairMode: 'maintenance' });
        expect(row?.lease?.token).toBe((claimed as { token: string }).token);
        // Flag-less and expired: the same repair takes it again; the correlation stays.
        await expire(id);
        const again = await claimOperationForRepair(crowi, { id, repairOperationId: repair, owner: 'y1', capability: mintRecoveryMaintenanceCapability() });
        expect(again.kind).toBe('claimed');
        // A lease a second in the future by the database clock is live, whatever the application clock says.
        await operations().updateOne({ _id: id }, [{ $set: { 'lease.until': { $add: ['$$NOW', 1000] } } }]);
        expect(
          await claimOperationForRepair(crowi, { id, repairOperationId: repair, owner: 'y1', capability: mintRecoveryMaintenanceCapability() }),
        ).toMatchObject({ kind: 'busy' });
        // Without the maintenance capability nothing is claimed at all.
        await expire(id);
        await expect(claimOperationForRepair(crowi, { id, repairOperationId: repair, owner: 'y1', capability: {} as never })).rejects.toThrow();
      });
    });

    describe('通常reclaimの相関CAS拒否、live/旧token拒否、park済みpending Yから交代、相関更新ACK喪失、progress保持', () => {
      it('keeps a correlated row away from the ordinary reclaim and the old token, hands it to the next repair, and never loses the correlation or a latch', async () => {
        const id = newId();
        const first = newId();
        await operations().insertOne({
          ...envelope(),
          _id: id,
          state: 'pending',
          progress: { firstDurableStep: true },
          lease: { owner: 'w', until: new Date(Date.now() - 1000), token: 'old' },
        });
        const claimed = await claimOperationForRepair(crowi, { id, repairOperationId: first, owner: 'y1', capability: mintRecoveryMaintenanceCapability() });
        if (claimed.kind !== 'claimed') throw new Error('claim');
        // The old token can neither renew nor finish; the ordinary reclaim never takes a correlated row.
        expect(await renewLease(crowi, { id, token: 'old' })).toBe('lease-lost');
        expect(await terminalize(crowi, { id, token: 'old', result: { kind: 'applied' } })).toBe('lease-lost');
        await expire(id);
        expect(await reclaimExpiredLease(crowi, { id, owner: 'sweep' })).toEqual({ kind: 'busy' });
        // A progress write keeps the correlation and the adopted latch whatever the writer passed.
        expect(await renewLease(crowi, { id, token: claimed.token })).toBe('lease-lost');
        const again = await claimOperationForRepair(crowi, { id, repairOperationId: first, owner: 'y1', capability: mintRecoveryMaintenanceCapability() });
        if (again.kind !== 'claimed') throw new Error('reclaim');
        await operations().updateOne({ _id: id }, { $set: { 'progress.repairRegionAdoptedAway': true } });
        expect(await recordProgress(crowi, { id, token: again.token, progress: { firstDurableStep: true, step: 2 } })).toBe('recorded');
        expect((await operations().findOne({ _id: id }))?.progress).toMatchObject({ step: 2, repairOperationId: first, repairRegionAdoptedAway: true });
        // A success can never end it once a region was adopted away.
        expect(await terminalize(crowi, { id, token: again.token, result: { kind: 'applied' } })).toBe('adopted-away');

        // Another repair is refused while the first holds it, and takes it over from the parked one only by naming it.
        await expire(id);
        const second = newId();
        expect(await claimOperationForRepair(crowi, { id, repairOperationId: second, owner: 'y2', capability: mintRecoveryMaintenanceCapability() })).toEqual({
          kind: 'conflict',
        });
        const handed = await claimOperationForRepair(crowi, {
          id,
          repairOperationId: second,
          owner: 'y2',
          capability: mintRecoveryMaintenanceCapability(),
          replaceRepairOperationId: first,
        });
        expect(handed.kind).toBe('claimed');
        // The handover's answer was lost: the same claim again finds the row already this repair's and takes it.
        await expire(id);
        const replayed = await claimOperationForRepair(crowi, {
          id,
          repairOperationId: second,
          owner: 'y2',
          capability: mintRecoveryMaintenanceCapability(),
          replaceRepairOperationId: first,
        });
        expect(replayed.kind).toBe('claimed');
        expect((await readAuthorizationOperationPrimary(crowi, id))?.progress).toMatchObject({
          repairOperationId: second,
          repairRegionAdoptedAway: true,
          step: 2,
        });
      });
    });

    describe('child setOnInsert直後/lease stamp前とYのchild ID保存前の停止、相関同時保存、expired通常reclaim・同key再送隔離、異Y/相関欠落replay拒否', () => {
      it('stores the correlation with the insert, isolates the row from the ordinary paths, and refuses a resend that names another repair or none', async () => {
        const repair = newId();
        const key = `child-${newId().toHexString()}`;
        // The insert lands but the lease stamp does not: the row already carries the correlation.
        const collection = mongoose.model('AuthorizationOperation').collection;
        const realUpdate = collection.updateOne.bind(collection);
        let calls = 0;
        const spy = jest.spyOn(collection, 'updateOne').mockImplementation((async (...args: unknown[]) => {
          calls += 1;
          if (calls === 2) throw new Error('crash before the stamp');
          return (realUpdate as (...a: unknown[]) => unknown)(...args);
        }) as never);
        await expect(begin({ idempotencyKey: key, repairCorrelation: { repairOperationId: repair, repairMode: 'maintenance' } })).rejects.toThrow();
        spy.mockRestore();
        const row = await operations().findOne({ idempotencyKey: key });
        expect(row?.progress).toEqual({ firstDurableStep: false, repairOperationId: repair, repairMode: 'maintenance' });
        // The ordinary reclaim never takes it, and an ordinary resend of the key is only told busy.
        expect(await reclaimExpiredLease(crowi, { id: row?._id, owner: 'sweep' })).toEqual({ kind: 'busy' });
        expect(await begin({ idempotencyKey: key })).toEqual({ kind: 'busy', id: row?._id });
        // A resend under another repair, or a correlated resend of an uncorrelated row, is refused.
        expect(await begin({ idempotencyKey: key, repairCorrelation: { repairOperationId: newId(), repairMode: 'maintenance' } })).toEqual({
          kind: 'correlation-conflict',
        });
        const plainKey = `plain-${newId().toHexString()}`;
        await begin({ idempotencyKey: plainKey });
        expect(await begin({ idempotencyKey: plainKey, repairCorrelation: { repairOperationId: repair, repairMode: 'maintenance' } })).toEqual({
          kind: 'correlation-conflict',
        });
        // The same repair finds its own child and takes it with its maintenance claim.
        expect(await begin({ idempotencyKey: key, repairCorrelation: { repairOperationId: repair, repairMode: 'maintenance' } })).toEqual({
          kind: 'busy',
          id: row?._id,
        });
        const claimed = await claimOperationForRepair(crowi, {
          id: row?._id,
          repairOperationId: repair,
          owner: 'y',
          capability: mintRecoveryMaintenanceCapability(),
        });
        expect(claimed.kind).toBe('claimed');
      });
    });
  });
  describe('plan operation progress (R-6 / R-10)', () => {
    const leaseOf = (token = 'tok') => ({ owner: 'w', until: new Date(Date.now() + 60_000), token });
    const receiptOf = (pages: { pageId: string; before: string | null }[]) => ({
      version: 1,
      kind: 'install',
      planId: newId().toHexString(),
      anchorPageId: newId().toHexString(),
      policyId: newId().toHexString(),
      headRevisionBefore: null,
      headRevisionAfter: newId().toHexString(),
      inheritedSource: { policyId: newId().toHexString(), headRevision: newId().toHexString() },
      repointedStatus: 'complete',
      unavailableReason: null,
      pages,
    });
    const planIntent = (extra: Record<string, unknown> = {}) => ({
      transition: { region: { kind: 'path-prefix', prefix: '/a' } },
      planContext: { planId: newId().toHexString(), digest: 'd'.repeat(64), executionId: newId().toHexString(), restoreOfOperationId: null },
      ...extra,
    });

    it('keeps a passed latch, a receipt and the gate-check record across a progress write from another handle, but not an evaluation-unavailable latch', async () => {
      const id = newId();
      const at = new Date();
      await operations().insertOne({ ...envelope(), _id: id, state: 'pending', progress: null, lease: leaseOf() });

      await recordProgress(crowi, {
        id,
        token: 'tok',
        progress: { firstDurableStep: false, planValidation: { code: 'evaluation-unavailable', reason: 'busy', at } },
      });
      // Not kept: a later write replaces it (here by dropping it).
      await recordProgress(crowi, { id, token: 'tok', progress: { firstDurableStep: false } });
      expect((await operations().findOne({ _id: id }))?.progress).toEqual({ firstDurableStep: false });

      const receipt = receiptOf([
        { pageId: newId().toHexString(), before: newId().toHexString() },
        { pageId: newId().toHexString(), before: null },
      ]);
      await recordProgress(crowi, {
        id,
        token: 'tok',
        progress: { firstDurableStep: false, planValidation: { code: 'passed', at, actorGeneration: 3 }, restoreReceipt: receipt, restoreGateCheck: 'passed' },
      });
      // Another handle, which read the progress before any of that, writes its own view.
      await recordProgress(crowi, { id, token: 'tok', progress: { firstDurableStep: true, step: 2 } });
      expect((await operations().findOne({ _id: id }))?.progress).toMatchObject({
        firstDurableStep: true,
        step: 2,
        planValidation: { code: 'passed', actorGeneration: 3 },
        restoreReceipt: receipt,
        restoreGateCheck: 'passed',
      });
    });

    it('stores a receipt with pages in progress and in the terminal result without exceeding the envelope depth', async () => {
      const id = newId();
      await operations().insertOne({ ...envelope(), _id: id, state: 'pending', progress: null, lease: leaseOf() });
      const receipt = receiptOf([
        { pageId: newId().toHexString(), before: newId().toHexString() },
        { pageId: newId().toHexString(), before: null },
      ]);
      expect(await recordProgress(crowi, { id, token: 'tok', progress: { firstDurableStep: false, restoreReceipt: receipt } })).toBe('recorded');
      expect(await terminalize(crowi, { id, token: 'tok', result: { kind: 'applied', restoreReceipt: receipt } })).toBe('terminalized');
      expect((await operations().findOne({ _id: id }))?.result).toMatchObject({ restoreReceipt: { pages: receipt.pages } });
    });

    it('lists a plan operation as an overlapping topology only after its latch passed, and a raw operation as before', async () => {
      const raw = newId();
      const unlatched = newId();
      const latched = newId();
      const base = { state: 'pending', lease: leaseOf() };
      await operations().insertMany([
        { ...envelope(), _id: raw, ...base, progress: null, intent: { transition: { region: { kind: 'path-prefix', prefix: '/raw' } } } },
        { ...envelope(), _id: unlatched, ...base, progress: { firstDurableStep: false }, intent: planIntent() },
        {
          ...envelope(),
          _id: latched,
          ...base,
          progress: { firstDurableStep: false, planValidation: { code: 'passed', at: new Date() } },
          intent: planIntent({ transition: { region: { kind: 'path-prefix', prefix: '/latched' } } }),
        },
      ]);
      const listed = await listPendingPathPrefixOperations(crowi, { limit: 10 });
      expect(listed.map((item) => item.id.toHexString()).sort()).toEqual([raw, latched].map((id) => id.toHexString()).sort());
    });
  });
});
