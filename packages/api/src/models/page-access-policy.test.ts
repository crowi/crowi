import type { Types } from 'mongoose';
import { ensureAccessPolicyBootstrap } from 'src/service/page-access/access-policy-bootstrap';
import { type CompletePolicySnapshotRef, createSnapshot, validatePageAccessBindings } from 'src/service/page-access/policy-bindings';
import {
  binding,
  captureQueries,
  clearCollections,
  collectionOf,
  createConfirmedSnapshot,
  hexOf,
  makeUser,
  newId,
  publishPolicy,
  readPreferenceMode,
} from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import * as loggerModule from 'src/util/logger';
import type { LowercaseObjectIdHex, PrincipalKey } from './page-access-canonical';
import { AuthorizationReadBudgetExceededError, type AuthorizationReadBudget } from './authorization-model-support';
import { readCurrentPolicyGrants, readVerifiedSnapshotGrants, SnapshotIntegrityError } from './page-access-grant';
import * as policyModule from './page-access-policy';
import { readSnapshotManifest } from './page-access-snapshot-manifest';
import {
  insertHeadedPolicy,
  type PolicyScopeInput,
  readCurrentPolicy,
  readPageScopePoliciesByAnchors,
  readPolicyByScope,
  readPolicyHeadsByPrincipals,
  swapHead,
} from './page-access-policy';

const policies = () => collectionOf('pageaccesspolicies');
const manifests = () => collectionOf('pageaccesssnapshotmanifests');
const grants = () => collectionOf('pageaccessgrants');

const everyoneId = async (): Promise<Types.ObjectId> => (await collectionOf('roles').findOne({ normalizedName: 'everyone' }))?._id as Types.ObjectId;

/** A complete snapshot for a policy id, with the predecessor the caller names. */
const snapshotFor = async (
  policyId: Types.ObjectId,
  bindings: ReturnType<typeof binding>[],
  options: { predecessor?: LowercaseObjectIdHex | null; scope?: PolicyScopeInput } = {},
): Promise<CompletePolicySnapshotRef> => {
  const validation = await validatePageAccessBindings(crowi, bindings);
  if (validation.kind !== 'ok') throw new Error('bindings');
  const result = await createConfirmedSnapshot(crowi, {
    policyId,
    policyRevision: hexOf(newId()) as LowercaseObjectIdHex,
    ownerOperationId: newId(),
    expectedHeadRevision: options.predecessor ?? null,
    bindings: validation.bindings,
    scope: options.scope?.kind === 'root' ? options.scope : { ...(options.scope ?? { kind: 'page', anchorPageId: newId() }), publisher: 'system' },
  });
  if (result.kind !== 'complete') throw new Error(`snapshot ${result.kind}`);
  return result.ref;
};

