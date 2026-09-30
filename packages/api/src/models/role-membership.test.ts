import mongoose, { type Types } from 'mongoose';
import { captureQueries, clearCollections, collectionOf, hexOf, makeUser, newId, readPreferenceMode } from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import { addRoleMembership, countRoleMemberships, readRoleMemberships, reconcileRoleMembershipsForUser, removeRoleMembership } from './role-membership';
import {
  type AcceptedActorCas,
  compareAndSetClaims,
  compareAndSetRoleIds,
  readUserAuthorizationState,
  reconcileActorRelations,
} from './user-authorization-state';

const memberships = () => collectionOf('rolememberships');

const roleCas = async (userId: Types.ObjectId, next: Types.ObjectId[]): Promise<AcceptedActorCas> => {
  const state = await readUserAuthorizationState(crowi, userId);
  const result = await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: newId(), userId, expectedGeneration: state.generation, next });
  if (result.kind !== 'accepted') throw new Error(`cas ${result.kind}`);
  return result.accepted;
};

const removeCas = async (userId: Types.ObjectId, roleId: Types.ObjectId): Promise<AcceptedActorCas> => {
  const state = await readUserAuthorizationState(crowi, userId);
  const { assessManagerLoss } = await import('./user-authorization-state');
  const assessment = await assessManagerLoss(crowi, { roleId, userId, expectedGeneration: state.generation });
  const result = await compareAndSetRoleIds(crowi, {
    kind: 'remove',
    operationId: newId(),
    userId,
    expectedGeneration: state.generation,
    roleId,
    assessment: assessment.assessment,
  });
  if (result.kind !== 'accepted') throw new Error(`cas ${result.kind}`);
  return result.accepted;
};

