import mongoose, { type Types } from 'mongoose';
import { captureQueries, clearCollections, collectionOf, hexOf, makeUser, newId, readPreferenceMode } from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import { addPageLinkClaim, readPageLinkClaims, reconcilePageLinkClaimsForUser, removePageLinkClaim } from './page-link-claim';
import {
  type AcceptedActorCas,
  compareAndSetClaims,
  compareAndSetRoleIds,
  readUserAuthorizationState,
  reconcileActorRelations,
} from './user-authorization-state';

const claims = () => collectionOf('pagelinkclaims');

const claimCas = async (userId: Types.ObjectId, pageIds: Types.ObjectId[]): Promise<AcceptedActorCas> => {
  const state = await readUserAuthorizationState(crowi, userId);
  const result = await compareAndSetClaims(crowi, { userId, expectedGeneration: state.generation, next: pageIds.map((pageId) => ({ pageId })) });
  if (result.kind !== 'accepted') throw new Error(`cas ${result.kind}`);
  return result.accepted;
};

describe('PageLinkClaim', () => {
  afterEach(async () => {
    await clearCollections('pagelinkclaims', 'userauthorizationstates');
  });

  it('keeps exact claim pairs unique and actor claims plus generation atomic', async () => {
    const user = await makeUser(crowi);
    const pageId = newId();
    const indexes = await claims().listIndexes().toArray();
    expect(indexes.find((i) => JSON.stringify(i.key) === JSON.stringify({ pageId: 1, userId: 1 }))?.unique).toBe(true);
    expect(indexes.find((i) => JSON.stringify(i.key) === JSON.stringify({ userId: 1, pageId: 1 }))).toBeDefined();

    await claims().insertOne({ pageId, userId: user._id, present: true, actorGeneration: 1, createdAt: new Date() });
    await expect(claims().insertOne({ pageId, userId: user._id, present: true, actorGeneration: 2, createdAt: new Date() })).rejects.toMatchObject({
      code: 11000,
    });

    const cas = await claimCas(user._id, [pageId]);
    const state = await collectionOf('userauthorizationstates').findOne({ userId: user._id });
    expect(state).toMatchObject({ generation: cas.generation });
    expect((state?.claims as { pageId: Types.ObjectId }[]).map((c) => hexOf(c.pageId))).toEqual([hexOf(pageId)]);
  });

  it('materializes present and tombstone rows only from opaque accepted actor cas generations', async () => {
    const user = await makeUser(crowi);
    const pageId = newId();
    const other = newId();

    const added = await claimCas(user._id, [pageId, other]);
    expect(await addPageLinkClaim(crowi, { pageId, accepted: added })).toEqual({ kind: 'applied' });
    expect(await claims().findOne({ pageId, userId: user._id })).toMatchObject({ present: true, actorGeneration: added.generation });

    const removed = await claimCas(user._id, [other]);
    expect(await removePageLinkClaim(crowi, { pageId, accepted: removed })).toEqual({ kind: 'applied' });
    expect(await claims().findOne({ pageId, userId: user._id })).toMatchObject({ present: false, actorGeneration: removed.generation });

    expect(await addPageLinkClaim(crowi, { pageId, accepted: added })).toEqual({ kind: 'generation-noop' });
    await expect(
      addPageLinkClaim(crowi, { pageId, accepted: { userId: user._id, generation: 9, kind: 'claims', target: [{ pageId }] } as never }),
    ).rejects.toThrow();
  });

  it('does not revive a claim when a delayed add relation write follows a newer remove cas and tombstone write', async () => {
    const user = await makeUser(crowi);
    const pageId = newId();
    const add = await claimCas(user._id, [pageId]);
    const remove = await claimCas(user._id, []);

    expect(await removePageLinkClaim(crowi, { pageId, accepted: remove })).toEqual({ kind: 'applied' });
    expect(await addPageLinkClaim(crowi, { pageId, accepted: add })).toEqual({ kind: 'generation-noop' });
    expect(await claims().findOne({ pageId, userId: user._id })).toMatchObject({ present: false, actorGeneration: remove.generation });
    expect((await readPageLinkClaims(crowi, { pageId })).items).toEqual([]);
  });

  it('resolves a concurrent first insert race by reissuing the conditional update without upsert so the newer generation wins', async () => {
    const user = await makeUser(crowi);
    const pageId = newId();
    const add = await claimCas(user._id, [pageId]);
    const remove = await claimCas(user._id, []);

    const collection = mongoose.model('PageLinkClaim').collection;
    const original = collection.updateOne.bind(collection);
    const calls: (boolean | undefined)[] = [];
    const spy = jest.spyOn(collection, 'updateOne').mockImplementation((async (...args: Parameters<typeof original>) => {
      calls.push((args[2] as { upsert?: boolean } | undefined)?.upsert);
      if (calls.length === 1) {
        await addPageLinkClaim(crowi, { pageId, accepted: add });
        throw Object.assign(new Error('duplicate'), { code: 11000 });
      }
      return original(...args);
    }) as never);
    let outcome: unknown;
    try {
      outcome = await removePageLinkClaim(crowi, { pageId, accepted: remove });
    } finally {
      spy.mockRestore();
    }
    expect(outcome).toEqual({ kind: 'applied' });
    expect(await claims().findOne({ pageId, userId: user._id })).toMatchObject({ present: false, actorGeneration: remove.generation });
    expect(calls).toEqual([true, true, false]);
  });

  it('rejects a claim write whose accepted capability was minted for another page or for the role set with capability mismatch before any write', async () => {
    const user = await makeUser(crowi);
    const pageId = newId();
    const add = await claimCas(user._id, [pageId]);
    const state = await readUserAuthorizationState(crowi, user._id);
    const roleCas = await compareAndSetRoleIds(crowi, {
      kind: 'add-only',
      operationId: newId(),
      userId: user._id,
      expectedGeneration: state.generation,
      next: [newId()],
    });
    if (roleCas.kind !== 'accepted') throw new Error('role cas');

    expect(await addPageLinkClaim(crowi, { pageId: newId(), accepted: add })).toEqual({ kind: 'rejected', reason: 'capability-mismatch' });
    expect(await removePageLinkClaim(crowi, { pageId, accepted: add })).toEqual({ kind: 'rejected', reason: 'capability-mismatch' });
    expect(await addPageLinkClaim(crowi, { pageId, accepted: roleCas.accepted })).toEqual({ kind: 'rejected', reason: 'capability-mismatch' });
    expect(await claims().countDocuments({})).toBe(0);
  });

  it('returns only present claims with default preference for page pagination and primary for user keyed admin recovery inventory', async () => {
    const pageId = newId();
    const [u1, u2] = await Promise.all([makeUser(crowi), makeUser(crowi)]);
    const other = newId();
    await claims().insertMany([
      { pageId, userId: u1._id, present: true, actorGeneration: 1, createdAt: new Date() },
      { pageId, userId: u2._id, present: false, actorGeneration: 2, createdAt: new Date() },
      { pageId: other, userId: u1._id, present: true, actorGeneration: 1, createdAt: new Date() },
      { pageId: newId(), userId: u1._id, present: false, actorGeneration: 1, createdAt: new Date() },
    ]);

    const recorded = captureQueries();
    const byPage = await readPageLinkClaims(crowi, { pageId });
    const byUser = await readPageLinkClaims(crowi, { userId: u1._id });
    recorded.restore();

    expect(byPage.items.map((i) => hexOf(i.userId))).toEqual([hexOf(u1._id)]);
    expect(byUser.map((c) => hexOf(c.pageId))).toEqual([hexOf(pageId), hexOf(other)].sort());
    expect(readPreferenceMode(recorded.records[0])).toBeUndefined();
    expect(readPreferenceMode(recorded.records[1])).toBe('primary');
  });

  it('enforces the page keyed pagination limit without a partial result', async () => {
    const pageId = newId();
    await claims().insertMany(Array.from({ length: 600 }, () => ({ pageId, userId: newId(), present: true, actorGeneration: 1, createdAt: new Date() })));
    expect((await readPageLinkClaims(crowi, { pageId })).items).toHaveLength(512);
    expect((await readPageLinkClaims(crowi, { pageId, limit: 512 })).next).not.toBeNull();
    const recorded = captureQueries();
    for (const limit of [513, 0, -1, 1.5]) await expect(readPageLinkClaims(crowi, { pageId, limit })).rejects.toThrow();
    recorded.restore();
    expect(recorded.records).toHaveLength(0);
  });

  it('reconciles link claim rows after a crash between the claim cas and the relation write when a role cas advanced the generation', async () => {
    const user = await makeUser(crowi);
    const pageId = newId();
    await claimCas(user._id, [pageId]);
    const roleAfter = await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: newId(), userId: user._id, expectedGeneration: 1, next: [newId()] });
    expect(roleAfter.kind).toBe('accepted');
    // Replaying the claim change is stale now, and no relation row was written.
    const replay = await compareAndSetClaims(crowi, { userId: user._id, expectedGeneration: 0, next: [{ pageId }] });
    expect(replay).toEqual({ kind: 'stale', generation: 2 });
    expect(await claims().countDocuments({})).toBe(0);

    await expect(reconcilePageLinkClaimsForUser(crowi, { userId: user._id, generation: 2, roleIds: [], claims: [{ pageId }] } as never)).rejects.toThrow(
      /authoritative/,
    );
    await reconcileActorRelations(crowi, user._id);
    expect(await claims().findOne({ pageId, userId: user._id })).toMatchObject({ present: true, actorGeneration: 2 });
  });
});
