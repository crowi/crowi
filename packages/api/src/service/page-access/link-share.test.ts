import { Types } from 'mongoose';
import { type PolicySnapshotHead, readCurrentPolicy, readPolicyByScope } from 'src/models/page-access-policy';
import { deletePageLinkShare, readPageLinkShare } from 'src/models/page-link-share';
import { readEveryoneRole } from 'src/models/role';
import { readUserAuthorizationState } from 'src/models/user-authorization-state';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { adminUser, approvalBody, approve, dispatcherOf, okOf, principal, propose, reload, replace, review } from 'src/test/access-change-plan-helpers';
import {
  accessKeyFor,
  binding,
  claimPageFor,
  clearCollections,
  collectionOf,
  hexOf,
  linkClaim,
  makeUser,
  newId,
  pageUnder,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { createRecordingPorts, expireLease } from 'src/test/authorization-operation-fixtures';
import { acceptingDispatcher, armOff, armOn, confirmationOf, planFor, randomTag, readyPage, runHierarchyCommand } from 'src/test/hierarchy-fixtures';
import { crowi } from 'src/test/setup';
import { resumeAccessChangeExecution } from './access-change-approval';
import * as restoreModule from './access-change-restore';
import { runRootPolicyEdit } from './admin-operations';
import { type PageAccessPolicyAction, writePageAccessPolicyCommand } from './anchor-ops';
import * as operationsModule from './authorization-operations';
import { checkActor, DifferenceCollector } from './cutover-reconcile';
import * as linkShareModule from './link-share';
import * as mutationOperations from './mutation-operations';
import { runClaimChangeOperation } from './mutation-operations';
import { setPageAccessTransition } from './page-transition';
import { previewRecoveryRepair } from './recovery-repair';
import { openRecoveryMaintenance, runMaintenanceRecoveryRepair } from './recovery-repair-maintenance';

/** Link claims against the real policy, plan, move and repair commands: who may claim, and when a claim is retired. */

const pages = () => collectionOf('pages');
let seq = 0;
const nextKey = () => `link-share-${Date.now().toString(36)}-${seq++}-xxxxxxxx`;

type Owner = { _id: Types.ObjectId };
const sharing = (owner: Owner) => [binding('user', owner._id, 'manage'), binding('linkClaimant', '*', 'read')];
const closed = (owner: Owner) => [binding('user', owner._id, 'manage')];

const rootHead = async (): Promise<PolicySnapshotHead> => (await readPolicyByScope(crowi, { kind: 'root' })) as PolicySnapshotHead;

/** A seeded Page that is the anchor of its own policy. */
async function anchor(path: string, owner: Owner, bindings: ReturnType<typeof binding>[]) {
  const page = await readyPage(path, owner, { grant: 2 });
  const head = await publishPolicy(crowi, bindings, { kind: 'page', anchorPageId: page._id as Types.ObjectId });
  await pages().updateOne({ _id: page._id }, { $set: { effectiveAccessPolicyId: head._id, authorizationPath: path } });
  return { pageId: page._id as Types.ObjectId, head };
}

/** A new user who joined the Page with its current key. */
async function claimant(pageId: Types.ObjectId): Promise<Types.ObjectId> {
  const user = await makeUser(crowi);
  const outcome = await runClaimChangeOperation(crowi, await linkClaim(crowi, pageId, user._id), { ports: createRecordingPorts().ports });
  expect(outcome).toMatchObject({ kind: 'applied', granted: true });
  return user._id;
}

const holdsClaim = async (userId: Types.ObjectId, pageId: Types.ObjectId): Promise<boolean> =>
  (await readUserAuthorizationState(crowi, userId)).claims.some((claim) => claim.pageId.equals(pageId));

const write = (pageId: Types.ObjectId, actor: Owner, action: PageAccessPolicyAction) =>
  writePageAccessPolicyCommand(crowi, { pageId, actorId: actor._id, idempotencyKey: nextKey(), action, dispatcher: acceptingDispatcher() });

const sourceOf = (head: PolicySnapshotHead) => ({ policyId: hexOf(head._id), headRevision: head.headRevision as string });

let owner: Owner;

beforeEach(async () => {
  jest.spyOn(operationsModule, 'createDefaultAuthorizationPorts').mockImplementation(() => createRecordingPorts().ports);
  jest.spyOn(restoreModule, 'registerPolicyRestoreSourceCheck').mockImplementation(() => undefined);
  await armOn('model');
  owner = await makeUser(crowi);
});

afterEach(async () => {
  jest.restoreAllMocks();
  await armOff();
  await clearCollections('pages', 'authorizationoperations', 'authorizationauditevents', 'userauthorizationstates', 'pagelinkclaims', 'pagelinkshares');
  await collectionOf('accesschangeplans').deleteMany({});
  await collectionOf('pointeroperationgates' as never).deleteMany({});
  await resetNonRootPolicies();
});

describe('link claims need the access key', () => {
  it('a key checked before the Page moved on adds no claim at the generation it moved to', async () => {
    const { pageId } = await anchor(`/ls-${randomTag()}`, owner, sharing(owner));
    const user = await makeUser(crowi);
    const accessKey = await accessKeyFor(crowi, pageId);
    const real = linkShareModule.verifyPageLinkShareKey;
    // The Page changes generation (as a move under another policy does) right after the key was accepted.
    jest.spyOn(linkShareModule, 'verifyPageLinkShareKey').mockImplementationOnce(async (...args) => {
      const verified = await real(...args);
      await pages().updateOne({ _id: pageId }, { $inc: { accessGeneration: 2 } });
      return verified;
    });
    const outcome = await runClaimChangeOperation(crowi, { pageId, actorId: user._id, action: 'add', accessKey }, { ports: createRecordingPorts().ports });
    expect(outcome.kind).not.toBe('applied');
    expect(await holdsClaim(user._id, pageId)).toBe(false);
  });

  it('runClaimChangeOperation with a wrong key adds no claim in legacy and model authority', async () => {
    const { pageId } = await anchor(`/ls-${randomTag()}`, owner, sharing(owner));
    const user = await makeUser(crowi);
    const otherPageKey = await accessKeyFor(crowi, newId());
    await accessKeyFor(crowi, pageId);

    for (const mode of ['model', 'legacy'] as const) {
      setRequestAuthorityForTests(crowi, mode === 'model' ? { mode: 'model', version: 1 } : null);
      for (const accessKey of ['x'.repeat(22), otherPageKey, '']) {
        const outcome = await runClaimChangeOperation(crowi, { pageId, actorId: user._id, action: 'add', accessKey }, { ports: createRecordingPorts().ports });
        expect(outcome.kind).not.toBe('applied');
      }
      expect(await holdsClaim(user._id, pageId)).toBe(false);
      expect((await pages().findOne({ _id: pageId }))?.grantedUsers.map(String)).not.toContain(String(user._id));
    }
  });
});

describe('retirement when link sharing is disabled', () => {
  it('replace, own-policy removal, ancestor install and root replace that disable link sharing retire claims', async () => {
    const tag = randomTag();
    const root = await rootHead();

    const replaced = await anchor(`/ls-${tag}/replaced`, owner, sharing(owner));
    const replacedUser = await claimant(replaced.pageId);
    expect(await write(replaced.pageId, owner, { kind: 'put', bindings: closed(owner), expectedRevision: replaced.head.headRevision as string })).toMatchObject(
      {
        outcome: 'applied',
      },
    );
    expect(await holdsClaim(replacedUser, replaced.pageId)).toBe(false);
    expect(await readPageLinkShare(crowi, replaced.pageId)).toBeNull();
    expect(
      await collectionOf('authorizationauditevents').countDocuments({
        kind: 'link-claim.remove',
        detail: 'link-share-disabled',
        'target.userId': replacedUser,
      }),
    ).toBe(1);

    const removed = await anchor(`/ls-${tag}/removed`, owner, sharing(owner));
    const removedUser = await claimant(removed.pageId);
    expect(
      await write(removed.pageId, owner, {
        kind: 'delete',
        expectedRevision: removed.head.headRevision as string,
        expectedInheritedSource: sourceOf(root),
      }),
    ).toMatchObject({ outcome: 'applied' });
    expect(await holdsClaim(removedUser, removed.pageId)).toBe(false);

    const top = await anchor(`/ls-${tag}/top/`, owner, sharing(owner));
    const mid = await readyPage(`/ls-${tag}/top/mid/`, owner, { head: top.head });
    const leaf = await readyPage(`/ls-${tag}/top/mid/leaf`, owner, { head: top.head, grant: 2 });
    const leafUser = await claimant(leaf._id as Types.ObjectId);
    expect(
      await write(mid._id as Types.ObjectId, owner, {
        kind: 'put',
        bindings: closed(owner),
        expectedRevision: null,
        expectedInheritedSource: sourceOf(top.head),
      }),
    ).toMatchObject({ outcome: 'applied' });
    expect(await holdsClaim(leafUser, leaf._id as Types.ObjectId)).toBe(false);

    const admin = await adminUser();
    const replaceRoot = async (bindings: ReturnType<typeof binding>[]) =>
      runRootPolicyEdit(
        crowi,
        { dispatcher: acceptingDispatcher(), actorId: admin._id, idempotencyKey: nextKey() },
        { expectedRevision: (await rootHead()).headRevision as string, bindings },
      );
    const everyone = (await readEveryoneRole(crowi)) as { _id: Types.ObjectId };
    // The default must keep naming everyone, and at MANAGE so that neither replacement needs a confirmation.
    const open = [binding('role', everyone._id, 'manage')];
    try {
      expect(await replaceRoot([...open, binding('linkClaimant', '*', 'edit')])).toMatchObject({ kind: 'succeeded' });
      const underRoot = await readyPage(`/ls-${tag}/under-root`, owner, { head: await rootHead(), grant: 2 });
      const rootUser = await makeUser(crowi);
      await claimPageFor(crowi, rootUser._id, underRoot._id as Types.ObjectId);
      expect(await replaceRoot(open)).toMatchObject({ kind: 'succeeded' });
      expect(await holdsClaim(rootUser._id, underRoot._id as Types.ObjectId)).toBe(false);
    } finally {
      await replaceRoot(open);
    }
  });

  it('plan approval that disables link sharing retires claims', async () => {
    const { pageId } = await anchor(`/ls-${randomTag()}`, owner, sharing(owner));
    const user = await claimant(pageId);
    const who = principal(owner._id);
    const plan = await propose(who, replace(pageId, closed(owner)));

    await approve(who, plan, approvalBody(plan, await review(who, plan)));

    expect(await holdsClaim(user, pageId)).toBe(false);
    expect(await readPageLinkShare(crowi, pageId)).toBeNull();
  });

  it('re-enabling first retires leftover claims or answers link-claims-pending', async () => {
    const { pageId, head } = await anchor(`/ls-${randomTag()}`, owner, closed(owner));
    const leftover = await makeUser(crowi);
    await claimPageFor(crowi, leftover._id, pageId);
    const enable = () => write(pageId, owner, { kind: 'put', bindings: sharing(owner), expectedRevision: head.headRevision as string });

    const stuck = jest.spyOn(mutationOperations, 'runClaimChangeOperation').mockResolvedValue({ kind: 'not-found' });
    expect(await enable()).toEqual({ outcome: 'link-claims-pending' });
    expect((await readCurrentPolicy(crowi, head._id))?.headRevision).toBe(head.headRevision);
    expect(await collectionOf('authorizationoperations').countDocuments({ kind: 'policy-edit' })).toBe(0);
    stuck.mockRestore();

    expect(await enable()).toMatchObject({ outcome: 'applied' });
    expect(await holdsClaim(leftover._id, pageId)).toBe(false);

    const user = await claimant(pageId);
    jest.spyOn(mutationOperations, 'runClaimChangeOperation').mockResolvedValue({ kind: 'not-found' });
    const current = (await readCurrentPolicy(crowi, head._id))?.headRevision as string;
    expect(await write(pageId, owner, { kind: 'put', bindings: closed(owner), expectedRevision: current })).toMatchObject({ outcome: 'applied' });
    expect(await holdsClaim(user, pageId)).toBe(true);
  });

  it('a plan that re-enables stays executing while leftover claims cannot be retired, and a resume finishes it', async () => {
    const { pageId } = await anchor(`/ls-${randomTag()}`, owner, closed(owner));
    const leftover = await makeUser(crowi);
    await claimPageFor(crowi, leftover._id, pageId);
    const who = principal(owner._id);
    const plan = await propose(who, replace(pageId, sharing(owner)));

    const stuck = jest.spyOn(mutationOperations, 'runClaimChangeOperation').mockResolvedValue({ kind: 'not-found' });
    await approve(who, plan, approvalBody(plan, await review(who, plan)));
    expect((await reload(plan)).state).toBe('executing');
    expect(await collectionOf('authorizationoperations').countDocuments({ kind: 'policy-edit' })).toBe(0);
    stuck.mockRestore();

    expect(okOf(await resumeAccessChangeExecution(crowi, who, await reload(plan), dispatcherOf()))).toMatchObject({ state: 'completed' });
    expect(await holdsClaim(leftover._id, pageId)).toBe(false);
  });

  it('replacing the default before the cutover keeps the claims of the Pages that follow it', async () => {
    setRequestAuthorityForTests(crowi, { mode: 'legacy', version: 1 });
    const admin = await adminUser();
    const everyone = (await readEveryoneRole(crowi)) as { _id: Types.ObjectId };
    const underRoot = await pageUnder(await rootHead(), { path: `/ls-${randomTag()}`, grant: 2 });
    const user = await makeUser(crowi);
    await claimPageFor(crowi, user._id, underRoot);

    const outcome = await runRootPolicyEdit(
      crowi,
      { dispatcher: acceptingDispatcher(), actorId: admin._id, idempotencyKey: nextKey() },
      { expectedRevision: (await rootHead()).headRevision as string, bindings: [binding('role', everyone._id, 'manage')] },
    );

    expect(outcome).toMatchObject({ kind: 'succeeded' });
    expect(await holdsClaim(user._id, underRoot)).toBe(true);
  });

  it('a replace that keeps link sharing keeps claims', async () => {
    const { pageId, head } = await anchor(`/ls-${randomTag()}`, owner, sharing(owner));
    const user = await claimant(pageId);
    const share = await readPageLinkShare(crowi, pageId);

    const kept = [binding('user', owner._id, 'manage'), binding('linkClaimant', '*', 'edit')];
    expect(await write(pageId, owner, { kind: 'put', bindings: kept, expectedRevision: head.headRevision as string })).toMatchObject({ outcome: 'applied' });

    expect(await holdsClaim(user, pageId)).toBe(true);
    expect(await readPageLinkShare(crowi, pageId)).toEqual(share);
    await deletePageLinkShare(crowi, pageId);
  });
});

describe('retirement when a Page follows another policy', () => {
  it('a move or a repair repoint that changes the policy retires claims', async () => {
    const tag = randomTag();
    const from = await anchor(`/ls-${tag}/a/`, owner, sharing(owner));
    await anchor(`/ls-${tag}/b/`, owner, sharing(owner));
    const doc = await readyPage(`/ls-${tag}/a/doc`, owner, { head: from.head, grant: 2 });
    const docId = doc._id as Types.ObjectId;
    const moved = await claimant(docId);
    const request = {
      command: 'rename' as const,
      actor: owner,
      pageId: docId,
      newPath: `/ls-${tag}/b/doc`,
      createRedirect: false,
      strategy: 'adopt-destination' as const,
    };
    const plan = await planFor({ ...request, oldPath: null, includeDescendants: false });

    expect(await runHierarchyCommand({ ...request, ...confirmationOf(plan) })).toMatchObject({ kind: 'completed' });
    expect(await holdsClaim(moved, docId)).toBe(false);
    expect(await readPageLinkShare(crowi, docId)).toBeNull();

    const admin = await adminUser();
    const root = await rootHead();
    const broken = await pageUnder(root, { path: `/ls-${tag}/broken`, effectiveAccessPolicyId: newId(), accessGeneration: 4 });
    const repaired = await makeUser(crowi);
    await claimPageFor(crowi, repaired._id, broken);
    const command = { kind: 'repoint-page' as const, pageId: hexOf(broken), targetPolicyId: hexOf(root._id) };
    const preview = await previewRecoveryRepair(crowi, command);
    const capability = openRecoveryMaintenance({ maintenance: true, confirmQuiesced: true });
    if (!capability) throw new Error('capability');

    await runMaintenanceRecoveryRepair(
      crowi,
      { actorId: admin._id, idempotencyKey: nextKey(), dispatcher: acceptingDispatcher() },
      { command, expected: preview.expected, confirmationDigest: preview.confirmationDigest, confirm: true },
      capability,
    );

    expect(String((await pages().findOne({ _id: broken }))?.effectiveAccessPolicyId)).toBe(hexOf(root._id));
    expect(await holdsClaim(repaired._id, broken)).toBe(false);
  });

  it('a move whose retirement is left unfinished or throws keeps the Page marked until a resend retires the claims', async () => {
    for (const stop of ['thrown', 'incomplete'] as const) {
      const tag = randomTag();
      const from = await anchor(`/ls-${tag}/a/`, owner, sharing(owner));
      await anchor(`/ls-${tag}/b/`, owner, sharing(owner));
      const doc = await readyPage(`/ls-${tag}/a/doc`, owner, { head: from.head, grant: 2 });
      const docId = doc._id as Types.ObjectId;
      const holder = await claimant(docId);
      const request = {
        command: 'rename' as const,
        actor: owner,
        pageId: docId,
        newPath: `/ls-${tag}/b/doc`,
        createRedirect: false,
        strategy: 'adopt-destination' as const,
      };
      const plan = await planFor({ ...request, oldPath: null, includeDescendants: false });
      const send = { ...request, ...confirmationOf(plan), idempotencyKey: nextKey() };
      const marked = async () => ((await pages().findOne({ _id: docId }))?.accessPolicyTransition ?? null) !== null;

      const retiredWhileMarked: boolean[] = [];
      const retire = jest.spyOn(linkShareModule, 'retireLinkClaims').mockImplementationOnce(async () => {
        retiredWhileMarked.push(await marked());
        if (stop === 'thrown') throw new Error('stopped');
        return { kind: 'incomplete' };
      });
      expect({ stop, outcome: (await runHierarchyCommand(send)).kind }).toEqual({ stop, outcome: 'pending' });
      retire.mockRestore();
      expect({ stop, retiredWhileMarked, marked: await marked(), held: await holdsClaim(holder, docId) }).toEqual({
        stop,
        retiredWhileMarked: [true],
        marked: true,
        held: true,
      });
      for (const row of await collectionOf('authorizationoperations').find({ state: 'pending' }).toArray()) {
        await expireLease(collectionOf('authorizationoperations'), row._id as Types.ObjectId);
      }

      expect({ stop, outcome: (await runHierarchyCommand(send)).kind }).toEqual({ stop, outcome: 'completed' });
      expect({ stop, marked: await marked(), held: await holdsClaim(holder, docId) }).toEqual({ stop, marked: false, held: false });
      expect((await pages().findOne({ _id: docId }))?.path).toBe(`/ls-${tag}/b/doc`);
      expect(await readPageLinkShare(crowi, docId)).toBeNull();
    }
  });

  it('a repair repoint whose retirement is left unfinished or throws keeps the Page marked until a resend retires the claims', async () => {
    const admin = await adminUser();
    const root = await rootHead();
    for (const stop of ['thrown', 'incomplete'] as const) {
      const broken = await pageUnder(root, { path: `/ls-${randomTag()}/broken`, effectiveAccessPolicyId: newId(), accessGeneration: 4 });
      const holder = await makeUser(crowi);
      await claimPageFor(crowi, holder._id, broken);
      await accessKeyFor(crowi, broken);
      const command = { kind: 'repoint-page' as const, pageId: hexOf(broken), targetPolicyId: hexOf(root._id) };
      const preview = await previewRecoveryRepair(crowi, command);
      const key = nextKey();
      const run = () => {
        const capability = openRecoveryMaintenance({ maintenance: true, confirmQuiesced: true });
        if (!capability) throw new Error('capability');
        return runMaintenanceRecoveryRepair(
          crowi,
          { actorId: admin._id, idempotencyKey: key, dispatcher: acceptingDispatcher() },
          { command, expected: preview.expected, confirmationDigest: preview.confirmationDigest, confirm: true },
          capability,
        );
      };
      const marked = async () => ((await pages().findOne({ _id: broken }))?.accessPolicyTransition ?? null) !== null;

      // The child re-pointed the Page; its retirement threw, or answered that some were left, before the release.
      const retiredWhileMarked: boolean[] = [];
      const retire = jest.spyOn(linkShareModule, 'retireLinkClaims').mockImplementationOnce(async () => {
        retiredWhileMarked.push(await marked());
        if (stop === 'thrown') throw new Error('stopped');
        return { kind: 'incomplete' };
      });
      expect(await run()).toMatchObject({ kind: 'result', result: { outcome: 'pending', code: 'REPAIR_BUSY' } });
      retire.mockRestore();
      expect({ stop, retiredWhileMarked, marked: await marked(), held: await holdsClaim(holder._id, broken) }).toEqual({
        stop,
        retiredWhileMarked: [true],
        marked: true,
        held: true,
      });
      for (const row of await collectionOf('authorizationoperations').find({ state: 'pending' }).toArray()) {
        await expireLease(collectionOf('authorizationoperations'), row._id as Types.ObjectId);
      }

      expect(await run()).toMatchObject({ kind: 'result', result: { outcome: 'repaired' } });
      expect({ stop, marked: await marked(), held: await holdsClaim(holder._id, broken) }).toEqual({ stop, marked: false, held: false });
      expect(await readPageLinkShare(crowi, broken)).toBeNull();
    }
  });

  it('an adoption that re-points a Page retires its claims', async () => {
    const admin = await adminUser();
    const root = await rootHead();
    /** The adoption of the Page's marker, sent as one request: each call of the answer resends it. */
    const adoption = async (pageId: Types.ObjectId) => {
      const row = await pages().findOne({ _id: pageId });
      const operationId = (row?.accessPolicyTransition as { operationId: Types.ObjectId }).operationId;
      const command = { kind: 'adopt-marker' as const, pageId: hexOf(pageId), operationId: hexOf(operationId), targetPolicyId: hexOf(root._id) };
      const preview = await previewRecoveryRepair(crowi, command);
      const idempotencyKey = nextKey();
      return () => {
        const capability = openRecoveryMaintenance({ maintenance: true, confirmQuiesced: true });
        if (!capability) throw new Error('capability');
        return runMaintenanceRecoveryRepair(
          crowi,
          { actorId: admin._id, idempotencyKey, dispatcher: acceptingDispatcher() },
          { command, expected: preview.expected, confirmationDigest: preview.confirmationDigest, confirm: true },
          capability,
        );
      };
    };
    const adopt = async (pageId: Types.ObjectId) => (await adoption(pageId))();
    const marked = async (label: string, pointer: Types.ObjectId = newId()) => {
      const pageId = await pageUnder(root, { path: `/ls-${randomTag()}/${label}`, effectiveAccessPolicyId: pointer });
      const holder = await makeUser(crowi);
      await claimPageFor(crowi, holder._id, pageId);
      await accessKeyFor(crowi, pageId);
      const set = await setPageAccessTransition(crowi, { operationId: newId(), kind: 'pointer', targetDigest: 'f'.repeat(64), pageId });
      if (set.kind !== 'set') throw new Error(`setup: marker ${set.kind}`);
      return { pageId, holder: holder._id };
    };

    // The adoption itself moves the Page from the policy its claims were taken under to the root.
    const moved = await marked('orphan');
    expect(await adopt(moved.pageId)).toMatchObject({ kind: 'result', result: { outcome: 'repaired' } });
    expect(String((await pages().findOne({ _id: moved.pageId }))?.effectiveAccessPolicyId)).toBe(hexOf(root._id));
    expect(await holdsClaim(moved.holder, moved.pageId)).toBe(false);
    expect(await readPageLinkShare(crowi, moved.pageId)).toBeNull();

    // The abandoned operation had already written the new pointer: its marker still names the policy before it.
    const written = await marked('written');
    await pages().updateOne({ _id: written.pageId }, { $set: { effectiveAccessPolicyId: root._id } });
    expect(await adopt(written.pageId)).toMatchObject({ kind: 'result', result: { outcome: 'repaired' } });
    expect(await holdsClaim(written.holder, written.pageId)).toBe(false);
    expect(await readPageLinkShare(crowi, written.pageId)).toBeNull();

    // A marker whose sealed source does not name a policy proves nothing about the one before: the claims are retired.
    const unnamed = await marked('unnamed', root._id);
    await pages().updateOne({ _id: unnamed.pageId }, { $unset: { 'accessPolicyTransition.sourceDigestInputs.effectiveAccessPolicyId': '' } });
    expect(await adopt(unnamed.pageId)).toMatchObject({ kind: 'result', result: { outcome: 'repaired' } });
    expect(await holdsClaim(unnamed.holder, unnamed.pageId)).toBe(false);

    // A retirement that left claims keeps the marker and the repair pending; the resend retires them and releases.
    const left = await marked('left');
    const resend = await adoption(left.pageId);
    const retire = jest.spyOn(linkShareModule, 'retireLinkClaims').mockResolvedValueOnce({ kind: 'incomplete' });
    expect(await resend()).toMatchObject({ kind: 'result', result: { outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' } });
    retire.mockRestore();
    expect((await pages().findOne({ _id: left.pageId }))?.accessPolicyTransition).toBeTruthy();
    for (const row of await collectionOf('authorizationoperations').find({ state: 'pending' }).toArray()) {
      await expireLease(collectionOf('authorizationoperations'), row._id as Types.ObjectId);
    }
    expect(await resend()).toMatchObject({ kind: 'result', result: { outcome: 'repaired' } });
    expect(await holdsClaim(left.holder, left.pageId)).toBe(false);
    expect((await pages().findOne({ _id: left.pageId }))?.accessPolicyTransition ?? null).toBeNull();

    // A Page that followed the root before and still does keeps its claims and its link.
    const kept = await marked('kept', root._id);
    expect(await adopt(kept.pageId)).toMatchObject({ kind: 'result', result: { outcome: 'repaired' } });
    expect(await holdsClaim(kept.holder, kept.pageId)).toBe(true);
    expect(await readPageLinkShare(crowi, kept.pageId)).not.toBeNull();
  });
});

describe('cutover reconciliation', () => {
  it('cutover reconcile reports no claim difference under model authority', async () => {
    const pageId = await pageUnder(await rootHead(), { path: `/ls-${randomTag()}`, grant: 2 });
    const user = await makeUser(crowi);
    await claimPageFor(crowi, user._id, pageId);
    const claimDifferences = async () => {
      const differences = new DifferenceCollector();
      await checkActor(crowi, user._id, differences, null);
      return differences.counts.claim ?? 0;
    };

    expect(await claimDifferences()).toBe(0);
    setRequestAuthorityForTests(crowi, { mode: 'legacy', version: 1 });
    expect(await claimDifferences()).toBe(1);
  });
});