describe('RoleMembership', () => {
  afterEach(async () => {
    await clearCollections('rolememberships', 'userauthorizationstates');
  });

  it('keeps membership pairs unique and actor roles plus generation atomic', async () => {
    const user = await makeUser(crowi);
    const roleId = newId();
    const indexes = await memberships().listIndexes().toArray();
    expect(indexes.find((i) => JSON.stringify(i.key) === JSON.stringify({ roleId: 1, userId: 1 }))?.unique).toBe(true);
    expect(indexes.find((i) => JSON.stringify(i.key) === JSON.stringify({ userId: 1, roleId: 1 }))).toBeDefined();

    await memberships().insertOne({ roleId, userId: user._id, present: true, actorGeneration: 1, createdAt: new Date() });
    await expect(memberships().insertOne({ roleId, userId: user._id, present: true, actorGeneration: 2, createdAt: new Date() })).rejects.toMatchObject({
      code: 11000,
    });

    // The actor's role set and its generation move in one document write.
    const cas = await roleCas(user._id, [roleId]);
    const state = await collectionOf('userauthorizationstates').findOne({ userId: user._id });
    expect(state).toMatchObject({ generation: cas.generation });
    expect((state?.roleIds as Types.ObjectId[]).map(hexOf)).toEqual([hexOf(roleId)]);
  });

  it('materializes present and tombstone rows only from opaque accepted actor cas generations', async () => {
    const user = await makeUser(crowi);
    const roleId = newId();
    const other = newId();

    const added = await roleCas(user._id, [roleId, other]);
    expect(await addRoleMembership(crowi, { roleId, accepted: added })).toEqual({ kind: 'applied' });
    expect(await memberships().findOne({ roleId, userId: user._id })).toMatchObject({ present: true, actorGeneration: added.generation });

    const removed = await removeCas(user._id, roleId);
    expect(await removeRoleMembership(crowi, { roleId, accepted: removed })).toEqual({ kind: 'applied' });
    // The row is kept as a tombstone, never deleted.
    expect(await memberships().findOne({ roleId, userId: user._id })).toMatchObject({ present: false, actorGeneration: removed.generation });

    // Replaying the older accepted add now changes nothing.
    expect(await addRoleMembership(crowi, { roleId, accepted: added })).toEqual({ kind: 'generation-noop' });
    expect(await memberships().findOne({ roleId, userId: user._id })).toMatchObject({ present: false, actorGeneration: removed.generation });

    // A capability cannot be rebuilt from the user id and a generation.
    await expect(
      addRoleMembership(crowi, { roleId, accepted: { userId: user._id, generation: 9, kind: 'roleIds', target: [roleId] } as never }),
    ).rejects.toThrow();
  });

  it('does not revive a membership when a delayed add relation write follows a newer remove cas and tombstone write', async () => {
    const user = await makeUser(crowi);
    const roleId = newId();
    const add = await roleCas(user._id, [roleId]);
    const remove = await removeCas(user._id, roleId);

    // The remove is fully materialized first; the older add arrives late.
    expect(await removeRoleMembership(crowi, { roleId, accepted: remove })).toEqual({ kind: 'applied' });
    expect(await addRoleMembership(crowi, { roleId, accepted: add })).toEqual({ kind: 'generation-noop' });
    expect(await memberships().findOne({ roleId, userId: user._id })).toMatchObject({ present: false, actorGeneration: remove.generation });
    expect(await readRoleMemberships(crowi, { roleId })).toMatchObject({ items: [] });
  });

  it('resolves a concurrent first insert race by reissuing the conditional update without upsert so the newer generation wins', async () => {
    const user = await makeUser(crowi);
    const roleId = newId();
    const add = await roleCas(user._id, [roleId]);
    const remove = await removeCas(user._id, roleId);

    // Force the losing side of the first-insert race: the remove's upsert reports a duplicate key because the
    // add's older row was inserted between its miss and its insert.
    const collection = mongoose.model('RoleMembership').collection;
    const original = collection.updateOne.bind(collection);
    const calls: { upsert: boolean | undefined }[] = [];
    const spy = jest.spyOn(collection, 'updateOne').mockImplementation((async (...args: Parameters<typeof original>) => {
      calls.push({ upsert: (args[2] as { upsert?: boolean } | undefined)?.upsert });
      if (calls.length === 1) {
        await addRoleMembership(crowi, { roleId, accepted: add });
        throw Object.assign(new Error('duplicate'), { code: 11000 });
      }
      return original(...args);
    }) as never);
    let outcome: unknown;
    try {
      outcome = await removeRoleMembership(crowi, { roleId, accepted: remove });
    } finally {
      spy.mockRestore();
    }
    expect(outcome).toEqual({ kind: 'applied' });
    expect(await memberships().findOne({ roleId, userId: user._id })).toMatchObject({ present: false, actorGeneration: remove.generation });
    // The nested add wrote once (upsert), and the remove reissued its conditional update once, without upsert.
    expect(calls.map((c) => c.upsert)).toEqual([true, true, false]);
  });

  it('rejects a membership write whose accepted capability was minted for another role or for the claims set with capability mismatch before any write', async () => {
    const user = await makeUser(crowi);
    const roleId = newId();
    const otherRole = newId();
    const add = await roleCas(user._id, [roleId]);
    const claimState = await readUserAuthorizationState(crowi, user._id);
    const claimCas = await compareAndSetClaims(crowi, { userId: user._id, expectedGeneration: claimState.generation, next: [{ pageId: newId() }] });
    if (claimCas.kind !== 'accepted') throw new Error('claim cas');

    const recorded = captureQueries();
    expect(await addRoleMembership(crowi, { roleId: otherRole, accepted: add })).toEqual({ kind: 'rejected', reason: 'capability-mismatch' });
    expect(await removeRoleMembership(crowi, { roleId, accepted: add })).toEqual({ kind: 'rejected', reason: 'capability-mismatch' });
    expect(await addRoleMembership(crowi, { roleId, accepted: claimCas.accepted })).toEqual({ kind: 'rejected', reason: 'capability-mismatch' });
    recorded.restore();
    expect(await memberships().countDocuments({})).toBe(0);
  });

  it('uses the default read preference for the non-authoritative membership index', async () => {
    const roleId = newId();
    const recorded = captureQueries();
    await readRoleMemberships(crowi, { roleId });
    await countRoleMemberships(crowi, roleId);
    recorded.restore();
    expect(recorded.records).toHaveLength(2);
    for (const record of recorded.records) expect(readPreferenceMode(record)).toBeUndefined();
  });

  it('lists and counts only present memberships with the default read preference', async () => {
    const roleId = newId();
    const users = await Promise.all([makeUser(crowi), makeUser(crowi), makeUser(crowi)]);
    await memberships().insertMany([
      { roleId, userId: users[0]._id, present: true, actorGeneration: 1, createdAt: new Date() },
      { roleId, userId: users[1]._id, present: false, actorGeneration: 2, createdAt: new Date() },
      { roleId, userId: users[2]._id, present: true, actorGeneration: 1, createdAt: new Date() },
    ]);
    const page = await readRoleMemberships(crowi, { roleId });
    expect(page.items.map((i) => hexOf(i.userId))).toEqual([hexOf(users[0]._id), hexOf(users[2]._id)].sort());
    expect(page.next).toBeNull();
    expect(await countRoleMemberships(crowi, roleId)).toBe(2);
  });

  it('paginates user ids with default one hundred and rejects a limit over five hundred', async () => {
    const roleId = newId();
    const rows = Array.from({ length: 130 }, () => ({ roleId, userId: newId(), present: true, actorGeneration: 1, createdAt: new Date() }));
    await memberships().insertMany(rows);

    const first = await readRoleMemberships(crowi, { roleId });
    expect(first.items).toHaveLength(100);
    expect(first.next).not.toBeNull();
    const second = await readRoleMemberships(crowi, { roleId, after: first.next as Types.ObjectId });
    expect(second.items).toHaveLength(30);
    expect(second.next).toBeNull();
    const all = [...first.items, ...second.items].map((i) => hexOf(i.userId));
    expect(new Set(all).size).toBe(130);
    expect(all).toEqual([...all].sort());

    expect((await readRoleMemberships(crowi, { roleId, limit: 500 })).items).toHaveLength(130);
    for (const limit of [501, 0, -3, 2.5]) await expect(readRoleMemberships(crowi, { roleId, limit })).rejects.toThrow();
  });

  it('tombstones stale present membership rows of a user from an authoritative snapshot using the reverse index and refuses a caller built snapshot', async () => {
    const user = await makeUser(crowi);
    const kept = newId();
    const stale = newId();
    await roleCas(user._id, [kept]);
    await memberships().insertOne({ roleId: stale, userId: user._id, present: true, actorGeneration: 0, createdAt: new Date() });

    // A snapshot built by the caller — even one that looks right — is refused before any write.
    const snapshot = await readUserAuthorizationState(crowi, user._id);
    await expect(reconcileRoleMembershipsForUser(crowi, { ...snapshot } as never)).rejects.toThrow(/authoritative/);
    expect(await memberships().findOne({ roleId: stale, userId: user._id })).toMatchObject({ present: true });

    const recorded = captureQueries();
    await reconcileActorRelations(crowi, user._id);
    recorded.restore();
    expect(await memberships().findOne({ roleId: stale, userId: user._id })).toMatchObject({ present: false, actorGeneration: snapshot.generation });
    expect(await memberships().findOne({ roleId: kept, userId: user._id })).toMatchObject({ present: true, actorGeneration: snapshot.generation });
    // The user's rows were enumerated through the reverse `{ userId, roleId }` index path.
    expect(
      recorded.records.some(
        (r) =>
          r.model === 'RoleMembership' &&
          r.op === 'find' &&
          (r.filter as { userId?: unknown }).userId !== undefined &&
          (r.filter as { roleId?: unknown }).roleId === undefined,
      ),
    ).toBe(true);
  });
});
