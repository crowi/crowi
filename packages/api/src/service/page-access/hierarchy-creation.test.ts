import mongoose, { Types } from 'mongoose';
import { CREATION_MARKER_KIND, creationInternalPath } from 'src/models/access-components';
import * as pageModel from 'src/models/page';
import type { LowercaseObjectIdHex } from 'src/models/page-access-canonical';
import * as policyModel from 'src/models/page-access-policy';
import { type PolicySnapshotHead, readPolicyByScope } from 'src/models/page-access-policy';
import { GRANT_OWNER, GRANT_PUBLIC } from 'src/models/page-grants';
import * as gateModule from 'src/models/pointer-operation-gate';
import { acquirePointerOperationGate, readPointerOperationGate, releasePointerOperationGate } from 'src/models/pointer-operation-gate';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import { authorizePageRead } from 'src/service/page-authorization-read';
import {
  binding,
  clearCollections,
  collectionOf,
  createConfirmedSnapshot,
  hexOf,
  insertRawPage,
  makeUser,
  newId,
  pageUnder,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { IMPORTED_BODY, type PlanOptions, planImport } from 'src/test/import-creation-fixtures';
import { enableArmsForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { projectPageForSearch } from 'src/util/page-search-projection';
import request from 'supertest';
import { createAdminAuthorizationDispatcher } from './admin-operations';
import { type PageAccessPolicyAction, readPageAccessPolicyState, writePageAccessPolicyCommand } from './anchor-ops';
import * as anchorResolver from './anchor-resolver';
import * as operationsModule from './authorization-operations';
import * as hierarchyModule from './hierarchy-creation';
import {
  bodyDigestOf,
  CreationNotPublishedError,
  cancelHierarchyCreation,
  fenceProvisionalCreation,
  finishHierarchyCreation,
  listPreparedCreations,
  prepareHierarchyCreation,
  type ReservedCreation,
  sweepHierarchyCreations,
} from './hierarchy-creation';
import * as importCreation from './import-creation';
import { validatePageAccessBindings } from './policy-bindings';
import * as protectedWrite from './protected-page-write';
import { buildRecoveryReport } from './recovery-inventory';
import * as staging from './revision-staging';

/**
 * C (lease-less creation): a Page create under the marker arm is prepared at its internal path with a creation
 * marker and a private receipt, then published by one exact compare-and-set under the scope it was accepted in. A
 * creation the request could not publish stays prepared and is resumed, cancelled or swept by its id alone.
 */

const pages = () => collectionOf('pages');

async function userDoc(id: Types.ObjectId) {
  const user = await crowi.model('User').findById(id);
  if (!user) throw new Error('user missing');
  return user;
}

async function create(path: string, actorId: Types.ObjectId, body = 'hello') {
  return crowi.model('Page').createPage(path, body, await userDoc(actorId), { creation: { kind: 'user', actorId } });
}

/** Create while another topology holds the gate: the request prepares the creation and leaves it pending. */
async function createPending(path: string, actorId: Types.ObjectId): Promise<Types.ObjectId> {
  const holder = newId();
  const acquired = await acquirePointerOperationGate(crowi, { operationId: holder });
  if (acquired.kind !== 'acquired') throw new Error('gate busy');
  try {
    await create(path, actorId);
    throw new Error('expected a pending creation');
  } catch (err) {
    if (!(err instanceof CreationNotPublishedError)) throw err;
    expect({ kind: err.kind, code: err.code }).toEqual({ kind: 'pending', code: 'gate-busy' });
    return err.pageId;
  } finally {
    await releasePointerOperationGate(crowi, { operationId: holder, epoch: acquired.epoch });
  }
}

describe('hierarchy creation (C)', () => {
  let actor: { _id: Types.ObjectId };
  let other: { _id: Types.ObjectId };

  beforeEach(async () => {
    actor = await makeUser(crowi);
    other = await makeUser(crowi);
    await enableArmsForTest('page-marker-producers');
  });

  afterEach(async () => {
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
    await clearCollections('pages', 'authorizationoperations');
    await collectionOf('pointeroperationgates' as never).deleteMany({});
    await resetNonRootPolicies();
  });

  it('publishes a Page under legacy authority with no pointer, its receipt published and its marker cleared', async () => {
    const page = await create('/c/legacy', actor._id);
    expect(page.path).toBe('/c/legacy');
    const row = await pages().findOne({ _id: page._id });
    expect(row?.creationReceipt?.state).toBe('published');
    expect(row?.accessPolicyTransition).toBeNull();
    expect(row?.effectiveAccessPolicyId).toBeNull();
    expect(row?.revision).not.toBeNull();
  });

  it('publishes under model authority with the pointer of the anchor it resolved', async () => {
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    const root = await readPolicyByScope(crowi, { kind: 'root' });
    if (!root) throw new Error('no root');
    const anchorId = newId();
    const head = await publishPolicy(crowi, [binding('user', actor._id, 'manage')], { kind: 'page', anchorPageId: anchorId });
    await pageUnder(head, { _id: anchorId, path: '/c/model' });

    const page = await create('/c/model/child', actor._id);
    const row = await pages().findOne({ _id: page._id });
    expect(String(row?.effectiveAccessPolicyId)).toBe(String(head._id));
    expect(row?.authorizationPath).toBe('/c/model/child');

    // Without EDIT on the anchor's policy the create is refused before anything is staged or inserted.
    const before = await pages().countDocuments({});
    await expect(create('/c/model/denied', other._id)).rejects.toThrow('Page is not granted for the user');
    expect(await pages().countDocuments({})).toBe(before);
  });

  it('leaves a creation prepared at its internal path while a topology holds the gate, hidden and not counted as a Page', async () => {
    const pageId = await createPending('/c/pending', actor._id);
    const row = await pages().findOne({ _id: pageId });
    expect(row?.path).toBe(creationInternalPath(pageId));
    expect(row?.revision ?? null).toBeNull();
    expect(row?.accessPolicyTransition?.kind).toBe(CREATION_MARKER_KIND);
    expect(row?.creationReceipt?.state).toBe('prepared');
    expect(await crowi.model('Page').findOne({ path: '/c/pending' })).toBeNull();
    expect(await listPreparedCreations(crowi, { limit: 10 })).toEqual({ count: 1, pageIds: [String(pageId)] });
  });

  it('resumes by id for its author only, publishing exactly once', async () => {
    const pageId = await createPending('/c/resume', actor._id);
    expect(await finishHierarchyCreation(crowi, { pageId, requester: { kind: 'author', actorId: other._id } })).toEqual({ kind: 'not-found' });

    const resumed = await finishHierarchyCreation(crowi, { pageId, requester: { kind: 'author', actorId: actor._id } });
    expect(resumed.kind).toBe('created');
    const row = await pages().findOne({ _id: pageId });
    expect({ path: row?.path, state: row?.creationReceipt?.state, marker: row?.accessPolicyTransition }).toEqual({
      path: '/c/resume',
      state: 'published',
      marker: null,
    });
    expect(await finishHierarchyCreation(crowi, { pageId, requester: { kind: 'author', actorId: actor._id } })).toEqual({ kind: 'published', pageId });
  });

  it('cancels a prepared creation into a hidden tombstone that never publishes, and never cancels a published one', async () => {
    const pageId = await createPending('/c/cancel', actor._id);
    expect(await cancelHierarchyCreation(crowi, { pageId, requester: { kind: 'author', actorId: other._id } })).toEqual({ kind: 'not-found' });
    expect(await cancelHierarchyCreation(crowi, { pageId, requester: { kind: 'author', actorId: actor._id } })).toEqual({
      kind: 'cancelled',
      pageId,
      replay: false,
    });
    expect(await cancelHierarchyCreation(crowi, { pageId, requester: { kind: 'author', actorId: actor._id } })).toEqual({
      kind: 'cancelled',
      pageId,
      replay: true,
    });
    expect(await finishHierarchyCreation(crowi, { pageId, requester: { kind: 'author', actorId: actor._id } })).toEqual({ kind: 'cancelled', pageId });
    const row = await pages().findOne({ _id: pageId });
    expect(row?.accessPolicyTransition?.kind).toBe(CREATION_MARKER_KIND);
    expect(row?.path).toBe(creationInternalPath(pageId));

    // The same path can be created again: a new creation with a new id.
    const again = await create('/c/cancel', actor._id);
    expect(again._id.equals(pageId)).toBe(false);
    expect(await cancelHierarchyCreation(crowi, { pageId: again._id, requester: { kind: 'author', actorId: actor._id } })).toEqual({
      kind: 'published',
      pageId: again._id,
    });
  });

  it('reports a path taken in the meantime as a path conflict and keeps the creation prepared', async () => {
    const pageId = await createPending('/c/conflict', actor._id);
    await create('/c/conflict', other._id);
    expect(await finishHierarchyCreation(crowi, { pageId, requester: { kind: 'author', actorId: actor._id } })).toEqual({ kind: 'path-conflict', pageId });
    expect((await pages().findOne({ _id: pageId }))?.creationReceipt?.state).toBe('prepared');
  });

  it('refuses to publish under a scope other than the one it was accepted in', async () => {
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    const pageId = await createPending('/c/scope/child', actor._id);
    const anchorId = newId();
    const head = await publishPolicy(crowi, [binding('user', actor._id, 'manage')], { kind: 'page', anchorPageId: anchorId });
    await pageUnder(head, { _id: anchorId, path: '/c/scope' });
    expect(await finishHierarchyCreation(crowi, { pageId, requester: { kind: 'author', actorId: actor._id } })).toEqual({ kind: 'scope-changed', pageId });
    expect((await sweepHierarchyCreations(crowi, { after: null })).issues).toEqual([{ code: 'creation-scope-changed', pageId: String(pageId) }]);
  });

  it('a topology fences a prepared creation once, advancing its generation without moving it', async () => {
    const pageId = await createPending('/c/fence', actor._id);
    const before = await pages().findOne({ _id: pageId });
    const operationId = newId();
    expect(await fenceProvisionalCreation(crowi, { pageId, operationId })).toEqual({ kind: 'fenced', replay: false });
    expect(await fenceProvisionalCreation(crowi, { pageId, operationId })).toEqual({ kind: 'fenced', replay: true });
    const after = await pages().findOne({ _id: pageId });
    expect(after?.accessGeneration).toBe((before?.accessGeneration ?? 0) + 1);
    expect(String(after?.creationReceipt?.lastFencedBy)).toBe(String(operationId));
    expect(after?.path).toBe(before?.path);
    // Fenced is still publishable once the topology is gone.
    expect((await finishHierarchyCreation(crowi, { pageId, requester: { kind: 'admin' } })).kind).toBe('created');
    expect(await fenceProvisionalCreation(crowi, { pageId, operationId: newId() })).toEqual({ kind: 'published' });
  });

  it('the administrator sweep publishes what still holds and leaves nothing behind the gate it found busy', async () => {
    const first = await createPending('/c/sweep/one', actor._id);
    const second = await createPending('/c/sweep/two', actor._id);
    const holder = new Types.ObjectId();
    const acquired = await acquirePointerOperationGate(crowi, { operationId: holder });
    if (acquired.kind !== 'acquired') throw new Error('gate busy');
    const held = await sweepHierarchyCreations(crowi, { after: null });
    expect(held.published).toBe(0);
    expect(held.issues.map((issue) => issue.code)).toEqual(['creation-pending', 'creation-pending']);
    await releasePointerOperationGate(crowi, { operationId: holder, epoch: acquired.epoch });
    expect((await readPointerOperationGate(crowi)).operationId).toBeNull();

    const swept = await sweepHierarchyCreations(crowi, { after: null });
    expect(swept).toEqual({ published: 2, issues: [], next: null });
    for (const pageId of [first, second]) expect((await pages().findOne({ _id: pageId }))?.creationReceipt?.state).toBe('published');
  });
});

describe('hierarchy creation — isolation, intersections and recovery (AC-10 / AC-11 / AC-12)', () => {
  let actor: { _id: Types.ObjectId };
  let other: { _id: Types.ObjectId };
  let root: PolicySnapshotHead;
  let keySequence = 0;

  const dispatcher = () => createAdminAuthorizationDispatcher(crowi, { invalidationPublisher: async () => undefined });
  const revisions = () => crowi.model('Revision').collection;

  /** Install `actorId` as the only manager of the Page's own policy; the operation fences and re-points its region. */
  const sentActions = new Map<string, PageAccessPolicyAction>();
  async function install(actorId: Types.ObjectId, pageId: Types.ObjectId, key = `creation-install-${Date.now()}-${keySequence++}`) {
    let action = sentActions.get(key);
    if (!action) {
      const state = await readPageAccessPolicyState(crowi, pageId);
      if (!state || state.kind !== 'inherited') throw new Error('not inherited');
      action = {
        kind: 'put',
        bindings: [binding('user', actorId, 'manage')],
        expectedRevision: null,
        expectedInheritedSource: { policyId: hexOf(state.effective._id), headRevision: state.effective.headRevision as string },
      };
      sentActions.set(key, action);
    }
    return writePageAccessPolicyCommand(crowi, { pageId, actorId, idempotencyKey: key, dispatcher: dispatcher(), source: 'web', action });
  }

  /** Publish the next head of `head`'s policy with `bindings`: the same anchor, a different head revision and epoch. */
  async function replaceBindings(head: PolicySnapshotHead, bindings: Parameters<typeof validatePageAccessBindings>[1]) {
    const validation = await validatePageAccessBindings(crowi, bindings);
    if (validation.kind !== 'ok') throw new Error('bindings rejected');
    const snapshot = await createConfirmedSnapshot(crowi, {
      policyId: head._id,
      policyRevision: hexOf(newId()) as LowercaseObjectIdHex,
      ownerOperationId: newId(),
      expectedHeadRevision: head.headRevision,
      bindings: validation.bindings,
      scope: head.anchorPageId ? { kind: 'page', anchorPageId: head.anchorPageId, publisher: 'system' } : { kind: 'root' },
    });
    if (snapshot.kind !== 'complete') throw new Error(`snapshot ${snapshot.kind}`);
    expect(await policyModel.swapHead(crowi, head._id, head.headRevision, snapshot.ref)).toBe('ok');
  }

  async function anchorAt(path: string): Promise<{ anchorId: Types.ObjectId; head: PolicySnapshotHead }> {
    const anchorId = newId();
    const head = await publishPolicy(crowi, [binding('user', actor._id, 'manage')], { kind: 'page', anchorPageId: anchorId });
    await pageUnder(head, { _id: anchorId, path, creator: actor._id });
    return { anchorId, head };
  }

  const finishAs = (pageId: Types.ObjectId, requester: hierarchyModule.CreationRequester = { kind: 'author', actorId: actor._id }) =>
    finishHierarchyCreation(crowi, { pageId, requester });

  /** Nothing sits at the requested path, and the creation is still prepared at its internal path. */
  async function expectStillPrepared(pageId: Types.ObjectId, requestedPath: string) {
    const row = await pages().findOne({ _id: pageId });
    expect({ path: row?.path, state: row?.creationReceipt?.state, revision: row?.revision ?? null }).toEqual({
      path: creationInternalPath(pageId),
      state: 'prepared',
      revision: null,
    });
    expect(await pages().countDocuments({ path: requestedPath })).toBe(0);
  }

  beforeEach(async () => {
    actor = await makeUser(crowi);
    other = await makeUser(crowi);
    await enableArmsForTest('page-marker-producers');
    const found = await readPolicyByScope(crowi, { kind: 'root' });
    if (!found) throw new Error('no root');
    root = found;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    // A publication's create event syncs search in the background; let it finish before its rows are cleared.
    await crowi.drainSideEffects();
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
    await clearCollections('pages', 'authorizationoperations');
    await collectionOf('pointeroperationgates' as never).deleteMany({});
    await collectionOf('pagesearchworks' as never).deleteMany({});
    await revisions().deleteMany({});
    await resetNonRootPolicies();
  });

  describe('AC-10: isolated before publication, authorized under the accepted scope', () => {
    it('keeps an accepted creation unreachable: its internal path, its row, its staged body and its search projection', async () => {
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const pageId = await createPending('/c10/hidden', actor._id);
      const Page = crowi.model('Page');
      expect(Page.isCreatableName(creationInternalPath(pageId))).toBe(false);
      const row = await Page.findById(pageId);
      if (!row) throw new Error('row missing');
      for (const id of [actor._id, other._id]) expect(await authorizePageRead(crowi, row, id, 'read')).not.toBe('allow');
      expect((await projectPageForSearch(crowi, hexOf(pageId))).kind).toBe('remove');
      const seedId = (await pages().findOne({ _id: pageId }))?.creationReceipt?.seedRevisionId;
      expect(await revisions().countDocuments({ _id: seedId })).toBe(1);
      // The staged body exists, but no Page points at it.
      expect(await pages().countDocuments({ $or: [{ revision: seedId }, { currentRevision: seedId }] })).toBe(0);
    });

    it('publishes the private grant it was accepted with, and a portal path as public, both without a pointer under legacy authority', async () => {
      const user = await userDoc(actor._id);
      const Page = crowi.model('Page');
      const owned = await Page.createPage('/c10/private', 'x', user, { grant: GRANT_OWNER, creation: { kind: 'user', actorId: actor._id } });
      const ownedRow = await pages().findOne({ _id: owned._id });
      expect({ grant: ownedRow?.grant, users: ownedRow?.grantedUsers?.map(String), pointer: ownedRow?.effectiveAccessPolicyId }).toEqual({
        grant: GRANT_OWNER,
        users: [String(actor._id)],
        pointer: null,
      });
      const ownedDoc = await Page.findById(owned._id);
      if (!ownedDoc) throw new Error('row missing');
      expect(await authorizePageRead(crowi, ownedDoc, other._id, 'read')).not.toBe('allow');

      const portal = await Page.createPage('/c10/portal/', 'x', user, { grant: GRANT_OWNER, creation: { kind: 'user', actorId: actor._id } });
      const portalRow = await pages().findOne({ _id: portal._id });
      // The seed, the pointer, the receipt and the marker clear landed in one write.
      expect({
        grant: portalRow?.grant,
        pointer: portalRow?.effectiveAccessPolicyId,
        revision: String(portalRow?.revision),
        state: portalRow?.creationReceipt?.state,
        marker: portalRow?.accessPolicyTransition,
      }).toEqual({ grant: GRANT_PUBLIC, pointer: null, revision: String(portalRow?.creationReceipt?.seedRevisionId), state: 'published', marker: null });
    });

    it('publishes at the root scope under model authority by the root grants, with no Page standing in for the root', async () => {
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const page = await create('/c10root/child', actor._id);
      const row = await pages().findOne({ _id: page._id });
      expect({ pointer: String(row?.effectiveAccessPolicyId), path: row?.authorizationPath }).toEqual({ pointer: hexOf(root._id), path: '/c10root/child' });
      expect(await pages().countDocuments({ path: '/c10root' })).toBe(0);
    });

    it('refuses a head replaced after acceptance as scope-changed for the author, an admin and the sweep, and keeps the creation hidden', async () => {
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const { head } = await anchorAt('/c10s');
      const pageId = await createPending('/c10s/child', actor._id);
      await replaceBindings(head, [binding('user', actor._id, 'manage'), binding('user', other._id, 'read')]);

      expect(await finishAs(pageId)).toEqual({ kind: 'scope-changed', pageId });
      expect(await finishAs(pageId, { kind: 'admin' })).toEqual({ kind: 'scope-changed', pageId });
      expect((await sweepHierarchyCreations(crowi, { after: null })).issues).toEqual([{ code: 'creation-scope-changed', pageId: hexOf(pageId) }]);
      await expectStillPrepared(pageId, '/c10s/child');
    });

    it('re-checks the scope at the last moment: a head replaced after the scope comparison is not published', async () => {
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const { head } = await anchorAt('/c10l');
      const pageId = await createPending('/c10l/child', actor._id);
      const actualLoad = staging.loadStagedCreationSeed;
      jest.spyOn(staging, 'loadStagedCreationSeed').mockImplementationOnce(async (c, input) => {
        await replaceBindings(head, [binding('user', actor._id, 'manage'), binding('user', other._id, 'read')]);
        return actualLoad(c, input);
      });
      expect(await finishAs(pageId)).toEqual({ kind: 'scope-changed', pageId });
      await expectStillPrepared(pageId, '/c10l/child');
    });

    it('refuses an author who is no longer active, through the resume and the sweep, and publishes nothing', async () => {
      const pageId = await createPending('/c10/inactive', actor._id);
      await collectionOf('users').updateOne({ _id: actor._id }, { $set: { status: crowi.model('User').STATUS_SUSPENDED } });
      expect(await finishAs(pageId, { kind: 'internal' })).toMatchObject({ kind: 'denied', pageId });
      expect((await sweepHierarchyCreations(crowi, { after: null })).issues).toEqual([{ code: 'creation-actor-refused', pageId: hexOf(pageId) }]);
      await expectStillPrepared(pageId, '/c10/inactive');
    });

    it('keeps a creation whose publication answer was lost, and the same id resumes it', async () => {
      const pageId = await createPending('/c10/unknown', actor._id);
      const writeModule = await import('src/service/page-authorization-write');
      jest.spyOn(writeModule, 'commitContentPointerWrite').mockRejectedValueOnce(new writeModule.PageWriteIndeterminateError());
      expect(await finishAs(pageId)).toEqual({ kind: 'pending', pageId, code: 'indeterminate' });
      expect(await pages().countDocuments({ _id: pageId })).toBe(1);
      expect((await finishAs(pageId)).kind).toBe('created');
    });
  });

  describe('AC-11: no interleaving publishes the pointer from before a topology', () => {
    it('a topology after the Page was captured is caught at the scope comparison', async () => {
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const anchor = await pageUnder(root, { path: '/c11a', creator: actor._id });
      const pageId = await createPending('/c11a/new', actor._id);
      const actualBegin = protectedWrite.beginCreationPublicationWrite;
      let operationId: string | null = null;
      jest.spyOn(protectedWrite, 'beginCreationPublicationWrite').mockImplementationOnce(async (c, id) => {
        const captured = await actualBegin(c, id);
        const put = await install(actor._id, anchor);
        expect(put).toMatchObject({ outcome: 'applied' });
        operationId = (put as { operationId: string }).operationId;
        return captured;
      });
      expect(await finishAs(pageId)).toEqual({ kind: 'scope-changed', pageId });
      await expectStillPrepared(pageId, '/c11a/new');
      expect(String((await pages().findOne({ _id: pageId }))?.creationReceipt?.lastFencedBy)).toBe(operationId);
    });

    it('a topology after the final gate read makes the publication wait, and its resume is refused as scope-changed', async () => {
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const anchor = await pageUnder(root, { path: '/c11b', creator: actor._id });
      const pageId = await createPending('/c11b/new', actor._id);
      const actualRead = gateModule.readPointerOperationGate;
      let reads = 0;
      let injecting = false;
      jest.spyOn(gateModule, 'readPointerOperationGate').mockImplementation(async (c) => {
        if (!injecting) {
          reads += 1;
          // The second read is the one the last-moment re-authorization makes right before the compare-and-set.
          if (reads === 2) {
            injecting = true;
            expect(await install(actor._id, anchor)).toMatchObject({ outcome: 'applied' });
            injecting = false;
          }
        }
        return actualRead(c);
      });
      expect(await finishAs(pageId)).toEqual({ kind: 'pending', pageId, code: 'gate-busy' });
      jest.restoreAllMocks();
      expect(await finishAs(pageId)).toEqual({ kind: 'scope-changed', pageId });
      await expectStillPrepared(pageId, '/c11b/new');
    });

    it('a creation that publishes between a resumed pass classifying it and fencing it is re-pointed as an ordinary Page', async () => {
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const anchor = await pageUnder(root, { path: '/c11c', creator: actor._id });
      const pageId = await createPending('/c11c/new', actor._id);
      const emptyGate = await readPointerOperationGate(crowi);
      const key = `creation-install-resumed-${Date.now()}`;

      // The first run marks the anchor and fences the creation, then stops before it records that it applies.
      const actualAdvance = operationsModule.advanceOperationProgress;
      jest.spyOn(operationsModule, 'advanceOperationProgress').mockImplementation(async (handle, patch) => {
        if (patch.applyStarted === true) throw new Error('process stopped');
        return actualAdvance(handle, patch);
      });
      await expect(install(actor._id, anchor, key)).rejects.toThrow('process stopped');
      jest.restoreAllMocks();
      expect(String((await pages().findOne({ _id: pageId }))?.creationReceipt?.lastFencedBy)).toMatch(/^[0-9a-f]{24}$/);

      // On the resumed pass every other member is already marked. The creator passed its last gate check before the
      // topology took the gate, and its compare-and-set lands between the scan classifying it and the fence.
      const actualFence = hierarchyModule.fenceProvisionalCreation;
      let creatorWon = false;
      jest.spyOn(hierarchyModule, 'fenceProvisionalCreation').mockImplementation(async (c, input) => {
        if (!creatorWon && input.pageId.equals(pageId)) {
          creatorWon = true;
          const gateSpy = jest.spyOn(gateModule, 'readPointerOperationGate').mockResolvedValue(emptyGate);
          try {
            expect((await finishHierarchyCreation(c, { pageId, requester: { kind: 'internal' } })).kind).toBe('created');
          } finally {
            gateSpy.mockRestore();
          }
        }
        return actualFence(c, input);
      });
      await collectionOf('authorizationoperations').updateOne({ idempotencyKey: key }, { $set: { 'lease.until': new Date(0) } });
      const put = await install(actor._id, anchor, key);
      expect(put).toMatchObject({ outcome: 'applied' });
      expect(creatorWon).toBe(true);
      const row = await pages().findOne({ _id: pageId });
      expect({ path: row?.path, pointer: String(row?.effectiveAccessPolicyId), marker: row?.accessPolicyTransition }).toEqual({
        path: '/c11c/new',
        pointer: (put as { policyId: string }).policyId,
        marker: null,
      });
    });

    it('a creation inserted after the region scan, while the topology holds the gate, is refused as scope-changed afterwards', async () => {
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const anchor = await pageUnder(root, { path: '/c11d', creator: actor._id });
      const actualStructural = anchorResolver.authorizeStructuralPolicy;
      let lateId: Types.ObjectId | null = null;
      jest.spyOn(anchorResolver, 'authorizeStructuralPolicy').mockImplementation(async (c, input) => {
        // The re-check under the gate runs after every member is marked: the region scan is over.
        if (!lateId && (await readPointerOperationGate(c)).operationId) {
          try {
            await create('/c11d/late', actor._id);
          } catch (err) {
            if (!(err instanceof CreationNotPublishedError)) throw err;
            expect(err.code).toBe('gate-busy');
            lateId = err.pageId;
          }
        }
        return actualStructural(c, input);
      });
      expect(await install(actor._id, anchor)).toMatchObject({ outcome: 'applied' });
      jest.restoreAllMocks();
      const late = lateId as Types.ObjectId | null;
      if (!late) throw new Error('no late creation');
      expect(await finishAs(late)).toEqual({ kind: 'scope-changed', pageId: late });
      await expectStillPrepared(late, '/c11d/late');
    });

    it('a creation after the holder released the gate publishes under the new anchor while that holder still waits on its strict barrier', async () => {
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const anchor = await pageUnder(root, { path: '/c11e', creator: actor._id });
      await pageUnder(root, { path: '/c11e/old' });
      if (!crowi.pluginRegistries) throw new Error('pluginRegistries not initialized');
      const original = crowi.pluginRegistries.active.search;
      crowi.pluginRegistries.active.search = {
        async index() {
          throw Object.assign(new Error('down'), { code: 'SEARCH_INDEX_WRITE_FAILED' });
        },
        async remove() {
          throw Object.assign(new Error('down'), { code: 'SEARCH_INDEX_REMOVE_FAILED' });
        },
        async query() {
          return { total: 0, hits: [] };
        },
      };
      let operationId: string;
      try {
        const put = await install(actor._id, anchor);
        expect(put).toMatchObject({ outcome: 'pending' });
        operationId = (put as { operationId: string }).operationId;
      } finally {
        crowi.pluginRegistries.active.search = original;
      }
      expect((await readPointerOperationGate(crowi)).operationId).toBeNull();
      const anchorPointer = (await pages().findOne({ _id: anchor }))?.effectiveAccessPolicyId;
      expect(String(anchorPointer)).not.toBe(hexOf(root._id));

      const page = await create('/c11e/new', actor._id);
      const row = await pages().findOne({ _id: page._id });
      expect({ pointer: String(row?.effectiveAccessPolicyId), marker: row?.accessPolicyTransition }).toEqual({ pointer: String(anchorPointer), marker: null });
      // The new Page is not added to the earlier operation's strict set.
      expect(await pages().countDocuments({ 'accessPolicyTransition.operationId': new Types.ObjectId(operationId), _id: page._id })).toBe(0);
    });

    it('a fence between capture and publication makes the compare-and-set miss; the retry recaptures and publishes under the unchanged scope', async () => {
      const pageId = await createPending('/c11f/new', actor._id);
      const before = (await pages().findOne({ _id: pageId }))?.accessGeneration as number;
      const actualBegin = protectedWrite.beginCreationPublicationWrite;
      const fencer = newId();
      jest.spyOn(protectedWrite, 'beginCreationPublicationWrite').mockImplementationOnce(async (c, id) => {
        const captured = await actualBegin(c, id);
        expect(await fenceProvisionalCreation(c, { pageId: id, operationId: fencer })).toEqual({ kind: 'fenced', replay: false });
        return captured;
      });
      expect((await finishAs(pageId)).kind).toBe('created');
      const row = await pages().findOne({ _id: pageId });
      expect({ generation: row?.accessGeneration, fencedBy: String(row?.creationReceipt?.lastFencedBy), path: row?.path }).toEqual({
        generation: before + 2,
        fencedBy: hexOf(fencer),
        path: '/c11f/new',
      });
    });
  });

  describe('AC-12: orphaned creations are resumed or cancelled, never duplicated', () => {
    it('a creation that stopped after staging leaves its stage unadopted, and the resend creates the Page once', async () => {
      const Page = crowi.model('Page');
      jest.spyOn(Page, 'create').mockRejectedValueOnce(new Error('process stopped'));
      await expect(create('/c12/staged', actor._id)).rejects.toThrow('process stopped');
      expect(await pages().countDocuments({ 'creationReceipt.requestedPath': '/c12/staged' })).toBe(0);
      expect(await revisions().countDocuments({ path: '/c12/staged' })).toBe(1);

      const page = await create('/c12/staged', actor._id);
      expect(await pages().countDocuments({ path: '/c12/staged' })).toBe(1);
      const adopted = await revisions().find({ path: '/c12/staged' }).toArray();
      expect(adopted).toHaveLength(2);
      expect(adopted.filter((rev) => String(rev.page) === String(page._id))).toHaveLength(1);
    });

    it('a creation that stopped after its insert is resumed by the same request, never inserted twice', async () => {
      jest.spyOn(hierarchyModule, 'finishHierarchyCreation').mockRejectedValueOnce(new Error('process stopped'));
      await expect(create('/c12/inserted', actor._id)).rejects.toThrow('process stopped');
      const prepared = await pages().findOne({ 'creationReceipt.requestedPath': '/c12/inserted' });
      expect(prepared?.creationReceipt?.state).toBe('prepared');

      const page = await create('/c12/inserted', actor._id);
      expect(String(page._id)).toBe(String(prepared?._id));
      expect(await pages().countDocuments({ 'creationReceipt.requestedPath': '/c12/inserted' })).toBe(1);
    });

    it('two concurrent sends of the same request share one prepared creation', async () => {
      const holder = newId();
      const held = await acquirePointerOperationGate(crowi, { operationId: holder });
      if (held.kind !== 'acquired') throw new Error('gate busy');
      let settled: PromiseSettledResult<unknown>[];
      try {
        settled = await Promise.allSettled([create('/c12/race', actor._id), create('/c12/race', actor._id)]);
      } finally {
        await releasePointerOperationGate(crowi, { operationId: holder, epoch: held.epoch });
      }
      const ids = settled.map((result) => {
        if (result.status !== 'rejected' || !(result.reason instanceof CreationNotPublishedError)) throw new Error('expected pending');
        return String(result.reason.pageId);
      });
      expect(new Set(ids).size).toBe(1);
      expect(await pages().countDocuments({ 'creationReceipt.requestedPath': '/c12/race' })).toBe(1);
    });

    it('an identity collision whose winner is no longer prepared makes this request a creation of its own', async () => {
      const user = await userDoc(actor._id);
      let collided = false;
      const result = await prepareHierarchyCreation(crowi, {
        context: { kind: 'user', actorId: actor._id, command: 'pages.create' },
        requestedPath: '/c12/collide',
        bodyDigest: bodyDigestOf('x'),
        initial: { grant: GRANT_PUBLIC, grantedUsers: [actor._id], status: 'published', creator: actor._id, contentType: 'markdown', format: 'markdown' },
        prepareSeed: async ({ pageId, revisionId }) => {
          const seed = await crowi.model('Revision').prepareRevision({ _id: pageId, path: '/c12/collide' } as never, 'x', user, { format: 'markdown' });
          seed._id = revisionId;
          return seed;
        },
        insert: async (doc) => {
          if (!collided) {
            collided = true;
            throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
          }
          await pages().insertOne(doc as never);
        },
      });
      expect(result).toMatchObject({ kind: 'prepared', reused: false });
      if (result.kind !== 'prepared') throw new Error('not prepared');
      expect((await finishAs(result.pageId)).kind).toBe('created');
    });

    it('the Page model insert retries the same staged creation when the identity winner is no longer prepared', async () => {
      const Page = crowi.model('Page');
      jest.spyOn(Page, 'create').mockRejectedValueOnce(Object.assign(new Error('E11000 duplicate key'), { code: 11000 }));
      const page = await create('/c12/collide-model', actor._id);
      expect(page.path).toBe('/c12/collide-model');
      expect(await pages().countDocuments({ 'creationReceipt.requestedPath': '/c12/collide-model' })).toBe(1);
    });

    it('a path freed by a rename or a hard delete is created again under a new id', async () => {
      const first = await create('/c12/again', actor._id);
      await pages().updateOne({ _id: first._id }, { $set: { path: '/c12/renamed' } });
      const second = await create('/c12/again', actor._id);
      expect(second._id.equals(first._id)).toBe(false);
      await pages().deleteOne({ _id: second._id });
      const third = await create('/c12/again', actor._id);
      expect([first._id, second._id].some((id) => id.equals(third._id))).toBe(false);
    });

    it('verifies the prepared-only receipt indexes with their options at boot', async () => {
      const { ensurePageIndexes } = await import('src/models/page');
      await expect(ensurePageIndexes(crowi)).resolves.toBeUndefined();
      const identityKey = { 'creationReceipt.actorKey': 1, 'creationReceipt.command': 1, 'creationReceipt.requestedPath': 1, 'creationReceipt.fingerprint': 1 };
      const identity = (await pages().indexes()).find((index) => JSON.stringify(index.key) === JSON.stringify(identityKey));
      expect(identity).toMatchObject({
        unique: true,
        partialFilterExpression: { 'creationReceipt.actorKey': { $type: 'string' }, 'creationReceipt.state': 'prepared' },
      });
      if (!identity?.name) throw new Error('identity index missing');
      // The same key without the uniqueness is a mismatch that stops boot, not an index to live with.
      await pages().dropIndex(identity.name);
      await pages().createIndex(identityKey, { name: identity.name, partialFilterExpression: identity.partialFilterExpression });
      try {
        await expect(ensurePageIndexes(crowi)).rejects.toThrow();
      } finally {
        await pages().dropIndex(identity.name);
        await ensurePageIndexes(crowi);
      }
    });

    it('reports a creation whose staged seed is lost by a fixed code, and lets its author cancel it', async () => {
      const pageId = await createPending('/c12/lost', actor._id);
      const seedId = (await pages().findOne({ _id: pageId }))?.creationReceipt?.seedRevisionId;
      await revisions().deleteOne({ _id: seedId });
      expect(await finishAs(pageId)).toEqual({ kind: 'pending', pageId, code: 'seed-missing' });
      expect((await sweepHierarchyCreations(crowi, { after: null })).issues).toEqual([{ code: 'creation-seed-missing', pageId: hexOf(pageId) }]);
      const report = await buildRecoveryReport(crowi);
      expect(report.categories['pending-creation'].items).toEqual([expect.objectContaining({ pageId: hexOf(pageId), code: 'creation-seed-missing' })]);
      expect(await cancelHierarchyCreation(crowi, { pageId, requester: { kind: 'author', actorId: actor._id } })).toMatchObject({ kind: 'cancelled' });
    });

    it('never adopts a revision-less Page from before the protocol as a creation; a topology moves it as an ordinary Page', async () => {
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      const anchor = await pageUnder(root, { path: '/c12l', creator: actor._id });
      const legacy = await pageUnder(root, { path: '/c12l/old', revision: null });
      expect(await sweepHierarchyCreations(crowi, { after: null })).toEqual({ published: 0, issues: [], next: null });
      expect(await finishAs(legacy, { kind: 'admin' })).toEqual({ kind: 'not-found' });
      expect((await listPreparedCreations(crowi, { limit: 10 })).count).toBe(0);
      const put = await install(actor._id, anchor);
      expect(put).toMatchObject({ outcome: 'applied' });
      expect(String((await pages().findOne({ _id: legacy }))?.effectiveAccessPolicyId)).toBe((put as { policyId: string }).policyId);
    });

    it('keeps prepared and cancelled creations out of the ordinary Page set, and a legacy publication carries no pointer', async () => {
      const prepared = await createPending('/c12/p6a', actor._id);
      const cancelled = await createPending('/c12/p6b', actor._id);
      await cancelHierarchyCreation(crowi, { pageId: cancelled, requester: { kind: 'author', actorId: actor._id } });
      const published = await create('/c12/p6c', actor._id);

      const ordinary = await crowi.model('Page').find({ path: { $regex: '^/c12/p6' } });
      expect(ordinary.map((page) => String(page._id))).toEqual([String(published._id)]);
      expect((await pages().findOne({ _id: published._id }))?.effectiveAccessPolicyId).toBeNull();
      expect(await listPreparedCreations(crowi, { limit: 10 })).toEqual({ count: 1, pageIds: [hexOf(prepared)] });
      expect((await pages().findOne({ _id: cancelled }))?.creationReceipt?.state).toBe('cancelled');
    });
  });
});

describe('closedで公開がpublication site writer経由、profile keyの完全一致、outbox検査が書込み前でsequenceが後、path conflict/denied/conflict/indeterminateの写像は不変', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const mongoose = require('mongoose') as typeof import('mongoose');
  const boundary = require('src/models/page-write-boundary') as typeof import('src/models/page-write-boundary');
  const outbox = require('src/service/page-history/pending-entry-shape') as typeof import('src/service/page-history/pending-entry-shape');
  const sequence = require('src/service/page-history/content-sequence') as typeof import('src/service/page-history/content-sequence');
  const writeModule = require('src/service/page-authorization-write') as typeof import('src/service/page-authorization-write');
  const registry = require('./page-write-registry') as typeof import('./page-write-registry');
  /* eslint-enable @typescript-eslint/no-require-imports */
  let actor: { _id: Types.ObjectId };
  let other: { _id: Types.ObjectId };

  beforeEach(async () => {
    actor = await makeUser(crowi);
    other = await makeUser(crowi);
    await enableArmsForTest('page-marker-producers');
  });

  afterEach(async () => {
    boundary.setPageWriteBoundaryMode(crowi, 'compatibility');
    jest.restoreAllMocks();
    await crowi.drainSideEffects();
    await pages().deleteMany({ path: { $regex: '^/c34' } });
    await resetArmsForTest();
  });

  const finish = (pageId: Types.ObjectId) => finishHierarchyCreation(crowi, { pageId, requester: { kind: 'author', actorId: actor._id } });

  it('publishes through its own site with exactly the publication profile, after the outbox check and before the sequence', async () => {
    const pageId = await createPending('/c34/publish', actor._id);
    boundary.setPageWriteBoundaryMode(crowi, 'closed');
    const order: string[] = [];
    const raw = mongoose.model('Page');
    const realUpdate = raw.updateOne.bind(raw);
    let publication: Record<string, unknown> | null = null;
    jest.spyOn(raw, 'updateOne').mockImplementation(((filter: unknown, update: { $set?: Record<string, unknown> }) => {
      if (update?.$set && 'creationReceipt.state' in update.$set) {
        order.push('publication');
        publication = update.$set;
      }
      return realUpdate(filter as never, update as never);
    }) as never);
    const realOutbox = outbox.assertOutboxAllowsContentSave;
    jest.spyOn(outbox, 'assertOutboxAllowsContentSave').mockImplementation(async (...args) => {
      order.push('outbox');
      return realOutbox(...args);
    });
    const realSequence = sequence.allocateContentSequence;
    jest.spyOn(sequence, 'allocateContentSequence').mockImplementation(async (...args) => {
      order.push('sequence');
      return realSequence(...args);
    });

    expect(await finish(pageId)).toMatchObject({ kind: 'created', pageId });
    expect(order).toEqual(['outbox', 'publication', 'sequence']);
    expect(Object.keys(publication ?? {}).sort()).toEqual([...registry.PAGE_CREATION_PUBLICATION_PROFILE].sort());
    expect(await pages().findOne({ _id: pageId })).toMatchObject({ path: '/c34/publish', creationReceipt: { state: 'published' } });
  });

  it('maps a lost path, a refusal, a lost race and an unknown answer exactly as before, with the view closed', async () => {
    boundary.setPageWriteBoundaryMode(crowi, 'closed');
    const conflicted = await createPending('/c34/conflict', actor._id);
    boundary.setPageWriteBoundaryMode(crowi, 'compatibility');
    await crowi.model('Page').createPage('/c34/conflict', 'taken', (await crowi.model('User').findById(other._id)) as never, {
      creation: { kind: 'user', actorId: other._id },
    });
    boundary.setPageWriteBoundaryMode(crowi, 'closed');
    expect(await finish(conflicted)).toEqual({ kind: 'path-conflict', pageId: conflicted });

    const denied = await createPending('/c34/denied', actor._id);
    jest.spyOn(writeModule, 'commitContentPointerWrite').mockRejectedValueOnce(new writeModule.ProtectedPageWriteDeniedError('deny-hidden'));
    expect(await finish(denied)).toMatchObject({ kind: 'denied', pageId: denied });

    const raced = await createPending('/c34/raced', actor._id);
    jest.spyOn(writeModule, 'commitContentPointerWrite').mockRejectedValue(new protectedWrite.ProtectedPageWriteConflictError({ code: 'page-write-conflict' }));
    expect(await finish(raced)).toEqual({ kind: 'pending', pageId: raced, code: 'contended' });
    jest.restoreAllMocks();

    const unknown = await createPending('/c34/unknown', actor._id);
    jest.spyOn(writeModule, 'commitContentPointerWrite').mockRejectedValueOnce(new writeModule.PageWriteIndeterminateError());
    expect(await finish(unknown)).toEqual({ kind: 'pending', pageId: unknown, code: 'indeterminate' });
    for (const id of [conflicted, denied, raced, unknown]) expect((await pages().findOne({ _id: id }))?.creationReceipt?.state).toBe('prepared');
    expect((await finish(unknown)).kind).toBe('created');
  });
});

describe('hierarchy creation with reserved ids and dates', () => {
  let actor: { _id: Types.ObjectId };
  let other: { _id: Types.ObjectId };

  beforeEach(async () => {
    actor = await makeUser(crowi);
    other = await makeUser(crowi);
    await enableArmsForTest('page-marker-producers');
  });

  afterEach(async () => {
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
    await clearCollections('pages', 'authorizationoperations');
    await resetNonRootPolicies();
  });

  const revisions = () => crowi.model('Revision').collection;

  const reservation = (over: Partial<ReservedCreation> = {}): ReservedCreation => ({
    pageId: newId(),
    creationId: newId(),
    seedRevisionId: newId(),
    seedStageId: newId(),
    createdAt: new Date('2020-01-02T03:04:05.000Z'),
    updatedAt: new Date('2021-06-07T08:09:10.000Z'),
    lastUpdateUser: other._id,
    ...over,
  });

  async function prepare(
    requestedPath: string,
    reserved: ReservedCreation | undefined,
    options: { actorId?: Types.ObjectId; insert?: (doc: Record<string, unknown>) => Promise<void> } = {},
  ) {
    const actorId = options.actorId ?? actor._id;
    const user = await userDoc(actorId);
    return prepareHierarchyCreation(crowi, {
      context: { kind: 'user', actorId, command: 'pages.create' },
      requestedPath,
      bodyDigest: bodyDigestOf('x'),
      initial: { grant: GRANT_PUBLIC, grantedUsers: [actorId], status: 'published', creator: actorId, contentType: 'markdown', format: 'markdown' },
      prepareSeed: async ({ pageId, revisionId }) => {
        const seed = await crowi.model('Revision').prepareRevision({ _id: pageId, path: requestedPath } as never, 'x', user, { format: 'markdown' });
        seed._id = revisionId;
        return seed;
      },
      insert:
        options.insert ??
        (async (doc) => {
          await pages().insertOne(doc as never);
        }),
      reserved,
    });
  }

  const conflict = { code: 'page-write-conflict' };

  it('puts the reserved ids, dates and last updater on the Page, its receipt and its staged seed, and publishes it', async () => {
    const reserved = reservation();
    expect(await prepare('/reserved/one', reserved)).toEqual({ kind: 'prepared', pageId: reserved.pageId, reused: false });

    const row = await pages().findOne({ _id: reserved.pageId });
    expect(row).toMatchObject({
      path: creationInternalPath(reserved.pageId),
      createdAt: reserved.createdAt,
      updatedAt: reserved.updatedAt,
      lastUpdateUser: reserved.lastUpdateUser,
      creator: actor._id,
    });
    expect(row?.creationReceipt).toMatchObject({
      creationId: reserved.creationId,
      seedRevisionId: reserved.seedRevisionId,
      seedStageId: reserved.seedStageId,
    });
    expect(row?.accessPolicyTransition?.operationId).toEqual(reserved.creationId);
    const seed = await staging.loadStagedCreationSeed(crowi, { revisionId: reserved.seedRevisionId, pageId: reserved.pageId, stageId: reserved.seedStageId });
    expect(seed.kind).toBe('ok');

    expect((await finishHierarchyCreation(crowi, { pageId: reserved.pageId, requester: { kind: 'internal' } })).kind).toBe('created');
  });

  it('writes nothing for an actor without EDIT, whatever was reserved', async () => {
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    const anchorId = newId();
    const head = await publishPolicy(crowi, [binding('user', actor._id, 'manage')], { kind: 'page', anchorPageId: anchorId });
    await pageUnder(head, { _id: anchorId, path: '/reserved/anchor' });
    const before = [await pages().countDocuments({}), await revisions().countDocuments({})];

    expect(await prepare('/reserved/anchor/child', reservation(), { actorId: other._id })).toMatchObject({ kind: 'denied' });
    expect([await pages().countDocuments({}), await revisions().countDocuments({})]).toEqual(before);
  });

  it('reuses its own prepared Page and refuses any other holder of the identity or of the reserved id', async () => {
    const reserved = reservation();
    await prepare('/reserved/reuse', reserved);
    const staged = await revisions().countDocuments({});

    expect(await prepare('/reserved/reuse', reserved)).toEqual({ kind: 'prepared', pageId: reserved.pageId, reused: true });
    const another = reservation();
    await expect(prepare('/reserved/reuse', another)).rejects.toMatchObject(conflict);
    expect(await pages().countDocuments({ _id: another.pageId })).toBe(0);

    const published = await create('/reserved/taken', actor._id);
    const afterTaken = await revisions().countDocuments({});
    await expect(prepare('/reserved/fresh', reservation({ pageId: published._id }))).rejects.toMatchObject(conflict);
    expect(await revisions().countDocuments({})).toBe(afterTaken);
    expect(afterTaken).toBe(staged + 1);

    await finishHierarchyCreation(crowi, { pageId: reserved.pageId, requester: { kind: 'internal' } });
    await expect(prepare('/reserved/reuse', reserved)).rejects.toMatchObject(conflict);
    expect(await revisions().countDocuments({})).toBe(afterTaken);
  });

  it('refuses a row that took the reserved id or the identity between the check and the insert', async () => {
    const reserved = reservation();
    let inserts = 0;
    await expect(
      prepare('/reserved/race-id', reserved, {
        insert: async (doc) => {
          inserts += 1;
          await pages().insertOne({ _id: reserved.pageId, path: '/reserved/occupant' });
          await pages().insertOne(doc as never);
        },
      }),
    ).rejects.toMatchObject(conflict);
    expect(inserts).toBe(1);

    await expect(
      prepare('/reserved/race-identity', reservation(), {
        insert: async (doc) => {
          await prepare('/reserved/race-identity', undefined);
          await pages().insertOne(doc as never);
        },
      }),
    ).rejects.toMatchObject(conflict);

    const own = reservation();
    const result = await prepare('/reserved/race-own', own, {
      insert: async (doc) => {
        await pages().insertOne(doc as never);
        await pages().insertOne(doc as never);
      },
    });
    expect(result).toEqual({ kind: 'prepared', pageId: own.pageId, reused: true });
  });
});

describe("a data import's creation", () => {
  let creator: { _id: Types.ObjectId };
  let reader: { _id: Types.ObjectId };

  const revisions = () => crowi.model('Revision').collection;
  const plan = (path: string, options: Partial<PlanOptions> = {}) => planImport({ path, creatorId: creator._id, ...options });
  const rowOf = async (pageId: Types.ObjectId) => {
    const row = await pages().findOne({ _id: pageId });
    if (!row) throw new Error('row missing');
    return row;
  };
  /** Nothing but the hidden row: no path, pointer or policy of its own, and its seed still staged. */
  async function expectUnpublished(pageId: Types.ObjectId, path: string) {
    const row = await rowOf(pageId);
    expect({
      path: row.path,
      state: row.creationReceipt?.state,
      revision: row.revision ?? null,
      currentRevision: row.currentRevision ?? null,
      pointer: row.effectiveAccessPolicyId,
    }).toEqual({ path: creationInternalPath(pageId), state: 'prepared', revision: null, currentRevision: null, pointer: null });
    expect(await pages().countDocuments({ path })).toBe(0);
  }
  async function prepared(path: string, options: Partial<PlanOptions> = {}) {
    const planned = await plan(path, options);
    expect(await planned.prepare()).toEqual({ kind: 'prepared', pageId: planned.pageId, reused: false });
    if (planned.values.policy.kind === 'own') expect((await planned.genesis()).kind).toBe('ready');
    return planned;
  }
  /** Replace the publication's compare-and-set: `apply` says whether the write lands before its answer is lost. */
  function loseThePublication(apply: boolean, onLost: () => void = () => undefined) {
    const prototype = mongoose.mongo.Collection.prototype;
    const original = prototype.updateOne;
    return jest.spyOn(prototype, 'updateOne').mockImplementation(async function (this: typeof prototype, ...args: Parameters<typeof original>) {
      const update = args[1] as { $set?: Record<string, unknown> };
      if (this.collectionName !== 'pages' || update.$set?.['creationReceipt.state'] !== 'published') return original.apply(this, args);
      if (apply) await original.apply(this, args);
      onLost();
      throw new Error('lost');
    } as typeof original);
  }

  beforeAll(async () => {
    creator = await makeUser(crowi);
    reader = await makeUser(crowi);
  });

  beforeEach(async () => {
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    await enableArmsForTest('page-marker-producers');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await crowi.drainSideEffects();
    setRequestAuthorityForTests(crowi, null);
    await resetArmsForTest();
    await clearCollections('pages', 'authorizationoperations');
    await collectionOf('pointeroperationgates' as never).deleteMany({});
    await revisions().deleteMany({});
    await resetNonRootPolicies();
  });

  it.each(['inherit', 'own'] as const)('publishes path, seed pointer, final policy and receipt in one write (%s)', async (kind) => {
    const author = await makeUser(crowi);
    const path = `/i/${kind}`;
    const planned = await prepared(path, {
      authorId: author._id,
      dateKnown: kind === 'inherit',
      ...(kind === 'own' ? { own: [binding('user', reader._id, 'manage')] } : {}),
    });
    await expectUnpublished(planned.pageId, path);
    const inserted = await rowOf(planned.pageId);
    expect({
      grant: inserted.grant,
      grantedUsers: inserted.grantedUsers,
      status: inserted.status,
      creator: String(inserted.creator),
      lastUpdateUser: String(inserted.lastUpdateUser),
      createdAt: inserted.createdAt.toISOString(),
      updatedAt: inserted.updatedAt.toISOString(),
    }).toEqual({
      grant: GRANT_PUBLIC,
      grantedUsers: [],
      status: 'published',
      creator: String(creator._id),
      lastUpdateUser: String(author._id),
      createdAt: planned.values.createdAt,
      updatedAt: planned.values.seedCreatedAt,
    });
    const seed = await revisions().findOne({ _id: new Types.ObjectId(planned.values.seedRevisionId) });
    const written = Object.keys(seed ?? {}).filter((field) => field !== '__v');
    const plannedFields = [
      '_id',
      'authorizationStage',
      'author',
      'body',
      'contentType',
      'createdAt',
      'format',
      'meta',
      'page',
      'parentRevisionId',
      'path',
      'type',
    ];
    expect(written.sort()).toEqual([...plannedFields, ...(kind === 'own' ? ['dateKnown'] : [])].sort());
    expect({ parent: seed?.parentRevisionId, at: seed?.createdAt.toISOString(), owner: String(seed?.authorizationStage?.importCreationId) }).toEqual({
      parent: null,
      at: planned.values.seedCreatedAt,
      owner: planned.values.creationId,
    });

    const events: unknown[] = [];
    const onCreate = () => events.push('create');
    crowi.event('Page').on('create', onCreate);
    const writes = jest.spyOn(mongoose.mongo.Collection.prototype, 'updateOne');
    try {
      expect(await planned.publish()).toEqual({ kind: 'published', pageId: planned.pageId });
    } finally {
      crowi.event('Page').removeListener('create', onCreate);
    }
    const publications = writes.mock.calls.filter(([, update]) => (update as { $set?: Record<string, unknown> }).$set?.['creationReceipt.state']);
    expect(publications).toHaveLength(1);
    expect(events).toEqual([]);
    expect(planned.confirmPublication).toHaveBeenCalledTimes(1);

    const row = await rowOf(planned.pageId);
    const scopePolicy = planned.values.policy.kind === 'own' ? planned.values.policy.allocation.policyId : planned.values.parentScope.policyId;
    expect({
      path: row.path,
      authorizationPath: row.authorizationPath,
      revision: String(row.revision),
      currentRevision: row.currentRevision,
      pointer: String(row.effectiveAccessPolicyId),
      state: row.creationReceipt?.state,
      marker: row.accessPolicyTransition,
      generation: row.accessGeneration,
      lastUpdateUser: String(row.lastUpdateUser),
      updatedAt: row.updatedAt.toISOString(),
      sequence: row.historySequence ?? null,
    }).toEqual({
      path,
      authorizationPath: path,
      revision: planned.values.seedRevisionId,
      currentRevision: null,
      pointer: scopePolicy,
      state: 'published',
      marker: null,
      generation: 1,
      lastUpdateUser: String(author._id),
      updatedAt: planned.values.seedCreatedAt,
      sequence: null,
    });
    const published = await revisions().findOne({ _id: row.revision });
    expect({ staged: published?.authorizationStage ?? null, sequence: published?.historySequence ?? null }).toEqual({ staged: null, sequence: null });
    // The same context replayed reports the publication that already happened.
    expect(await planned.publish()).toEqual({ kind: 'published', pageId: planned.pageId });
  });

  it('reuses its own prepared row and refuses every other holder of the reserved id', async () => {
    const planned = await prepared('/i/reuse');
    expect(await planned.prepare()).toEqual({ kind: 'prepared', pageId: planned.pageId, reused: true });
    const other = await plan('/i/reuse-other');
    await insertRawPage({ _id: other.pageId, path: '/i/taken' });
    await expect(other.prepare()).rejects.toThrow(protectedWrite.ProtectedPageWriteConflictError);
    expect(await revisions().countDocuments({ _id: new Types.ObjectId(other.values.seedRevisionId) })).toBe(0);
  });

  it('refuses a forged, foreign or contradicting context and writes nothing', async () => {
    const planned = await plan('/i/context');
    const issue = (values: unknown) =>
      importCreation.issueImportCreationContext(crowi, {
        values: values as never,
        assertLive: planned.assertLive,
        confirmPublication: planned.confirmPublication,
      });
    const { values } = planned;
    for (const patch of [
      { pageId: 'A'.repeat(24) },
      { createdAt: '2019-04-05T06:07:08Z' },
      { requestedPath: 'i/context' },
      { policy: { kind: 'inherit', scope: { ...values.parentScope, authorizationEpoch: values.parentScope.authorizationEpoch + 1 } } },
    ]) {
      expect(() => issue({ ...values, ...patch })).toThrow(importCreation.ImportCreationContextError);
    }
    expect(() => importCreation.readImportCreationContext(crowi, Object.freeze({}) as never)).toThrow(importCreation.ImportCreationContextError);
    expect(() => importCreation.readImportCreationContext(crowi, { ...planned.context })).toThrow(importCreation.ImportCreationContextError);
    expect(() => importCreation.readImportCreationContext({} as never, planned.context)).toThrow(importCreation.ImportCreationContextError);

    const Page = crowi.model('Page');
    for (const patch of [{ revisionId: String(newId()) }, { path: '/i/elsewhere' }, { authorId: String(reader._id) }, { createdAt: values.createdAt }]) {
      await expect(Page.prepareImportedPageCreation(planned.context, { ...planned.prepared, ...patch })).rejects.toThrow(
        importCreation.ImportCreationContextError,
      );
    }
    expect(await pages().countDocuments({})).toBe(0);
    expect(await revisions().countDocuments({})).toBe(0);
  });

  it('prepares only the path and the ids its context names', async () => {
    const planned = await plan('/i/exact');
    const inner = jest.spyOn(hierarchyModule, 'prepareHierarchyCreation');
    expect((await planned.prepare()).kind).toBe('prepared');
    const [, input] = inner.mock.calls[0];
    await clearCollections('pages');
    await revisions().deleteMany({});
    for (const patch of [
      { requestedPath: '/i/other' },
      { reserved: { ...input.reserved, pageId: newId() } },
      { reserved: { ...input.reserved, seedStageId: newId() } },
    ]) {
      await expect(prepareHierarchyCreation(crowi, { ...input, ...patch } as typeof input)).rejects.toThrow(importCreation.ImportCreationContextError);
    }
    expect(await pages().countDocuments({})).toBe(0);
    expect(await revisions().countDocuments({})).toBe(0);
  });

  it('does not prepare under a parent scope that is no longer the planned one', async () => {
    const planned = await plan('/i/moved/child');
    const head = await publishPolicy(crowi, [binding('user', creator._id, 'manage')], { kind: 'page', anchorPageId: newId() });
    await pageUnder(head, { _id: head.anchorPageId as Types.ObjectId, path: '/i/moved' });
    expect(await planned.prepare()).toEqual({ kind: 'denied', decision: 'deny-hidden' });
    expect(await revisions().countDocuments({})).toBe(0);
  });

  it('publishes nothing when the scope moved, the gate is held, the row was fenced or the path is taken', async () => {
    const scoped = await prepared('/i/scope/child');
    const head = await publishPolicy(crowi, [binding('user', creator._id, 'manage')], { kind: 'page', anchorPageId: newId() });
    await pageUnder(head, { _id: head.anchorPageId as Types.ObjectId, path: '/i/scope' });
    expect(await scoped.publish()).toEqual({ kind: 'scope-changed', pageId: scoped.pageId });
    await expectUnpublished(scoped.pageId, '/i/scope/child');

    const gated = await prepared('/i/gated');
    const holder = newId();
    const acquired = await acquirePointerOperationGate(crowi, { operationId: holder });
    if (acquired.kind !== 'acquired') throw new Error('gate busy');
    expect(await gated.publish()).toEqual({ kind: 'pending', pageId: gated.pageId, code: 'gate-busy' });
    await releasePointerOperationGate(crowi, { operationId: holder, epoch: acquired.epoch });
    await expectUnpublished(gated.pageId, '/i/gated');

    // A topology fences the row after its generation was captured: that attempt misses, and the next one recaptures.
    const fenced = await prepared('/i/fenced');
    fenced.confirmPublication.mockImplementationOnce(async () => {
      await fenceProvisionalCreation(crowi, { pageId: fenced.pageId, operationId: newId() });
      return true;
    });
    expect(await fenced.publish()).toEqual({ kind: 'published', pageId: fenced.pageId });
    expect(fenced.confirmPublication).toHaveBeenCalledTimes(2);
    expect((await rowOf(fenced.pageId)).accessGeneration).toBe(2);

    const taken = await prepared('/i/taken');
    await insertRawPage({ path: '/i/taken' });
    expect(await taken.publish()).toEqual({ kind: 'path-conflict', pageId: taken.pageId });
    expect((await rowOf(taken.pageId)).creationReceipt?.state).toBe('prepared');
  });

  it('publishes nothing when the confirmation refuses or either check throws, and the same values resume it', async () => {
    const planned = await prepared('/i/checks');
    planned.confirmPublication.mockResolvedValueOnce(false);
    expect(await planned.publish()).toEqual({ kind: 'denied', pageId: planned.pageId, decision: 'deny-hidden' });
    await expectUnpublished(planned.pageId, '/i/checks');

    // Whatever the caller's check throws reaches the caller as it is, even a type the publication would otherwise retry.
    for (const [check, thrown] of [
      [planned.confirmPublication, new protectedWrite.ProtectedPageWriteConflictError({ code: 'page-write-conflict' })],
      [planned.assertLive, new Error('step lost')],
    ] as const) {
      check.mockRejectedValueOnce(thrown);
      await expect(planned.publish()).rejects.toBe(thrown);
      await expectUnpublished(planned.pageId, '/i/checks');
    }
    expect(await planned.publish()).toEqual({ kind: 'published', pageId: planned.pageId });
  });

  it('is either wholly published or wholly unpublished around the compare-and-set', async () => {
    // The write is lost before it lands: every attempt misses, and nothing is visible.
    const before = await prepared('/i/lost/before');
    const lost = loseThePublication(false);
    expect(await before.publish()).toEqual({ kind: 'pending', pageId: before.pageId, code: 'contended' });
    lost.mockRestore();
    await expectUnpublished(before.pageId, '/i/lost/before');
    expect(await before.publish()).toEqual({ kind: 'published', pageId: before.pageId });

    // The answer is lost after the write landed: the readback finds it published.
    const after = await prepared('/i/lost/after');
    loseThePublication(true);
    expect(await after.publish()).toEqual({ kind: 'published', pageId: after.pageId });
    expect((await rowOf(after.pageId)).path).toBe('/i/lost/after');
    jest.restoreAllMocks();

    // The readback fails too: the outcome is unknown to the caller, and the row is one of the two whole states.
    for (const applied of [false, true]) {
      const path = `/i/unknown/${applied}`;
      const planned = await prepared(path);
      loseThePublication(applied, () => jest.spyOn(pageModel, 'readRawPageRowForAuthorization').mockRejectedValueOnce(new Error('down')));
      expect(await planned.publish()).toEqual({ kind: 'pending', pageId: planned.pageId, code: 'indeterminate' });
      jest.restoreAllMocks();
      if (applied) {
        const row = await rowOf(planned.pageId);
        expect({ path: row.path, state: row.creationReceipt?.state, revision: String(row.revision) }).toEqual({
          path,
          state: 'published',
          revision: planned.values.seedRevisionId,
        });
      } else {
        await expectUnpublished(planned.pageId, path);
      }
      expect(await planned.publish()).toEqual({ kind: 'published', pageId: planned.pageId });
    }
  });

  it('keeps the publication when its stage cannot be cleared, and the stage sweep leaves an import stage alone', async () => {
    const planned = await prepared('/i/stage');
    const sweepStages = () => staging.sweepStagedRevisions(crowi, { after: null, batchSize: 10 });
    const issue = { code: 'import-stage-pending', pageId: String(planned.pageId), revisionId: planned.values.seedRevisionId };
    expect(await sweepStages()).toMatchObject({ published: 0, issues: [issue] });
    jest.spyOn(staging, 'publishProtectedRevision').mockResolvedValue({ kind: 'recovery-required', code: 'primary-unreadable' } as never);
    expect(await planned.publish()).toEqual({ kind: 'published', pageId: planned.pageId });
    jest.restoreAllMocks();
    expect(await sweepStages()).toMatchObject({ published: 0, issues: [issue] });
    const row = await rowOf(planned.pageId);
    expect({ path: row.path, sequence: row.historySequence ?? null }).toEqual({ path: '/i/stage', sequence: null });
    expect((await revisions().findOne({ _id: row.revision }))?.authorizationStage).toBeDefined();
  });

  it('is resumed, cancelled and swept by nobody but its import', async () => {
    const planned = await prepared('/i/held', { own: [binding('user', reader._id, 'manage')] });
    for (const requester of [{ kind: 'author', actorId: creator._id }, { kind: 'admin' }, { kind: 'internal' }] as const) {
      expect(await finishHierarchyCreation(crowi, { pageId: planned.pageId, requester })).toEqual({ kind: 'not-found' });
      expect(await cancelHierarchyCreation(crowi, { pageId: planned.pageId, requester })).toEqual({ kind: 'not-found' });
    }
    const asImport = { kind: 'import', importContext: planned.context } as const;
    expect(await cancelHierarchyCreation(crowi, { pageId: planned.pageId, requester: asImport })).toEqual({ kind: 'not-found' });
    // Another step's context does not drive this row either.
    const other = await plan('/i/held');
    expect(await finishHierarchyCreation(crowi, { pageId: planned.pageId, requester: { kind: 'import', importContext: other.context } })).toEqual({
      kind: 'not-found',
    });
    // Neither does a context of the same step whose policy or dates are not the ones it was prepared with.
    const { values } = planned;
    for (const patch of [{ policy: { kind: 'inherit', scope: values.parentScope } }, { seedCreatedAt: '2030-01-02T03:04:05.006Z' }] as const) {
      const { assertLive, confirmPublication } = planned;
      const importContext = importCreation.issueImportCreationContext(crowi, { values: { ...values, ...patch }, assertLive, confirmPublication });
      expect(await finishHierarchyCreation(crowi, { pageId: planned.pageId, requester: { kind: 'import', importContext } })).toEqual({ kind: 'not-found' });
    }
    expect(await sweepHierarchyCreations(crowi, { after: null })).toEqual({
      published: 0,
      issues: [{ code: 'creation-import-unpublished', pageId: String(planned.pageId) }],
      next: null,
    });
    await expectUnpublished(planned.pageId, '/i/held');
  });

  it('cannot be read or changed by its creator, another user or an administrator before it is published', async () => {
    const tokens = await Promise.all(
      (['creator', 'stranger', 'admin'] as const).map((name) =>
        createTestUser({ name: `Held ${name}`, username: `held${name}`, email: `held-${name}@example.com`, admin: name === 'admin' }),
      ),
    );
    const [owner, , admin] = tokens;
    const planned = await planImport({ path: '/i/http/page', creatorId: owner.user._id });
    await planned.prepare();
    const pageId = String(planned.pageId);
    const internalPath = creationInternalPath(planned.pageId);
    const neverLeaks = (body: unknown) => {
      const text = JSON.stringify(body);
      expect(text).not.toContain(IMPORTED_BODY);
      expect(text).not.toContain('/i/http/page');
    };
    for (const { accessToken } of tokens) {
      const headers = authHeaders(accessToken);
      for (const query of [{ page_id: pageId }, { path: '/i/http/page' }, { path: internalPath }]) {
        const view = await request(app).get('/api/pages').query(query).set(headers);
        expect(view.status).toBeGreaterThanOrEqual(400);
        expect(JSON.stringify(view.body)).not.toContain(IMPORTED_BODY);
      }
      for (const url of ['/api/pages/list', '/api/pages/children']) {
        for (const path of ['/i/http/', '/', '/_crowi-internal/creation/']) {
          const listed = await request(app).get(url).query({ path }).set(headers);
          neverLeaks(listed.body);
          expect(JSON.stringify(listed.body)).not.toContain(pageId);
        }
      }
      const found = await request(app).get('/api/search').query({ q: 'zanzibar' }).set(headers);
      neverLeaks(found.body);
      expect(JSON.stringify(found.body)).not.toContain(pageId);
      const links = await request(app).get('/api/backlinks').query({ page_id: pageId }).set(headers);
      expect(links.status).toBe(404);
      neverLeaks(links.body);
      for (const url of [`/api/pages/${pageId}/revisions`, `/api/pages/revisions/${planned.values.seedRevisionId}`, `/api/pages/${pageId}/history`]) {
        const history = await request(app).get(url).set(headers);
        expect(history.status).toBeGreaterThanOrEqual(400);
        neverLeaks(history.body);
      }
      for (const change of [
        request(app).put('/api/pages').send({ page_id: pageId, body: 'changed', revision_id: planned.values.seedRevisionId }),
        request(app).delete('/api/pages').send({ page_id: pageId }),
        request(app).post('/api/pages/rename').send({ page_id: pageId, new_path: '/i/http/renamed' }),
        request(app).post(`/api/pages/${pageId}/creation/resume`),
        request(app).delete(`/api/pages/${pageId}/creation`),
      ]) {
        const refused = await change.set({ ...headers, 'idempotency-key': String(newId()) });
        // A refusal about the Page, not about the shape of the request.
        expect([403, 404, 409]).toContain(refused.status);
      }
    }
    const adminHeaders = authHeaders(admin.accessToken);
    expect((await request(app).post(`/api/admin/access/creations/${pageId}/resume`).set(adminHeaders)).status).toBe(404);
    expect((await request(app).delete(`/api/admin/access/creations/${pageId}`).set(adminHeaders)).status).toBe(404);
    const report = await request(app).get('/api/admin/access/recovery').set(adminHeaders);
    expect(report.status).toBe(200);
    expect(report.body.categories['pending-creation'].items).toEqual([
      expect.objectContaining({ pageId, code: 'creation-import-unpublished', repairActions: [], repairAvailable: false }),
    ]);
    neverLeaks(report.body);
    const swept = await request(app).post('/api/admin/access/recovery/sweep').set(adminHeaders).send({});
    expect(swept.status).toBe(200);
    expect(JSON.stringify(swept.body)).toContain('creation-import-unpublished');
    expect(JSON.stringify(swept.body)).toContain('import-stage-pending');
    await expectUnpublished(planned.pageId, '/i/http/page');
    expect((await revisions().findOne({ page: planned.pageId }))?.authorizationStage).toBeDefined();

    // The same routes reach the Page once it is published, so the refusals above were not vacuous.
    expect((await planned.publish()).kind).toBe('published');
    const view = await request(app).get('/api/pages').query({ page_id: pageId }).set(authHeaders(owner.accessToken));
    expect(view.status).toBe(200);
    expect(JSON.stringify(view.body)).toContain(IMPORTED_BODY);
    for (const [url, query] of [
      ['/api/search', { q: 'zanzibar' }],
      ['/api/pages/list', { path: '/i/http/' }],
    ] as const) {
      expect(JSON.stringify((await request(app).get(url).query(query).set(authHeaders(owner.accessToken))).body)).toContain(pageId);
    }
  });

  it('shows and changes the own policy of an unpublished Page for neither its grantee nor an administrator', async () => {
    const [grantee, admin] = await Promise.all(
      (['grantee', 'admin'] as const).map((name) =>
        createTestUser({ name: `Policy ${name}`, username: `policy${name}`, email: `policy-${name}@example.com`, admin: name === 'admin' }),
      ),
    );
    const planned = await prepared('/i/http/own', { creatorId: grantee.user._id, own: [binding('user', grantee.user._id, 'manage')] });
    if (planned.values.policy.kind !== 'own') throw new Error('own plan');
    const { policyId, headRevision } = planned.values.policy.allocation;
    const url = `/api/pages/${String(planned.pageId)}/access/policy`;

    for (const { accessToken } of [grantee, admin]) {
      const headers = authHeaders(accessToken);
      const read = await request(app).get(url).set(headers);
      expect(read.status).toBe(404);
      expect(JSON.stringify(read.body)).not.toContain(policyId);
      const write = await request(app)
        .put(url)
        .set({ ...headers, 'idempotency-key': String(newId()) })
        .send({ expectedRevision: headRevision, bindings: [{ principalType: 'user', principalId: String(admin.user._id), level: 'manage' }] });
      expect(write.status).toBe(404);
    }
    expect((await readPolicyByScope(crowi, { kind: 'page', anchorPageId: planned.pageId }))?.headRevision).toBe(headRevision);

    // The same route answers once the Page is published.
    expect((await planned.publish()).kind).toBe('published');
    expect((await request(app).get(url).set(authHeaders(grantee.accessToken))).status).toBe(200);
  });
});
