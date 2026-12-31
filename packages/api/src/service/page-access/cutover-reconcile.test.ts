import { Types } from 'mongoose';
import { beginCutoverEvidence, readActivationAndCutover, recordCutoverReconciliation } from 'src/models/authorization-activation-state';
import { readCurrentPolicy, readPolicyByScope } from 'src/models/page-access-policy';
import { clearCollections, collectionOf, hexOf, makeUser, newId, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import { applyById, CUTOVER_IDS, resetCutover } from 'src/test/cutover-fixtures';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';
import { checkCutoverReadiness, isReconciliationClean, reconcileLegacyAccess } from './cutover-reconcile';
import * as cutoverSearch from './cutover-search';
import { CutoverError } from './cutover-state';
import { listBackfillConfirmations, runLegacyAccessBackfill } from './legacy-access-backfill';
import { ensureUserHomeAccess } from './user-home-access';

/**
 * R: the read-only reconciliation of the migrated state against the legacy ACLs, and the evidence a prepare run records
 * from it. Each case starts from an empty Page collection, the boot root policy only and no actor state.
 */

const pages = () => collectionOf('pages');
const SUSPENDED = 3;
let seq = 0;
const nextPath = (label: string) => `/reconcile/${label}-${Date.now().toString(36)}-${seq++}`;

const insert = async (fields: Record<string, unknown>): Promise<Types.ObjectId> => {
  const _id = newId();
  await pages().insertOne({ path: nextPath('p'), redirectTo: null, status: 'published', updatedAt: new Date('2026-01-01T00:00:00Z'), ...fields, _id });
  return _id;
};

const rowOf = async (id: Types.ObjectId) => (await pages().findOne({ _id: id })) as Record<string, unknown> & { _id: Types.ObjectId };

async function resetWorld(): Promise<void> {
  await crowi.drainSideEffects();
  await pages().deleteMany({});
  await resetNonRootPolicies();
  await clearCollections('userauthorizationstates', 'pagelinkclaims', 'rolememberships');
  await resetCutover(crowi);
}

describe('cutover reconciliation', () => {
  let creator: { _id: Types.ObjectId };
  let member: { _id: Types.ObjectId };

  beforeEach(async () => {
    await resetWorld();
    creator = await makeUser(crowi);
    member = await makeUser(crowi);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await resetWorld();
  });

  // Case: AC-15
  describe('非null pointerでもwrong bindings/topologyを検出、manifest/head破損、未参照snapshot/dormant/等価headのmanagerゼロは情報だけ、同世代以上の不整合relationとstateなしpresent relationを差分計数、全grant件数', () => {
    it('finds a wrong head and a wrong authorization path behind a pointer that is set', async () => {
      const owner = await insert({ grant: 4, creator: creator._id, grantedUsers: [creator._id] });
      const publicPage = await insert({ grant: 1, creator: creator._id });
      expect(isReconciliationClean(await runLegacyAccessBackfill(crowi))).toBe(true);

      const root = await readPolicyByScope(crowi, { kind: 'root' });
      await pages().updateOne({ _id: owner }, { $set: { effectiveAccessPolicyId: root?._id } });
      await pages().updateOne({ _id: publicPage }, { $set: { authorizationPath: '/somewhere-else' } });
      const result = await reconcileLegacyAccess(crowi);
      expect(result.counts.binding).toBeGreaterThanOrEqual(1);
      expect(result.counts.topology).toBeGreaterThanOrEqual(1);
      expect(result.samples).toEqual(
        expect.arrayContaining([
          { id: hexOf(owner), code: 'binding' },
          { id: hexOf(publicPage), code: 'topology' },
        ]),
      );
    });

    it('counts every grant form it covers and reports a broken head manifest as malformed', async () => {
      const forms = [{}, { grant: null }, { grant: 0 }, { grant: 1 }, { grant: 2 }, { grant: 3 }, { grant: 4 }];
      const ids: Types.ObjectId[] = [];
      for (const form of forms) ids.push(await insert({ creator: creator._id, grantedUsers: [creator._id, member._id], ...form }));
      const migrated = await runLegacyAccessBackfill(crowi);
      expect(isReconciliationClean(migrated)).toBe(true);
      expect(migrated.source.pageCount).toBe(forms.length);

      const ownerRow = await rowOf(ids[6]);
      const head = await readCurrentPolicy(crowi, ownerRow.effectiveAccessPolicyId as Types.ObjectId);
      await collectionOf('pageaccesssnapshotmanifests').deleteMany({ policyId: head?._id });
      const broken = await reconcileLegacyAccess(crowi);
      expect(broken.counts.malformed).toBeGreaterThanOrEqual(1);
      expect(broken.samples.map((sample) => sample.id)).toEqual(expect.arrayContaining([hexOf(head?._id as Types.ObjectId)]));
    });

    it('reports an unreferenced snapshot, a dormant principal and a confirmed manager-less Page apart from the differences', async () => {
      const gone = await makeUser(crowi, { status: SUSPENDED });
      const managerless = await insert({ grant: 4, creator: gone._id, grantedUsers: [gone._id] });
      await insert({ grant: 3, creator: creator._id, grantedUsers: [creator._id, gone._id] });
      const listed = await listBackfillConfirmations(crowi, { cursor: null, simulatedAnchors: new Map() });
      const entry = listed.items.find((item) => item.pageId === hexOf(managerless));
      expect(isReconciliationClean(await runLegacyAccessBackfill(crowi, [entry as never]))).toBe(true);

      // A snapshot that no head names: what an interrupted producer leaves behind.
      const manifest = await collectionOf('pageaccesssnapshotmanifests').findOne({});
      await collectionOf('pageaccesssnapshotmanifests').insertOne({ ...manifest, _id: newId(), policyRevision: hexOf(newId()) });

      const result = await reconcileLegacyAccess(crowi);
      expect(isReconciliationClean(result)).toBe(true);
      expect(result.orphanSnapshots).toBeGreaterThanOrEqual(1);
      expect(result.retained.dormantPrincipals).toBeGreaterThanOrEqual(1);
      expect(result.retained.managerlessPages).toBe(1);
    });

    it('counts a relation row at or above the actor generation and a present row with no actor state as relation differences', async () => {
      await insert({ grant: 2, creator: creator._id, grantedUsers: [creator._id, member._id] });
      expect(isReconciliationClean(await runLegacyAccessBackfill(crowi))).toBe(true);
      const state = await collectionOf('userauthorizationstates').findOne({ userId: member._id });
      const stranger = newId();
      await collectionOf('pagelinkclaims').insertOne({ pageId: newId(), userId: stranger, present: true, actorGeneration: 0, createdAt: new Date() });
      await collectionOf('pagelinkclaims').insertOne({
        pageId: newId(),
        userId: member._id,
        present: true,
        actorGeneration: Number(state?.generation ?? 0) + 3,
        createdAt: new Date(),
      });
      const result = await reconcileLegacyAccess(crowi);
      expect(result.counts.relation).toBe(2);
      expect(result.samples).toEqual(
        expect.arrayContaining([
          { id: hexOf(stranger), code: 'relation' },
          { id: hexOf(member._id), code: 'relation' },
        ]),
      );
    });
  });

  describe('a user page policy that follows the default', () => {
    it('is no binding difference from the legacy ACL once the wiki is on the model', async () => {
      const { username } = (await crowi.model('User').findById(creator._id).select('username').lean<{ username: string }>().exec()) as { username: string };
      const home = await insert({ path: `/user/${username}`, grant: 1, creator: creator._id, revision: newId() });
      await insert({ path: `/user/${username}/notes`, grant: 1, creator: creator._id, revision: newId() });
      expect(isReconciliationClean(await runLegacyAccessBackfill(crowi))).toBe(true);

      await enableArmsForTest('page-marker-producers');
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      crowi.authorizationInvalidation = { publish: async () => undefined } as never;
      try {
        expect(await ensureUserHomeAccess(crowi, username)).toEqual({ state: 'done' });
        const head = await readCurrentPolicy(crowi, (await rowOf(home)).effectiveAccessPolicyId as Types.ObjectId);
        expect(head?.headPrincipals).toContain('followsDefault');

        const result = await reconcileLegacyAccess(crowi);
        expect(result.counts.binding).toBe(0);
        expect(result.counts.malformed).toBe(0);
      } finally {
        crowi.authorizationInvalidation = null;
        setRequestAuthorityForTests(crowi, null);
        await resetArmsForTest();
        await clearCollections('authorizationoperations');
        await collectionOf('pointeroperationgates' as never).deleteMany({});
      }
    });
  });

  // Case: AC-16
  describe('新run incomplete、両driverのalias読取失敗を含むindex失敗でevidence未完・切替拒否、ack前停止/最終scan失敗、same timestamp ACL変更、source/target変更、古いrun CAS拒否', () => {
    const toFrozen = async () => {
      await insert({ grant: 1, creator: creator._id });
      await insert({ grant: 2, creator: creator._id, grantedUsers: [creator._id, member._id] });
      for (const id of [CUTOVER_IDS.backfill, CUTOVER_IDS.compare, CUTOVER_IDS.freeze]) await applyById(crowi, id);
    };
    const evidence = async () => (await readActivationAndCutover(crowi)).cutover.evidence;

    it('leaves a new run incomplete when the index barrier fails, and the cutover and readiness refuse it', async () => {
      await toFrozen();
      for (const reason of ['alias-read-failed-elasticsearch', 'alias-read-failed-opensearch']) {
        const barrier = jest.spyOn(cutoverSearch, 'runCutoverSearchBarrier').mockRejectedValueOnce(new CutoverError('search-barrier-failed', { reason }));
        const before = await evidence();
        await expect(applyById(crowi, CUTOVER_IDS.prepare)).rejects.toMatchObject({ code: 'search-barrier-failed' });
        barrier.mockRestore();
        const after = await evidence();
        expect(after).toMatchObject({ complete: false, afterIndexZero: false, index: null });
        expect(after?.runId).not.toBe(before?.runId);
        expect(await checkCutoverReadiness(crowi)).toBe(false);
      }
      await expect(applyById(crowi, CUTOVER_IDS.cutover)).rejects.toMatchObject({ code: 'cutover-order-invalid' });
    });

    it('records nothing complete when the run stops before the acknowledgement or its last scan fails', async () => {
      await toFrozen();
      jest.spyOn(cutoverSearch, 'runCutoverSearchBarrier').mockRejectedValueOnce(new Error('process stopped'));
      await expect(applyById(crowi, CUTOVER_IDS.prepare)).rejects.toMatchObject({ code: 'cutover-not-ready' });
      expect(await evidence()).toMatchObject({ complete: false });

      const reconcile = await import('./cutover-reconcile');
      const real = reconcile.reconcileLegacyAccess;
      let calls = 0;
      jest.spyOn(reconcile, 'reconcileLegacyAccess').mockImplementation(async (c) => {
        calls += 1;
        if (calls === 2) throw new Error('scan failed: mongodb://user:secret@db');
        return real(c);
      });
      await expect(applyById(crowi, CUTOVER_IDS.prepare)).rejects.toMatchObject({ code: 'cutover-not-ready' });
      expect(await evidence()).toMatchObject({ complete: false });
    });

    it('refuses to complete when an ACL changes under the same timestamp, or the source changes, between the two scans', async () => {
      await toFrozen();
      const [restricted] = await pages().find({ grant: 2 }).toArray();
      const updatedAt = restricted.updatedAt;
      const real = cutoverSearch.runCutoverSearchBarrier;
      jest.spyOn(cutoverSearch, 'runCutoverSearchBarrier').mockImplementationOnce(async (c, runId) => {
        await pages().updateOne({ _id: restricted._id }, { $set: { grantedUsers: [creator._id], updatedAt } });
        return real(c, runId);
      });
      await expect(applyById(crowi, CUTOVER_IDS.prepare)).rejects.toMatchObject({ code: 'cutover-not-ready' });
      expect(await evidence()).toMatchObject({ complete: false });
      await pages().updateOne({ _id: restricted._id }, { $set: { grantedUsers: [creator._id, member._id], updatedAt } });

      // A source field that is not an ACL still changes what was read: the two scans no longer observe the same source.
      jest.spyOn(cutoverSearch, 'runCutoverSearchBarrier').mockImplementationOnce(async (c, runId) => {
        await pages().updateOne({ _id: restricted._id }, { $set: { contentType: 'markdown', updatedAt } });
        return real(c, runId);
      });
      await expect(applyById(crowi, CUTOVER_IDS.prepare)).rejects.toMatchObject({ code: 'cutover-not-ready' });
      expect(await evidence()).toMatchObject({ complete: false });

      // Untouched, the same prepare completes and readiness agrees.
      await applyById(crowi, CUTOVER_IDS.prepare);
      expect(await evidence()).toMatchObject({ complete: true, afterIndexZero: true });
      expect(await checkCutoverReadiness(crowi)).toBe(true);
    });

    it('refuses the evidence write of a run that is no longer the current one', async () => {
      await toFrozen();
      await applyById(crowi, CUTOVER_IDS.prepare);
      const recorded = await evidence();
      const { cutover } = await readActivationAndCutover(crowi);
      // A newer run replaced it; the old run's record is a compare-and-set miss.
      await beginCutoverEvidence(crowi, { expectedVersion: cutover.version, runId: 'a'.repeat(32), startedAt: new Date() });
      await expect(
        recordCutoverReconciliation(crowi, { expectedVersion: cutover.version, runId: recorded?.runId as string, evidence: recorded as never }),
      ).rejects.toMatchObject({ code: 'cutover-conflict' });
      expect(await evidence()).toMatchObject({ complete: false });
    });
  });
});
