import { materializePendingEntry } from 'src/service/page-history/materialize';
import type { Types } from 'mongoose';
import { AuthorizationReadBudgetExceededError, canonicalJson, sha256Hex } from 'src/models/authorization-model-support';
import { canonicalizeBindings } from 'src/models/page-access-canonical';
import { readCurrentPolicyGrants } from 'src/models/page-access-grant';
import { type PolicySnapshotHead, readCurrentPolicy, readPolicyByScope } from 'src/models/page-access-policy';
import { readEveryoneRole } from 'src/models/role';
import * as stateModule from 'src/models/user-authorization-state';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import {
  binding,
  claimPageFor,
  clearCollections,
  collectionOf,
  damageOnceUnderGate,
  damageRegionPage,
  hexOf,
  joinRole,
  makeRole,
  makeUser,
  newId,
  pageUnder,
  publishPolicy,
  REGION_DAMAGE,
  resetNonRootPolicies,
  withPointerGateHeld,
} from 'src/test/authorization-fixtures';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';
import { bypassPlanValidationGateForTests } from './access-change-execution';
import * as impactModule from './access-change-impact';
import * as resolverModule from './anchor-resolver';
import { publicCodeOf } from 'src/hono/handlers/_helpers/admin-authorization';
import { readPointerOperationGate } from 'src/models/pointer-operation-gate';
import { createAdminAuthorizationDispatcher } from './admin-operations';
import * as opsModule from './authorization-operations';
import * as transitionModule from './page-transition';
import type { BeginAuthorizationOperationInput } from './authorization-operations';
import { type PageAccessPolicyAction, type PageAccessPolicyCommandOutcome, readPageAccessPolicyState, writePageAccessPolicyCommand } from './anchor-ops';

/**
 * The page policy commands (P): install, reinstall, replace and remove a Page's own policy through the one entrance
 * leaf 7 calls. Run under model authority with the marker arm on and an invalidation port that accepts.
 */

const operations = () => collectionOf('authorizationoperations');
const manifests = () => collectionOf('pageaccesssnapshotmanifests');
const pages = () => collectionOf('pages');
const historyEvents = () => collectionOf('pagehistoryevents' as never);

const dispatcher = () => createAdminAuthorizationDispatcher(crowi, { invalidationPublisher: async () => undefined });

let keySequence = 0;
const nextKey = () => `anchor-ops-key-${Date.now()}-${keySequence++}`;

async function command(
  actorId: Types.ObjectId,
  pageId: Types.ObjectId,
  action: PageAccessPolicyAction,
  key = nextKey(),
): Promise<PageAccessPolicyCommandOutcome> {
  return writePageAccessPolicyCommand(crowi, { pageId, actorId, idempotencyKey: key, action, dispatcher: dispatcher(), source: 'web' });
}

const sourceOf = (head: PolicySnapshotHead) => ({ policyId: hexOf(head._id), headRevision: head.headRevision as string });

async function rootHead(): Promise<PolicySnapshotHead> {
  const root = await readPolicyByScope(crowi, { kind: 'root' });
  if (!root) throw new Error('no root policy');
  return root;
}

async function headOf(policyId: Types.ObjectId | string): Promise<PolicySnapshotHead> {
  const head = await readCurrentPolicy(
    crowi,
    typeof policyId === 'string' ? (await import('mongoose')).Types.ObjectId.createFromHexString(policyId) : policyId,
  );
  if (!head) throw new Error('policy missing');
  return head;
}

const everyoneId = async (): Promise<Types.ObjectId> => {
  const everyone = await readEveryoneRole(crowi);
  if (!everyone) throw new Error('no everyone Role');
  return everyone._id;
};

const pointerOf = async (pageId: Types.ObjectId): Promise<string | null> => {
  const row = await pages().findOne({ _id: pageId });
  return row?.effectiveAccessPolicyId ? String(row.effectiveAccessPolicyId) : null;
};

async function install(
  actorId: Types.ObjectId,
  pageId: Types.ObjectId,
  bindings: ReturnType<typeof binding>[],
  extra: Partial<PageAccessPolicyAction> = {},
  key?: string,
) {
  const state = await readPageAccessPolicyState(crowi, pageId);
  if (!state || state.kind !== 'inherited') throw new Error('not inherited');
  return command(
    actorId,
    pageId,
    { kind: 'put', bindings, expectedRevision: null, expectedInheritedSource: sourceOf(state.effective), ...extra } as PageAccessPolicyAction,
    key,
  );
}

async function remove(actorId: Types.ObjectId, pageId: Types.ObjectId, extra: Partial<PageAccessPolicyAction> = {}, key?: string) {
  const state = await readPageAccessPolicyState(crowi, pageId);
  if (!state || state.kind !== 'explicit' || !state.inherited) throw new Error('not explicit');
  return command(
    actorId,
    pageId,
    {
      kind: 'delete',
      expectedRevision: state.own.headRevision as string,
      expectedInheritedSource: sourceOf(state.inherited.policy),
      ...extra,
    } as PageAccessPolicyAction,
    key,
  );
}

const durableCounts = async () => ({
  operations: await operations().countDocuments({}),
  manifests: await manifests().countDocuments({}),
  markers: await pages().countDocuments({ accessPolicyTransition: { $ne: null } }),
});

