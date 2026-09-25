import mongoose from 'mongoose';
import { clearCollections, collectionOf, newId } from 'src/test/authorization-fixtures';
import '../test/setup';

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
});
