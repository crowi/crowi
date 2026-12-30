import type { Types } from 'mongoose';
import { captureQueries, clearCollections, collectionOf, hexOf, newId, readPreferenceMode } from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import { type CanonicalPageAccessBinding, canonicalizeBindings, type LowercaseObjectIdHex, type ValidatedPageAccessBindings } from './page-access-canonical';
import { readSnapshotGrants, upsertSnapshotGrants } from './page-access-grant';
import {
  claimSnapshotManifest,
  completeSnapshotManifest,
  readOccupiedImportManifestIds,
  readSnapshotManifest,
  type SnapshotManifestClaim,
  type SnapshotManifestClaimInput,
} from './page-access-snapshot-manifest';

const manifests = () => collectionOf('pageaccesssnapshotmanifests');
const grants = () => collectionOf('pageaccessgrants');

const bindingsOf = (levels: string[]): ValidatedPageAccessBindings =>
  Object.freeze(
    levels.map((level) => ({ principalType: 'role' as const, principalId: hexOf(newId()) as LowercaseObjectIdHex, level: level as 'read' })),
  ) as unknown as ValidatedPageAccessBindings;

const inputFor = (bindings: readonly CanonicalPageAccessBinding[], over: Partial<SnapshotManifestClaimInput> = {}): SnapshotManifestClaimInput => {
  const canonical = canonicalizeBindings(bindings);
  return {
    policyId: newId(),
    policyRevision: hexOf(newId()) as LowercaseObjectIdHex,
    ownerOperationId: newId(),
    expectedHeadRevision: null,
    digest: canonical.digest,
    principalKeys: canonical.principalKeys,
    bindingCount: bindings.length,
    ...over,
  };
};

const claimed = async (input: SnapshotManifestClaimInput): Promise<SnapshotManifestClaim> => {
  const result = await claimSnapshotManifest(crowi, input);
  if (result.kind !== 'claimed') throw new Error(`claim ${result.reason}`);
  return result.claim;
};

