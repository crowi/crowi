import { newId } from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import { acquirePointerOperationGate, readImportPointerGate, readPointerOperationGate, releasePointerOperationGate } from './pointer-operation-gate';

/** O-1: one global gate with a forward-only epoch; only the holder at its own epoch may release it. */
describe('pointer operation gate', () => {
  afterEach(async () => {
    await crowi.model('Page').db.collection('pointeroperationgates').deleteMany({});
  });

  it('is empty at epoch 0 before anyone took it', async () => {
    expect(await readPointerOperationGate(crowi)).toEqual({ epoch: 0, operationId: null });
  });

  it('is taken by one operation at a time; a replay of the holder is its own acquisition', async () => {
    const first = newId();
    const second = newId();
    expect(await acquirePointerOperationGate(crowi, { operationId: first })).toEqual({ kind: 'acquired', epoch: 1, replay: false });
    expect(await acquirePointerOperationGate(crowi, { operationId: first })).toEqual({ kind: 'acquired', epoch: 1, replay: true });
    const busy = await acquirePointerOperationGate(crowi, { operationId: second });
    expect(busy.kind).toBe('busy');
    if (busy.kind === 'busy') expect(busy.heldBy?.equals(first)).toBe(true);
  });

  it('refuses an acquisition from an epoch that moved, and a release from a stale holder or epoch', async () => {
    const first = newId();
    const second = newId();
    await acquirePointerOperationGate(crowi, { operationId: first });
    expect(await releasePointerOperationGate(crowi, { operationId: second, epoch: 1 })).toEqual({ kind: 'not-held' });
    expect(await releasePointerOperationGate(crowi, { operationId: first, epoch: 0 })).toEqual({ kind: 'not-held' });
    expect(await releasePointerOperationGate(crowi, { operationId: first, epoch: 1 })).toEqual({ kind: 'released', epoch: 2 });
    expect(await releasePointerOperationGate(crowi, { operationId: first, epoch: 1 })).toEqual({ kind: 'not-held' });

    expect((await acquirePointerOperationGate(crowi, { operationId: second, expectedEpoch: 1 })).kind).toBe('busy');
    expect(await acquirePointerOperationGate(crowi, { operationId: second, expectedEpoch: 2 })).toEqual({ kind: 'acquired', epoch: 3, replay: false });
    expect(await readPointerOperationGate(crowi)).toEqual({ epoch: 3, operationId: second });
  });

  it('reads for an import the empty gate, a held one and a released one', async () => {
    expect(await readImportPointerGate(crowi)).toEqual({ epoch: 0, operationId: null });
    const operationId = newId();
    await acquirePointerOperationGate(crowi, { operationId });
    expect(await readImportPointerGate(crowi)).toEqual({ epoch: 1, operationId });
    await releasePointerOperationGate(crowi, { operationId, epoch: 1 });
    expect(await readImportPointerGate(crowi)).toEqual({ epoch: 2, operationId: null });
  });

  it('refuses a damaged row for an import and leaves the ordinary read rounding it', async () => {
    const gates = () => crowi.model('Page').db.collection<{ _id: string }>('pointeroperationgates');
    const damaged: Record<string, unknown>[] = [
      { epoch: -1, operationId: null },
      { epoch: 1.5, operationId: null },
      { epoch: 'secret-epoch', operationId: null },
      { operationId: null },
      { epoch: 1 },
      { epoch: 1, operationId: 'secret-operation' },
    ];
    for (const fields of damaged) {
      await gates().deleteMany({});
      await gates().insertOne({ _id: 'global', ...fields });
      const error = await readImportPointerGate(crowi).catch((e: unknown) => e);
      expect(error).toMatchObject({ code: 'validation-failed' });
      expect((error as Error).message).not.toMatch(/secret/);
    }
    await gates().deleteMany({});
    await gates().insertOne({ _id: 'global', epoch: 'x', operationId: 'y' } as never);
    expect(await readPointerOperationGate(crowi)).toEqual({ epoch: 0, operationId: null });
  });
});