describe('PageAccessPolicy', () => {
  let manager: { _id: Types.ObjectId };

  beforeEach(async () => {
    // The boot policy is not under test here: start each case from empty policy collections.
    await clearCollections('pageaccesspolicies', 'pageaccessgrants', 'pageaccesssnapshotmanifests');
    manager = await makeUser(crowi);
  });

  afterEach(async () => {
    await clearCollections('pageaccesspolicies', 'pageaccessgrants', 'pageaccesssnapshotmanifests');
  });

  describe('scope identity', () => {
    it('derives root and page scope identities and fails closed on a forged persisted mismatch', async () => {
      const anchor = newId();
      const pageHead = await publishPolicy(crowi, [binding('user', manager._id, 'manage')], { kind: 'page', anchorPageId: anchor });
      expect(pageHead).toMatchObject({ scopeKey: `page:${hexOf(anchor)}`, anchorPageId: anchor, authorizationEpoch: 1 });
      expect(await policies().findOne({ _id: pageHead._id })).toMatchObject({ scopeKey: `page:${hexOf(anchor)}` });

      const rootHead = await publishPolicy(crowi, [binding('user', manager._id, 'manage')], { kind: 'root' });
      expect(rootHead).toMatchObject({ scopeKey: 'root', anchorPageId: null });
      expect((await policies().findOne({ _id: rootHead._id }))?.anchorPageId).toBeUndefined();

      // A row whose key does not match its anchor is corruption: readers throw a redacted integrity error.
      await policies().updateOne({ _id: pageHead._id }, { $set: { scopeKey: `page:${hexOf(newId())}` } });
      await expect(readCurrentPolicy(crowi, pageHead._id)).rejects.toBeInstanceOf(SnapshotIntegrityError);
      // The code is what a query handle's re-check compares, so a head that stays corrupt keeps the same answer.
      await expect(readCurrentPolicy(crowi, pageHead._id)).rejects.toMatchObject({ code: 'scope-mismatch' });
      await policies().updateOne({ _id: rootHead._id }, { $set: { anchorPageId: newId() } });
      await expect(readPolicyByScope(crowi, { kind: 'root' })).rejects.toMatchObject({ code: 'scope-mismatch' });
      await expect(readPolicyHeadsByPrincipals(crowi, { principalKeys: pageHead.headPrincipals as PrincipalKey[] })).rejects.toMatchObject({
        code: 'scope-mismatch',
      });
    });

    it('reads root by canonical scope on primary without inserting another headed policy', async () => {
      const root = await publishPolicy(crowi, [binding('user', manager._id, 'manage')], { kind: 'root' });
      const before = await policies().countDocuments({});
      const recorded = captureQueries();
      const read = await readPolicyByScope(crowi, { kind: 'root' });
      recorded.restore();
      expect(read?._id.equals(root._id)).toBe(true);
      expect(await policies().countDocuments({})).toBe(before);
      expect(recorded.records).toHaveLength(1);
      expect(recorded.records[0].filter).toEqual({ scopeKey: 'root' });
      expect(readPreferenceMode(recorded.records[0])).toBe('primary');
    });
  });

  describe('publication and epochs', () => {
    it('starts headed policies at epoch one keeps exact retries at one and advances the first swap to two', async () => {
      const scope: PolicyScopeInput = { kind: 'page', anchorPageId: newId() };
      const policyId = newId();
      const ref = await snapshotFor(policyId, [binding('user', manager._id, 'manage')], { scope });

      const inserted = await insertHeadedPolicy(crowi, { policyId, scope, snapshotRef: ref });
      expect(inserted).toMatchObject({ kind: 'inserted', policy: { authorizationEpoch: 1, headRevision: ref.policyRevision } });
      // The exact retry finds the same policy and does not advance anything.
      const retry = await insertHeadedPolicy(crowi, { policyId, scope, snapshotRef: ref });
      expect(retry).toMatchObject({ kind: 'duplicate-scope', policy: { authorizationEpoch: 1, headRevision: ref.policyRevision } });
      expect(retry.kind === 'duplicate-scope' && retry.policy?._id.equals(policyId)).toBe(true);

      const next = await snapshotFor(policyId, [binding('user', manager._id, 'manage'), binding('role', await everyoneId(), 'read')], {
        predecessor: ref.policyRevision,
        scope,
      });
      expect(await swapHead(crowi, policyId, ref.policyRevision, next)).toBe('ok');
      expect(await readCurrentPolicy(crowi, policyId)).toMatchObject({
        authorizationEpoch: 2,
        headRevision: next.policyRevision,
        headPrincipals: [...next.principalKeys],
      });
      const third = await snapshotFor(policyId, [binding('user', manager._id, 'manage')], { predecessor: next.policyRevision, scope });
      expect(await swapHead(crowi, policyId, next.policyRevision, third)).toBe('ok');
      expect((await readCurrentPolicy(crowi, policyId))?.authorizationEpoch).toBe(3);
    });

    it('rejects snapshot refs and manifests whose expected predecessor differs from the CAS predecessor', async () => {
      const scope: PolicyScopeInput = { kind: 'page', anchorPageId: newId() };
      const policyId = newId();
      const first = await snapshotFor(policyId, [binding('user', manager._id, 'manage')], { scope });
      await insertHeadedPolicy(crowi, { policyId, scope, snapshotRef: first });

      // A snapshot built against a null predecessor cannot be swapped in over an existing head.
      const wrongPredecessor = await snapshotFor(policyId, [binding('user', manager._id, 'read')], { predecessor: null, scope });
      expect(await swapHead(crowi, policyId, first.policyRevision, wrongPredecessor)).toBe('invalid-snapshot');
      // A ref that lies about its predecessor does not match its manifest.
      const good = await snapshotFor(policyId, [binding('user', manager._id, 'edit')], { predecessor: first.policyRevision, scope });
      expect(await swapHead(crowi, policyId, first.policyRevision, { ...good, expectedHeadRevision: null })).toBe('invalid-snapshot');
      expect(await swapHead(crowi, policyId, hexOf(newId()) as LowercaseObjectIdHex, good)).toBe('invalid-snapshot');
      // A ref whose digest or count differs from the manifest is rejected.
      expect(await swapHead(crowi, policyId, first.policyRevision, { ...good, digest: 'f'.repeat(64) as never })).toBe('invalid-snapshot');
      expect(await swapHead(crowi, policyId, first.policyRevision, { ...good, bindingCount: 9 })).toBe('invalid-snapshot');
      // A manifest that is still being written cannot be published.
      await manifests().updateOne({ policyId, policyRevision: good.policyRevision }, { $set: { state: 'writing' } });
      expect(await swapHead(crowi, policyId, first.policyRevision, good)).toBe('invalid-snapshot');
      await manifests().updateOne({ policyId, policyRevision: good.policyRevision }, { $set: { state: 'complete' } });

      expect(await readCurrentPolicy(crowi, policyId)).toMatchObject({ headRevision: first.policyRevision, authorizationEpoch: 1 });

      // Stale: the head moved, so an otherwise valid CAS against the old revision loses.
      expect(await swapHead(crowi, policyId, first.policyRevision, good)).toBe('ok');
      const late = await snapshotFor(policyId, [binding('user', manager._id, 'comment')], { predecessor: first.policyRevision, scope });
      expect(await swapHead(crowi, policyId, first.policyRevision, late)).toBe('stale');
      const orphanId = newId();
      const orphanRef = await snapshotFor(orphanId, [binding('user', manager._id, 'manage')], { predecessor: first.policyRevision, scope });
      expect(await swapHead(crowi, orphanId, first.policyRevision, orphanRef)).toBe('missing');

      // insertHeadedPolicy only accepts a null predecessor and the snapshot's own policy id.
      const scope2: PolicyScopeInput = { kind: 'page', anchorPageId: newId() };
      const notFresh = await snapshotFor(policyId, [binding('user', manager._id, 'manage')], { predecessor: first.policyRevision, scope: scope2 });
      expect((await insertHeadedPolicy(crowi, { policyId, scope: scope2, snapshotRef: notFresh })).kind).toBe('invalid-snapshot');
      const fresh = await snapshotFor(newId(), [binding('user', manager._id, 'manage')], { scope: scope2 });
      expect((await insertHeadedPolicy(crowi, { policyId: newId(), scope: scope2, snapshotRef: fresh })).kind).toBe('invalid-snapshot');
    });

    it('classifies concurrent same page inserts and persisted scope mismatches without raw duplicate errors', async () => {
      const scope: PolicyScopeInput = { kind: 'page', anchorPageId: newId() };
      const candidates = await Promise.all(
        Array.from({ length: 4 }, async () => {
          const policyId = newId();
          return { policyId, ref: await snapshotFor(policyId, [binding('user', manager._id, 'manage')], { scope }) };
        }),
      );
      const results = await Promise.all(candidates.map((c) => insertHeadedPolicy(crowi, { policyId: c.policyId, scope, snapshotRef: c.ref })));
      expect(results.filter((r) => r.kind === 'inserted')).toHaveLength(1);
      expect(await policies().countDocuments({ scopeKey: `page:${hexOf(scope.anchorPageId)}` })).toBe(1);

      const winner = results.find((r) => r.kind === 'inserted');
      if (winner?.kind !== 'inserted') throw new Error('winner');
      for (const result of results) {
        // Winners and losers alike report the primary re-read policy, never their own candidate id.
        expect(result.kind === 'invalid-snapshot' ? null : result.policy?._id.equals(winner.policy._id)).toBe(true);
        expect(result.kind).not.toBe('invalid-snapshot');
        expect(JSON.stringify(result)).not.toMatch(/E11000|duplicate key/);
      }
    });

    it('does not reuse a candidate snapshot for a different policy winner', async () => {
      const scope: PolicyScopeInput = { kind: 'page', anchorPageId: newId() };
      const winnerId = newId();
      const loserId = newId();
      const winnerRef = await snapshotFor(winnerId, [binding('user', manager._id, 'manage')], { scope });
      const loserRef = await snapshotFor(loserId, [binding('user', manager._id, 'read')], { scope });
      expect((await insertHeadedPolicy(crowi, { policyId: winnerId, scope, snapshotRef: winnerRef })).kind).toBe('inserted');

      const loser = await insertHeadedPolicy(crowi, { policyId: loserId, scope, snapshotRef: loserRef });
      expect(loser.kind).toBe('duplicate-scope');
      if (loser.kind !== 'duplicate-scope' || !loser.policy) throw new Error('unreachable');
      // The winner keeps its own snapshot: the loser's candidate never became the head.
      expect(loser.policy._id.equals(winnerId)).toBe(true);
      expect(loser.policy.headRevision).toBe(winnerRef.policyRevision);
      expect(await policies().countDocuments({ _id: loserId })).toBe(0);
    });
  });

  describe('reads', () => {
    it('returns the same frozen current policy including a null head on repeated reads', async () => {
      const head = await publishPolicy(crowi, [binding('user', manager._id, 'manage')]);
      const first = await readCurrentPolicy(crowi, head._id);
      const second = await readCurrentPolicy(crowi, head._id);
      expect(second).toEqual(first);
      expect(Object.isFrozen(first)).toBe(true);
      expect(Object.isFrozen(first?.headPrincipals)).toBe(true);
      expect(await readCurrentPolicy(crowi, newId())).toBeNull();

      await policies().updateOne({ _id: head._id }, { $set: { headRevision: null, headPrincipals: [] } });
      const nullHead = await readCurrentPolicy(crowi, head._id);
      expect(nullHead).toMatchObject({ headRevision: null, headPrincipals: [] });
      expect(await readCurrentPolicy(crowi, head._id)).toEqual(nullHead);
    });

    it('pins the issued current policy query to primary', async () => {
      const recorded = captureQueries();
      await readCurrentPolicy(crowi, newId());
      await readPolicyHeadsByPrincipals(crowi, { principalKeys: ['linkClaimant'] });
      recorded.restore();
      expect(recorded.records).toHaveLength(2);
      for (const record of recorded.records) expect(readPreferenceMode(record)).toBe('primary');
    });

    it('paginates principal-matching heads on primary by exclusive id with a default and maximum of two thousand forty eight while retaining null heads', async () => {
      const key = `user:${hexOf(manager._id)}` as PrincipalKey;
      const docs = Array.from({ length: 2100 }, (_, i) => {
        const anchor = newId();
        return {
          _id: newId(),
          scopeKey: `page:${hexOf(anchor)}`,
          anchorPageId: anchor,
          headRevision: i === 5 ? null : hexOf(newId()),
          authorizationEpoch: 1,
          headPrincipals: [key],
        };
      });
      await policies().insertMany(docs);

      const recorded = captureQueries();
      const first = await readPolicyHeadsByPrincipals(crowi, { principalKeys: [key] });
      recorded.restore();
      expect(first.items).toHaveLength(2048);
      expect(first.next).not.toBeNull();
      expect(readPreferenceMode(recorded.records[0])).toBe('primary');
      expect(recorded.records[0].filter).toMatchObject({ headPrincipals: { $in: [key] } });

      const second = await readPolicyHeadsByPrincipals(crowi, { principalKeys: [key], after: first.next as Types.ObjectId });
      expect(second.items).toHaveLength(52);
      expect(second.next).toBeNull();
      const ids = [...first.items, ...second.items].map((h) => hexOf(h._id));
      expect(new Set(ids).size).toBe(2100);
      expect(ids).toEqual([...ids].sort());
      // The null-head row is returned, not filtered out.
      expect([...first.items, ...second.items].filter((h) => h.headRevision === null)).toHaveLength(1);

      for (const limit of [2049, 0, -1, 2.5]) await expect(readPolicyHeadsByPrincipals(crowi, { principalKeys: [key], limit })).rejects.toThrow();
      expect(await readPolicyHeadsByPrincipals(crowi, { principalKeys: [] })).toEqual({ items: [], next: null });
    });
  });

  describe('root recovery', () => {
    it('returns predecessor unreadable instead of throwing for a root with a null head or missing grant rows and publishes the confirmed retry through swapHead with the matching expected revision', async () => {
      const rootHead = await publishPolicy(crowi, [binding('role', await everyoneId(), 'manage')], { kind: 'root' });

      for (const corrupt of ['null-head', 'missing-rows'] as const) {
        const head = (await readCurrentPolicy(crowi, rootHead._id)) as NonNullable<Awaited<ReturnType<typeof readCurrentPolicy>>>;
        if (corrupt === 'null-head') await policies().updateOne({ _id: head._id }, { $set: { headRevision: null, headPrincipals: [] } });
        else await grants().deleteMany({ policyId: head._id });

        const validation = await validatePageAccessBindings(crowi, [binding('user', manager._id, 'manage'), binding('role', await everyoneId(), 'manage')]);
        if (validation.kind !== 'ok') throw new Error('bindings');
        const policyRevision = hexOf(newId()) as LowercaseObjectIdHex;
        const expectedHeadRevision = corrupt === 'null-head' ? null : head.headRevision;
        const attempt = {
          policyId: head._id,
          policyRevision,
          ownerOperationId: newId(),
          expectedHeadRevision,
          bindings: validation.bindings,
          scope: { kind: 'root' } as const,
        };

        // Unreadable predecessor: a controlled confirmation request, never a throw, and no manifest is claimed.
        const required = await createSnapshot(crowi, { ...attempt, confirmation: { destructive: false } });
        expect(required).toEqual({ kind: 'destructive-confirmation-required', digest: validation.digest, reason: 'predecessor-unreadable' });
        expect(await manifests().countDocuments({ policyId: head._id, policyRevision })).toBe(0);

        const confirmed = await createSnapshot(crowi, {
          ...attempt,
          confirmation: { destructive: true, digest: validation.digest, reason: 'predecessor-unreadable' },
        });
        if (confirmed.kind !== 'complete') throw new Error('confirmed snapshot');
        expect(await swapHead(crowi, head._id, expectedHeadRevision, confirmed.ref)).toBe('ok');
        const repaired = await readCurrentPolicy(crowi, head._id);
        expect(repaired?.headRevision).toBe(policyRevision);
        expect(await readCurrentPolicyGrants(crowi, repaired as never)).toHaveLength(2);
        // The repair published exactly what was confirmed, not the default.
        expect((await readCurrentPolicyGrants(crowi, repaired as never)).some((b) => b.principalType === 'user')).toBe(true);
      }
    });
  });

  describe('root bootstrap crash and health', () => {
    const rootBindings = async () => {
      const validation = await validatePageAccessBindings(crowi, [binding('role', await everyoneId(), 'manage')]);
      if (validation.kind !== 'ok') throw new Error('bindings');
      return validation;
    };

    /** A complete, unowned, unpublished root snapshot: exactly what a boot that crashed after `complete` leaves behind. */
    const orphanRootSnapshot = async () => {
      const validation = await rootBindings();
      const result = await createConfirmedSnapshot(crowi, {
        policyId: newId(),
        policyRevision: hexOf(newId()) as LowercaseObjectIdHex,
        ownerOperationId: null,
        expectedHeadRevision: null,
        bindings: validation.bindings,
        scope: { kind: 'root' },
      });
      if (result.kind !== 'complete') throw new Error(`orphan snapshot ${result.kind}`);
      return result.ref;
    };

    it('creates a new root candidate after complete then crash and never adopts multiple orphan candidates', async () => {
      const orphans = [await orphanRootSnapshot(), await orphanRootSnapshot()];
      // No root policy row exists, only two complete unpublished candidates from earlier crashed boots.
      expect(await policies().countDocuments({ scopeKey: 'root' })).toBe(0);

      // A boot that itself crashes between `complete` and the publish leaves one more orphan.
      jest.spyOn(policyModule, 'insertHeadedPolicy').mockRejectedValueOnce(new Error('simulated crash after complete'));
      await expect(ensureAccessPolicyBootstrap(crowi)).rejects.toThrow('simulated crash after complete');
      expect(await policies().countDocuments({ scopeKey: 'root' })).toBe(0);
      expect(await manifests().countDocuments({ state: 'complete' })).toBe(3);

      // The next boot publishes a fresh candidate: none of the orphans is adopted or resumed.
      await ensureAccessPolicyBootstrap(crowi);
      const root = await readPolicyByScope(crowi, { kind: 'root' });
      const orphanRevisions = orphans.map((o) => o.policyRevision);
      const orphanPolicyIds = orphans.map((o) => hexOf(o.policyId));
      expect(root?.headRevision).not.toBeNull();
      expect(orphanRevisions).not.toContain(root?.headRevision);
      expect(orphanPolicyIds).not.toContain(hexOf(root?._id as Types.ObjectId));
      // The orphans stay complete and unreachable for garbage collection; the healthy root reads cleanly.
      expect(await manifests().countDocuments({ state: 'complete' })).toBe(4);
      for (const orphan of orphans)
        expect(await manifests().findOne({ policyId: orphan.policyId })).toMatchObject({ state: 'complete', ownerOperationId: null });
      expect(await readCurrentPolicyGrants(crowi, root as never)).toHaveLength(1);
    });

    it('restarts a null owner root boot with a new policy id and revision and leaves the complete unpublished candidate orphaned for garbage collection', async () => {
      jest.spyOn(policyModule, 'insertHeadedPolicy').mockRejectedValueOnce(new Error('simulated crash after complete'));
      await expect(ensureAccessPolicyBootstrap(crowi)).rejects.toThrow('simulated crash after complete');
      const orphan = await manifests().findOne({ state: 'complete', ownerOperationId: null });
      expect(orphan).not.toBeNull();
      expect(await policies().countDocuments({})).toBe(0);
      jest.restoreAllMocks();

      await ensureAccessPolicyBootstrap(crowi);
      const root = await readPolicyByScope(crowi, { kind: 'root' });
      // A new policy id and a new revision: nothing of the crashed boot was reused.
      expect(hexOf(root?._id as Types.ObjectId)).not.toBe(hexOf(orphan?.policyId as Types.ObjectId));
      expect(root?.headRevision).not.toBe(orphan?.policyRevision);
      // The complete unpublished candidate is still there, orphaned.
      expect(await manifests().findOne({ policyId: orphan?.policyId })).toMatchObject({ state: 'complete', policyRevision: orphan?.policyRevision });
      expect(await grants().countDocuments({ policyId: orphan?.policyId })).toBe(1);

      // Replaying the orphan's identity is refused: an unowned snapshot is never resumed.
      const validation = await rootBindings();
      const replay = await createConfirmedSnapshot(crowi, {
        policyId: orphan?.policyId,
        policyRevision: orphan?.policyRevision,
        ownerOperationId: null,
        expectedHeadRevision: null,
        bindings: validation.bindings,
        scope: { kind: 'root' },
      });
      expect(replay).toEqual({ kind: 'conflict', reason: 'null-owner-no-resume' });
    });

    it('leaves preexisting null or incomplete heads untouched and denied', async () => {
      await ensureAccessPolicyBootstrap(crowi);
      const warnings: { message: string; data?: Record<string, unknown> }[] = [];
      jest.spyOn(loggerModule, 'createLogger').mockImplementation(() => ({
        debug: () => undefined,
        info: () => undefined,
        warn: (message: string, data?: Record<string, unknown>) => {
          warnings.push({ message, data });
        },
        error: () => undefined,
      }));
      const root = (await policies().findOne({ scopeKey: 'root' })) as { _id: Types.ObjectId };

      const corruptions: [string, () => Promise<void>][] = [
        ['null-head', async () => void (await policies().updateOne({ _id: root._id }, { $set: { headRevision: null } }))],
        ['manifest-incomplete', async () => void (await manifests().updateOne({ policyId: root._id }, { $set: { state: 'writing' } }))],
        ['count-mismatch', async () => void (await grants().deleteMany({ policyId: root._id }))],
      ];
      for (const [code, corrupt] of corruptions) {
        await ensureAccessPolicyBootstrap(crowi); // a healthy baseline before each corruption (idempotent)
        const pristine = await policies().findOne({ _id: root._id });
        const pristineManifests = await manifests().find({ policyId: root._id }).toArray();
        const pristineGrants = await grants().find({ policyId: root._id }).toArray();
        warnings.length = 0;
        await corrupt();
        const corrupted = await policies().findOne({ _id: root._id });
        const corruptedManifests = await manifests().find({ policyId: root._id }).toArray();
        const corruptedGrants = await grants().find({ policyId: root._id }).toArray();

        // The boot never repairs: every row is byte-identical to what it found, and nothing new is written.
        await ensureAccessPolicyBootstrap(crowi);
        expect(await policies().findOne({ _id: root._id })).toEqual(corrupted);
        expect(await manifests().find({ policyId: root._id }).toArray()).toEqual(corruptedManifests);
        expect(await grants().find({ policyId: root._id }).toArray()).toEqual(corruptedGrants);
        expect(await policies().countDocuments({})).toBe(1);
        expect(await manifests().countDocuments({})).toBe(1);

        // It reports the policy id and the health code, nothing else, and the head is denied to readers.
        const warning = warnings.find((w) => w.message.includes('root access policy is unusable'));
        expect({ code, warning: warning?.data }).toEqual({ code, warning: { policyId: hexOf(root._id), code } });
        const head = await readCurrentPolicy(crowi, root._id);
        await expect(readCurrentPolicyGrants(crowi, head as never)).rejects.toMatchObject({ code });

        // Put the pristine rows back for the next corruption.
        await policies().replaceOne({ _id: root._id }, pristine as never);
        await manifests().deleteMany({ policyId: root._id });
        if (pristineManifests.length > 0) await manifests().insertMany(pristineManifests as never);
        await grants().deleteMany({ policyId: root._id });
        if (pristineGrants.length > 0) await grants().insertMany(pristineGrants as never);
      }
    });
  });
});