describe('page policy commands (P)', () => {
  let alice: { _id: Types.ObjectId };
  let bob: { _id: Types.ObjectId };
  let root: PolicySnapshotHead;

  beforeEach(async () => {
    alice = await makeUser(crowi);
    bob = await makeUser(crowi);
    await enableArmsForTest('page-marker-producers');
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    root = await rootHead();
  });

  afterEach(async () => {
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
    await clearCollections('pages', 'authorizationoperations');
    await historyEvents().deleteMany({});
    await collectionOf('pointeroperationgates' as never).deleteMany({});
    await resetNonRootPolicies();
  });

  describe('a region that cannot be marked gives the gate back', () => {
    const gateHolder = async () => (await readPointerOperationGate(crowi)).operationId;
    const markedPages = () => pages().countDocuments({ accessPolicyTransition: { $ne: null } });
    const failed = (code: string) => expect.objectContaining({ outcome: 'failed', code });

    /** An anchor with a Page below it; `remove` gives the anchor its own policy first. */
    async function regionFor(change: 'install' | 'remove', path: string) {
      const anchor = await pageUnder(root, { path, creator: alice._id });
      const child = await pageUnder(root, { path: `${path}/child`, creator: alice._id });
      if (change === 'remove') expect(await install(alice._id, anchor, [binding('user', alice._id, 'manage')])).toMatchObject({ outcome: 'applied' });
      return { anchor, child };
    }
    /** A region that cannot be counted asks about link claims first; the caller confirms and sends again. */
    async function attempt(change: 'install' | 'remove', anchor: Types.ObjectId): Promise<PageAccessPolicyCommandOutcome> {
      const send = (extra: Partial<PageAccessPolicyAction>) =>
        change === 'install' ? install(alice._id, anchor, [binding('user', alice._id, 'manage')], extra) : remove(alice._id, anchor, extra);
      const first = await send({});
      if (first.outcome !== 'link-claim-confirmation-required') return first;
      return send({ confirmDestructive: true, confirmationDigest: first.details.digest, confirmationReason: 'link-claims-retired' });
    }

    /** Another topology change, by someone else, goes through: nothing holds the gate. */
    async function expectSomeoneElseCanChange(): Promise<void> {
      expect(await gateHolder()).toBeNull();
      const other = await pageUnder(root, { path: '/ac34-other', creator: bob._id });
      expect(await install(bob._id, other, [binding('user', bob._id, 'manage')])).toMatchObject({ outcome: 'applied' });
    }

    it.each(
      REGION_DAMAGE.flatMap((damage) => (['install', 'remove'] as const).map((change) => [change, damage] as const)),
    )('AC-34: %s with %s below it fails as unusable and changes nothing', async (change, damage) => {
      const { anchor, child } = await regionFor(change, '/ac34');
      await damageRegionPage(crowi, child, damage);
      const before = { anchor: await pointerOf(anchor), child: await pointerOf(child), markers: await markedPages() };

      expect(await attempt(change, anchor)).toEqual(failed('region-unusable'));
      expect(publicCodeOf('region-unusable')).toBe('POLICY_UNUSABLE');
      expect({ anchor: await pointerOf(anchor), child: await pointerOf(child), markers: await markedPages() }).toEqual(before);
      await expectSomeoneElseCanChange();
    });

    it.each([
      'install',
      'remove',
    ] as const)('AC-35: %s over the marker of a running operation answers a conflict, and succeeds once that one is finished', async (change) => {
      const { anchor, child } = await regionFor(change, '/ac35');
      const holder = newId();
      await operations().insertOne({ _id: holder, kind: 'page-transition', state: 'pending', progress: {} });
      await damageRegionPage(crowi, child, 'a marker whose operation is gone');
      await pages().updateOne({ _id: child }, { $set: { 'accessPolicyTransition.operationId': holder } });
      const clean = await pages().findOne({ _id: child });
      const before = await pointerOf(anchor);

      const outcome = await attempt(change, anchor);
      expect(outcome).toEqual(failed('region-busy'));
      expect(publicCodeOf('region-busy')).toBe('CONFLICT');
      expect(await gateHolder()).toBeNull();
      expect(await markedPages()).toBe(1);
      expect(await pointerOf(anchor)).toBe(before);

      // The other operation finishes: its marker and the generation it took are gone.
      await operations().deleteOne({ _id: holder });
      await pages().updateOne({ _id: child }, { $set: { accessPolicyTransition: null, accessGeneration: (clean?.accessGeneration as number) + 1 } });
      expect(await attempt(change, anchor)).toMatchObject({ outcome: 'applied' });
    });

    it.each([
      { broken: 'is not a string', historyTransition: { operationId: {}, kind: 'rename' } },
      { broken: 'is missing', historyTransition: { kind: 'rename' } },
    ])('AC-34: install over a history move whose id $broken fails as unusable and frees the gate', async ({ historyTransition }) => {
      const { anchor, child } = await regionFor('install', '/ac34-history');
      await collectionOf('pagehistoryoperations' as never).insertOne({ operationId: 'unrelated', command: 'pages.rename', result: null });
      await pages().updateOne({ _id: child }, { $set: { historyTransition } });
      try {
        expect(await attempt('install', anchor)).toEqual(failed('region-unusable'));
        expect(await markedPages()).toBe(0);
        await expectSomeoneElseCanChange();
      } finally {
        await collectionOf('pagehistoryoperations' as never).deleteMany({ operationId: 'unrelated' });
      }
    });

    it('AC-34: a cause that appears under the gate takes the markers already placed off again', async () => {
      const { anchor, child } = await regionFor('install', '/ac34-late');
      const spy = damageOnceUnderGate(() => damageRegionPage(crowi, child, 'a page without a pointer'));
      expect(await attempt('install', anchor)).toEqual(failed('region-unusable'));
      expect(spy).toHaveBeenCalled();
      expect(await markedPages()).toBe(0);
      expect(await pointerOf(anchor)).toBe(hexOf(root._id));
      await expectSomeoneElseCanChange();
    });
  });

  describe('AC-2: structural authorization and retained references (R-3 / R-4)', () => {
    it("re-points another user's draft in the region under the actor's policy MANAGE", async () => {
      const anchor = await pageUnder(root, { path: '/ac2-draft', creator: alice._id });
      const draft = await pageUnder(root, { path: '/ac2-draft/wip', status: 'draft', creator: bob._id, grant: 1 });
      const put = await install(alice._id, anchor, [binding('user', alice._id, 'manage')]);
      expect(put).toMatchObject({ outcome: 'applied', action: 'put' });
      expect(await pointerOf(draft)).toBe((put as { policyId: string }).policyId);
      expect((await pages().findOne({ _id: draft }))?.status).toBe('draft');
    });

    it('lets a manager reinstall a retained policy nobody references any more without MANAGE over its old head, reusing the same policy', async () => {
      const anchor = await pageUnder(root, { path: '/ac2-retained', creator: alice._id });
      const first = await install(alice._id, anchor, [binding('user', alice._id, 'manage')]);
      expect(first).toMatchObject({ outcome: 'applied' });
      expect(await remove(alice._id, anchor)).toMatchObject({ outcome: 'applied', action: 'delete' });

      // Bob manages the Page through the root's `everyone: manage`, but holds nothing on the retained head.
      const again = await install(bob._id, anchor, [binding('user', bob._id, 'manage')]);
      expect(again).toMatchObject({ outcome: 'applied', policyId: (first as { policyId: string }).policyId });
      const head = await headOf((first as { policyId: string }).policyId);
      expect(head.headRevision).toBe((again as { policyRevision: string }).policyRevision);
      expect(await collectionOf('pageaccesspolicies').countDocuments({ scopeKey: `page:${hexOf(anchor)}` })).toBe(1);
    });

    it('refuses a reinstall while a trashed Page still references the retained policy and the actor cannot manage that head, writing nothing', async () => {
      const anchor = await pageUnder(root, { path: '/ac2-trash', creator: alice._id });
      const first = await install(alice._id, anchor, [binding('user', alice._id, 'manage')]);
      const retainedId = (first as { policyId: string }).policyId;
      expect(await remove(alice._id, anchor)).toMatchObject({ outcome: 'applied' });
      // A trashed Page kept the retained policy as its pointer.
      await pageUnder(await headOf(retainedId), { path: '/trash/ac2-trash/old', status: 'deleted', authorizationPath: '/ac2-trash/old' });

      const before = await durableCounts();
      expect(await install(bob._id, anchor, [binding('user', bob._id, 'manage')])).toEqual({ outcome: 'forbidden' });
      expect(await durableCounts()).toEqual(before);
      // Alice, who manages the retained head, may.
      expect(await install(alice._id, anchor, [binding('user', alice._id, 'manage')])).toMatchObject({ outcome: 'applied', policyId: retainedId });
    });

    it('refuses an install whose region holds a Page under a policy the actor cannot manage, before any operation exists', async () => {
      const anchor = await pageUnder(root, { path: '/ac2-landing', creator: alice._id });
      const foreign = await publishPolicy(crowi, [binding('user', bob._id, 'manage'), binding('user', alice._id, 'read')]);
      const stray = await pageUnder(foreign, { path: '/ac2-landing/stray' });
      const before = await durableCounts();
      expect(await install(alice._id, anchor, [binding('user', alice._id, 'manage')])).toEqual({ outcome: 'forbidden' });
      expect(await durableCounts()).toEqual(before);
      expect(await pointerOf(stray)).toBe(hexOf(foreign._id));
      expect(await pointerOf(anchor)).toBe(hexOf(root._id));
    });
  });

  describe('AC-3: the expected state and the inherited source (P-1 / P-2)', () => {
    it('installs from the inherited source with no retained token, and removes back onto the inherited source it compared', async () => {
      const anchor = await pageUnder(root, { path: '/ac3', creator: alice._id });
      const child = await pageUnder(root, { path: '/ac3/child' });
      const outside = await pageUnder(root, { path: '/ac3x' });
      const put = await install(alice._id, anchor, [binding('user', alice._id, 'manage')]);
      const policyId = (put as { policyId: string }).policyId;
      expect(await pointerOf(anchor)).toBe(policyId);
      expect(await pointerOf(child)).toBe(policyId);
      expect(await pointerOf(outside)).toBe(hexOf(root._id));
      expect((await pages().findOne({ _id: anchor }))?.authorizationPath).toBe('/ac3');

      const del = await remove(alice._id, anchor);
      expect(del).toEqual({
        outcome: 'applied',
        operationId: expect.any(String),
        action: 'delete',
        policyId: hexOf(root._id),
        policyRevision: root.headRevision,
      });
      expect(await pointerOf(child)).toBe(hexOf(root._id));
      // The policy row is kept after the removal.
      expect(await collectionOf('pageaccesspolicies').countDocuments({ _id: (await headOf(policyId))._id })).toBe(1);
    });

    it('refuses a stale inherited source, a stale own revision and a removal landing on a source the caller did not see', async () => {
      const anchor = await pageUnder(root, { path: '/ac3-stale', creator: alice._id });
      const before = await durableCounts();
      expect(
        await command(alice._id, anchor, {
          kind: 'put',
          bindings: [binding('user', alice._id, 'manage')],
          expectedRevision: null,
          expectedInheritedSource: { policyId: hexOf(root._id), headRevision: hexOf(newId()) },
        }),
      ).toMatchObject({ outcome: 'failed', code: 'policy-revision-stale' });
      expect(await durableCounts()).toEqual(before);

      const put = await install(alice._id, anchor, [binding('user', alice._id, 'manage')]);
      const policyRevision = (put as { policyRevision: string }).policyRevision;
      expect(
        await command(alice._id, anchor, { kind: 'put', bindings: [binding('user', alice._id, 'manage')], expectedRevision: hexOf(newId()) }),
      ).toMatchObject({ outcome: 'failed', code: 'policy-revision-stale' });
      expect(
        await command(alice._id, anchor, {
          kind: 'delete',
          expectedRevision: policyRevision,
          expectedInheritedSource: { policyId: hexOf(newId()), headRevision: root.headRevision as string },
        }),
      ).toMatchObject({ outcome: 'failed', code: 'policy-revision-stale' });
      expect(await pointerOf(anchor)).toBe((put as { policyId: string }).policyId);
    });

    it('replaces the bindings of an existing anchor as a policy edit and records the anchor history once', async () => {
      const anchor = await pageUnder(root, {
        path: '/ac3-replace',
        creator: alice._id,
        historyTracking: { state: 'ready', trackingStartedAt: new Date() },
        historySequence: 0,
      });
      const child = await pageUnder(root, {
        path: '/ac3-replace/child',
        historyTracking: { state: 'ready', trackingStartedAt: new Date() },
        historySequence: 0,
      });
      const put = await install(alice._id, anchor, [binding('user', alice._id, 'manage')]);
      const state = await readPageAccessPolicyState(crowi, anchor);
      if (!state || state.kind !== 'explicit') throw new Error('not explicit');
      const key = nextKey();
      const replaced = await command(
        alice._id,
        anchor,
        { kind: 'put', bindings: [binding('user', alice._id, 'manage'), binding('user', bob._id, 'edit')], expectedRevision: state.own.headRevision as string },
        key,
      );
      expect(replaced).toMatchObject({ outcome: 'applied', action: 'put', policyId: (put as { policyId: string }).policyId });
      expect((await headOf((put as { policyId: string }).policyId)).headRevision).toBe((replaced as { policyRevision: string }).policyRevision);
      const events = await historyEvents().find({ page: anchor, kind: 'access_policy_changed' }).toArray();
      expect(events.map((event) => (event.payload as { action: string }).action).sort()).toEqual(['install', 'replace']);
      // A resend is the same operation: no second history entry, the same answer.
      expect(
        await command(
          alice._id,
          anchor,
          {
            kind: 'put',
            bindings: [binding('user', alice._id, 'manage'), binding('user', bob._id, 'edit')],
            expectedRevision: state.own.headRevision as string,
          },
          key,
        ),
      ).toEqual(replaced);
      expect(await historyEvents().countDocuments({ page: anchor, kind: 'access_policy_changed' })).toBe(2);
      // The Page below came to follow the anchor at the install; editing the anchor's bindings in place leaves its
      // pointer where it is, so the replace adds no entry of its own there.
      const childEvents = await historyEvents().find({ page: child }).toArray();
      expect(childEvents.map((event) => (event.payload as { action: string }).action)).toEqual(['follow']);
    });
  });

  describe('the bindings an anchor history entry records', () => {
    const tracked = () => ({ historyTracking: { state: 'ready', trackingStartedAt: new Date() }, historySequence: 0 });
    const sorted = (bindings: { principalType: string; principalId: string; level: string }[]) =>
      canonicalizeBindings(bindings as Parameters<typeof canonicalizeBindings>[0]).sorted.map((b) => ({ ...b }));
    const payloadsOf = async (pageId: Types.ObjectId) =>
      (await historyEvents().find({ page: pageId, kind: 'access_policy_changed' }).sort({ sequence: 1 }).toArray()).map(
        (event) => event.payload as Record<string, unknown>,
      );

    it('records install, replace and remove with the bindings before and after each, by id', async () => {
      const rootBindings = sorted([...(await readCurrentPolicyGrants(crowi, root))]);
      const anchor = await pageUnder(root, { path: '/diff-anchor', creator: alice._id, ...tracked() });
      const linkHolder = binding('linkClaimant', '*', 'read');
      await install(alice._id, anchor, [binding('user', alice._id, 'manage'), linkHolder]);
      const state = await readPageAccessPolicyState(crowi, anchor);
      if (!state || state.kind !== 'explicit') throw new Error('not explicit');
      await command(alice._id, anchor, {
        kind: 'put',
        bindings: [binding('user', alice._id, 'manage'), binding('user', bob._id, 'edit')],
        expectedRevision: state.own.headRevision as string,
      });
      expect(await remove(alice._id, anchor)).toMatchObject({ outcome: 'applied' });

      const [installed, replaced, removed] = await payloadsOf(anchor);
      const installedBindings = sorted([binding('user', alice._id, 'manage'), linkHolder]);
      const replacedBindings = sorted([binding('user', alice._id, 'manage'), binding('user', bob._id, 'edit')]);
      expect(installed).toEqual({
        action: 'install',
        operationId: expect.any(String),
        before: { source: 'root', bindings: rootBindings },
        after: { source: 'own', bindings: installedBindings },
      });
      expect(replaced).toEqual({
        action: 'replace',
        operationId: expect.any(String),
        before: { source: 'own', bindings: installedBindings },
        after: { source: 'own', bindings: replacedBindings },
      });
      expect(removed).toEqual({
        action: 'remove',
        operationId: expect.any(String),
        before: { source: 'own', bindings: replacedBindings },
        after: { source: 'root', bindings: rootBindings },
      });
      // Ids only: no name, username or email of any principal is stored.
      expect(JSON.stringify([installed, replaced, removed])).not.toMatch(/name|email/);
    });

    it('names the ancestor anchor an install inherited from by its id', async () => {
      const parent = await pageUnder(root, { path: '/diff-parent', creator: alice._id });
      await install(alice._id, parent, [binding('user', alice._id, 'manage')]);
      const parentHead = await headOf((await pointerOf(parent)) as string);
      const child = await pageUnder(parentHead, { path: '/diff-parent/child', creator: alice._id, ...tracked() });
      await install(alice._id, child, [binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);
      const [entry] = await payloadsOf(child);
      expect(entry.before).toEqual({ source: 'ancestor', ancestorPageId: hexOf(parent), bindings: sorted([binding('user', alice._id, 'manage')]) });
    });
  });

  describe('the follow entry of every Page an install or a removal re-points', () => {
    const tracked = () => ({ historyTracking: { state: 'ready', trackingStartedAt: new Date() }, historySequence: 0 });
    const sorted = (bindings: { principalType: string; principalId: string; level: string }[]) =>
      canonicalizeBindings(bindings as Parameters<typeof canonicalizeBindings>[0]).sorted.map((b) => ({ ...b }));
    const entriesOf = async (pageId: Types.ObjectId) =>
      (await historyEvents().find({ page: pageId, kind: 'access_policy_changed' }).sort({ sequence: 1 }).toArray()).map(
        (event) => event.payload as Record<string, unknown>,
      );
    const markerOn = async (pageId: Types.ObjectId) => (await pages().findOne({ _id: pageId }))?.accessPolicyTransition ?? null;

    it('records one entry per re-pointed tracked Page, with what it followed before and after and the anchor that caused it', async () => {
      const rootBindings = sorted([...(await readCurrentPolicyGrants(crowi, root))]);
      const anchor = await pageUnder(root, { path: '/follow', creator: alice._id, ...tracked() });
      const child = await pageUnder(root, { path: '/follow/a', ...tracked() });
      const grandchild = await pageUnder(root, { path: '/follow/a/b', ...tracked() });
      const untracked = await pageUnder(root, { path: '/follow/untracked' });
      // A nested anchor and the Page it governs keep their pointer through both operations.
      const nestedId = newId();
      const nestedHead = await publishPolicy(crowi, [binding('user', alice._id, 'manage')], { kind: 'page', anchorPageId: nestedId });
      await pageUnder(nestedHead, { _id: nestedId, path: '/follow/nested', creator: alice._id, ...tracked() });
      const underNested = await pageUnder(nestedHead, { path: '/follow/nested/x', ...tracked() });

      expect(await install(alice._id, anchor, [binding('user', alice._id, 'manage')])).toMatchObject({ outcome: 'applied' });
      const installedBindings = sorted([binding('user', alice._id, 'manage')]);
      const installed = {
        action: 'follow',
        operationId: expect.any(String),
        cause: 'install',
        causePageId: hexOf(anchor),
        before: { source: 'root', bindings: rootBindings },
        after: { source: 'ancestor', ancestorPageId: hexOf(anchor), bindings: installedBindings },
      };
      for (const page of [child, grandchild]) expect(await entriesOf(page)).toEqual([installed]);
      // The anchor keeps its own entry and no second one.
      expect((await entriesOf(anchor)).map((entry) => entry.action)).toEqual(['install']);
      expect(await historyEvents().countDocuments({ page: { $in: [untracked, nestedId, underNested] } })).toBe(0);
      expect(await pointerOf(untracked)).toBe(await pointerOf(anchor));
      expect(await pages().countDocuments({ accessPolicyTransition: { $ne: null } })).toBe(0);

      expect(await remove(alice._id, anchor)).toMatchObject({ outcome: 'applied' });
      const removed = {
        action: 'follow',
        operationId: expect.any(String),
        cause: 'remove',
        causePageId: hexOf(anchor),
        before: { source: 'ancestor', ancestorPageId: hexOf(anchor), bindings: installedBindings },
        after: { source: 'root', bindings: rootBindings },
      };
      for (const page of [child, grandchild]) expect(await entriesOf(page)).toEqual([installed, removed]);
      expect((await entriesOf(anchor)).map((entry) => entry.action)).toEqual(['install', 'remove']);
      expect(await historyEvents().countDocuments({ page: { $in: [untracked, nestedId, underNested] } })).toBe(0);
    });

    it('releases the rest of the region while one Page cannot take its entry, and records that entry once on the resume', async () => {
      const anchor = await pageUnder(root, { path: '/follow-busy', creator: alice._id, ...tracked() });
      const busy = await pageUnder(root, { path: '/follow-busy/a', ...tracked() });
      const other = await pageUnder(root, { path: '/follow-busy/b', ...tracked() });
      // An outbox entry nothing can drain: the history command answers contended for this one Page.
      await pages().updateOne(
        { _id: busy },
        { $set: { historySequence: 1, pendingHistoryEntry: { entryId: newId(), type: 'page_event', event: { _id: newId(), kind: 'unknown' } } } },
      );
      const key = nextKey();
      const action = { kind: 'put', bindings: [binding('user', alice._id, 'manage')], expectedRevision: null, expectedInheritedSource: sourceOf(root) };
      expect(await command(alice._id, anchor, action as PageAccessPolicyAction, key)).toMatchObject({ outcome: 'pending' });
      expect(await markerOn(busy)).not.toBeNull();
      expect(await markerOn(anchor)).toBeNull();
      expect(await markerOn(other)).toBeNull();
      expect((await entriesOf(other)).map((entry) => entry.action)).toEqual(['follow']);
      expect(await entriesOf(busy)).toEqual([]);

      // The occupant is repaired away; the resend resumes the operation and the busy Page gets its entry.
      await pages().updateOne({ _id: busy }, { $set: { pendingHistoryEntry: null } });
      const operation = await operations().findOne({ command: 'pages.access.policy.put', idempotencyKey: key });
      await operations().updateOne({ _id: operation?._id }, { $set: { 'lease.until': new Date(0) } });
      expect(await command(alice._id, anchor, action as PageAccessPolicyAction, key)).toMatchObject({ outcome: 'applied' });
      expect(await markerOn(busy)).toBeNull();
      const [busyEntry] = await entriesOf(busy);
      const [otherEntry] = await entriesOf(other);
      expect(await entriesOf(busy)).toHaveLength(1);
      expect(await entriesOf(other)).toHaveLength(1);
      expect(busyEntry).toEqual(otherEntry);
      expect((await entriesOf(anchor)).map((entry) => entry.action)).toEqual(['install']);
    });

    it('flags a Page that diverged before its release for recovery instead of waiting on it as busy', async () => {
      const anchor = await pageUnder(root, { path: '/follow-diverged', creator: alice._id, ...tracked() });
      const diverged = await pageUnder(root, { path: '/follow-diverged/a', ...tracked() });
      const events = await import('src/service/page-history/page-event-command');
      const real = events.runMarkerReleaseEventBatch;
      jest.spyOn(events, 'runMarkerReleaseEventBatch').mockImplementation(async (c, input) => {
        // A field the marker sealed changes under the marker: the release CAS can no longer match.
        if (input.items.some((item) => item.pageId.equals(diverged))) await pages().updateOne({ _id: diverged }, { $set: { creator: newId() } });
        return real(c, input);
      });
      const key = nextKey();
      const action = { kind: 'put', bindings: [binding('user', alice._id, 'manage')], expectedRevision: null, expectedInheritedSource: sourceOf(root) };
      expect(await command(alice._id, anchor, action as PageAccessPolicyAction, key)).toMatchObject({ outcome: 'pending' });
      jest.restoreAllMocks();
      const operation = await operations().findOne({ command: 'pages.access.policy.put', idempotencyKey: key });
      expect(operation?.progress).toMatchObject({ recovery: 'required', recoveryCode: 'marker-source-mismatch', recoveryPageId: hexOf(diverged) });
      expect(await markerOn(diverged)).not.toBeNull();
      expect(await entriesOf(diverged)).toEqual([]);
    });

    it('writes each Page an entry exactly once when the release stops partway and resumes', async () => {
      const anchor = await pageUnder(root, { path: '/follow-crash', creator: alice._id, ...tracked() });
      const first = await pageUnder(root, { path: '/follow-crash/a', ...tracked() });
      const second = await pageUnder(root, { path: '/follow-crash/b', ...tracked() });
      const events = await import('src/service/page-history/page-event-command');
      const real = events.runMarkerReleaseEventBatch;
      jest.spyOn(events, 'runMarkerReleaseEventBatch').mockImplementation(async (c, input) => {
        // The release lands for the first Page only, and the process stops before anything after it.
        await real(c, { ...input, items: input.items.filter((item) => !item.pageId.equals(second)) });
        throw new Error('stopped');
      });
      const key = nextKey();
      const action = { kind: 'put', bindings: [binding('user', alice._id, 'manage')], expectedRevision: null, expectedInheritedSource: sourceOf(root) };
      await command(alice._id, anchor, action as PageAccessPolicyAction, key).catch(() => undefined);
      jest.restoreAllMocks();
      expect(await markerOn(second)).not.toBeNull();
      expect(await markerOn(first)).toBeNull();
      // The released Page's entry still waits in its outbox, which a resume does not visit; a repair finishes it.
      expect(await entriesOf(first)).toHaveLength(0);

      const operation = await operations().findOne({ command: 'pages.access.policy.put', idempotencyKey: key });
      await operations().updateOne({ _id: operation?._id }, { $set: { 'lease.until': new Date(0) } });
      expect(await command(alice._id, anchor, action as PageAccessPolicyAction, key)).toMatchObject({ outcome: 'applied' });
      await materializePendingEntry(crowi, first);
      const [firstEntry, ...firstRest] = await entriesOf(first);
      const [secondEntry, ...secondRest] = await entriesOf(second);
      expect(firstRest).toEqual([]);
      expect(secondRest).toEqual([]);
      expect(secondEntry).toEqual(firstEntry);
      expect(firstEntry).toMatchObject({ action: 'follow', cause: 'install', operationId: hexOf(operation?._id) });
      expect(await entriesOf(anchor)).toHaveLength(1);
    });
  });

  describe('AC-4: request identity and the refusals before anything durable (P-3 / P-7)', () => {
    it('answers a resend from its operation even after the actor lost MANAGE through it, and refuses a different body under the same key', async () => {
      const anchor = await pageUnder(root, { path: '/ac4', creator: alice._id });
      const key = nextKey();
      const bindings = [binding('user', bob._id, 'manage')];
      // Giving MANAGE away is confirmed first; the confirmed request is the one this key names.
      const asked = (await install(alice._id, anchor, bindings)) as { digest: string };
      const confirmed = { confirmDestructive: true, confirmationDigest: asked.digest, confirmationReason: 'caller-loses-manage' as const };
      const first = await install(alice._id, anchor, bindings, confirmed, key);
      expect(first).toMatchObject({ outcome: 'applied' });
      // Alice can no longer read the Page, yet her resend replays what she was answered.
      expect(
        await command(alice._id, anchor, { kind: 'put', bindings, expectedRevision: null, expectedInheritedSource: sourceOf(root), ...confirmed }, key),
      ).toEqual(first);
      expect(
        await command(
          alice._id,
          anchor,
          { kind: 'put', bindings: [binding('user', alice._id, 'manage')], expectedRevision: null, expectedInheritedSource: sourceOf(root) },
          key,
        ),
      ).toEqual({ outcome: 'idempotency-conflict' });
      // A new key from Alice is a new request: she is now hidden from the Page.
      expect(await command(alice._id, anchor, { kind: 'put', bindings, expectedRevision: null, expectedInheritedSource: sourceOf(root) })).toEqual({
        outcome: 'hidden',
      });
    });

    it('refuses hidden, missing and read-only actors with no operation, snapshot or marker', async () => {
      const carol = await makeUser(crowi);
      const restricted = await publishPolicy(crowi, [binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);
      const page = await pageUnder(restricted, { path: '/ac4-refusals' });
      const before = await durableCounts();
      const action: PageAccessPolicyAction = {
        kind: 'put',
        bindings: [binding('user', alice._id, 'manage')],
        expectedRevision: null,
        expectedInheritedSource: sourceOf(restricted),
      };
      expect(await command(carol._id, page, action)).toEqual({ outcome: 'hidden' });
      expect(await command(bob._id, page, action)).toEqual({ outcome: 'forbidden' });
      expect(await command(alice._id, newId(), action)).toEqual({ outcome: 'not-found' });
      const stub = await pageUnder(restricted, { path: '/ac4-stub', redirectTo: '/ac4-refusals' });
      expect(await command(alice._id, stub, action)).toEqual({ outcome: 'not-found' });
      expect(await durableCounts()).toEqual(before);
    });

    it('requires model authority before anything else', async () => {
      setRequestAuthorityForTests(crowi, null);
      const anchor = await pageUnder(root, { path: '/ac4-legacy' });
      expect(
        await command(alice._id, anchor, {
          kind: 'put',
          bindings: [binding('user', alice._id, 'manage')],
          expectedRevision: null,
          expectedInheritedSource: sourceOf(root),
        }),
      ).toEqual({
        outcome: 'failed',
        code: 'policy-model-required',
        replay: false,
      });
    });
  });

  describe('AC-6: confirmation before the first marker and a removal confirmed against the inherited source (P-5 / P-6)', () => {
    it('asks to confirm a removal that lands on a source with no actionable manager, against that source digest, writing no marker', async () => {
      const carol = await makeUser(crowi);
      const outerId = newId();
      const outerHead = await publishPolicy(crowi, [binding('user', carol._id, 'read')], { kind: 'page', anchorPageId: outerId });
      await pageUnder(outerHead, { _id: outerId, path: '/ac6' });
      const inner = await pageUnder(outerHead, { path: '/ac6/inner' });
      // Alice cannot manage the outer policy, but she owns the inner anchor (installed directly as a fixture).
      const innerHead = await publishPolicy(crowi, [binding('user', alice._id, 'manage')], { kind: 'page', anchorPageId: inner });
      await pages().updateOne({ _id: inner }, { $set: { effectiveAccessPolicyId: innerHead._id } });

      const expectedDigest = canonicalizeBindings([{ principalType: 'user', principalId: hexOf(carol._id), level: 'read' }] as never).digest;
      const refused = await remove(alice._id, inner);
      expect(refused).toEqual({
        outcome: 'failed',
        code: 'destructive-confirmation-required',
        replay: false,
        digest: expectedDigest,
        reason: 'no-actionable-manager',
      });
      expect(await pages().countDocuments({ accessPolicyTransition: { $ne: null } })).toBe(0);
      expect(await pointerOf(inner)).toBe(hexOf(innerHead._id));

      // A wrong digest is refused the same way; the exact digest and reason go through under a new key.
      expect(
        await remove(alice._id, inner, { confirmDestructive: true, confirmationDigest: 'f'.repeat(64), confirmationReason: 'no-actionable-manager' }),
      ).toMatchObject({
        outcome: 'failed',
        code: 'destructive-confirmation-required',
      });
      expect(
        await remove(alice._id, inner, { confirmDestructive: true, confirmationDigest: expectedDigest, confirmationReason: 'no-actionable-manager' }),
      ).toMatchObject({
        outcome: 'applied',
        action: 'delete',
        policyId: hexOf(outerHead._id),
      });
      expect(await pointerOf(inner)).toBe(hexOf(outerHead._id));
    });

    it('asks to confirm an install that leaves nobody able to manage the Page, before any marker, and installs once confirmed', async () => {
      const anchor = await pageUnder(root, { path: '/ac6-install', creator: alice._id });
      const bindings = [binding('user', bob._id, 'read')];
      const refused = await install(alice._id, anchor, bindings);
      expect(refused).toMatchObject({
        outcome: 'failed',
        code: 'destructive-confirmation-required',
        reason: 'no-actionable-manager',
        digest: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      expect(await pages().countDocuments({ accessPolicyTransition: { $ne: null } })).toBe(0);
      expect(await pointerOf(anchor)).toBe(hexOf(root._id));
      const { digest, reason } = refused as { digest: string; reason: 'no-actionable-manager' };
      expect(await install(alice._id, anchor, bindings, { confirmDestructive: true, confirmationDigest: digest, confirmationReason: reason })).toMatchObject({
        outcome: 'applied',
      });
    });

    it('resumes a held install from the snapshot it completed, publishing that very manifest', async () => {
      const anchor = await pageUnder(root, { path: '/ac6-resume', creator: alice._id });
      // The write of the markers fails after the snapshot completed, which leaves the install pending.
      jest.spyOn(transitionModule, 'setPageAccessTransitionsBatch').mockResolvedValueOnce({ kind: 'pending' });
      const key = nextKey();
      const pending = await install(alice._id, anchor, [binding('user', alice._id, 'manage')], {}, key);
      expect(pending).toMatchObject({ outcome: 'pending' });
      const operation = await operations().findOne({ command: 'pages.access.policy.put', idempotencyKey: key });
      const intent = operation?.intent as { policy: { policyId: string; policyRevision: string } };
      expect(await manifests().findOne({ policyRevision: intent.policy.policyRevision })).toMatchObject({ state: 'complete' });

      // The same key resumes and publishes the manifest the operation already completed.
      await operations().updateOne({ _id: operation?._id }, { $set: { 'lease.until': new Date(0) } });
      const resumed = await install(alice._id, anchor, [binding('user', alice._id, 'manage')], {}, key);
      expect(resumed).toMatchObject({ outcome: 'applied', policyRevision: intent.policy.policyRevision });
      expect(await manifests().countDocuments({ policyId: (await headOf(intent.policy.policyId))._id })).toBe(1);
    });
  });

  describe('caller-loses-manage: a change that leaves someone else, but not the caller, able to manage the Page is confirmed first', () => {
    it('asks before an install that gives MANAGE only to a Role the caller is not in, refuses another reason, and installs once confirmed', async () => {
      const role = await makeRole(crowi);
      await joinRole(crowi, role, bob._id);
      const anchor = await pageUnder(root, { path: '/clm-install', creator: alice._id });
      const bindings = [binding('role', role, 'manage'), binding('role', await everyoneId(), 'read')];
      const refused = await install(alice._id, anchor, bindings);
      expect(refused).toMatchObject({ outcome: 'failed', code: 'destructive-confirmation-required', reason: 'caller-loses-manage' });
      expect(await pages().countDocuments({ accessPolicyTransition: { $ne: null } })).toBe(0);
      expect(await pointerOf(anchor)).toBe(hexOf(root._id));

      const { digest } = refused as { digest: string };
      expect(
        await install(alice._id, anchor, bindings, { confirmDestructive: true, confirmationDigest: digest, confirmationReason: 'no-actionable-manager' }),
      ).toMatchObject({
        outcome: 'failed',
        code: 'destructive-confirmation-required',
        reason: 'caller-loses-manage',
      });
      expect(
        await install(alice._id, anchor, bindings, { confirmDestructive: true, confirmationDigest: digest, confirmationReason: 'caller-loses-manage' }),
      ).toMatchObject({
        outcome: 'applied',
      });
    });

    it('asks nothing when the caller keeps MANAGE through a Role, and asks when an exact user binding of theirs overrides that Role', async () => {
      const role = await makeRole(crowi);
      await joinRole(crowi, role, alice._id);
      const kept = await pageUnder(root, { path: '/clm-role', creator: alice._id });
      expect(await install(alice._id, kept, [binding('role', role, 'manage')])).toMatchObject({ outcome: 'applied' });

      await joinRole(crowi, role, bob._id);
      const overridden = await pageUnder(root, { path: '/clm-override', creator: alice._id });
      expect(await install(alice._id, overridden, [binding('role', role, 'manage'), binding('user', alice._id, 'edit')])).toMatchObject({
        outcome: 'failed',
        code: 'destructive-confirmation-required',
        reason: 'caller-loses-manage',
      });
    });

    it('asks before a replacement that drops the caller below MANAGE, and keeps the head until confirmed', async () => {
      const anchor = await pageUnder(root, { path: '/clm-replace', creator: alice._id });
      expect(await install(alice._id, anchor, [binding('user', alice._id, 'manage')])).toMatchObject({ outcome: 'applied' });
      const state = await readPageAccessPolicyState(crowi, anchor);
      if (state?.kind !== 'explicit') throw new Error('not explicit');
      const replace = (extra: Partial<PageAccessPolicyAction> = {}) =>
        command(alice._id, anchor, {
          kind: 'put',
          bindings: [binding('user', bob._id, 'manage'), binding('user', alice._id, 'edit')],
          expectedRevision: state.own.headRevision as string,
          ...extra,
        } as PageAccessPolicyAction);
      const refused = await replace();
      expect(refused).toMatchObject({ outcome: 'failed', code: 'destructive-confirmation-required', reason: 'caller-loses-manage' });
      expect((await readCurrentPolicy(crowi, state.own._id))?.headRevision).toBe(state.own.headRevision);
      const { digest } = refused as { digest: string };
      expect(await replace({ confirmDestructive: true, confirmationDigest: digest, confirmationReason: 'caller-loses-manage' })).toMatchObject({
        outcome: 'applied',
      });
    });

    it('asks before a removal that lands the Page on a source where only someone else manages it', async () => {
      const outerId = newId();
      const outerHead = await publishPolicy(crowi, [binding('user', bob._id, 'manage'), binding('user', alice._id, 'read')], {
        kind: 'page',
        anchorPageId: outerId,
      });
      await pageUnder(outerHead, { _id: outerId, path: '/clm-remove' });
      const inner = await pageUnder(outerHead, { path: '/clm-remove/inner' });
      const innerHead = await publishPolicy(crowi, [binding('user', alice._id, 'manage')], { kind: 'page', anchorPageId: inner });
      await pages().updateOne({ _id: inner }, { $set: { effectiveAccessPolicyId: innerHead._id } });

      const refused = await remove(alice._id, inner);
      expect(refused).toMatchObject({
        outcome: 'failed',
        code: 'destructive-confirmation-required',
        reason: 'caller-loses-manage',
        digest: canonicalizeBindings([
          { principalType: 'user', principalId: hexOf(alice._id), level: 'read' },
          { principalType: 'user', principalId: hexOf(bob._id), level: 'manage' },
        ] as never).digest,
      });
      expect(await pointerOf(inner)).toBe(hexOf(innerHead._id));
      const { digest } = refused as { digest: string };
      expect(await remove(alice._id, inner, { confirmDestructive: true, confirmationDigest: digest, confirmationReason: 'caller-loses-manage' })).toMatchObject(
        {
          outcome: 'applied',
          action: 'delete',
        },
      );
      expect(await pointerOf(inner)).toBe(hexOf(outerHead._id));
    });
  });
});

describe('page policy commands — link claims (AC-5)', () => {
  afterEach(async () => {
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
    await clearCollections('pages', 'authorizationoperations');
    await resetNonRootPolicies();
  });

  it('refuses manage for a link claim with its index and code even when the caller confirmed, writing nothing', async () => {
    const alice = await makeUser(crowi);
    await enableArmsForTest('page-marker-producers');
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    const root = await readPolicyByScope(crowi, { kind: 'root' });
    if (!root) throw new Error('no root');
    const anchor = await pageUnder(root, { path: '/ac5', creator: alice._id });
    const before = await durableCounts();
    const outcome = await command(alice._id, anchor, {
      kind: 'put',
      bindings: [binding('user', alice._id, 'manage'), binding('linkClaimant', '*', 'manage')],
      expectedRevision: null,
      expectedInheritedSource: sourceOf(root),
      confirmDestructive: true,
      confirmationDigest: 'a'.repeat(64),
      confirmationReason: 'no-actionable-manager',
    } as PageAccessPolicyAction);
    expect(outcome).toEqual({ outcome: 'invalid-request', code: 'validation-error', bindingErrors: [{ index: 1, code: 'link-claimant-manage-not-allowed' }] });
    expect(await durableCounts()).toEqual(before);
  });
});

describe('page policy commands — link claim confirmation (AC-03, AC-08)', () => {
  let alice: { _id: Types.ObjectId };
  let bob: { _id: Types.ObjectId };

  beforeEach(async () => {
    alice = await makeUser(crowi);
    bob = await makeUser(crowi);
    await enableArmsForTest('page-marker-producers');
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
    await clearCollections('pages', 'authorizationoperations', 'userauthorizationstates', 'pagelinkshares');
    await historyEvents().deleteMany({});
    await collectionOf('pointeroperationgates' as never).deleteMany({});
    await resetNonRootPolicies();
  });

  const own = (actorId: Types.ObjectId, ...extra: ReturnType<typeof binding>[]) => [binding('user', actorId, 'manage'), ...extra];
  const link = () => binding('linkClaimant', '*', 'read');

  async function anchorAt(path: string, bindings: ReturnType<typeof binding>[], parent: PolicySnapshotHead | null = null) {
    const pageId = newId();
    const head = await publishPolicy(crowi, bindings, { kind: 'page', anchorPageId: pageId });
    await pageUnder(head, { _id: pageId, path });
    return { pageId, head, parent };
  }
  const holderOn = async (pageId: Types.ObjectId) => {
    const user = await makeUser(crowi);
    await claimPageFor(crowi, user._id, pageId);
    return user._id;
  };
  const warning = (outcome: PageAccessPolicyCommandOutcome) => {
    if (outcome.outcome !== 'link-claim-confirmation-required') throw new Error(`no warning: ${JSON.stringify(outcome)}`);
    return outcome.details;
  };
  const linkConfirmed = (digest: string) => ({ confirmDestructive: true, confirmationDigest: digest, confirmationReason: 'link-claims-retired' as const });

  it('asks about the claims first and about losing MANAGE next, and applies only with both', async () => {
    const parent = await anchorAt('/lcc/', own(bob._id, binding('user', alice._id, 'read')));
    const page = await anchorAt('/lcc/doc', own(alice._id, link()), parent.head);
    await holderOn(page.pageId);

    const asked = warning(await remove(alice._id, page.pageId));
    expect(asked).toMatchObject({ reason: 'link-claims-retired', linkClaimantCount: 1 });
    const refused = await remove(alice._id, page.pageId, linkConfirmed(asked.digest));
    expect(refused).toMatchObject({ outcome: 'failed', code: 'destructive-confirmation-required', reason: 'caller-loses-manage' });
    const self = (refused as { digest: string }).digest;
    const existing = { confirmDestructive: true, confirmationDigest: self, confirmationReason: 'caller-loses-manage' as const };

    expect(warning(await remove(alice._id, page.pageId, existing))).toMatchObject({ reason: 'link-claims-retired' });
    expect(await remove(alice._id, page.pageId, { ...existing, linkClaimConfirmationDigest: asked.digest })).toMatchObject({ outcome: 'applied' });
  });

  it('shows no count to a caller the change will refuse, and counts every Page for one who manages them all', async () => {
    const page = await anchorAt('/lcd', own(alice._id, link()));
    const foreign = await publishPolicy(crowi, own(bob._id, binding('user', alice._id, 'read'), link()));
    const child = await pageUnder(foreign, { path: '/lcd/child' });
    await holderOn(child);
    const counted = jest.spyOn(stateModule, 'captureConfirmedLinkClaimantIds');

    expect(await remove(alice._id, page.pageId)).toMatchObject({ outcome: 'failed', code: 'structural-forbidden' });
    expect(counted).not.toHaveBeenCalled();

    const mine = await publishPolicy(crowi, own(alice._id, link()));
    await pages().updateOne({ _id: child }, { $set: { effectiveAccessPolicyId: mine._id } });
    expect(warning(await remove(alice._id, page.pageId)).linkClaimantCount).toBe(1);
  });

  it('leaves the existing MANAGE question ahead of the structural refusal for a caller the change will refuse', async () => {
    const parent = await anchorAt('/lce/', own(bob._id, binding('user', alice._id, 'read')));
    const page = await anchorAt('/lce/doc', own(alice._id, link()), parent.head);
    const foreign = await publishPolicy(crowi, own(bob._id, binding('user', alice._id, 'read'), link()));
    await holderOn(await pageUnder(foreign, { path: '/lce/doc/child' }));

    const refused = await remove(alice._id, page.pageId);
    expect(refused).toMatchObject({ outcome: 'failed', code: 'destructive-confirmation-required', reason: 'caller-loses-manage' });
    const digest = (refused as { digest: string }).digest;
    expect(
      await remove(alice._id, page.pageId, { confirmDestructive: true, confirmationDigest: digest, confirmationReason: 'caller-loses-manage' }),
    ).toMatchObject({ outcome: 'failed', code: 'structural-forbidden' });
  });

  it('cannot tell a refusal from a count past the bound, and prefers a refusal established before it', async () => {
    const page = await anchorAt('/lcf', own(alice._id, link()));
    const foreign = await publishPolicy(crowi, own(bob._id, binding('user', alice._id, 'read'), link()));
    await pageUnder(foreign, { path: '/lcf/refused' });
    const more: Types.ObjectId[] = [];
    for (let i = 0; i < 100; i++) more.push(await pageUnder(page.head, { path: `/lcf/p${i}` }));
    await holderOn(more[0]);

    jest.replaceProperty(impactModule.IMPACT_LIMITS, 'pages', 1 as never);
    expect(warning(await remove(alice._id, page.pageId))).toMatchObject({ linkClaimantCount: null, linkShareRevoked: null });
    jest.restoreAllMocks();

    const real = resolverModule.scanRegion;
    jest.spyOn(resolverModule, 'scanRegion').mockImplementation(async (c, input) => {
      if (input.budget && input.after) throw new AuthorizationReadBudgetExceededError();
      return real(c, input);
    });
    expect(await remove(alice._id, page.pageId)).toMatchObject({ outcome: 'failed', code: 'structural-forbidden' });
  });

  it('keeps the fingerprint of a request that carries no link-claim field', async () => {
    const page = await anchorAt('/lcg', own(alice._id));
    const state = await readPageAccessPolicyState(crowi, page.pageId);
    if (state?.kind !== 'explicit') throw new Error('not explicit');
    const bindings = own(alice._id, binding('user', bob._id, 'read'));
    const action: PageAccessPolicyAction = { kind: 'put', bindings, expectedRevision: state.own.headRevision as string };
    const key = nextKey();
    const first = await command(alice._id, page.pageId, action, key);
    expect(first).toMatchObject({ outcome: 'applied' });

    const stored = await operations().findOne({ idempotencyKey: key });
    const sorted = [...bindings].sort((a, b) =>
      JSON.stringify([a.principalType, a.principalId, a.level]) < JSON.stringify([b.principalType, b.principalId, b.level]) ? -1 : 1,
    );
    expect(stored?.requestFingerprint).toBe(
      sha256Hex(
        canonicalJson({
          pageId: hexOf(page.pageId),
          action: 'put',
          bindings: sorted,
          expectedRevision: state.own.headRevision,
          expectedInheritedSource: null,
          confirmDestructive: false,
          confirmationDigest: null,
          confirmationReason: null,
        }),
      ),
    );
    expect(await command(alice._id, page.pageId, action, key)).toEqual(first);
  });
});

describe('page policy commands — the top page follows the wiki-wide default', () => {
  let alice: { _id: Types.ObjectId };
  let root: PolicySnapshotHead;

  beforeEach(async () => {
    alice = await makeUser(crowi);
    await enableArmsForTest('page-marker-producers');
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    root = await rootHead();
  });

  afterEach(async () => {
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
    await clearCollections('pages', 'authorizationoperations');
    await historyEvents().deleteMany({});
    await collectionOf('pointeroperationgates' as never).deleteMany({});
    await resetNonRootPolicies();
  });

  it('refuses an install on `/` before anything durable, leaving every pointer in the wiki where it was', async () => {
    const top = await pageUnder(root, { path: '/', authorizationPath: '/', creator: alice._id });
    const other = await pageUnder(root, { path: '/elsewhere', creator: alice._id });
    const before = await durableCounts();
    const outcome = await install(alice._id, top, [binding('user', alice._id, 'manage')]);
    expect(outcome).toEqual({ outcome: 'failed', code: 'root-page-follows-default', replay: false });
    expect(await durableCounts()).toEqual(before);
    expect(await collectionOf('pageaccesspolicies').countDocuments({ scopeKey: `page:${hexOf(top)}` })).toBe(0);
    expect(await pointerOf(top)).toBe(hexOf(root._id));
    expect(await pointerOf(other)).toBe(hexOf(root._id));
  });

  it('refuses a removal on `/` the same way, writing nothing', async () => {
    const top = await pageUnder(root, { path: '/', authorizationPath: '/', creator: alice._id });
    const before = await durableCounts();
    const outcome = await command(alice._id, top, {
      kind: 'delete',
      expectedRevision: root.headRevision as string,
      expectedInheritedSource: sourceOf(root),
    } as PageAccessPolicyAction);
    expect(outcome).toEqual({ outcome: 'failed', code: 'root-page-follows-default', replay: false });
    expect(await durableCounts()).toEqual(before);
    expect(await pointerOf(top)).toBe(hexOf(root._id));
  });
});

describe('page policy commands — plan operations', () => {
  let alice: { _id: Types.ObjectId };
  let bob: { _id: Types.ObjectId };
  let root: PolicySnapshotHead;

  beforeEach(async () => {
    // These cases exercise the command after the validation gate; the gate itself is covered with the approval service.
    bypassPlanValidationGateForTests(true);
    alice = await makeUser(crowi);
    bob = await makeUser(crowi);
    await enableArmsForTest('page-marker-producers');
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    root = await rootHead();
  });

  afterEach(async () => {
    bypassPlanValidationGateForTests(false);
    jest.restoreAllMocks();
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
    await clearCollections('pages', 'authorizationoperations');
    await historyEvents().deleteMany({});
    await collectionOf('pointeroperationgates' as never).deleteMany({});
    await resetNonRootPolicies();
  });

  const planContext = () => ({ planId: hexOf(newId()), digest: 'c'.repeat(64), executionId: hexOf(newId()), restoreOfOperationId: null });
  const planKey = () => `accessplan_${hexOf(newId())}`;

  /** The intent and fingerprint a request would be accepted with, taken without creating the operation. */
  async function captureAccepted(run: () => Promise<unknown>): Promise<BeginAuthorizationOperationInput> {
    let captured: BeginAuthorizationOperationInput | null = null;
    const spy = jest.spyOn(opsModule, 'beginAuthorizationOperation').mockImplementationOnce(async (_crowi, input) => {
      captured = input;
      return { kind: 'invalid-envelope', code: 'captured' };
    });
    await run();
    spy.mockRestore();
    if (!captured) throw new Error('nothing was accepted');
    return captured;
  }

  /** Run a request as the approval of a stored plan would: the intent and fingerprint fixed, the new-request path skipped. */
  async function runPlan(
    actorId: Types.ObjectId,
    pageId: Types.ObjectId,
    action: PageAccessPolicyAction,
    accepted: BeginAuthorizationOperationInput,
    context = planContext(),
    key = planKey(),
  ) {
    const outcome = await writePageAccessPolicyCommand(crowi, {
      pageId,
      actorId,
      idempotencyKey: key,
      action,
      dispatcher: dispatcher(),
      source: 'web',
      planContext: {
        kind: accepted.kind as 'policy-edit' | 'page-transition',
        intent: { ...accepted.intent, planContext: context },
        fingerprint: accepted.requestFingerprint,
      },
    });
    const row = await operations().findOne({ actorKey: hexOf(actorId), idempotencyKey: key });
    return { outcome, row, context, key };
  }

  const replaceAction = (state: { own: PolicySnapshotHead }, bindings: ReturnType<typeof binding>[]): PageAccessPolicyAction => ({
    kind: 'put',
    bindings,
    expectedRevision: state.own.headRevision as string,
  });

  it('accepts a replacement from its stored intent without the new-request reads, writes a replace receipt that stays out of the outcome, and leaves a raw replacement without one', async () => {
    const anchor = await pageUnder(root, { path: '/plan-replace', creator: alice._id });
    expect(await install(alice._id, anchor, [binding('user', alice._id, 'manage')])).toMatchObject({ outcome: 'applied' });
    const state = await readPageAccessPolicyState(crowi, anchor);
    if (state?.kind !== 'explicit') throw new Error('not explicit');
    const action = replaceAction(state, [binding('user', alice._id, 'manage'), binding('user', bob._id, 'edit')]);
    const accepted = await captureAccepted(() => command(alice._id, anchor, action));

    // bob holds no MANAGE over the page: the plan admission does not look, because the approval already did.
    const { outcome, row, context } = await runPlan(bob._id, anchor, action, accepted);
    expect(outcome).toMatchObject({ outcome: 'applied', action: 'put' });
    expect(Object.keys(outcome)).not.toContain('restoreReceipt');
    const policyRevision = (outcome as { policyRevision: string }).policyRevision;
    const expected = {
      version: 1,
      kind: 'replace',
      planId: context.planId,
      anchorPageId: hexOf(anchor),
      policyId: hexOf(state.own._id),
      headRevisionBefore: state.own.headRevision,
      headRevisionAfter: policyRevision,
      inheritedSource: null,
      repointedStatus: 'complete',
      unavailableReason: null,
      pages: [],
    };
    expect(row?.state).toBe('succeeded');
    expect(row?.result).toMatchObject({ kind: 'applied', restoreReceipt: expected });
    expect(row?.progress.restoreReceipt).toEqual(expected);

    // The same replacement as a raw request leaves no receipt anywhere.
    const raw = await command(alice._id, anchor, replaceAction({ own: await headOf(state.own._id) }, [binding('user', alice._id, 'manage')]));
    expect(raw).toMatchObject({ outcome: 'applied' });
    const rawRow = await operations().findOne({ _id: new (await import('mongoose')).Types.ObjectId((raw as { operationId: string }).operationId) });
    expect(Object.hasOwn(rawRow?.result ?? {}, 'restoreReceipt')).toBe(false);
    expect(Object.hasOwn(rawRow?.progress ?? {}, 'restoreReceipt')).toBe(false);
  });

  it('applies a plan replacement while another topology holds the pointer gate, as a raw replacement does', async () => {
    const anchor = await pageUnder(root, { path: '/plan-gate', creator: alice._id });
    expect(await install(alice._id, anchor, [binding('user', alice._id, 'manage')])).toMatchObject({ outcome: 'applied' });
    const state = await readPageAccessPolicyState(crowi, anchor);
    if (state?.kind !== 'explicit') throw new Error('not explicit');
    const action = replaceAction(state, [binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);
    const accepted = await captureAccepted(() => command(alice._id, anchor, action));
    const { outcome } = await withPointerGateHeld(crowi, () => runPlan(alice._id, anchor, action, accepted));
    expect(outcome).toMatchObject({ outcome: 'applied' });
  });

  it('still answers a key that already names a different request as an idempotency conflict', async () => {
    const anchor = await pageUnder(root, { path: '/plan-conflict', creator: alice._id });
    expect(await install(alice._id, anchor, [binding('user', alice._id, 'manage')])).toMatchObject({ outcome: 'applied' });
    const state = await readPageAccessPolicyState(crowi, anchor);
    if (state?.kind !== 'explicit') throw new Error('not explicit');
    const action = replaceAction(state, [binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);
    const accepted = await captureAccepted(() => command(alice._id, anchor, action));
    const key = planKey();
    // A raw request of another body got to the plan's key first.
    expect(await command(alice._id, anchor, replaceAction(state, [binding('user', alice._id, 'manage')]), key)).toMatchObject({ outcome: 'applied' });
    const { outcome } = await runPlan(alice._id, anchor, action, accepted, planContext(), key);
    expect(outcome).toEqual({ outcome: 'idempotency-conflict' });
  });

  it('ends a replacement that drops the approver below MANAGE without an acknowledgement as caller-loses-manage, applying nothing', async () => {
    const anchor = await pageUnder(root, { path: '/plan-clm-replace', creator: alice._id });
    expect(await install(alice._id, anchor, [binding('user', alice._id, 'manage')])).toMatchObject({ outcome: 'applied' });
    const state = await readPageAccessPolicyState(crowi, anchor);
    if (state?.kind !== 'explicit') throw new Error('not explicit');
    const action = replaceAction(state, [binding('user', bob._id, 'manage'), binding('user', alice._id, 'edit')]);
    const accepted = await captureAccepted(() => command(alice._id, anchor, action));
    const { outcome, row } = await runPlan(alice._id, anchor, action, accepted);
    expect(outcome).toMatchObject({ outcome: 'failed', code: 'caller-loses-manage' });
    expect(row).toMatchObject({ state: 'failed', result: { failure: { code: 'caller-loses-manage' } } });
    expect((await readCurrentPolicy(crowi, state.own._id))?.headRevision).toBe(state.own.headRevision);

    // A raw request for the same change keeps its code.
    expect(await command(alice._id, anchor, action)).toMatchObject({
      outcome: 'failed',
      code: 'destructive-confirmation-required',
      reason: 'caller-loses-manage',
    });
  });

  it('records, before any marker is released, every re-pointed Page with its previous pointer for an install and for a removal', async () => {
    const anchor = await pageUnder(root, { path: '/plan-install', creator: alice._id });
    const child = await pageUnder(root, { path: '/plan-install/child' });
    const outside = await pageUnder(root, { path: '/plan-installx' });
    const state = await readPageAccessPolicyState(crowi, anchor);
    if (state?.kind !== 'inherited') throw new Error('not inherited');
    const install = (): PageAccessPolicyAction => ({
      kind: 'put',
      bindings: [binding('user', alice._id, 'manage')],
      expectedRevision: null,
      expectedInheritedSource: sourceOf(state.effective),
    });
    const accepted = await captureAccepted(() => command(alice._id, anchor, install()));
    const { outcome, row, context } = await runPlan(alice._id, anchor, install(), accepted);
    expect(outcome).toMatchObject({ outcome: 'applied', action: 'put' });
    const policyId = (outcome as { policyId: string }).policyId;
    const policyRevision = (outcome as { policyRevision: string }).policyRevision;
    const receipt = row?.result?.restoreReceipt;
    expect(receipt).toMatchObject({
      version: 1,
      kind: 'install',
      planId: context.planId,
      anchorPageId: hexOf(anchor),
      policyId,
      headRevisionBefore: null,
      headRevisionAfter: policyRevision,
      inheritedSource: sourceOf(state.effective),
      repointedStatus: 'complete',
      unavailableReason: null,
    });
    expect([...receipt.pages].sort((a: { pageId: string }, b: { pageId: string }) => (a.pageId < b.pageId ? -1 : 1))).toEqual(
      [
        { pageId: hexOf(anchor), before: hexOf(root._id) },
        { pageId: hexOf(child), before: hexOf(root._id) },
      ].sort((a, b) => (a.pageId < b.pageId ? -1 : 1)),
    );
    expect(row?.progress.restoreReceipt).toEqual(receipt);
    expect(await pointerOf(outside)).toBe(hexOf(root._id));

    // The removal back to the inherited source: the receipt names the anchor's policy as the previous pointer.
    const own = await readPageAccessPolicyState(crowi, anchor);
    if (own?.kind !== 'explicit' || !own.inherited) throw new Error('not explicit');
    const removal = (): PageAccessPolicyAction => ({
      kind: 'delete',
      expectedRevision: own.own.headRevision as string,
      expectedInheritedSource: sourceOf(own.inherited!.policy),
    });
    const removalAccepted = await captureAccepted(() => command(alice._id, anchor, removal()));
    const removed = await runPlan(alice._id, anchor, removal(), removalAccepted);
    expect(removed.outcome).toMatchObject({ outcome: 'applied', action: 'delete' });
    expect(removed.row?.result.restoreReceipt).toMatchObject({
      kind: 'inherit',
      policyId,
      headRevisionBefore: policyRevision,
      headRevisionAfter: null,
      inheritedSource: sourceOf(root),
      repointedStatus: 'complete',
    });
    expect(removed.row?.result.restoreReceipt.pages.map((p: { before: string }) => p.before)).toEqual([policyId, policyId]);
  });

  it('does not recompute the receipt a stopped install already recorded, and rebuilds the same one from the markers when it stopped before recording', async () => {
    const run = async (path: string, crashAt: 'after' | 'before') => {
      const anchor = await pageUnder(root, { path, creator: alice._id });
      await pageUnder(root, { path: `${path}/child` });
      const state = await readPageAccessPolicyState(crowi, anchor);
      if (state?.kind !== 'inherited') throw new Error('not inherited');
      const action: PageAccessPolicyAction = {
        kind: 'put',
        bindings: [binding('user', alice._id, 'manage')],
        expectedRevision: null,
        expectedInheritedSource: sourceOf(state.effective),
      };
      const accepted = await captureAccepted(() => command(alice._id, anchor, action));
      const real = opsModule.advanceOperationProgress;
      const spy = jest.spyOn(opsModule, 'advanceOperationProgress').mockImplementation(async (handle, patch) => {
        if (!('restoreReceipt' in patch)) return real(handle, patch);
        if (crashAt === 'before') throw new Error('stopped before the receipt');
        const recorded = await real(handle, patch);
        throw new Error(`stopped after the receipt (${recorded})`);
      });
      const context = planContext();
      const key = planKey();
      await expect(runPlan(alice._id, anchor, action, accepted, context, key)).rejects.toThrow(/stopped/);
      spy.mockRestore();
      const stopped = await operations().findOne({ idempotencyKey: key });
      await operations().updateOne({ _id: stopped?._id }, { $set: { 'lease.until': new Date(Date.now() - 1000) } });
      const resumed = await runPlan(alice._id, anchor, action, accepted, context, key);
      return { stopped, resumed, anchor };
    };

    const after = await run('/plan-stop-after', 'after');
    const recorded = after.stopped?.progress.restoreReceipt;
    expect(recorded).toBeDefined();
    expect(after.resumed.outcome).toMatchObject({ outcome: 'applied' });
    expect(after.resumed.row?.result.restoreReceipt).toEqual(recorded);

    const before = await run('/plan-stop-before', 'before');
    expect(before.stopped?.progress.restoreReceipt).toBeUndefined();
    expect(before.resumed.outcome).toMatchObject({ outcome: 'applied' });
    expect(before.resumed.row?.result.restoreReceipt).toMatchObject({ kind: 'install', repointedStatus: 'complete', pages: expect.any(Array) });
    expect(before.resumed.row?.result.restoreReceipt.pages).toHaveLength(2);
  });

  it('ends an install that leaves only someone else able to manage the Page, without an acknowledgement, as caller-loses-manage with no marker', async () => {
    const role = await makeRole(crowi);
    await joinRole(crowi, role, bob._id);
    const anchor = await pageUnder(root, { path: '/plan-clm-install', creator: alice._id });
    const state = await readPageAccessPolicyState(crowi, anchor);
    if (state?.kind !== 'inherited') throw new Error('not inherited');
    const action: PageAccessPolicyAction = {
      kind: 'put',
      bindings: [binding('role', role, 'manage'), binding('role', await everyoneId(), 'read')],
      expectedRevision: null,
      expectedInheritedSource: sourceOf(state.effective),
    };
    const accepted = await captureAccepted(() => command(alice._id, anchor, action));
    const { outcome, row } = await runPlan(alice._id, anchor, action, accepted);
    expect(outcome).toMatchObject({ outcome: 'failed', code: 'caller-loses-manage' });
    expect(row).toMatchObject({ state: 'failed', result: { failure: { code: 'caller-loses-manage' } } });
    expect(await pages().countDocuments({ accessPolicyTransition: { $ne: null } })).toBe(0);
    expect(await pointerOf(anchor)).toBe(hexOf(root._id));
    expect(await command(alice._id, anchor, action)).toMatchObject({ outcome: 'failed', code: 'destructive-confirmation-required' });
  });
});
