import { Types } from 'mongoose';
import { type PolicySnapshotHead, readCurrentPolicy, readPolicyByScope } from 'src/models/page-access-policy';
import { deletePageLinkShare, readPageLinkShare } from 'src/models/page-link-share';
import { readEveryoneRole } from 'src/models/role';
import * as stateModule from 'src/models/user-authorization-state';
import { readUserAuthorizationState, reservePageLinkClaimSlot } from 'src/models/user-authorization-state';
import { snapshotOfEvidence } from 'src/service/page-authorization';
import { loadRawPageVersionEvidence, setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { authorizePageRead } from 'src/service/page-authorization-read';
import {
  adminUser,
  approvalBody,
  approve,
  approveConfirmingLinkClaims,
  dispatcherOf,
  okOf,
  principal,
  propose,
  refusalOf,
  reload,
  replace,
  review,
} from 'src/test/access-change-plan-helpers';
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
import * as captureModule from './access-change-capture';
import * as impactModule from './access-change-impact';
import * as linkClaimConfirmationModule from './link-claim-retirement-confirmation';
import * as restoreModule from './access-change-restore';
import { runRootPolicyEdit } from './admin-operations';
import { type PageAccessPolicyAction, type PageAccessPolicyCommandOutcome, writePageAccessPolicyCommand } from './anchor-ops';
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

type Warned = Extract<PageAccessPolicyCommandOutcome, { outcome: 'link-claim-confirmation-required' }>['details'];

const warningOf = (outcome: PageAccessPolicyCommandOutcome): Warned => {
  if (outcome.outcome !== 'link-claim-confirmation-required') throw new Error(`no warning: ${JSON.stringify(outcome)}`);
  return outcome.details;
};

const confirming = (action: PageAccessPolicyAction, warning: Warned): PageAccessPolicyAction => ({
  ...action,
  confirmDestructive: true,
  confirmationReason: 'link-claims-retired',
  confirmationDigest: warning.digest,
});

/** `write`, sending the confirmation when the link warning asks for it. */
async function confirmedWrite(pageId: Types.ObjectId, actor: Owner, action: PageAccessPolicyAction) {
  const first = await write(pageId, actor, action);
  return first.outcome === 'link-claim-confirmation-required' ? write(pageId, actor, confirming(action, first.details)) : first;
}

const operationCount = () => collectionOf('authorizationoperations').countDocuments({});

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
    const closing: PageAccessPolicyAction = { kind: 'put', bindings: closed(owner), expectedRevision: replaced.head.headRevision as string };
    const warned = await write(replaced.pageId, owner, closing);
    expect(warningOf(warned)).toMatchObject({ reason: 'link-claims-retired', linkClaimantCount: 1, linkShareRevoked: false });
    expect(await holdsClaim(replacedUser, replaced.pageId)).toBe(true);
    expect(await write(replaced.pageId, owner, confirming(closing, warningOf(warned)))).toMatchObject({ outcome: 'applied' });
    expect(await holdsClaim(replacedUser, replaced.pageId)).toBe(false);
    expect(await readPageLinkShare(crowi, replaced.pageId)).toBeNull();
    expect(await auditCount('link-share-disabled', replacedUser)).toBe(1);

    const removed = await anchor(`/ls-${tag}/removed`, owner, sharing(owner));
    const removedUser = await claimant(removed.pageId);
    expect(
      await confirmedWrite(removed.pageId, owner, {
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
      await confirmedWrite(mid._id as Types.ObjectId, owner, {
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
    const body = approvalBody(plan, await review(who, plan));

    const warned = await approve(who, plan, body);
    expect(refusalOf(warned)).toMatchObject({
      code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED',
      status: 409,
      details: { reason: 'link-claims-retired', linkClaimantCount: 1, linkShareRevoked: false },
    });
    expect((await reload(plan)).state).toBe('proposed');
    expect(await holdsClaim(user, pageId)).toBe(true);
    await approve(who, plan, { ...body, linkClaimConfirmationDigest: refusalOf(warned).details?.digest as string });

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
    expect(await confirmedWrite(pageId, owner, { kind: 'put', bindings: closed(owner), expectedRevision: current })).toMatchObject({ outcome: 'applied' });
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
      {
        command,
        expected: preview.expected,
        confirmationDigest: preview.confirmationDigest,
        confirm: true,
        ...(preview.code === 'REPAIR_ACCESS_MAY_WIDEN' ? { acknowledgeWiden: true as const } : {}),
      },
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

  it('a subtree move keeps marked only the Page whose claims it could not retire, and a resend finishes it', async () => {
    const tag = randomTag();
    const from = await anchor(`/ls-${tag}/a/`, owner, sharing(owner));
    await anchor(`/ls-${tag}/b/`, owner, sharing(owner));
    const top = await readyPage(`/ls-${tag}/a/doc`, owner, { head: from.head, grant: 2 });
    const child = await readyPage(`/ls-${tag}/a/doc/child`, owner, { head: from.head, grant: 2 });
    const childId = child._id as Types.ObjectId;
    const holder = await claimant(childId);
    const request = {
      command: 'subtree-rename' as const,
      actor: owner,
      pageId: top._id as Types.ObjectId,
      newPath: `/ls-${tag}/b/doc`,
      includeDescendants: true,
      createRedirect: false,
      strategy: 'adopt-destination' as const,
    };
    const plan = await planFor({ ...request, oldPath: null });
    const send = { ...request, ...confirmationOf(plan), idempotencyKey: nextKey() };
    const markedPaths = async () =>
      (
        await pages()
          .find({ accessPolicyTransition: { $ne: null } })
          .toArray()
      ).map((row) => row.path);

    const retire = jest.spyOn(linkShareModule, 'retireLinkClaims').mockResolvedValue({ kind: 'incomplete', remaining: [childId] } as never);
    expect((await runHierarchyCommand(send)).kind).toBe('pending');
    retire.mockRestore();
    expect(await markedPaths()).toEqual([`/ls-${tag}/b/doc/child`]);
    expect(await holdsClaim(holder, childId)).toBe(true);
    for (const row of await collectionOf('authorizationoperations').find({ state: 'pending' }).toArray()) {
      await expireLease(collectionOf('authorizationoperations'), row._id as Types.ObjectId);
    }

    expect((await runHierarchyCommand(send)).kind).toBe('completed');
    expect(await markedPaths()).toEqual([]);
    expect(await holdsClaim(holder, childId)).toBe(false);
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
          {
            command,
            expected: preview.expected,
            confirmationDigest: preview.confirmationDigest,
            confirm: true,
            ...(preview.code === 'REPAIR_ACCESS_MAY_WIDEN' ? { acknowledgeWiden: true as const } : {}),
          },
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
          {
            command,
            expected: preview.expected,
            confirmationDigest: preview.confirmationDigest,
            confirm: true,
            ...(preview.code === 'REPAIR_ACCESS_MAY_WIDEN' ? { acknowledgeWiden: true as const } : {}),
          },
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

/** A claim removal returns before its audit row is written, so the tracked follow-up work is awaited first. */
const auditCount = async (detail: string, userId: Types.ObjectId) => {
  await crowi.drainSideEffects();
  return collectionOf('authorizationauditevents').countDocuments({ kind: 'link-claim.remove', detail, 'target.userId': userId });
};

/** Whether the key that was issued before still claims the Page for a new user. */
const oldKeyClaims = async (pageId: Types.ObjectId, accessKey: string) => {
  const user = await makeUser(crowi);
  const outcome = await runClaimChangeOperation(crowi, { pageId, actorId: user._id, action: 'add', accessKey }, { ports: createRecordingPorts().ports });
  return outcome.kind === 'applied' && (await holdsClaim(user._id, pageId));
};

/** A follower of `head` under the region at `path`, with a share key already issued. */
async function follower(path: string, head: PolicySnapshotHead) {
  const page = await readyPage(path, owner, { head, grant: 2 });
  return page._id as Types.ObjectId;
}

/** An anchor at `/<tag>/top/` with a follower below it and a nested anchor whose own policy the change never touches. */
async function region(tag: string, bindings: ReturnType<typeof binding>[]) {
  const top = await anchor(`/ls-${tag}/top/`, owner, bindings);
  const followerId = await follower(`/ls-${tag}/top/doc`, top.head);
  const nested = await anchor(`/ls-${tag}/top/own`, owner, sharing(owner));
  return { top, followerId, nested };
}

describe('retirement of many Pages at once (policy-changed)', () => {
  it('removes every share record and claim, and names only the Pages a claim was left on', async () => {
    const pageIds = [newId(), newId(), newId()];
    const [first, second] = [await makeUser(crowi), await makeUser(crowi)];
    for (const pageId of pageIds) await accessKeyFor(crowi, pageId);
    await claimPageFor(crowi, first._id, pageIds[0]);
    await claimPageFor(crowi, second._id, pageIds[0]);
    await claimPageFor(crowi, first._id, pageIds[2]);
    const retire = (budget?: number) => linkShareModule.retireLinkClaims(crowi, { pageIds, rule: 'policy-changed', actorId: first._id, budget });

    // The budget is per Page: only the Page with more claimants than it is named.
    expect(await retire(1)).toEqual({ kind: 'incomplete', remaining: [pageIds[0]] });
    for (const pageId of pageIds) expect(await readPageLinkShare(crowi, pageId)).toBeNull();
    expect(await holdsClaim(first._id, pageIds[2])).toBe(false);

    expect(await retire()).toEqual({ kind: 'complete' });
    expect([await holdsClaim(first._id, pageIds[0]), await holdsClaim(second._id, pageIds[0])]).toEqual([false, false]);
  });
});

describe('pointer changes retire the claims of the Pages that move (AC-01)', () => {
  it('a removal onto a source that shares retires the anchor and its followers, keeps nested anchors and kills the old keys', async () => {
    const tag = randomTag();
    const parent = await anchor(`/ls-${tag}/p/`, owner, sharing(owner));
    const top = await anchor(`/ls-${tag}/p/top/`, owner, sharing(owner));
    const followerId = await follower(`/ls-${tag}/p/top/doc`, top.head);
    const nested = await anchor(`/ls-${tag}/p/top/own`, owner, sharing(owner));
    const anchorUser = await claimant(top.pageId);
    const followerUser = await claimant(followerId);
    const nestedUser = await claimant(nested.pageId);
    const oldKey = await accessKeyFor(crowi, followerId);
    const nestedKey = await accessKeyFor(crowi, nested.pageId);
    const removal: PageAccessPolicyAction = {
      kind: 'delete',
      expectedRevision: top.head.headRevision as string,
      expectedInheritedSource: sourceOf(parent.head),
    };

    const warned = await write(top.pageId, owner, removal);
    expect(warningOf(warned)).toMatchObject({ linkClaimantCount: 2, linkShareRevoked: true });
    expect(await holdsClaim(followerUser, followerId)).toBe(true);
    expect(await write(top.pageId, owner, confirming(removal, warningOf(warned)))).toMatchObject({ outcome: 'applied' });

    expect(await holdsClaim(anchorUser, top.pageId)).toBe(false);
    expect(await holdsClaim(followerUser, followerId)).toBe(false);
    expect(await auditCount('policy-changed', followerUser)).toBe(1);
    expect(await readPageLinkShare(crowi, followerId)).toBeNull();
    expect(await oldKeyClaims(followerId, oldKey)).toBe(false);
    expect(await holdsClaim(nestedUser, nested.pageId)).toBe(true);
    expect(await oldKeyClaims(nested.pageId, nestedKey)).toBe(true);
  });

  it('a removal onto a source that does not share also retires what the stubs following it left over', async () => {
    const tag = randomTag();
    const root = await rootHead();
    const { top, followerId } = await region(tag, sharing(owner));
    const followerUser = await claimant(followerId);
    const stub = await pageUnder(root, { path: `/ls-${tag}/top/old`, redirectTo: `/ls-${tag}/top/doc` });
    const stubUser = await makeUser(crowi);
    await claimPageFor(crowi, stubUser._id, stub);

    expect(
      await confirmedWrite(top.pageId, owner, { kind: 'delete', expectedRevision: top.head.headRevision as string, expectedInheritedSource: sourceOf(root) }),
    ).toMatchObject({ outcome: 'applied' });

    expect(await holdsClaim(followerUser, followerId)).toBe(false);
    expect(await holdsClaim(stubUser._id, stub)).toBe(false);
    expect(await auditCount('policy-changed', followerUser)).toBe(1);
    expect(await auditCount('link-share-disabled', stubUser._id)).toBe(1);
  });

  it('an install that shares retires the Pages that move, and a nested anchor keeps its claim and key', async () => {
    const tag = randomTag();
    const parent = await anchor(`/ls-${tag}/p/`, owner, sharing(owner));
    const movedRoot = await follower(`/ls-${tag}/p/sub/`, parent.head);
    const movedLeaf = await follower(`/ls-${tag}/p/sub/leaf`, parent.head);
    const nested = await anchor(`/ls-${tag}/p/sub/own`, owner, sharing(owner));
    const leafUser = await claimant(movedLeaf);
    const nestedUser = await claimant(nested.pageId);
    const oldKey = await accessKeyFor(crowi, movedLeaf);
    const nestedKey = await accessKeyFor(crowi, nested.pageId);
    const installation: PageAccessPolicyAction = {
      kind: 'put',
      bindings: sharing(owner),
      expectedRevision: null,
      expectedInheritedSource: sourceOf(parent.head),
    };

    const warned = await write(movedRoot, owner, installation);
    expect(warningOf(warned)).toMatchObject({ linkClaimantCount: 1, linkShareRevoked: true });
    expect(await write(movedRoot, owner, confirming(installation, warningOf(warned)))).toMatchObject({ outcome: 'applied' });

    expect(await holdsClaim(leafUser, movedLeaf)).toBe(false);
    expect(await oldKeyClaims(movedLeaf, oldKey)).toBe(false);
    expect(await holdsClaim(nestedUser, nested.pageId)).toBe(true);
    expect(await oldKeyClaims(nested.pageId, nestedKey)).toBe(true);
  });

  it('asks about shared links with nobody joined, and asks nothing with neither', async () => {
    const tag = randomTag();
    const parent = await anchor(`/ls-${tag}/p/`, owner, sharing(owner));
    const sub = await follower(`/ls-${tag}/p/sub/`, parent.head);
    const leaf = await follower(`/ls-${tag}/p/sub/leaf`, parent.head);
    const oldKey = await accessKeyFor(crowi, leaf);
    const installation: PageAccessPolicyAction = {
      kind: 'put',
      bindings: sharing(owner),
      expectedRevision: null,
      expectedInheritedSource: sourceOf(parent.head),
    };

    const warned = await write(sub, owner, installation);
    expect(warningOf(warned)).toMatchObject({ linkClaimantCount: 0, linkShareRevoked: true });
    expect(await write(sub, owner, confirming(installation, warningOf(warned)))).toMatchObject({ outcome: 'applied' });
    expect(await readPageLinkShare(crowi, leaf)).toBeNull();
    expect(await oldKeyClaims(leaf, oldKey)).toBe(false);

    const quiet = await follower(`/ls-${tag}/p/quiet/`, parent.head);
    expect(await write(quiet, owner, installation)).toMatchObject({ outcome: 'applied' });
  });

  it('a removal onto a sharing source waits for leftovers the old policy cannot retire', async () => {
    const tag = randomTag();
    const parent = await anchor(`/ls-${tag}/p/`, owner, sharing(owner));
    const top = await anchor(`/ls-${tag}/p/top/`, owner, closed(owner));
    const followerId = await follower(`/ls-${tag}/p/top/doc`, top.head);
    const leftover = await makeUser(crowi);
    await claimPageFor(crowi, leftover._id, followerId);
    jest.spyOn(mutationOperations, 'runClaimChangeOperation').mockResolvedValue({ kind: 'not-found' });

    expect(
      await write(top.pageId, owner, { kind: 'delete', expectedRevision: top.head.headRevision as string, expectedInheritedSource: sourceOf(parent.head) }),
    ).toEqual({ outcome: 'link-claims-pending' });
  });
});

describe('a replacement asks only when it ends the link share (AC-02)', () => {
  it('asks nothing when nobody joined, when the share stays, or when there was no share to begin with', async () => {
    const tag = randomTag();
    const empty = await anchor(`/ls-${tag}/empty`, owner, sharing(owner));
    await accessKeyFor(crowi, empty.pageId);
    expect(await write(empty.pageId, owner, { kind: 'put', bindings: closed(owner), expectedRevision: empty.head.headRevision as string })).toMatchObject({
      outcome: 'applied',
    });

    const none = await anchor(`/ls-${tag}/none`, owner, closed(owner));
    await follower(`/ls-${tag}/none/a`, none.head);
    await follower(`/ls-${tag}/none/b`, none.head);
    const holder = await makeUser(crowi);
    await claimPageFor(crowi, holder._id, none.pageId);
    jest.replaceProperty(impactModule.IMPACT_LIMITS, 'pages', 1 as never);
    const listed = jest.spyOn(captureModule, 'capturePolicyReferences');
    expect(
      await write(none.pageId, owner, {
        kind: 'put',
        bindings: [...closed(owner), binding('user', holder._id, 'read')],
        expectedRevision: none.head.headRevision as string,
      }),
    ).toMatchObject({ outcome: 'applied' });
    expect(listed).not.toHaveBeenCalled();
  });
});

describe('who is counted (AC-04)', () => {
  it('counts each confirmed user once over the Pages that move, never a reservation or a claim under no share', async () => {
    const tag = randomTag();
    const root = await rootHead();
    const { top, followerId } = await region(tag, sharing(owner));
    const other = await publishPolicy(crowi, sharing(owner));
    const elsewhere = await follower(`/ls-${tag}/top/elsewhere`, other);
    const shut = await publishPolicy(crowi, closed(owner));
    const residual = await follower(`/ls-${tag}/top/residual`, shut);

    const both = await claimant(top.pageId);
    await claimPageFor(crowi, both, followerId);
    await claimant(elsewhere);
    const residue = await makeUser(crowi);
    await claimPageFor(crowi, residue._id, residual);
    const reserved = await makeUser(crowi);
    await reservePageLinkClaimSlot(crowi, {
      userId: reserved._id,
      pageId: followerId,
      reservationId: newId(),
      sourceGeneration: 0,
      expectedGeneration: 0,
    });
    const removal: PageAccessPolicyAction = { kind: 'delete', expectedRevision: top.head.headRevision as string, expectedInheritedSource: sourceOf(root) };

    const warned = await write(top.pageId, owner, removal);
    expect(warningOf(warned).linkClaimantCount).toBe(2);

    // Someone who joins after the count loses access too, and the confirmed resend counts nothing again.
    const late = await claimant(followerId);
    const counted = jest.spyOn(stateModule, 'captureConfirmedLinkClaimantIds');
    expect(await write(top.pageId, owner, confirming(removal, warningOf(warned)))).toMatchObject({ outcome: 'applied' });
    expect(counted).not.toHaveBeenCalled();
    expect(await holdsClaim(late, followerId)).toBe(false);
  });

  it('counts an individual read and an individual none, and keeps what each may see', async () => {
    const tag = randomTag();
    const reader = await makeUser(crowi);
    const barred = await makeUser(crowi);
    const own = [binding('user', reader._id, 'read'), binding('user', barred._id, 'none')];
    const page = await anchor(`/ls-${tag}`, owner, [...sharing(owner), ...own]);
    await claimPageFor(crowi, reader._id, page.pageId);
    await claimPageFor(crowi, barred._id, page.pageId);
    const visible = async (userId: Types.ObjectId) =>
      authorizePageRead(crowi, snapshotOfEvidence((await loadRawPageVersionEvidence(crowi, page.pageId)) as never), userId, 'read', { lifecycle: 'live' });
    expect(await visible(reader._id)).toBe('allow');
    expect(await visible(barred._id)).not.toBe('allow');

    const closing: PageAccessPolicyAction = { kind: 'put', bindings: [...closed(owner), ...own], expectedRevision: page.head.headRevision as string };
    const warned = await write(page.pageId, owner, closing);
    expect(warningOf(warned).linkClaimantCount).toBe(2);
    expect(await write(page.pageId, owner, confirming(closing, warningOf(warned)))).toMatchObject({ outcome: 'applied' });
    expect(await visible(reader._id)).toBe('allow');
    expect(await visible(barred._id)).not.toBe('allow');
  });

  it('answers an uncounted warning past a bound, without starting anything, and retires once confirmed', async () => {
    const tag = randomTag();
    const root = await rootHead();
    const { top, followerId } = await region(tag, sharing(owner));
    const user = await claimant(followerId);
    const removal: PageAccessPolicyAction = { kind: 'delete', expectedRevision: top.head.headRevision as string, expectedInheritedSource: sourceOf(root) };
    jest.replaceProperty(impactModule.IMPACT_LIMITS, 'pages', 1 as never);
    const before = await operationCount();

    const warned = await write(top.pageId, owner, removal);
    expect(warningOf(warned)).toMatchObject({ linkClaimantCount: null, linkShareRevoked: null });
    expect(await operationCount()).toBe(before);
    expect(await write(top.pageId, owner, confirming(removal, warningOf(warned)))).toMatchObject({ outcome: 'applied' });
    expect(await holdsClaim(user, followerId)).toBe(false);

    // A plan evaluates the region within the same bound first, and stops there.
    jest.restoreAllMocks();
    jest.spyOn(operationsModule, 'createDefaultAuthorizationPorts').mockImplementation(() => createRecordingPorts().ports);
    jest.spyOn(restoreModule, 'registerPolicyRestoreSourceCheck').mockImplementation(() => undefined);
    const againTag = randomTag();
    await anchor(`/ls-${againTag}/`, owner, sharing(owner));
    const again = await region(againTag, sharing(owner));
    const who = principal(owner._id);
    const plan = await propose(who, { kind: 'page-policy.inherit', pageId: hexOf(again.top.pageId) });
    const body = approvalBody(plan, await review(who, plan));
    jest.replaceProperty(impactModule.IMPACT_LIMITS, 'pages', 1 as never);
    expect(refusalOf(await approve(who, plan, body)).code).toBe('IMPACT_INCOMPLETE');
  });

  it('a plan whose claimant rows pass the bound warns without a number and completes once confirmed', async () => {
    const { pageId } = await anchor(`/ls-${randomTag()}`, owner, sharing(owner));
    const first = await claimant(pageId);
    const second = await claimant(pageId);
    const who = principal(owner._id);
    const plan = await propose(who, replace(pageId, closed(owner)));
    const body = approvalBody(plan, await review(who, plan));
    jest.replaceProperty(linkClaimConfirmationModule.LINK_CLAIM_CONFIRMATION_LIMITS, 'claimantRows', 1);
    const before = await operationCount();

    const warned = refusalOf(await approve(who, plan, body));
    expect(warned).toMatchObject({ code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED', details: { linkClaimantCount: null } });
    expect(await operationCount()).toBe(before);
    expect((await reload(plan)).execution).toBeFalsy();

    expect(okOf(await approve(who, plan, { ...body, linkClaimConfirmationDigest: warned.details?.digest as string }))).toMatchObject({ state: 'completed' });
    expect(await holdsClaim(first, pageId)).toBe(false);
    expect(await holdsClaim(second, pageId)).toBe(false);
  });
});

describe('plan approvals confirm the link claims (AC-05)', () => {
  it('install and inherit plans ask after the acknowledgements, and only then retire', async () => {
    const tag = randomTag();
    const who = principal(owner._id);

    const parent = await anchor(`/ls-${tag}/p/`, owner, sharing(owner));
    const sub = await follower(`/ls-${tag}/p/sub`, parent.head);
    const installUser = await claimant(sub);
    const install = await propose(who, replace(sub, closed(owner)));
    const installBody = approvalBody(install, await review(who, install));
    const withoutAcknowledgements = refusalOf(await approve(who, install, { ...installBody, acknowledgements: ['approver-loses-manage'] }));
    expect(withoutAcknowledgements.code).toBe('VALIDATION_ERROR');
    expect(refusalOf(await approve(who, install, installBody))).toMatchObject({
      code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED',
      details: { linkClaimantCount: 1 },
    });
    expect(await holdsClaim(installUser, sub)).toBe(true);
    expect(okOf(await approveConfirmingLinkClaims(who, install, installBody))).toMatchObject({ state: 'completed' });
    expect(await holdsClaim(installUser, sub)).toBe(false);

    await anchor(`/ls-${tag}/`, owner, sharing(owner));
    const own = await anchor(`/ls-${tag}/own`, owner, sharing(owner));
    const inheritUser = await claimant(own.pageId);
    const inherit = await propose(who, { kind: 'page-policy.inherit', pageId: hexOf(own.pageId) });
    const inheritBody = approvalBody(inherit, await review(who, inherit));
    expect(refusalOf(await approve(who, inherit, inheritBody)).code).toBe('DESTRUCTIVE_CONFIRMATION_REQUIRED');
    expect(okOf(await approveConfirmingLinkClaims(who, inherit, inheritBody))).toMatchObject({ state: 'completed' });
    expect(await holdsClaim(inheritUser, own.pageId)).toBe(false);

    // Nobody to warn of: the plan runs as it did.
    const quiet = await anchor(`/ls-${tag}/quiet`, owner, sharing(owner));
    const plan = await propose(who, replace(quiet.pageId, closed(owner)));
    expect(okOf(await approve(who, plan, approvalBody(plan, await review(who, plan))))).toMatchObject({ state: 'completed' });
  });
});

describe('an interrupted retirement is finished by the resume (AC-07)', () => {
  it('keeps the Page marked until a resend of the same request retires the claims', async () => {
    const tag = randomTag();
    const root = await rootHead();
    const { top, followerId } = await region(tag, sharing(owner));
    const user = await claimant(followerId);
    const removal: PageAccessPolicyAction = { kind: 'delete', expectedRevision: top.head.headRevision as string, expectedInheritedSource: sourceOf(root) };
    const warned = warningOf(await write(top.pageId, owner, removal));
    const key = nextKey();
    const send = () =>
      writePageAccessPolicyCommand(crowi, {
        pageId: top.pageId,
        actorId: owner._id,
        idempotencyKey: key,
        action: confirming(removal, warned),
        dispatcher: acceptingDispatcher(),
      });
    const marked = async () => ((await pages().findOne({ _id: followerId }))?.accessPolicyTransition ?? null) !== null;

    const real = linkShareModule.retireLinkClaims;
    const retire = jest
      .spyOn(linkShareModule, 'retireLinkClaims')
      .mockImplementation(async (c, input) =>
        input.pageIds.some((id) => id.equals(followerId)) && input.rule === 'policy-changed' ? { kind: 'incomplete' } : real(c, input),
      );
    expect(await send()).toMatchObject({ outcome: 'pending' });
    expect({ marked: await marked(), held: await holdsClaim(user, followerId) }).toEqual({ marked: true, held: true });
    retire.mockRestore();
    for (const row of await collectionOf('authorizationoperations').find({ state: 'pending' }).toArray()) {
      await expireLease(collectionOf('authorizationoperations'), row._id as Types.ObjectId);
    }

    expect(await send()).toMatchObject({ outcome: 'applied' });
    expect({ marked: await marked(), held: await holdsClaim(user, followerId) }).toEqual({ marked: false, held: false });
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