describe('read budgets', () => {
  const freshBudget = (over: Partial<AuthorizationReadBudget> = {}): AuthorizationReadBudget => ({ deadline: Date.now() + 60_000, maxTimeMS: 2_000, ...over });

  beforeEach(async () => {
    await clearCollections('pageaccesspolicies', 'pageaccessgrants', 'pageaccesssnapshotmanifests');
  });

  afterEach(async () => {
    await clearCollections('pageaccesspolicies', 'pageaccessgrants', 'pageaccesssnapshotmanifests');
  });

  const seedPolicy = async () => {
    const user = await makeUser(crowi);
    const anchor = newId();
    const policy = await publishPolicy(crowi, [binding('user', user._id, 'manage')], { kind: 'page', anchorPageId: anchor });
    return { user, anchor, policy };
  };

  it('AC-10: every budgeted policy reader sets maxTimeMS no larger than the budget, and none is set without a budget', async () => {
    const { user, anchor, policy } = await seedPolicy();
    const key = `user:${hexOf(user._id)}` as PrincipalKey;
    const calls: Array<(budget?: AuthorizationReadBudget) => Promise<unknown>> = [
      (b) => readCurrentPolicy(crowi, policy._id, b),
      (b) => readPolicyByScope(crowi, { kind: 'page', anchorPageId: anchor }, b),
      (b) => readPageScopePoliciesByAnchors(crowi, [anchor], b),
      (b) => readPolicyHeadsByPrincipals(crowi, { principalKeys: [key] }, b),
    ];
    for (const call of calls) {
      const budgeted = captureQueries();
      await call(freshBudget({ maxTimeMS: 1_500 }));
      budgeted.restore();
      const ms = budgeted.records[0].options.maxTimeMS as number;
      expect(ms).toBeGreaterThan(0);
      expect(ms).toBeLessThanOrEqual(1_500);

      const plain = captureQueries();
      await call();
      plain.restore();
      expect(plain.records[0].options.maxTimeMS).toBeUndefined();
    }
  });

  it('AC-10: a passed deadline or an aborted signal refuses the read before any query', async () => {
    const { anchor, policy } = await seedPolicy();
    const expired = freshBudget({ deadline: Date.now() - 1 });
    const aborted = freshBudget({ signal: AbortSignal.abort() });
    for (const budget of [expired, aborted]) {
      const queries = captureQueries();
      await expect(readCurrentPolicy(crowi, policy._id, budget)).rejects.toBeInstanceOf(AuthorizationReadBudgetExceededError);
      await expect(readPolicyByScope(crowi, { kind: 'page', anchorPageId: anchor }, budget)).rejects.toBeInstanceOf(AuthorizationReadBudgetExceededError);
      await expect(readPageScopePoliciesByAnchors(crowi, [anchor], budget)).rejects.toBeInstanceOf(AuthorizationReadBudgetExceededError);
      queries.restore();
      expect(queries.records).toEqual([]);
    }
  });

  it('AC-10: a driver MaxTimeMSExpired becomes a budget error, not an operational one', async () => {
    const { policy } = await seedPolicy();
    const { failQueriesOf } = await import('src/test/authorization-fixtures');
    const { default: mongoose } = await import('mongoose');
    const failing = failQueriesOf('PageAccessPolicy', new mongoose.mongo.MongoServerError({ message: 'operation exceeded time limit', code: 50 }));
    await expect(readCurrentPolicy(crowi, policy._id, freshBudget())).rejects.toBeInstanceOf(AuthorizationReadBudgetExceededError);
    failing.restore();
  });

  it('AC-10: grant and manifest readers carry the budget and bound the grant query by the manifest count', async () => {
    const { policy } = await seedPolicy();
    const head = (await readCurrentPolicy(crowi, policy._id)) as policyModule.PolicySnapshotHead;
    const ref = { policyId: head._id, policyRevision: head.headRevision as LowercaseObjectIdHex };

    const budgeted = captureQueries();
    const view = await readSnapshotManifest(crowi, ref, freshBudget());
    const bindings = await readVerifiedSnapshotGrants(crowi, ref, freshBudget());
    const current = await readCurrentPolicyGrants(crowi, head, freshBudget());
    budgeted.restore();
    expect(view?.state).toBe('complete');
    expect(current).toEqual(bindings);
    expect(budgeted.records.length).toBeGreaterThanOrEqual(5);
    for (const record of budgeted.records) expect(record.options.maxTimeMS).toBeGreaterThan(0);
    const grantFinds = budgeted.records.filter((r) => r.model === 'PageAccessGrant');
    expect(grantFinds.length).toBe(2);
    for (const record of grantFinds) expect(record.options.limit).toBe((view?.bindingCount ?? 0) + 1);

    const plain = captureQueries();
    await readVerifiedSnapshotGrants(crowi, ref);
    plain.restore();
    for (const record of plain.records) expect(record.options.maxTimeMS).toBeUndefined();
  });
});