describe('PageAccessSnapshotManifest', () => {
  afterEach(async () => {
    await clearCollections('pageaccesssnapshotmanifests', 'pageaccessgrants');
  });

  it('interleaves different owner and digest producers returns loser conflict different-owner or different-digest and prevents loser grants', async () => {
    const winnerBindings = bindingsOf(['read', 'edit']);
    const otherBindings = bindingsOf(['manage']);
    const shared = { policyId: newId(), policyRevision: hexOf(newId()) as LowercaseObjectIdHex };
    const ownerA = newId();
    const ownerB = newId();
    const producers = [
      { bindings: winnerBindings, input: inputFor(winnerBindings, { ...shared, ownerOperationId: ownerA }) },
      { bindings: winnerBindings, input: inputFor(winnerBindings, { ...shared, ownerOperationId: ownerB }) },
      { bindings: otherBindings, input: inputFor(otherBindings, { ...shared, ownerOperationId: ownerA }) },
    ];

    const results = await Promise.all(producers.map((p) => claimSnapshotManifest(crowi, p.input)));
    const winners = results.filter((r) => r.kind === 'claimed');
    expect(winners).toHaveLength(1);
    for (const result of results) if (result.kind === 'conflict') expect(['different-owner', 'different-digest']).toContain(result.reason);

    // Only the winner holds a capability, so only the winner's bindings can ever be written.
    for (const [index, producer] of producers.entries()) {
      const result = results[index];
      if (result.kind === 'claimed') await upsertSnapshotGrants(crowi, { claim: result.claim, bindings: producer.bindings });
      else await expect(upsertSnapshotGrants(crowi, { claim: undefined as never, bindings: producer.bindings })).rejects.toThrow();
    }
    const winnerIndex = results.findIndex((r) => r.kind === 'claimed');
    const rows = await grants().find({ policyId: shared.policyId, policyRevision: shared.policyRevision }).toArray();
    expect(rows).toHaveLength(producers[winnerIndex].bindings.length);
    const written = await readSnapshotGrants(crowi, { policyId: shared.policyId, policyRevision: shared.policyRevision });
    expect(canonicalizeBindings(written).digest).toBe(producers[winnerIndex].input.digest);
  });

  it('resumes after manifest claim and partial grant insertion and publishes only the matching digest', async () => {
    const bindings = bindingsOf(['read', 'edit', 'manage']);
    const input = inputFor(bindings);
    const first = await claimed(input);

    // Crash after inserting only the first grant row.
    const canonical = canonicalizeBindings(bindings);
    await grants().insertOne({
      policyId: input.policyId,
      policyRevision: input.policyRevision,
      principalType: canonical.sorted[0].principalType,
      principalId: canonical.sorted[0].principalId,
      level: canonical.sorted[0].level,
    });

    // The same owner and digest resume; a different digest or owner is turned away without a capability.
    expect(await claimSnapshotManifest(crowi, { ...input, digest: canonicalizeBindings(bindingsOf(['read'])).digest })).toEqual({
      kind: 'conflict',
      reason: 'different-digest',
    });
    expect(await claimSnapshotManifest(crowi, { ...input, ownerOperationId: newId() })).toEqual({ kind: 'conflict', reason: 'different-owner' });

    const resumed = await claimed(input);
    expect(first.policyId.equals(resumed.policyId)).toBe(true);
    expect(await upsertSnapshotGrants(crowi, { claim: resumed, bindings })).toEqual({ written: 2 });
    const rows = await readSnapshotGrants(crowi, { policyId: input.policyId, policyRevision: input.policyRevision });
    expect(canonicalizeBindings(rows).digest).toBe(input.digest);

    const completed = await completeSnapshotManifest(crowi, { claim: resumed });
    expect(completed).toMatchObject({ kind: 'completed', ref: { policyId: input.policyId, digest: input.digest, bindingCount: 3 } });
    // Nothing more can be written to a complete snapshot, even by the rightful owner.
    expect(await upsertSnapshotGrants(crowi, { claim: resumed, bindings })).toEqual({ written: 0 });
  });

  it('completes writing manifests once and reports already-complete only for a durable owner', async () => {
    const bindings = bindingsOf(['read']);
    const owned = await claimed(inputFor(bindings));
    await upsertSnapshotGrants(crowi, { claim: owned, bindings });
    expect((await completeSnapshotManifest(crowi, { claim: owned })).kind).toBe('completed');
    // Crash after complete and before publish: the owned operation resumes into `already-complete`.
    const resumed = await claimed({ ...owned });
    expect(await completeSnapshotManifest(crowi, { claim: resumed })).toMatchObject({ kind: 'already-complete' });

    // A boot manifest has no owner: once complete it is never resumable, so its readback is a conflict.
    const bootInput = inputFor(bindings, { ownerOperationId: null });
    const bootClaim = await claimed(bootInput);
    await upsertSnapshotGrants(crowi, { claim: bootClaim, bindings });
    expect((await completeSnapshotManifest(crowi, { claim: bootClaim })).kind).toBe('completed');
    expect(await completeSnapshotManifest(crowi, { claim: bootClaim })).toEqual({ kind: 'conflict', reason: 'null-owner-no-resume' });
    expect(await claimSnapshotManifest(crowi, bootInput)).toEqual({ kind: 'conflict', reason: 'null-owner-no-resume' });

    // A manifest that does not exist cannot be completed.
    const phantom = { ...owned, policyId: newId() } as SnapshotManifestClaim;
    expect(await completeSnapshotManifest(crowi, { claim: phantom })).toEqual({ kind: 'conflict', reason: 'not-writing' });
    // Nor can a claim that was not issued by the claimer.
    await expect(completeSnapshotManifest(crowi, { claim: { ...input(bindings) } as never })).rejects.toThrow(/claim/);
  });

  it('returns the same frozen manifest view on repeated reads with persisted fields mapped exactly', async () => {
    const bindings = bindingsOf(['read', 'comment']);
    const owner = newId();
    const predecessor = hexOf(newId()) as LowercaseObjectIdHex;
    const input = inputFor(bindings, { ownerOperationId: owner, expectedHeadRevision: predecessor });
    await claimed(input);

    const view = await readSnapshotManifest(crowi, { policyId: input.policyId, policyRevision: input.policyRevision });
    const again = await readSnapshotManifest(crowi, { policyId: input.policyId, policyRevision: input.policyRevision });
    expect(again).toEqual(view);
    expect(Object.isFrozen(view)).toBe(true);
    expect(Object.isFrozen(view?.principalSummary)).toBe(true);
    expect(view).toMatchObject({
      policyId: input.policyId,
      policyRevision: input.policyRevision,
      expectedPredecessorRevision: predecessor,
      bindingDigest: input.digest,
      principalSummary: [...input.principalKeys],
      bindingCount: 2,
      state: 'writing',
    });
    expect(hexOf(view?.ownerOperationId as Types.ObjectId)).toBe(hexOf(owner));
    expect(await readSnapshotManifest(crowi, { policyId: newId(), policyRevision: input.policyRevision })).toBeNull();
  });

  it('pins the issued snapshot manifest query to primary', async () => {
    const recorded = captureQueries();
    await readSnapshotManifest(crowi, { policyId: newId(), policyRevision: hexOf(newId()) as LowercaseObjectIdHex });
    recorded.restore();
    expect(recorded.records).toHaveLength(1);
    expect(readPreferenceMode(recorded.records[0])).toBe('primary');
  });

  it('creates the manifest under a named _id and resumes only the same one', async () => {
    const manifestId = newId();
    const named = inputFor(bindingsOf(['read']), { manifestId });
    await claimed(named);
    await claimed(named);
    expect(await readSnapshotManifest(crowi, named)).toMatchObject({ manifestId });

    expect(await claimSnapshotManifest(crowi, { ...named, manifestId: newId() })).toEqual({ kind: 'conflict', reason: 'different-id' });
    // Another snapshot holding the requested `_id` is the same refusal, and nothing is created for this one.
    const taken = inputFor(bindingsOf(['read']), { manifestId });
    expect(await claimSnapshotManifest(crowi, taken)).toEqual({ kind: 'conflict', reason: 'different-id' });
    expect(await readSnapshotManifest(crowi, taken)).toBeNull();
    expect(await grants().countDocuments({})).toBe(0);

    const assigned = inputFor(bindingsOf(['read']));
    await claimed(assigned);
    const row = await manifests().findOne({ policyId: assigned.policyId });
    expect((await readSnapshotManifest(crowi, assigned))?.manifestId).toEqual(row?._id);
  });

  it('keeps a complete manifest immutable outside the claim and complete protocol', async () => {
    const bindings = bindingsOf(['read']);
    const claim = await claimed(inputFor(bindings));
    await upsertSnapshotGrants(crowi, { claim, bindings });
    await completeSnapshotManifest(crowi, { claim });
    // The manifest module exports no writer beyond claim/complete.
    const exported = Object.keys(await import('./page-access-snapshot-manifest'));
    expect(exported.sort()).toEqual([
      'claimSnapshotManifest',
      'completeSnapshotManifest',
      'ensurePageAccessSnapshotManifestIndexes',
      'readOccupiedImportManifestIds',
      'readSnapshotManifest',
      'readSnapshotManifests',
      'scanSnapshotManifests',
    ]);
    expect((await manifests().findOne({ policyId: claim.policyId }))?.state).toBe('complete');
  });

  it('reports which of the asked ids already name a manifest, past one chunk and with duplicates once', async () => {
    const ids = Array.from({ length: 450 }, () => newId());
    const used = [ids[0], ids[210], ids[449]];
    await manifests().insertMany(used.map((_id) => ({ _id, policyId: newId(), policyRevision: hexOf(newId()) })));

    expect(await readOccupiedImportManifestIds(crowi, [...ids, ids[0]])).toEqual(used.map(hexOf).sort());
    expect(await readOccupiedImportManifestIds(crowi, [])).toEqual([]);
    await expect(readOccupiedImportManifestIds(crowi, ['secret-id' as never])).rejects.toMatchObject({ code: 'validation-failed' });
  });
});

// Helper used above to build a claim-shaped object that was not minted by the module.
function input(bindings: ValidatedPageAccessBindings): SnapshotManifestClaimInput {
  return inputFor(bindings);
}
