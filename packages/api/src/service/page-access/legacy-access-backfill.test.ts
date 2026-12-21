import mongoose, { Types } from 'mongoose';
import { ensureActivationRow, readActivationAndCutover } from 'src/models/authorization-activation-state';
import * as grantModule from 'src/models/page-access-grant';
import { readCurrentPolicy, readPolicyByScope } from 'src/models/page-access-policy';
import { readUserAuthorizationState } from 'src/models/user-authorization-state';
import { authorizePageRead } from 'src/service/page-authorization-read';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import {
  claimPageFor,
  clearCollections,
  collectionOf,
  hexOf,
  joinRole,
  makeRole,
  makeUser,
  newId,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { applyById, CUTOVER_IDS, resetCutover } from 'src/test/cutover-fixtures';
import { crowi } from 'src/test/setup';
import { isReconciliationClean, readEveryoneHex, reconcileLegacyAccess, verifiedHeadDigest } from './cutover-reconcile';
import { listBackfillConfirmations, runLegacyAccessBackfill } from './legacy-access-backfill';
import * as policyBindings from './policy-bindings';
import { deriveLegacyAccessTarget, validateLegacyPageAccessBindings, validatePageAccessBindings } from './policy-bindings';

/**
 * B: the legacy ACL backfill against a real test database. Every case starts from no Page, the boot root policy only,
 * and no actor state, so the whole database is what the backfill walks.
 */

const pages = () => collectionOf('pages');
const SUSPENDED = 3;
const ACTIVE = 2;

let seq = 0;
const nextPath = (label: string) => `/backfill/${label}-${Date.now().toString(36)}-${seq++}`;

async function resetWorld(): Promise<void> {
  await crowi.drainSideEffects();
  await pages().deleteMany({});
  await resetNonRootPolicies();
  await clearCollections('userauthorizationstates', 'pagelinkclaims', 'rolememberships');
  await resetCutover(crowi);
}

const insert = async (fields: Record<string, unknown>): Promise<Types.ObjectId> => {
  const _id = (fields._id as Types.ObjectId | undefined) ?? newId();
  await pages().insertOne({ path: nextPath('p'), redirectTo: null, status: 'published', ...fields, _id });
  return _id;
};

const rowOf = async (id: Types.ObjectId) => (await pages().findOne({ _id: id })) as Record<string, unknown> & { _id: Types.ObjectId };

/** The canonical bindings of the head a Page points at, as `[principalType, principalId, level]` tuples. */
async function bindingsOf(pageId: Types.ObjectId): Promise<string[][] | null> {
  const row = await rowOf(pageId);
  if (!(row.effectiveAccessPolicyId instanceof Types.ObjectId)) return null;
  const head = await readCurrentPolicy(crowi, row.effectiveAccessPolicyId);
  if (!head) return null;
  return (await grantModule.readCurrentPolicyGrants(crowi, head)).map((b) => [b.principalType, b.principalId, b.level]);
}

const rootId = async () => (await readPolicyByScope(crowi, { kind: 'root' }))?._id as Types.ObjectId;

describe('legacy access backfill', () => {
  let everyoneHex: string;

  beforeAll(async () => {
    everyoneHex = (await readEveryoneHex(crowi)) as string;
  });

  beforeEach(async () => {
    await resetWorld();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    setRequestAuthorityForTests(crowi, null);
    await resetWorld();
  });

  describe('the activation row', () => {
    const stored = (name: Parameters<typeof collectionOf>[0]) => collectionOf(name).find({}).sort({ _id: 1 }).toArray();
    const snapshot = async () => ({
      pages: await stored('pages'),
      policies: await stored('pageaccesspolicies'),
      actors: await stored('userauthorizationstates'),
      claims: await stored('pagelinkclaims'),
      activation: await stored('authorizationactivationstates'),
    });

    it('refuses before any write when the activation row is missing and policy data exists', async () => {
      const { publishPolicy, binding, pageUnder } = await import('src/test/authorization-fixtures');
      const creator = await makeUser(crowi);
      const member = await makeUser(crowi);

      // (a) a restricted Page with its own policy: its legacy ACL is the public default of a model-born Page.
      const ownId = newId();
      const own = await publishPolicy(crowi, [binding('user', creator._id, 'manage')], { kind: 'page', anchorPageId: ownId });
      await pageUnder(own, { _id: ownId, path: nextPath('own'), creator: creator._id });

      // (b) a public child created under a restricted ancestor, naming the ancestor's policy.
      const base = nextPath('ancestor');
      const ancestorId = newId();
      const ancestor = await publishPolicy(crowi, [binding('user', creator._id, 'manage')], { kind: 'page', anchorPageId: ancestorId });
      await pageUnder(ancestor, { _id: ancestorId, path: base, grant: 4, creator: creator._id, grantedUsers: [creator._id] });
      await pageUnder(ancestor, { path: `${base}/child`, creator: creator._id });

      // (c) a link claim no legacy ACL gives.
      await claimPageFor(crowi, member._id, ownId);

      const before = await snapshot();
      expect(before.activation).toEqual([]);
      await expect(runLegacyAccessBackfill(crowi)).rejects.toMatchObject({
        code: 'cutover-state-corrupt',
        detail: { reason: 'activation-row-missing' },
      });
      expect(await snapshot()).toEqual(before);
    });

    it('creates an all-off row on a legacy database and still converges a changed grant', async () => {
      const owner = await makeUser(crowi);
      const pageId = await insert({ grant: 4, creator: owner._id, grantedUsers: [owner._id] });
      expect(await stored('authorizationactivationstates')).toEqual([]);

      expect(isReconciliationClean(await runLegacyAccessBackfill(crowi))).toBe(true);
      expect(await stored('authorizationactivationstates')).toHaveLength(1);
      const activation = await readActivationAndCutover(crowi);
      expect(Object.values(activation.arms)).toEqual([false, false, false]);
      expect(activation.cutover).toMatchObject({ mode: 'legacy', version: 0 });

      const policyId = (await rowOf(pageId)).effectiveAccessPolicyId as Types.ObjectId;
      const head = (await readCurrentPolicy(crowi, policyId))?.headRevision;
      const other = await makeUser(crowi);
      await pages().updateOne({ _id: pageId }, { $set: { grantedUsers: [owner._id, other._id] } });
      expect(isReconciliationClean(await runLegacyAccessBackfill(crowi))).toBe(true);
      expect((await readCurrentPolicy(crowi, policyId))?.headRevision).not.toBe(head);
      expect((await bindingsOf(pageId))?.map((b) => b[1]).sort()).toEqual([hexOf(owner._id), hexOf(other._id)].sort());
    });
  });

  // Case: AC-3 — the meaning of every legacy grant.
  describe('missing/null/数値0/PUBLIC/OWNER/SPECIFIED/RESTRICTED、0はPUBLICと同じbindings・claimsなしで再実行も不変、未知値拒否、配列重複、非creator OWNER、creatorの明示binding', () => {
    it('derives everyone:manage for every public form, users:manage for OWNER and SPECIFIED, and the creator plus link claimants for RESTRICTED', () => {
      const creator = newId();
      const other = newId();
      const everyone = [['role', everyoneHex, 'manage']];
      for (const grant of [undefined, null, 0, 1]) {
        const target = deriveLegacyAccessTarget(grant === undefined ? {} : { grant }, everyoneHex);
        expect(target.kind === 'ok' && target.bindings.map((b) => [b.principalType, b.principalId, b.level])).toEqual(everyone);
        expect(target.kind === 'ok' && target.claimants).toEqual([]);
      }
      for (const grant of [3, 4]) {
        const target = deriveLegacyAccessTarget({ grant, creator, grantedUsers: [other, other, creator] }, everyoneHex);
        expect(target.kind === 'ok' && target.bindings.map((b) => `${b.principalId}:${b.level}`).sort()).toEqual(
          [`${hexOf(creator)}:manage`, `${hexOf(other)}:manage`].sort(),
        );
      }
      const restricted = deriveLegacyAccessTarget({ grant: 2, creator, grantedUsers: [creator, other, other] }, everyoneHex);
      expect(restricted).toMatchObject({ kind: 'ok', claimants: [hexOf(other)] });
      expect(restricted.kind === 'ok' && restricted.bindings.map((b) => [b.principalType, b.level])).toEqual(
        expect.arrayContaining([
          ['user', 'manage'],
          ['linkClaimant', 'edit'],
        ]),
      );
      expect(deriveLegacyAccessTarget({ grant: 7, creator }, everyoneHex)).toEqual({ kind: 'blocked', code: 'unknown-grant' });
      expect(deriveLegacyAccessTarget({ grant: 4 }, everyoneHex)).toEqual({ kind: 'blocked', code: 'creator-missing' });
    });

    it('points every public form at the inherited root, gives OWNER and RESTRICTED their own policies and claims, and a re-run changes nothing', async () => {
      const creator = await makeUser(crowi);
      const member = await makeUser(crowi);
      const publicIds = [await insert({}), await insert({ grant: null }), await insert({ grant: 0 }), await insert({ grant: 1 })];
      const owner = await insert({ grant: 4, creator: creator._id, grantedUsers: [creator._id, member._id] });
      const restricted = await insert({ grant: 2, creator: creator._id, grantedUsers: [creator._id, member._id, member._id] });
      const unknown = await insert({ grant: 7, creator: creator._id });

      const result = await runLegacyAccessBackfill(crowi);
      const root = await rootId();
      for (const id of publicIds) expect(String((await rowOf(id)).effectiveAccessPolicyId)).toBe(String(root));
      expect((await bindingsOf(owner))?.map((b) => `${b[1]}:${b[2]}`).sort()).toEqual([`${hexOf(creator._id)}:manage`, `${hexOf(member._id)}:manage`].sort());
      expect(await bindingsOf(restricted)).toEqual(
        expect.arrayContaining([
          ['linkClaimant', '*', 'edit'],
          ['user', hexOf(creator._id), 'manage'],
        ]),
      );
      expect((await readUserAuthorizationState(crowi, member._id)).claims.map((c) => String(c.pageId))).toEqual([String(restricted)]);
      expect((await readUserAuthorizationState(crowi, creator._id)).claims).toEqual([]);
      expect((await rowOf(unknown)).effectiveAccessPolicyId).toBeUndefined();
      expect(result.counts.malformed).toBeGreaterThanOrEqual(1);
      expect(result.samples).toContainEqual({ id: hexOf(unknown), code: 'malformed' });

      // The same run again leaves every pointer, generation, head and claim generation where it was.
      const before = await Promise.all([...publicIds, owner, restricted].map(rowOf));
      const memberGeneration = (await readUserAuthorizationState(crowi, member._id)).generation;
      await runLegacyAccessBackfill(crowi);
      const after = await Promise.all([...publicIds, owner, restricted].map(rowOf));
      expect(after.map((r) => [String(r.effectiveAccessPolicyId), r.accessGeneration])).toEqual(
        before.map((r) => [String(r.effectiveAccessPolicyId), r.accessGeneration]),
      );
      expect((await readUserAuthorizationState(crowi, member._id)).generation).toBe(memberGeneration);
    });
  });

  // Case: AC-4 — what the backfill covers.
  describe('revision-less/draft/trash/stub/published/receiptなし、prepared/cancelled、壊れたreceipt、viewer外Page', () => {
    const receipt = (state: string) => ({
      creationId: newId(),
      actorKey: `user:${hexOf(newId())}`,
      command: 'pages.create',
      requestedPath: '/backfill/requested',
      fingerprint: 'a'.repeat(64),
      seedRevisionId: newId(),
      seedStageId: newId(),
      initialGrant: 1,
      initialGrantedUsers: [],
      contentType: 'markdown',
      scope: { authority: 'legacy' },
      state,
      lastFencedBy: null,
    });

    it('migrates every real, draft, trashed and stub Page with or without a published receipt, and leaves prepared, cancelled and unreadable creations alone', async () => {
      const creator = await makeUser(crowi);
      const covered = [
        await insert({ grant: 1 }),
        await insert({ grant: 1, revision: newId() }),
        await insert({ grant: 4, creator: creator._id, status: 'draft' }),
        await insert({ grant: 1, status: 'deleted', path: `/trash${nextPath('t')}` }),
        await insert({ grant: 1, redirectTo: '/somewhere' }),
        await insert({ grant: 1, creationReceipt: receipt('published') }),
        await insert({ grant: 4, creator: creator._id }),
      ];
      const prepared = await insert({ grant: 1, creationReceipt: receipt('prepared') });
      const cancelled = await insert({ grant: 1, creationReceipt: receipt('cancelled') });
      const broken = await insert({ grant: 1, creationReceipt: { state: 'prepared' } });

      const result = await runLegacyAccessBackfill(crowi);
      for (const id of covered)
        expect({ id: hexOf(id), pointer: (await rowOf(id)).effectiveAccessPolicyId instanceof Types.ObjectId }).toEqual({ id: hexOf(id), pointer: true });
      for (const id of [prepared, cancelled, broken]) {
        const row = await rowOf(id);
        expect({ id: hexOf(id), pointer: row.effectiveAccessPolicyId, generation: row.accessGeneration }).toEqual({
          id: hexOf(id),
          pointer: undefined,
          generation: undefined,
        });
      }
      expect(result.samples).toEqual(
        expect.arrayContaining([
          { id: hexOf(prepared), code: 'pending' },
          { id: hexOf(broken), code: 'malformed' },
        ]),
      );
      expect(result.samples.some((sample) => sample.id === hexOf(cancelled))).toBe(false);
    });
  });

  // Case: AC-5 — inheritance in stored-path order.
  describe('中間Pageなし、/aと/a/と/a/b、/ab除外、private親/public子、pointer:null+既存policy、変更済root', () => {
    it('lets a public child under a private parent get its own anchor, a twin and a deeper Page inherit the nearest anchor, and /ab stay outside it', async () => {
      const owner = await makeUser(crowi);
      const base = nextPath('tree');
      const parent = await insert({ path: base, grant: 4, creator: owner._id, grantedUsers: [owner._id] });
      const twin = await insert({ path: `${base}/`, grant: 4, creator: owner._id, grantedUsers: [owner._id] });
      const child = await insert({ path: `${base}/b`, grant: 4, creator: owner._id, grantedUsers: [owner._id] });
      const missingMiddle = await insert({ path: `${base}/x/y/z`, grant: 4, creator: owner._id, grantedUsers: [owner._id] });
      const publicChild = await insert({ path: `${base}/public`, grant: 1 });
      const sibling = await insert({ path: `${base}b`, grant: 4, creator: owner._id, grantedUsers: [owner._id] });

      await runLegacyAccessBackfill(crowi);
      const parentPolicy = (await rowOf(parent)).effectiveAccessPolicyId;
      expect(String((await readCurrentPolicy(crowi, parentPolicy as Types.ObjectId))?.anchorPageId)).toBe(String(parent));
      for (const id of [twin, child, missingMiddle]) expect(String((await rowOf(id)).effectiveAccessPolicyId)).toBe(String(parentPolicy));
      const publicPolicy = await readCurrentPolicy(crowi, (await rowOf(publicChild)).effectiveAccessPolicyId as Types.ObjectId);
      expect(String(publicPolicy?.anchorPageId)).toBe(String(publicChild));
      const siblingPolicy = await readCurrentPolicy(crowi, (await rowOf(sibling)).effectiveAccessPolicyId as Types.ObjectId);
      expect(String(siblingPolicy?.anchorPageId)).toBe(String(sibling));
      expect(isReconciliationClean(await reconcileLegacyAccess(crowi))).toBe(true);
    });

    it('reuses a page-scope policy row the Page already has even with its pointer null, and keeps a root an administrator changed', async () => {
      const owner = await makeUser(crowi);
      const pageId = await insert({ grant: 4, creator: owner._id, grantedUsers: [owner._id] });
      await ensureActivationRow(crowi);
      const { publishPolicy, binding } = await import('src/test/authorization-fixtures');
      const someoneElse = await makeUser(crowi);
      const existing = await publishPolicy(crowi, [binding('user', owner._id, 'read'), binding('user', someoneElse._id, 'manage')], {
        kind: 'page',
        anchorPageId: pageId,
      });
      const rootBefore = await readPolicyByScope(crowi, { kind: 'root' });

      await runLegacyAccessBackfill(crowi);
      const row = await rowOf(pageId);
      expect(String(row.effectiveAccessPolicyId)).toBe(String(existing._id));
      expect(await bindingsOf(pageId)).toEqual([['user', hexOf(owner._id), 'manage']]);
      const rootAfter = await readPolicyByScope(crowi, { kind: 'root' });
      expect(rootAfter?.headRevision).toBe(rootBefore?.headRevision);
    });
  });

  // The top page `/` never holds its own policy.
  describe('the top page `/`', () => {
    it('points a public `/` at the root without a policy of its own and reconciles clean', async () => {
      const owner = await makeUser(crowi);
      const top = await insert({ path: '/', grant: 1, creator: owner._id });
      const child = await insert({ path: '/top-child', grant: 1, creator: owner._id });
      const root = await readPolicyByScope(crowi, { kind: 'root' });

      const result = await runLegacyAccessBackfill(crowi);
      expect(String((await rowOf(top)).effectiveAccessPolicyId)).toBe(String(root?._id));
      expect(String((await rowOf(child)).effectiveAccessPolicyId)).toBe(String(root?._id));
      expect(await readPolicyByScope(crowi, { kind: 'page', anchorPageId: top })).toBeNull();
      expect(result.counts['top-page-not-public']).toBe(0);
      expect(isReconciliationClean(result)).toBe(true);
    });

    it('blocks a non-public `/` with top-page-not-public and its id, publishes nothing for it, and migrates once the operator makes it public', async () => {
      const owner = await makeUser(crowi);
      for (const grant of [2, 3, 4]) {
        await resetWorld();
        const top = await insert({ path: '/', grant, creator: owner._id, grantedUsers: [owner._id] });
        const result = await runLegacyAccessBackfill(crowi);
        expect(result.counts['top-page-not-public']).toBe(1);
        expect(result.samples).toContainEqual({ id: hexOf(top), code: 'top-page-not-public' });
        expect((await rowOf(top)).effectiveAccessPolicyId).toBeUndefined();
        expect(await readPolicyByScope(crowi, { kind: 'page', anchorPageId: top })).toBeNull();
        expect((await listBackfillConfirmations(crowi, { cursor: null, simulatedAnchors: new Map() })).items).toEqual([]);

        await pages().updateOne({ _id: top }, { $set: { grant: 1 } });
        const after = await runLegacyAccessBackfill(crowi);
        expect(String((await rowOf(top)).effectiveAccessPolicyId)).toBe(String(await rootId()));
        expect(isReconciliationClean(after)).toBe(true);
      }
    });
  });

  // Case: AC-6 — trashed Pages and redirect stubs.
  describe('stored stub ACLを使用、stubをanchorにしない、後続move/repoint除外、trash元path、保持policyあり/なし、復元不能', () => {
    it('migrates a stub by its own ACL without making it an anchor, a trashed Page under its restore path, and refuses a trash path that cannot be restored', async () => {
      const owner = await makeUser(crowi);
      const base = nextPath('stub');
      const stub = await insert({ path: base, redirectTo: '/elsewhere', grant: 4, creator: owner._id, grantedUsers: [owner._id] });
      const below = await insert({ path: `${base}/child`, grant: 1 });
      const trashed = await insert({ path: `/trash${base}-gone`, status: 'deleted', grant: 1 });
      const unrestorable = await insert({ path: `${base}-not-in-trash`, status: 'deleted', grant: 1 });

      await runLegacyAccessBackfill(crowi);
      expect(await bindingsOf(stub)).toEqual([['user', hexOf(owner._id), 'manage']]);
      expect((await rowOf(stub)).redirectTo).toBe('/elsewhere');
      expect((await rowOf(stub)).authorizationPath).toBe(base);
      // The stub is not an anchor: the Page below it inherits the root.
      expect(String((await rowOf(below)).effectiveAccessPolicyId)).toBe(String(await rootId()));
      expect((await rowOf(trashed)).authorizationPath).toBe(`${base}-gone`);
      expect((await rowOf(unrestorable)).effectiveAccessPolicyId).toBeUndefined();
    });

    it('keeps an equivalent policy a trashed Page already names, and gives it one of its own otherwise', async () => {
      const owner = await makeUser(crowi);
      await ensureActivationRow(crowi);
      const { publishPolicy, binding } = await import('src/test/authorization-fixtures');
      const kept = await publishPolicy(crowi, [binding('user', owner._id, 'manage')]);
      const keeps = await insert({
        path: `/trash${nextPath('keep')}`,
        status: 'deleted',
        grant: 4,
        creator: owner._id,
        grantedUsers: [owner._id],
        effectiveAccessPolicyId: kept._id,
        accessGeneration: 2,
      });
      const fresh = await insert({ path: `/trash${nextPath('fresh')}`, status: 'deleted', grant: 4, creator: owner._id, grantedUsers: [owner._id] });
      await runLegacyAccessBackfill(crowi);
      expect(String((await rowOf(keeps)).effectiveAccessPolicyId)).toBe(String(kept._id));
      const own = await readCurrentPolicy(crowi, (await rowOf(fresh)).effectiveAccessPolicyId as Types.ObjectId);
      expect(String(own?.anchorPageId)).toBe(String(fresh));
    });
  });

  // Case: AC-7 — interruptions and convergence.
  describe('snapshot作成/head公開/Page CAS各境界で停止、同値再実行はepoch/generation不増加、CAS miss、部分snapshot', () => {
    it('converges after a stop at the snapshot, the head publication or the Page write, leaving an unreferenced snapshot counted but harmless', async () => {
      const owner = await makeUser(crowi);
      const pageId = await insert({ grant: 4, creator: owner._id, grantedUsers: [owner._id] });

      // A snapshot whose grants were never all written: the manifest stays `writing` and is never resumed.
      const partial = jest.spyOn(grantModule, 'upsertSnapshotGrants').mockRejectedValueOnce(new Error('stopped in the snapshot'));
      await expect(runLegacyAccessBackfill(crowi)).rejects.toThrow();
      partial.mockRestore();
      expect((await rowOf(pageId)).effectiveAccessPolicyId).toBeUndefined();

      // A stop after the head was published but before the Page write.
      const raw = mongoose.model('Page');
      const pageWrite = jest.spyOn(raw, 'updateOne').mockImplementationOnce(() => {
        throw new Error('stopped before the Page write');
      });
      await expect(runLegacyAccessBackfill(crowi)).rejects.toThrow();
      pageWrite.mockRestore();
      expect((await rowOf(pageId)).effectiveAccessPolicyId).toBeUndefined();

      const result = await runLegacyAccessBackfill(crowi);
      expect(isReconciliationClean(result)).toBe(true);
      expect(result.orphanSnapshots).toBeGreaterThanOrEqual(1);
      const head = await readCurrentPolicy(crowi, (await rowOf(pageId)).effectiveAccessPolicyId as Types.ObjectId);
      const epoch = head?.authorizationEpoch;
      const generation = (await rowOf(pageId)).accessGeneration;
      expect(generation).toBe(0);

      // The same run again does not publish another snapshot or move the generation.
      const snapshots = jest.spyOn(policyBindings, 'createSnapshot');
      await runLegacyAccessBackfill(crowi);
      expect(snapshots).not.toHaveBeenCalled();
      expect((await readCurrentPolicy(crowi, head?._id as Types.ObjectId))?.authorizationEpoch).toBe(epoch);
      expect((await rowOf(pageId)).accessGeneration).toBe(generation);
    });

    it('leaves a Page whose ACL changed under the write unmigrated, and migrates its new ACL on the next run', async () => {
      const owner = await makeUser(crowi);
      const other = await makeUser(crowi);
      const pageId = await insert({ grant: 4, creator: owner._id, grantedUsers: [owner._id] });
      const raw = mongoose.model('Page');
      const original = raw.updateOne.bind(raw);
      jest.spyOn(raw, 'updateOne').mockImplementationOnce(((filter: unknown, update: unknown) => {
        void pages().updateOne({ _id: pageId }, { $set: { grantedUsers: [owner._id, other._id] } });
        return original(filter as never, update as never);
      }) as never);
      await new Promise((resolve) => setTimeout(resolve, 10));
      await pages().updateOne({ _id: pageId }, { $set: { grantedUsers: [owner._id, other._id] } });
      const first = await runLegacyAccessBackfill(crowi);
      jest.restoreAllMocks();
      if ((await rowOf(pageId)).effectiveAccessPolicyId === undefined) expect(first.counts.pointer).toBeGreaterThanOrEqual(1);
      await runLegacyAccessBackfill(crowi);
      expect((await bindingsOf(pageId))?.map((b) => b[1]).sort()).toEqual([hexOf(owner._id), hexOf(other._id)].sort());
    });
  });

  // Case: AC-8 — actors and their relation rows.
  describe('actor CAS後中断、roleIds保持、Page削除/非RESTRICTED化/creator claim除去、旧世代stale relationの収束、stateなし・期待claims空・present relation世代0/正数はblocker、既存state同世代/未来世代の不整合はblocker、再実行でも空世代増分/raw削除/切替成功なし、予約残存', () => {
    it('sets exactly the claims the RESTRICTED Pages give, keeps the Roles, removes stale claims, and repairs relations after a stop', async () => {
      const creator = await makeUser(crowi);
      const member = await makeUser(crowi);
      const roleId = await makeRole(crowi);
      await joinRole(crowi, roleId, member._id);
      const restricted = await insert({ grant: 2, creator: creator._id, grantedUsers: [creator._id, member._id] });
      const nowPublic = await insert({ grant: 1 });
      await claimPageFor(crowi, member._id, nowPublic);
      await claimPageFor(crowi, member._id, newId());
      await claimPageFor(crowi, creator._id, restricted);

      const relations = jest.spyOn(await import('src/models/user-authorization-state'), 'reconcileActorRelations').mockRejectedValueOnce(new Error('stopped'));
      await expect(runLegacyAccessBackfill(crowi)).rejects.toThrow();
      relations.mockRestore();
      const result = await runLegacyAccessBackfill(crowi);
      expect(result.counts.claim).toBe(0);
      expect(result.counts.relation).toBe(0);
      const state = await readUserAuthorizationState(crowi, member._id);
      expect(state.claims.map((c) => String(c.pageId))).toEqual([String(restricted)]);
      expect(state.roleIds.map(String)).toEqual([String(roleId)]);
      expect((await readUserAuthorizationState(crowi, creator._id)).claims).toEqual([]);
      const rows = await collectionOf('pagelinkclaims').find({ userId: member._id, present: true }).toArray();
      expect(rows.map((r) => String(r.pageId))).toEqual([String(restricted)]);
    });

    it('converges a stale relation row older than the actor, and blocks a present row the actor state cannot explain at or above its generation', async () => {
      const creator = await makeUser(crowi);
      const member = await makeUser(crowi);
      const restricted = await insert({ grant: 2, creator: creator._id, grantedUsers: [creator._id, member._id] });
      await runLegacyAccessBackfill(crowi);
      const state = await readUserAuthorizationState(crowi, member._id);
      // Older than the actor: the relation reconcile tombstones it.
      await collectionOf('pagelinkclaims').insertOne({
        pageId: newId(),
        userId: member._id,
        present: true,
        actorGeneration: state.generation - 1,
        createdAt: new Date(),
      });
      expect(isReconciliationClean(await runLegacyAccessBackfill(crowi))).toBe(true);

      // No state and no expected claims, yet a present row: generation 0 explains nothing.
      const stranger = newId();
      await collectionOf('pagelinkclaims').insertOne({ pageId: restricted, userId: stranger, present: true, actorGeneration: 0, createdAt: new Date() });
      // The same generation as the actor's state, disagreeing with it.
      await collectionOf('pagelinkclaims').insertOne({
        pageId: newId(),
        userId: member._id,
        present: true,
        actorGeneration: state.generation + 5,
        createdAt: new Date(),
      });
      const blocked = await runLegacyAccessBackfill(crowi);
      expect(blocked.counts.relation).toBe(2);
      expect(blocked.samples).toEqual(
        expect.arrayContaining([
          { id: hexOf(stranger), code: 'relation' },
          { id: hexOf(member._id), code: 'relation' },
        ]),
      );
      // A re-run neither bumps a generation nor deletes the rows, and the compare refuses.
      const generation = (await readUserAuthorizationState(crowi, member._id)).generation;
      await runLegacyAccessBackfill(crowi);
      expect((await readUserAuthorizationState(crowi, member._id)).generation).toBe(generation);
      expect(await collectionOf('pagelinkclaims').countDocuments({ userId: stranger })).toBe(1);
      await expect(applyById(crowi, CUTOVER_IDS.compare)).rejects.toMatchObject({ code: 'cutover-not-ready' });
    });

    it('leaves an actor holding a claim reservation alone as pending', async () => {
      const creator = await makeUser(crowi);
      const member = await makeUser(crowi);
      await insert({ grant: 2, creator: creator._id, grantedUsers: [creator._id, member._id] });
      await collectionOf('userauthorizationstates').insertOne({
        userId: member._id,
        generation: 1,
        roleIds: [],
        claims: [],
        claimReservations: [{ pageId: newId(), reservationId: newId(), sourceGeneration: 0 }],
        roleIdsReceipt: null,
        createdAt: new Date(),
      });
      const result = await runLegacyAccessBackfill(crowi);
      expect(result.counts.pending).toBeGreaterThanOrEqual(1);
      expect((await readUserAuthorizationState(crowi, member._id)).claims).toEqual([]);
    });
  });

  // Case: AC-9 — limits, dormant principals and Pages without a manager.
  describe('256/257 bindings、512/513 claims、壊れたID、通常validatorのinactive拒否は維持、manager不在の未確認をcleanにしない、停止/削除/物理欠損ID保持、無関係ID注入拒否、再有効化時の元権限、managerゼロの確認なし/一致/不一致、256/512境界とoperator整理後の収束', () => {
    it('migrates 256 bindings and refuses 257, and converges once the operator trims the ACL', async () => {
      const owner = await makeUser(crowi);
      const ok = await insert({ grant: 4, creator: owner._id, grantedUsers: Array.from({ length: 255 }, () => newId()) });
      const over = await insert({ grant: 4, creator: owner._id, grantedUsers: Array.from({ length: 256 }, () => newId()) });
      const result = await runLegacyAccessBackfill(crowi);
      expect((await bindingsOf(ok))?.length).toBe(256);
      expect((await rowOf(over)).effectiveAccessPolicyId).toBeUndefined();
      expect(result.samples).toContainEqual({ id: hexOf(over), code: 'limit' });
      // The operator's documented trim: one $set of grantedUsers matched to the captured ACL.
      const captured = await rowOf(over);
      const trimmed = await pages().updateOne(
        { _id: over, grant: captured.grant, grantedUsers: captured.grantedUsers },
        { $set: { grantedUsers: (captured.grantedUsers as Types.ObjectId[]).slice(0, 10) } },
      );
      expect(trimmed.matchedCount).toBe(1);
      expect(isReconciliationClean(await runLegacyAccessBackfill(crowi))).toBe(true);
    });

    it('gives an actor 512 claims and refuses 513 without truncating', async () => {
      const creator = await makeUser(crowi);
      const reader = await makeUser(crowi);
      // One parent with 512 children that share its access: the claims are per Page, and the children follow the
      // parent's policy instead of each creating (and having reconciled) one of their own.
      const parentPath = nextPath('claims');
      const ids = Array.from({ length: 513 }, () => newId());
      await pages().insertMany(
        ids.map((_id, i) => ({
          _id,
          path: i === 0 ? parentPath : `${parentPath}/c${i}`,
          redirectTo: null,
          status: 'published',
          grant: 2,
          creator: creator._id,
          grantedUsers: [reader._id],
        })),
      );
      const result = await runLegacyAccessBackfill(crowi);
      expect(result.samples).toContainEqual({ id: hexOf(reader._id), code: 'limit' });
      expect((await readUserAuthorizationState(crowi, reader._id)).claims).toEqual([]);
      const kept = ids.slice(0, 512);
      await pages().deleteOne({ _id: ids[512] });
      await runLegacyAccessBackfill(crowi);
      const claimed = (await readUserAuthorizationState(crowi, reader._id)).claims.map((claim) => hexOf(claim.pageId));
      expect(claimed.sort()).toEqual(kept.map(hexOf).sort());
    }, 180_000);

    it('keeps suspended, deleted and missing users as dormant bindings, refuses a broken id, and restores access when a dormant user is reactivated', async () => {
      const owner = await makeUser(crowi);
      const suspended = await makeUser(crowi, { status: SUSPENDED });
      const missing = newId();
      const pageId = await insert({ grant: 3, creator: owner._id, grantedUsers: [owner._id, suspended._id, missing] });
      const broken = await insert({ grant: 3, creator: owner._id, grantedUsers: [owner._id, 'not-an-id'] });
      const result = await runLegacyAccessBackfill(crowi);
      expect((await bindingsOf(pageId))?.map((b) => b[1]).sort()).toEqual([hexOf(owner._id), hexOf(suspended._id), hexOf(missing)].sort());
      expect(result.samples).toContainEqual({ id: hexOf(broken), code: 'malformed' });
      expect(result.retained.dormantPrincipals).toBeGreaterThanOrEqual(2);

      // The ordinary validator still refuses an inactive principal, and the migration's own refuses an id the ACL does not hold.
      expect(await validatePageAccessBindings(crowi, [{ principalType: 'user', principalId: hexOf(suspended._id), level: 'manage' }])).toMatchObject({
        kind: 'invalid',
      });
      expect(
        await validateLegacyPageAccessBindings(crowi, {
          pageId,
          bindings: [
            { principalType: 'user', principalId: hexOf(owner._id), level: 'manage' },
            { principalType: 'user', principalId: hexOf(newId()), level: 'manage' },
          ],
        }),
      ).toEqual({ kind: 'not-migration-target' });

      // Reactivated, the same id reads the Page again under the model authority.
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const snapshot = { _id: pageId };
      expect(await authorizePageRead(crowi, snapshot, suspended._id)).not.toBe('allow');
      await collectionOf('users').updateOne({ _id: suspended._id }, { $set: { status: ACTIVE } });
      expect(await authorizePageRead(crowi, (await rowOf(pageId)) as never, suspended._id)).toBe('allow');
    });

    it('does not migrate a Page left without a manager unless the operator confirms its exact digest, and refuses a mismatching confirmation before writing', async () => {
      const gone = await makeUser(crowi, { status: SUSPENDED });
      const pageId = await insert({ grant: 4, creator: gone._id, grantedUsers: [gone._id] });
      const unconfirmed = await runLegacyAccessBackfill(crowi);
      expect(isReconciliationClean(unconfirmed)).toBe(false);
      expect((await rowOf(pageId)).effectiveAccessPolicyId).toBeUndefined();

      const listed = await listBackfillConfirmations(crowi, { cursor: null, simulatedAnchors: new Map() });
      const entry = listed.items.find((item) => item.pageId === hexOf(pageId));
      expect(entry).toMatchObject({ reason: 'no-actionable-manager' });

      await expect(runLegacyAccessBackfill(crowi, [{ pageId: hexOf(pageId), digest: 'f'.repeat(64), reason: 'no-actionable-manager' }])).rejects.toMatchObject({
        code: 'cutover-not-ready',
      });
      await expect(
        runLegacyAccessBackfill(crowi, [{ pageId: hexOf(newId()), digest: entry?.digest as string, reason: 'no-actionable-manager' }]),
      ).rejects.toMatchObject({
        code: 'cutover-not-ready',
      });
      expect((await rowOf(pageId)).effectiveAccessPolicyId).toBeUndefined();

      const confirmed = await runLegacyAccessBackfill(crowi, [entry as never]);
      expect(isReconciliationClean(confirmed)).toBe(true);
      expect(confirmed.retained.managerlessPages).toBe(1);
      // The same confirmation file is accepted again over the migrated Page.
      expect(isReconciliationClean(await runLegacyAccessBackfill(crowi, [entry as never]))).toBe(true);
      expect(await verifiedHeadDigest(crowi, (await readCurrentPolicy(crowi, (await rowOf(pageId)).effectiveAccessPolicyId as Types.ObjectId)) as never)).toBe(
        entry?.digest,
      );
    });
  });
});
