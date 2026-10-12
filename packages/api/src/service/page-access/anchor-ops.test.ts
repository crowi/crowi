import type { Types } from 'mongoose';
import { canonicalizeBindings } from 'src/models/page-access-canonical';
import { readCurrentPolicyGrants } from 'src/models/page-access-grant';
import { type PolicySnapshotHead, readCurrentPolicy, readPolicyByScope } from 'src/models/page-access-policy';
import { readEveryoneRole } from 'src/models/role';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import {
  binding,
  clearCollections,
  collectionOf,
  hexOf,
  joinRole,
  makeRole,
  makeUser,
  newId,
  pageUnder,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';
import { createAdminAuthorizationDispatcher } from './admin-operations';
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
      // Only the anchor records the change: the Pages below it get no entry of their own.
      expect(await historyEvents().countDocuments({ page: child })).toBe(0);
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
      const busy = await pageUnder(root, { path: '/ac6-resume/busy', accessPolicyTransition: null });
      // Another operation's marker on a member holds the install pending after its snapshot completed.
      const otherOperation = newId();
      await pages().updateOne(
        { _id: busy },
        {
          $set: {
            accessPolicyTransition: { operationId: otherOperation, kind: 'visibility', fence: 'x', sourceDigestInputs: { sourceGeneration: 0 } },
            accessGeneration: 1,
          },
        },
      );
      const key = nextKey();
      const pending = await install(alice._id, anchor, [binding('user', alice._id, 'manage')], {}, key);
      expect(pending).toMatchObject({ outcome: 'pending' });
      const operation = await operations().findOne({ command: 'pages.access.policy.put', idempotencyKey: key });
      const intent = operation?.intent as { policy: { policyId: string; policyRevision: string } };
      expect(await manifests().findOne({ policyRevision: intent.policy.policyRevision })).toMatchObject({ state: 'complete' });

      // The other marker goes; the same key resumes and publishes the manifest the operation already completed.
      await pages().updateOne({ _id: busy }, { $set: { accessPolicyTransition: null, accessGeneration: 2 } });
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
