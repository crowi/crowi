import { newId } from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import { acquirePointerOperationGate, readPointerOperationGate, releasePointerOperationGate } from './pointer-operation-gate';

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
});
