import mongoose, { Types } from 'mongoose';
import { probeCollabAccess } from 'src/collab/authorization';
import { AuthorizationModelOperationalError } from 'src/models/authorization-model-support';
import * as authorizationOperationModel from 'src/models/authorization-operation';
import { readAuthorizationOperationPrimary } from 'src/models/authorization-operation';
import * as pageLinkClaimModule from 'src/models/page-link-claim';
import { ensurePageLinkShare, readPageLinkShare } from 'src/models/page-link-share';
import { PageWriteBoundaryError } from 'src/models/page-write-site';
import * as userAuthorizationState from 'src/models/user-authorization-state';
import {
  compareAndSetClaims,
  findUserIdsWithPageClaimPrimary,
  promotePageLinkClaimSlot,
  readPageLinkClaimSlotPrimary,
  readUserAuthorizationState,
  reservePageLinkClaimSlot,
} from 'src/models/user-authorization-state';
import { getPageAuthorizationService } from 'src/service/page-authorization';
import * as visibilityCommand from 'src/service/page-history/commands/visibility';
import {
  binding,
  failNativeCalls,
  insertRawPage,
  linkClaim,
  makeUser,
  newDriverFailure,
  pageUnder,
  publishPolicy,
  withPointerGateHeld,
} from 'src/test/authorization-fixtures';
import { createRecordingPorts, expireLease } from 'src/test/authorization-operation-fixtures';
import { creationFor, enableArmsForTest, resetArmsForTest, updatePageForTest } from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';
import { ACTIVATION_CLOSURE_CHECKS, activationReadinessGate, assertActivationReady, getActivationSnapshot } from './page-access/activation-arm';
import * as activationSnapshot from './page-access/activation-snapshot';
import { createAdminAuthorizationDispatcher } from './page-access/admin-operations';
import { runAdminAuthorizationSweep } from './page-access/admin-sweep';
import * as authorizationOperations from './page-access/authorization-operations';
import { readOperationProgress, sweepAuthorizationOperations } from './page-access/authorization-operations';
import { CreationNotPublishedError, finishHierarchyCreation } from './page-access/hierarchy-creation';
import { runClaimChangeOperation, runLegacyVisibilityOperation } from './page-access/mutation-operations';
import { areUserPinnedWritersInterlocked, isMutationWriteClosureReady } from './page-access/mutation-write-readiness';
import * as protectedPageWrite from './page-access/protected-page-write';
import { beginCreationPublicationWrite, getProtectedPageWriteBaseEvidence } from './page-access/protected-page-write';
import { findReachableRevision, findReachableRevisions } from './page-access/revision-reachability';
import * as revisionStagingModule from './page-access/revision-staging';
import { loadStagedCreationSeed, stageProtectedRevision, sweepStagedRevisions } from './page-access/revision-staging';
import { snapshotOfEvidence } from './page-authorization';
import * as pageAuthorizationEvaluator from './page-authorization-evaluator';
import { loadRawPageVersionEvidence, setRequestAuthorityForTests } from './page-authorization-evaluator';
import * as pageAuthorizationRead from './page-authorization-read';
import { authorizePageRead } from './page-authorization-read';
import {
  authorizeCreateScope,
  authorizePageMutation,
  commitContentPointerWrite,
  isIssuedPageContentWriteContext,
  issueCreationPublicationContentWrite,
  PageWriteIndeterminateError,
  ProtectedPageWriteDeniedError,
  userPageCreation,
  withPageWriteAuthorization,
} from './page-authorization-write';

const pages = () => mongoose.connection.collection('pages');
const revisions = () => mongoose.connection.collection('revisions');
const operations = () => mongoose.connection.collection('authorizationoperations');
const actorStates = () => mongoose.connection.collection('userauthorizationstates');
let n = 0;
const nextPath = (label: string) => {
  n += 1;
  return `/authz-write-${label}-${n}-${new Types.ObjectId().toHexString()}`;
};
const mark = () => ({ operationId: new Types.ObjectId(), kind: 'pointer', fence: 'f'.repeat(64), sourceDigestInputs: {} });
const crash = () => new Error('simulated crash');

type UserRef = { _id: Types.ObjectId };

async function createPage(owner: UserRef, label: string, options: { grant?: number } = {}) {
  const Page = crowi.model('Page');
  return Page.createPage(nextPath(label), `# ${label}`, owner as never, { creation: creationFor(owner), ...options });
}

async function evidenceOf(pageId: Types.ObjectId) {
  const evidence = await loadRawPageVersionEvidence(crowi, pageId);
  if (!evidence) throw new Error('setup: the Page must be readable');
  return evidence;
}

const listedOf = async (pageId: Types.ObjectId) => ((await pages().findOne({ _id: pageId }))?.grantedUsers ?? []).map(String);
const claimsOf = async (userId: Types.ObjectId) => (await readUserAuthorizationState(crowi, userId)).claims.map((claim) => String(claim.pageId));

/** Every write the Page collection receives, with its filter and update. */
function capturePageWrites() {
  const collection = mongoose.model('Page').collection;
  const writes: { method: string; filter: Record<string, unknown>; update: Record<string, Record<string, unknown>> }[] = [];
  for (const method of ['updateOne', 'findOneAndUpdate'] as const) {
    const original = (collection[method] as (...args: unknown[]) => unknown).bind(collection);
    jest.spyOn(collection, method).mockImplementation(((
      filter: Record<string, unknown>,
      update: Record<string, Record<string, unknown>>,
      ...rest: unknown[]
    ) => {
      writes.push({ method, filter, update });
      return original(filter, update, ...rest);
    }) as never);
  }
  return writes;
}

/** Run `before` the first time a Page write `$set`s `field`; `throwAfter` simulates a crash once the write landed. */
function onPageSet(field: string, options: { before?: () => Promise<unknown>; throwBefore?: boolean; throwAfter?: boolean; times?: number }) {
  const collection = mongoose.model('Page').collection;
  const original = (collection.updateOne as (...args: unknown[]) => Promise<unknown>).bind(collection);
  let remaining = options.times ?? 1;
  return jest.spyOn(collection, 'updateOne').mockImplementation((async (
    filter: Record<string, unknown>,
    update: Record<string, Record<string, unknown>>,
    ...rest: unknown[]
  ) => {
    if (remaining > 0 && update?.$set && field in update.$set) {
      remaining -= 1;
      if (options.before) await options.before();
      if (options.throwBefore) throw crash();
      const result = await original(filter, update, ...rest);
      if (options.throwAfter) throw crash();
      return result;
    }
    return original(filter, update, ...rest);
  }) as never);
}

async function latestOperation(kind: 'page-transition' | 'claim-change', actorId: Types.ObjectId, command?: string) {
  return operations().findOne({ kind, actorKey: actorId.toHexString(), ...(command ? { command } : {}) }, { sort: { _id: -1 } });
}

async function sweep(ports = createRecordingPorts().ports) {
  for (const op of await operations().find({ state: 'pending' }).toArray()) await expireLease(operations() as never, op._id as Types.ObjectId);
  return runAdminAuthorizationSweep(crowi, createAdminAuthorizationDispatcher(crowi, ports), { batchSize: 100 });
}

afterEach(async () => {
  jest.restoreAllMocks();
  setRequestAuthorityForTests(crowi, null);
  await resetArmsForTest();
});

describe('arm-on smoke paths', () => {
  it('stages, commits and publishes a body update under revision staging, leaving no orphan stage', async () => {
    const owner = await makeUser(crowi);
    const page = await createPage(owner, 'staging-smoke');
    await enableArmsForTest('revision-staging');

    const updated = await updatePageForTest(page._id, '# staged', owner);
    const row = await revisions().findOne({ _id: (updated.revision as unknown as { _id: Types.ObjectId })._id });
    expect(row?.body).toBe('# staged');
    expect(row && Object.hasOwn(row, 'authorizationStage')).toBe(false);
    expect(await revisions().countDocuments({ page: page._id, authorizationStage: { $exists: true } })).toBe(0);
    const evidence = await evidenceOf(page._id);
    expect(String(evidence.revision)).toBe(String(row?._id));
    expect((await findReachableRevision(crowi, row?._id as Types.ObjectId, evidence))?.body).toBe('# staged');
  });

  it('runs a visibility change end to end as a marked operation', async () => {
    const owner = await makeUser(crowi);
    const page = await createPage(owner, 'visibility-smoke');
    await enableArmsForTest('page-marker-producers');

    const outcome = await runLegacyVisibilityOperation(crowi, { pageId: page._id, actorId: owner._id, toGrant: 4 }, { ports: createRecordingPorts().ports });
    expect(outcome.kind).toBe('applied');
    const row = await pages().findOne({ _id: page._id });
    expect(row).toMatchObject({ grant: 4, accessPolicyTransition: null });
    expect((row?.grantedUsers ?? []).map(String)).toEqual([String(owner._id)]);
    expect((await latestOperation('page-transition', owner._id))?.state).toBe('succeeded');
  });

  it('with the marker arm off, a committed visibility change requests a re-check of the Page, and a refused request leaves the change applied', async () => {
    const owner = await makeUser(crowi);
    const page = await createPage(owner, 'visibility-compat-invalidation', { grant: 2 });
    const recording = createRecordingPorts();

    expect((await runLegacyVisibilityOperation(crowi, { pageId: page._id, actorId: owner._id, toGrant: 4 }, { ports: recording.ports })).kind).toBe('applied');
    await new Promise((resolve) => setImmediate(resolve));
    expect(recording.publications).toEqual([{ kind: 'page', pageId: page._id.toHexString() }]);

    recording.failInvalidations(1);
    expect((await runLegacyVisibilityOperation(crowi, { pageId: page._id, actorId: owner._id, toGrant: 1 }, { ports: recording.ports })).kind).toBe('applied');
    expect((await pages().findOne({ _id: page._id }))?.grant).toBe(1);
  });

  it('with the marker arm off, the collab re-check denies a listed user once the visibility narrows, and keeps the owner', async () => {
    const owner = await makeUser(crowi);
    const guest = await makeUser(crowi);
    const page = await createPage(owner, 'visibility-compat-collab-probe', { grant: 2 });
    expect(await runClaimChangeOperation(crowi, await linkClaim(crowi, page._id, guest._id), { ports: createRecordingPorts().ports })).toMatchObject({
      kind: 'applied',
      granted: true,
    });
    const readOf = async (userId: Types.ObjectId) => {
      const probe = await probeCollabAccess(crowi, page._id.toHexString(), userId.toHexString());
      return probe.kind === 'versioned' ? probe.decisions.read : 'denied';
    };
    expect(await readOf(guest._id)).toBe('allow');

    expect(
      (await runLegacyVisibilityOperation(crowi, { pageId: page._id, actorId: owner._id, toGrant: 4 }, { ports: createRecordingPorts().ports })).kind,
    ).toBe('applied');

    expect(await readOf(guest._id)).not.toBe('allow');
    expect(await readOf(owner._id)).toBe('allow');
  });

  it('runs a link claim end to end as a reservation, a Page write and a promotion', async () => {
    const owner = await makeUser(crowi);
    const claimant = await makeUser(crowi);
    const page = await createPage(owner, 'claim-smoke', { grant: 2 });
    await enableArmsForTest('page-marker-producers');

    const outcome = await runClaimChangeOperation(crowi, await linkClaim(crowi, page._id, claimant._id), { ports: createRecordingPorts().ports });
    expect(outcome).toMatchObject({ kind: 'applied', granted: true });
    expect(await listedOf(page._id)).toEqual([String(owner._id), String(claimant._id)]);
    expect(await claimsOf(claimant._id)).toEqual([String(page._id)]);
    const operation = await latestOperation('claim-change', claimant._id);
    const stored = operation ? await readAuthorizationOperationPrimary(crowi, operation._id as Types.ObjectId) : null;
    expect(stored && readOperationProgress(stored)).toMatchObject({ domainApplied: true, claimActorDone: true });
  });
});

describe('page-authorization-write (test plan)', () => {
  describe('M-1〜M-9 の level 引数、D-1 の readEntry/lifecycle、null scope の legacy/model と context authenticity', () => {
    it('decides each mutation at its own level, normalizes pending to hidden, keeps lifecycle opt-in, refuses a null scope under model authority and every hand-made context', async () => {
      const Page = crowi.model('Page');
      const owner = await makeUser(crowi);
      const stranger = await makeUser(crowi);
      const own = await createPage(owner, 'levels', { grant: 4 });
      const snapshot = snapshotOfEvidence(await evidenceOf(own._id));
      for (const level of ['read', 'comment', 'edit', 'manage'] as const) {
        expect({ level, owner: await authorizePageMutation(crowi, snapshot, owner._id, level) }).toEqual({ level, owner: 'allow' });
        expect({ level, stranger: (await authorizePageMutation(crowi, snapshot, stranger._id, level)) === 'allow' }).toEqual({ level, stranger: false });
      }
      // The level and options pass through as given: the read adapter alone adds the read-entry rules, for `read` only.
      const spy = jest.spyOn(pageAuthorizationRead, 'authorizePageRead');
      await authorizePageMutation(crowi, snapshot, owner._id, 'manage', { lifecycle: 'any' });
      expect(spy.mock.calls[0].slice(2)).toEqual([owner._id, 'manage', { lifecycle: 'any' }]);
      spy.mockRestore();

      // A Page held by a transition is hidden to a mutation, never `pending`.
      await pages().updateOne({ _id: own._id }, { $set: { accessPolicyTransition: mark() } });
      expect(await authorizePageMutation(crowi, snapshotOfEvidence(await evidenceOf(own._id)), owner._id, 'edit')).toBe('deny-hidden');
      await pages().updateOne({ _id: own._id }, { $set: { accessPolicyTransition: null, status: 'deleted' } });
      // A trashed Page is reached only when the entry asks for every lifecycle (a restore).
      const trashed = snapshotOfEvidence(await evidenceOf(own._id));
      expect(await authorizePageMutation(crowi, trashed, owner._id, 'manage')).not.toBe('allow');
      expect(await authorizePageMutation(crowi, trashed, owner._id, 'manage', { lifecycle: 'any' })).toBe('allow');

      // The creation scope: the unresolved root allows any active actor under legacy authority and nothing under model authority.
      expect(await authorizeCreateScope(crowi, '/anything', owner._id)).toBe('allow');
      // Model authority decides the place a Page would join: with no anchor on the path that is the root policy,
      // whose `everyone: manage` gives the actor `edit`.
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      expect(await authorizeCreateScope(crowi, '/anything', owner._id)).toBe('allow');
      setRequestAuthorityForTests(crowi, null);

      // A context is genuine only when this module issued it.
      const forged = { kind: 'user', actorId: owner._id, level: 'edit', page: {}, base: {}, contentType: 'markdown', baseContentType: 'markdown' };
      expect(isIssuedPageContentWriteContext(forged)).toBe(false);
      await expect(Page.updatePage(forged as never, 'x', owner as never)).rejects.toBeInstanceOf(PageWriteBoundaryError);
      await expect(Page.pushRevision(forged as never, {} as never)).rejects.toBeInstanceOf(PageWriteBoundaryError);
      await expect(Page.createPage(nextPath('forged'), 'x', owner as never, { creation: userPageCreation(stranger._id) })).rejects.toBeInstanceOf(
        PageWriteBoundaryError,
      );
      await expect(Page.createPage(nextPath('forged'), 'x', owner as never, {} as never)).rejects.toBeInstanceOf(PageWriteBoundaryError);
    });
  });

  describe('W-2 の4境界で commit前失敗/ack喪失/primary不能、同一ID再試行、両 base pointer の先行publish、accepted supersede の履歴保持', () => {
    it('judges each staging boundary from the primary, retries an insert by its identity, publishes both base pointers first and keeps every superseded canonical Revision', async () => {
      const Revision = crowi.model('Revision');
      const owner = await makeUser(crowi);
      const page = await createPage(owner, 'staging-boundaries');
      await enableArmsForTest('revision-staging');
      const pointerOf = async () => String((await pages().findOne({ _id: page._id }))?.revision);

      // insert-stage fails before commit: nothing was written, so the write is not applied and no candidate exists.
      const before = await pointerOf();
      const countBefore = await revisions().countDocuments({ page: page._id });
      const inserts = failNativeCalls('revisions', 'insertOne');
      await expect(updatePageForTest(page._id, '# never', owner)).rejects.toMatchObject({ kind: 'write-conflict' });
      inserts.restore();
      expect(await pointerOf()).toBe(before);
      expect(await revisions().countDocuments({ page: page._id })).toBe(countBefore);

      // page-cas loses its acknowledgement after it landed: the readback finds the target, and the candidate is published.
      onPageSet('revision', { throwAfter: true });
      const acked = await updatePageForTest(page._id, '# acked', owner);
      jest.restoreAllMocks();
      expect(await pointerOf()).toBe(String((acked.revision as unknown as { _id: Types.ObjectId })._id));
      expect(await revisions().countDocuments({ page: page._id, authorizationStage: { $exists: true } })).toBe(0);

      // page-cas fails and the primary cannot be read back: the outcome is indeterminate, and the staged candidate is kept.
      let attempted = false;
      onPageSet('revision', { throwBefore: true, before: async () => void (attempted = true) });
      const realLoad = pageAuthorizationEvaluator.loadRawPageVersionEvidence;
      jest.spyOn(pageAuthorizationEvaluator, 'loadRawPageVersionEvidence').mockImplementation(async (c, id) => {
        if (attempted) throw newDriverFailure();
        return realLoad(c, id);
      });
      await expect(updatePageForTest(page._id, '# unknown', owner)).rejects.toBeInstanceOf(PageWriteIndeterminateError);
      jest.restoreAllMocks();
      expect(await revisions().countDocuments({ page: page._id, body: '# unknown', authorizationStage: { $exists: true } })).toBe(1);

      // The same identity retried finds its own row and succeeds; another stage under the same id is never taken for it.
      const evidence = await evidenceOf(page._id);
      const candidate = await Revision.prepareRevision(
        { _id: page._id, path: page.path, revision: evidence.revision as Types.ObjectId, contentType: 'markdown' } as never,
        '# retried',
        owner as never,
        {
          contentType: 'markdown',
        },
      );
      const identity = { stageId: new Types.ObjectId(), revisionId: candidate._id };
      expect(await stageProtectedRevision(crowi, { revision: candidate, identity, pageId: page._id, accessVectorDigest: 'd' })).toEqual({ kind: 'accepted' });
      const again = Revision.hydrate(candidate.toObject());
      again.isNew = true;
      expect(await stageProtectedRevision(crowi, { revision: again, identity, pageId: page._id, accessVectorDigest: 'd' })).toEqual({ kind: 'accepted' });
      const other = Revision.hydrate(candidate.toObject());
      other.isNew = true;
      expect(
        (
          await stageProtectedRevision(crowi, {
            revision: other,
            identity: { ...identity, stageId: new Types.ObjectId() },
            pageId: page._id,
            accessVectorDigest: 'd',
          })
        ).kind,
      ).not.toBe('accepted');
      // Once published, a resend of the same stage is an insert that finds a committed row: it never hides it again.
      await revisions().updateOne({ _id: candidate._id }, { $unset: { authorizationStage: '' } });
      const resent = Revision.hydrate(candidate.toObject());
      resent.isNew = true;
      expect((await stageProtectedRevision(crowi, { revision: resent, identity, pageId: page._id, accessVectorDigest: 'd' })).kind).not.toBe('accepted');
      expect(Object.hasOwn((await revisions().findOne({ _id: candidate._id })) ?? {}, 'authorizationStage')).toBe(false);

      // A resend of one attempt reuses its stage identity: the candidate staged by the first send is found by its own
      // id and stage, and the attempt finishes with that one row instead of a second candidate.
      await revisions().updateMany({ page: page._id, authorizationStage: { $exists: true } }, { $unset: { authorizationStage: '' } });
      const resend = await withPageWriteAuthorization(crowi, { pageId: page._id, actorId: owner._id, level: 'edit' }, async (attempt) => {
        const context = attempt.contextFor('markdown');
        const base = getProtectedPageWriteBaseEvidence(context.base);
        const resendCandidate = await Revision.prepareRevision(
          { _id: page._id, path: page.path, revision: base.revision as Types.ObjectId, contentType: 'markdown' } as never,
          '# resend',
          owner as never,
          { contentType: 'markdown' },
        );
        let lost = false;
        const pageModel = mongoose.model('Page');
        const write = async (filter: Record<string, unknown>, update: { $set: Record<string, unknown> }) => {
          if (!lost) {
            lost = true;
            throw crash();
          }
          return pageModel.updateOne(filter, update).exec();
        };
        const realEvidence = pageAuthorizationEvaluator.loadRawPageVersionEvidence;
        const evidenceReads = jest.spyOn(pageAuthorizationEvaluator, 'loadRawPageVersionEvidence').mockImplementation(async (c, id) => {
          if (lost) throw newDriverFailure();
          return realEvidence(c, id);
        });
        await expect(commitContentPointerWrite(crowi, { context, revision: resendCandidate, write })).rejects.toBeInstanceOf(PageWriteIndeterminateError);
        evidenceReads.mockRestore();
        expect(await revisions().countDocuments({ _id: resendCandidate._id, authorizationStage: { $exists: true } })).toBe(1);
        const committed = await commitContentPointerWrite(crowi, { context, revision: resendCandidate, write });
        return String(committed.revision._id);
      });
      expect(resend.kind).toBe('ok');
      expect(await revisions().countDocuments({ page: page._id, body: '# resend' })).toBe(1);
      expect(await revisions().countDocuments({ page: page._id, body: '# resend', authorizationStage: { $exists: true } })).toBe(0);
      expect(await pointerOf()).toBe(resend.kind === 'ok' ? resend.value : null);

      // Both base pointers that are still staged are published before the next candidate can supersede them.
      const current = await pages().findOne({ _id: page._id });
      const older = await revisions().findOne({ page: page._id, _id: { $ne: current?.revision }, authorizationStage: { $exists: false } });
      const stage = (id: Types.ObjectId) => ({ id: new Types.ObjectId(), pageId: page._id, accessVectorDigest: `stage-${id}` });
      await revisions().updateOne({ _id: current?.revision }, { $set: { authorizationStage: stage(current?.revision as Types.ObjectId) } });
      await revisions().updateOne({ _id: older?._id }, { $set: { authorizationStage: stage(older?._id as Types.ObjectId) } });
      await pages().updateOne({ _id: page._id }, { $set: { currentRevision: older?._id } });
      await updatePageForTest(page._id, '# after staged base', owner);
      for (const id of [current?.revision, older?._id]) expect(Object.hasOwn((await revisions().findOne({ _id: id })) ?? {}, 'authorizationStage')).toBe(false);

      // Every Revision that was ever canonical stays readable after it is superseded.
      const finalEvidence = await evidenceOf(page._id);
      const canonical = (
        await revisions()
          .find({ page: page._id, authorizationStage: { $exists: false } })
          .toArray()
      ).map((row) => row._id as Types.ObjectId);
      expect((await findReachableRevisions(crowi, canonical, finalEvidence))?.map((row) => String(row._id)).sort()).toEqual(canonical.map(String).sort());
    });

    it('injects faults into the publish-base and publish-candidate boundaries of a real update: a failure with the primary down stops before any candidate, a lost answer is judged by readback, and a staged canonical or losing candidate is never deleted', async () => {
      const owner = await makeUser(crowi);
      const page = await createPage(owner, 'staging-publish-boundaries');
      await enableArmsForTest('revision-staging');
      const pointerOf = async () => (await pages().findOne({ _id: page._id }))?.revision as Types.ObjectId;
      const stageOf = (id: Types.ObjectId) => ({ id: new Types.ObjectId(), pageId: page._id, accessVectorDigest: `stage-${id}` });
      const stagedRow = async (id: Types.ObjectId) => {
        const row = await revisions().findOne({ _id: id });
        return { exists: row !== null, staged: row !== null && Object.hasOwn(row, 'authorizationStage') };
      };

      /**
       * Fault the publish of one Revision: the `$unset` of its stage throws before or after it lands, and with
       * `readbackDown` every later primary read of the revisions collection fails as well.
       */
      function faultPublish(target: () => Types.ObjectId | null, options: { landed: boolean; readbackDown: boolean }) {
        const proto = mongoose.mongo.Collection.prototype as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
        const originalUpdate = proto.updateOne;
        const originalFind = proto.findOne;
        let faulted = false;
        const updates = jest.spyOn(proto, 'updateOne').mockImplementation(async function (this: { collectionName: string }, ...args: unknown[]) {
          const [filter, update] = args as [Record<string, unknown>, Record<string, unknown>];
          const id = target();
          if (!faulted && this.collectionName === 'revisions' && update?.$unset && id && String(filter._id) === String(id)) {
            faulted = true;
            if (options.landed) await originalUpdate.apply(this, args);
            throw newDriverFailure();
          }
          return originalUpdate.apply(this, args);
        } as never);
        const finds = jest.spyOn(proto, 'findOne').mockImplementation(async function (this: { collectionName: string }, ...args: unknown[]) {
          if (faulted && options.readbackDown && this.collectionName === 'revisions') throw newDriverFailure();
          return originalFind.apply(this, args);
        } as never);
        return {
          get faulted() {
            return faulted;
          },
          restore: () => {
            updates.mockRestore();
            finds.mockRestore();
          },
        };
      }

      // publish-base fails and the primary cannot be read back: the write stops as indeterminate before its candidate
      // exists, the Page keeps its pointer, and the staged base stays (reachable as the canonical row, never deleted).
      const base1 = await pointerOf();
      await revisions().updateOne({ _id: base1 }, { $set: { authorizationStage: stageOf(base1) } });
      const count1 = await revisions().countDocuments({ page: page._id });
      const baseDown = faultPublish(() => base1, { landed: false, readbackDown: true });
      await expect(updatePageForTest(page._id, '# base down', owner)).rejects.toBeInstanceOf(PageWriteIndeterminateError);
      baseDown.restore();
      expect(baseDown.faulted).toBe(true);
      expect(String(await pointerOf())).toBe(String(base1));
      expect(await revisions().countDocuments({ page: page._id })).toBe(count1);
      expect(await revisions().countDocuments({ page: page._id, body: '# base down' })).toBe(0);
      expect(await stagedRow(base1)).toEqual({ exists: true, staged: true });
      expect(String((await findReachableRevision(crowi, base1, await evidenceOf(page._id)))?._id)).toBe(String(base1));

      // publish-base loses its answer after it landed: the readback finds the stage gone, and the write goes on and commits.
      const baseAck = faultPublish(() => base1, { landed: true, readbackDown: false });
      const afterBaseAck = await updatePageForTest(page._id, '# base acked', owner);
      baseAck.restore();
      expect(baseAck.faulted).toBe(true);
      expect(await stagedRow(base1)).toEqual({ exists: true, staged: false });
      const committed1 = (afterBaseAck.revision as unknown as { _id: Types.ObjectId })._id;
      expect(String(await pointerOf())).toBe(String(committed1));
      expect(await stagedRow(committed1)).toEqual({ exists: true, staged: false });

      // publish-candidate fails with the primary down after the Page moved: the write is accepted, the candidate stays
      // staged but canonical — readable through the Page's own evidence, never deleted — and the sweep publishes it.
      let candidateId: Types.ObjectId | null = null;
      /** Remember the id of the next Revision inserted: the candidate whose publish is faulted. */
      const captureCandidate = () => {
        const proto = mongoose.mongo.Collection.prototype as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
        const original = proto.insertOne;
        return jest.spyOn(proto, 'insertOne').mockImplementation(async function (this: { collectionName: string }, ...args: unknown[]) {
          const doc = args[0] as { _id?: Types.ObjectId } | undefined;
          if (this.collectionName === 'revisions' && doc?._id && candidateId === null) candidateId = doc._id;
          return original.apply(this, args);
        } as never);
      };
      const candidateDown = faultPublish(() => candidateId, { landed: false, readbackDown: true });
      const insertSpy = captureCandidate();
      const afterCandidateDown = await updatePageForTest(page._id, '# candidate down', owner);
      candidateDown.restore();
      insertSpy.mockRestore();
      expect(candidateDown.faulted).toBe(true);
      const committed2 = (afterCandidateDown.revision as unknown as { _id: Types.ObjectId })._id;
      expect(String(committed2)).toBe(String(candidateId));
      expect(String(await pointerOf())).toBe(String(committed2));
      expect(await stagedRow(committed2)).toEqual({ exists: true, staged: true });
      expect((await findReachableRevision(crowi, committed2, await evidenceOf(page._id)))?.body).toBe('# candidate down');
      const swept = await sweepStagedRevisions(crowi, { after: null, batchSize: 100 });
      expect(swept.published).toBeGreaterThanOrEqual(1);
      expect(await stagedRow(committed2)).toEqual({ exists: true, staged: false });

      // publish-candidate loses its answer after it landed: the readback finds the row published, and nothing is left staged.
      candidateId = null;
      const candidateAck = faultPublish(() => candidateId, { landed: true, readbackDown: false });
      const insertAck = captureCandidate();
      const afterCandidateAck = await updatePageForTest(page._id, '# candidate acked', owner);
      candidateAck.restore();
      insertAck.mockRestore();
      expect(candidateAck.faulted).toBe(true);
      const committed3 = (afterCandidateAck.revision as unknown as { _id: Types.ObjectId })._id;
      expect(String(await pointerOf())).toBe(String(committed3));
      expect(await stagedRow(committed3)).toEqual({ exists: true, staged: false });

      // A candidate that lost its Page compare-and-set to another writer stays staged: invisible to every reader by the
      // Page's evidence, neither deleted by the write nor published or deleted by the sweep.
      let raced = false;
      onPageSet('revision', {
        before: async () => {
          raced = true;
          await pages().updateOne({ _id: page._id }, { $set: { revision: committed2 } });
        },
      });
      await expect(updatePageForTest(page._id, '# loser', owner)).rejects.toMatchObject({ kind: 'write-conflict' });
      jest.restoreAllMocks();
      expect(raced).toBe(true);
      const loser = await revisions().findOne({ page: page._id, body: '# loser' });
      expect(loser && Object.hasOwn(loser, 'authorizationStage')).toBe(true);
      const after = await evidenceOf(page._id);
      expect(await findReachableRevision(crowi, loser?._id as Types.ObjectId, after)).toBeNull();
      await sweepStagedRevisions(crowi, { after: null, batchSize: 100 });
      expect(await stagedRow(loser?._id as Types.ObjectId)).toEqual({ exists: true, staged: true });
      expect(await findReachableRevision(crowi, loser?._id as Types.ObjectId, await evidenceOf(page._id))).toBeNull();
    });
  });

  describe('W-3b のclaim Page CAS・visibility marker/domain CAS・compatibility event/no-event CASの各filterにseeded句があり、missing/null revisionをzero-matchとしてACLを変えず、seed CASが成功する', () => {
    it('pins the seeded clause in every ACL compare-and-set and never changes an unseeded Page', async () => {
      const owner = await makeUser(crowi);
      const claimant = await makeUser(crowi);
      const seededClause = { revision: { $type: 'objectId' } };
      const grantWrites = (writes: ReturnType<typeof capturePageWrites>) =>
        writes.filter(
          (write) =>
            write.update.$set && ('grant' in write.update.$set || 'grantedUsers' in write.update.$set || 'accessPolicyTransition' in write.update.$set),
        );

      // The seed CAS lands the pointer: a created Page is seeded.
      const tracked = await createPage(owner, 'seeded-event');
      expect((await pages().findOne({ _id: tracked._id }))?.revision).toBeInstanceOf(Types.ObjectId);

      // Compatibility: the event CAS (a history-ready Page) and the no-event CAS (an untracked one).
      const untracked = await insertRawPage({
        status: 'published',
        grant: 1,
        creator: owner._id,
        grantedUsers: [owner._id],
        redirectTo: null,
        revision: new Types.ObjectId(),
      });
      let writes = capturePageWrites();
      expect((await runLegacyVisibilityOperation(crowi, { pageId: tracked._id, actorId: owner._id, toGrant: 4 })).kind).toBe('applied');
      expect((await runLegacyVisibilityOperation(crowi, { pageId: untracked, actorId: owner._id, toGrant: 4 })).kind).toBe('applied');
      const compat = grantWrites(writes);
      expect(compat.length).toBeGreaterThanOrEqual(2);
      for (const write of compat) expect(write.filter).toMatchObject(seededClause);
      jest.restoreAllMocks();

      // Marker mode: the marker CAS and the domain CAS; and the link claim's Page CAS.
      await enableArmsForTest('page-marker-producers');
      const marked = await createPage(owner, 'seeded-marker');
      writes = capturePageWrites();
      expect(
        (await runLegacyVisibilityOperation(crowi, { pageId: marked._id, actorId: owner._id, toGrant: 2 }, { ports: createRecordingPorts().ports })).kind,
      ).toBe('applied');
      expect((await runClaimChangeOperation(crowi, await linkClaim(crowi, marked._id, claimant._id), { ports: createRecordingPorts().ports })).kind).toBe(
        'applied',
      );
      const markerWrites = grantWrites(writes).filter(
        (write) => !('accessPolicyTransition' in write.update.$set && write.update.$set.accessPolicyTransition === null),
      );
      expect(markerWrites.some((write) => 'accessPolicyTransition' in write.update.$set)).toBe(true);
      expect(markerWrites.some((write) => 'grant' in write.update.$set)).toBe(true);
      expect(markerWrites.some((write) => 'grantedUsers' in write.update.$set && !('grant' in write.update.$set))).toBe(true);
      for (const write of markerWrites) expect(write.filter).toMatchObject(seededClause);
      jest.restoreAllMocks();

      // A missing or null pointer matches none of these filters, so neither ACL nor marker can change.
      for (const write of [...compat, ...markerWrites]) {
        const probe = await insertRawPage({ revision: null });
        const withoutPointer = { ...write.filter, _id: probe };
        expect(await pages().countDocuments(withoutPointer)).toBe(0);
      }
      // An unseeded Page is refused at the entry: no operation, no reservation, no ACL change.
      const unseeded = await insertRawPage({ status: 'published', grant: 2, creator: owner._id, grantedUsers: [owner._id], redirectTo: null });
      expect((await runLegacyVisibilityOperation(crowi, { pageId: unseeded, actorId: owner._id, toGrant: 4 })).kind).toBe('retry');
      expect((await runClaimChangeOperation(crowi, await linkClaim(crowi, unseeded, claimant._id))).kind).toBe('not-found');
      expect(await pages().findOne({ _id: unseeded })).toMatchObject({ grant: 2, grantedUsers: [owner._id] });
      expect(await operations().countDocuments({ 'intent.pageId': unseeded.toHexString() })).toBe(0);
      expect((await readPageLinkClaimSlotPrimary(crowi, { userId: claimant._id, pageId: unseeded })).reservation).toBeNull();
    });
  });

  describe('V-1/A-1a のcursor複数batch・ACLとの和集合・claim未追加/actor row未作成でも世代更新・target actorも除去、accepted capability/stale/reconcile、envelope超過はwrite前拒否', () => {
    it('enumerates claimants across cursor batches together with the listed users and moves every one of them through the removal barrier', async () => {
      const owner = await makeUser(crowi);
      const listedOnly = await makeUser(crowi);
      const page = await createPage(owner, 'claimants', { grant: 2 });
      await pages().updateOne({ _id: page._id }, { $set: { grantedUsers: [owner._id, listedOnly._id] } });
      const holders = Array.from({ length: 105 }, () => new Types.ObjectId());
      await actorStates().insertMany(
        holders.map((userId) => ({
          userId,
          generation: 1,
          roleIds: [],
          claims: [{ pageId: page._id }],
          claimReservations: [],
          roleIdsReceipt: null,
          createdAt: new Date(),
        })),
      );
      const first = await findUserIdsWithPageClaimPrimary(crowi, page._id);
      expect(first.items).toHaveLength(100);
      expect(first.nextAfter).not.toBeNull();
      const second = await findUserIdsWithPageClaimPrimary(crowi, page._id, { after: first.nextAfter });
      expect(second.items).toHaveLength(5);
      expect(second.nextAfter).toBeNull();

      await enableArmsForTest('page-marker-producers');
      expect(
        (await runLegacyVisibilityOperation(crowi, { pageId: page._id, actorId: owner._id, toGrant: 4 }, { ports: createRecordingPorts().ports })).kind,
      ).toBe('applied');
      const operation = await latestOperation('page-transition', owner._id);
      const claimantIds = (operation?.intent.claimantIds as Types.ObjectId[]).map(String);
      // The union: every claim holder, the listed user without any actor row, and the acting owner itself.
      expect(claimantIds).toHaveLength(107);
      for (const id of [...holders, listedOnly._id, owner._id]) expect(claimantIds).toContain(String(id));
      for (const id of holders) expect(await readUserAuthorizationState(crowi, id)).toMatchObject({ generation: 2, claims: [] });
      // No claim and no actor row before: the barrier still advanced (created) the row.
      expect(await readUserAuthorizationState(crowi, listedOnly._id)).toMatchObject({ generation: 1, claims: [] });
      const progress = readOperationProgress(operation as never);
      for (const id of holders.slice(0, 3)) expect(progress.claimants?.[id.toHexString()]).toMatchObject({ applied: true, generation: 2 });

      // The barrier CAS: a stale generation is stale; its accepted capability carries the next claims; relations reconcile.
      const target = holders[0];
      expect(await compareAndSetClaims(crowi, { userId: target, expectedGeneration: 1, next: [], removePageId: page._id })).toMatchObject({ kind: 'stale' });
      const accepted = await compareAndSetClaims(crowi, { userId: target, expectedGeneration: 2, next: [], removePageId: page._id });
      expect(accepted).toMatchObject({ kind: 'accepted', accepted: { generation: 3 } });
      expect((await userAuthorizationState.reconcileActorRelations(crowi, target)).generation).toBe(3);

      // An intent larger than the envelope is refused before anything is written.
      const crowded = await createPage(owner, 'crowded', { grant: 2 });
      await actorStates().insertMany(
        Array.from({ length: 4100 }, () => ({
          userId: new Types.ObjectId(),
          generation: 1,
          roleIds: [],
          claims: [{ pageId: crowded._id }],
          claimReservations: [],
          roleIdsReceipt: null,
          createdAt: new Date(),
        })),
      );
      const writes = capturePageWrites();
      expect((await runLegacyVisibilityOperation(crowi, { pageId: crowded._id, actorId: owner._id, toGrant: 4 })).kind).toBe('retry');
      expect(writes).toEqual([]);
      expect(await operations().countDocuments({ 'intent.pageId': crowded._id.toHexString() })).toBe(0);
    });
  });

  describe('D-4a のPage CAS後中断・ack/progress喪失readback・claimActorDone未達sweep、同一actorの異なる2 Pageで両Page CAS成功→一方の昇格stale→世代再読して両ACL/claimへ収束、actor/relation間中断、removeの個別operation', () => {
    it('resumes a claim from its Page readback, finishes an unpromoted claim by sweep, converges two Pages of one actor and removes a claim as its own operation', async () => {
      const owner = await makeUser(crowi);
      const claimant = await makeUser(crowi);
      await enableArmsForTest('page-marker-producers');
      const ports = createRecordingPorts().ports;

      // The Page write lands and its answer is lost: the primary readback confirms it, and the claim completes in the request.
      const acker = await makeUser(crowi);
      const acked = await createPage(owner, 'claim-ack-loss', { grant: 2 });
      onPageSet('grantedUsers', { throwAfter: true });
      expect(await runClaimChangeOperation(crowi, await linkClaim(crowi, acked._id, acker._id), { ports })).toMatchObject({
        kind: 'applied',
        granted: true,
      });
      jest.restoreAllMocks();
      expect(await claimsOf(acker._id)).toEqual([String(acked._id)]);

      // The Page write lands and the process stops before the latch: the sweep reads the Page back and continues.
      const first = await createPage(owner, 'claim-crash-page', { grant: 2 });
      const realAdvance = authorizationOperations.advanceOperationProgress;
      jest.spyOn(authorizationOperations, 'advanceOperationProgress').mockImplementation(async (handle, patch) => {
        if (handle.operation.command === 'link-claim-add' && 'domainApplied' in patch) throw crash();
        return realAdvance(handle, patch);
      });
      await expect(runClaimChangeOperation(crowi, await linkClaim(crowi, first._id, claimant._id), { ports })).rejects.toThrow('simulated crash');
      jest.restoreAllMocks();
      expect(await listedOf(first._id)).toContain(String(claimant._id));
      expect(await claimsOf(claimant._id)).toEqual([]);
      await sweep(ports);
      expect(await claimsOf(claimant._id)).toEqual([String(first._id)]);
      expect((await latestOperation('claim-change', claimant._id))?.state).toBe('succeeded');

      // The promotion is interrupted after the latch: the sweep finishes the actor side without writing the Page again.
      const second = await createPage(owner, 'claim-crash-promote', { grant: 2 });
      jest.spyOn(userAuthorizationState, 'promotePageLinkClaimSlot').mockRejectedValueOnce(crash());
      await expect(runClaimChangeOperation(crowi, await linkClaim(crowi, second._id, claimant._id), { ports })).rejects.toThrow('simulated crash');
      jest.restoreAllMocks();
      const pending = await latestOperation('claim-change', claimant._id);
      expect(readOperationProgress(pending as never)).toMatchObject({ domainApplied: true });
      expect(readOperationProgress(pending as never).claimActorDone).not.toBe(true);
      await sweep(ports);
      expect((await claimsOf(claimant._id)).sort()).toEqual([String(first._id), String(second._id)].sort());

      // The relation write between the actor CAS and the end is interrupted: the relations are reconciled to the actor.
      const third = await createPage(owner, 'claim-relation', { grant: 2 });
      jest.spyOn(pageLinkClaimModule, 'addPageLinkClaim').mockRejectedValueOnce(crash());
      expect((await runClaimChangeOperation(crowi, await linkClaim(crowi, third._id, claimant._id), { ports })).kind).toBe('applied');
      jest.restoreAllMocks();
      const relations = (await pageLinkClaimModule.readPageLinkClaims(crowi, { userId: claimant._id })).map((row) => String(row.pageId));
      expect(relations).toContain(String(third._id));

      // Two Pages at once: both Page writes land, one promotion goes stale on the generation the other advanced, and both converge.
      const other = await makeUser(crowi);
      const [a, b] = [await createPage(owner, 'pair-a', { grant: 2 }), await createPage(owner, 'pair-b', { grant: 2 })];
      const firstInput = await linkClaim(crowi, a._id, other._id);
      const secondInput = await linkClaim(crowi, b._id, other._id);
      const both = await Promise.all([runClaimChangeOperation(crowi, firstInput, { ports }), runClaimChangeOperation(crowi, secondInput, { ports })]);
      expect(both.map((outcome) => outcome.kind)).toEqual(['applied', 'applied']);
      expect((await claimsOf(other._id)).sort()).toEqual([String(a._id), String(b._id)].sort());
      expect(await listedOf(a._id)).toContain(String(other._id));
      expect(await listedOf(b._id)).toContain(String(other._id));

      // A removal is its own operation: the actor CAS drops the claim and advances the generation.
      const generation = (await readUserAuthorizationState(crowi, other._id)).generation;
      expect((await runClaimChangeOperation(crowi, { pageId: a._id, actorId: other._id, action: 'remove' }, { ports })).kind).toBe('applied');
      expect(await claimsOf(other._id)).toEqual([String(b._id)]);
      expect((await readUserAuthorizationState(crowi, other._id)).generation).toBe(generation + 1);
      expect((await latestOperation('claim-change', other._id, 'link-claim-remove'))?.state).toBe('succeeded');
    });
  });

  describe('D-4b: link Page CAS→visibility列挙→link actor CAS→visibility marker/domain CAS、同じ列でactor CASをmarker直後/domain直後/barrier後/marker解放後へ移動し、旧claimでmodel readを許可しない', () => {
    it('never lets a claim whose Page write preceded a visibility change keep access, wherever its actor CAS lands', async () => {
      const owner = await makeUser(crowi);
      await enableArmsForTest('page-marker-producers');
      const ports = createRecordingPorts().ports;

      // The actor CAS runs at different points of the visibility operation; every time the claim ends without access,
      // under legacy authority and under a model policy whose link-claimant binding would grant read to a held claim.
      const points = ['after-marker', 'after-domain', 'after-barrier', 'after-release'] as const;
      for (const [authority, point] of (['legacy', 'model'] as const).flatMap((a) => points.map((p) => [a, p] as const))) {
        const claimant = await makeUser(crowi);
        const page = await createPage(owner, `interleave-${authority}-${point}`, { grant: 2 });
        if (authority === 'model') {
          const head = await publishPolicy(crowi, [binding('linkClaimant', '*', 'read'), binding('user', owner._id, 'manage')], {
            kind: 'page',
            anchorPageId: page._id,
          });
          await pages().updateOne({ _id: page._id }, { $set: { effectiveAccessPolicyId: head._id } });
          setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
        }
        let promotedAttempted = false;
        const runVisibility = () => runLegacyVisibilityOperation(crowi, { pageId: page._id, actorId: owner._id, toGrant: 4 }, { ports });
        const realPromote = userAuthorizationState.promotePageLinkClaimSlot;
        let visibilityDone: Promise<unknown> | null = null;
        jest.spyOn(userAuthorizationState, 'promotePageLinkClaimSlot').mockImplementation(async (c, input) => {
          promotedAttempted = true;
          if (!visibilityDone) {
            if (point === 'after-release') {
              visibilityDone = runVisibility();
              await visibilityDone;
            } else {
              // Run the visibility up to the point, then let the actor CAS go before the rest of it.
              // The progress flag each point follows: the marker, the domain write, and the latch that follows the barrier.
              const step = point === 'after-marker' ? 'applyStarted' : point === 'after-domain' ? 'visibilityWritten' : 'domainApplied';
              const realAdvance = authorizationOperations.advanceOperationProgress;
              let reached!: () => void;
              const gate = new Promise<void>((resolve) => {
                reached = resolve;
              });
              jest.spyOn(authorizationOperations, 'advanceOperationProgress').mockImplementation(async (handle, patch) => {
                const isVisibility = handle.operation.command === 'legacy-visibility';
                if (isVisibility && step in patch) {
                  reached();
                  await new Promise((resolve) => setTimeout(resolve, 0));
                }
                return realAdvance(handle, patch);
              });
              visibilityDone = runVisibility();
              await gate;
            }
          }
          return realPromote(c, input);
        });
        const claim = await runClaimChangeOperation(crowi, await linkClaim(crowi, page._id, claimant._id), { ports });
        await visibilityDone;
        jest.restoreAllMocks();
        await sweep(ports);
        const evidence = await evidenceOf(page._id);
        // The claim reached its promotion: the interleaving ran, rather than the claim being refused up front.
        expect({ authority, point, promotedAttempted }).toEqual({ authority, point, promotedAttempted: true });
        expect({ authority, point, claim: claim.kind, claimed: (await claimsOf(claimant._id)).includes(String(page._id)) }).toEqual({
          authority,
          point,
          claim: 'not-found',
          claimed: false,
        });
        expect({ authority, point, listed: (await listedOf(page._id)).includes(String(claimant._id)) }).toEqual({ authority, point, listed: false });
        expect({ authority, point, read: await authorizePageRead(crowi, snapshotOfEvidence(evidence), claimant._id) }).not.toEqual({
          authority,
          point,
          read: 'allow',
        });
        setRequestAuthorityForTests(crowi, null);
      }
    });
  });

  describe('D-6: latch後のobligation進捗保存失敗・publisher無応答でもvisibility/claim add/claim removeは適用済み応答を返し、operationはpendingのままdispatcher/sweepで完了する', () => {
    const unreleased: (() => void)[] = [];
    // A failed assertion must not leave a hung publisher holding the harness's final drain.
    afterEach(() => {
      for (const release of unreleased.splice(0)) release();
    });
    /** Ports whose invalidation publisher never answers until released; every other port records. */
    const hangingPorts = () => {
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      unreleased.push(release);
      const ports = { ...createRecordingPorts().ports, invalidationPublisher: async () => released };
      return { ports, release };
    };
    /** Make every save of the invalidation progress fail at the driver, whatever the publisher said. */
    const failInvalidationSave = () => {
      const realRecord = authorizationOperationModel.recordProgress;
      jest.spyOn(authorizationOperationModel, 'recordProgress').mockImplementation(async (c, input) => {
        if (typeof input.progress === 'object' && input.progress !== null && 'invalidation' in input.progress) throw newDriverFailure();
        return realRecord(c, input);
      });
    };
    const markerOf = async (pageId: Types.ObjectId) => (await pages().findOne({ _id: pageId }))?.accessPolicyTransition ?? null;

    it('answers a latched visibility change and leaves its obligations to the sweep when the progress save fails or the publisher hangs', async () => {
      const owner = await makeUser(crowi);
      await enableArmsForTest('page-marker-producers');

      // The invalidation progress cannot be saved: the change is answered, the marker still released, completion pending.
      const unsaved = await createPage(owner, 'visibility-unsaved', { grant: 2 });
      failInvalidationSave();
      const answered = await runLegacyVisibilityOperation(
        crowi,
        { pageId: unsaved._id, actorId: owner._id, toGrant: 4 },
        { ports: createRecordingPorts().ports },
      );
      jest.restoreAllMocks();
      expect(answered.kind).toBe('applied');
      expect(answered.kind === 'applied' && answered.page.grant).toBe(4);
      expect(await markerOf(unsaved._id)).toBeNull();
      expect((await latestOperation('page-transition', owner._id))?.state).toBe('pending');
      await sweep();
      expect((await latestOperation('page-transition', owner._id))?.state).toBe('succeeded');

      // The publisher never answers: the request answers within its bound and the sweep finishes the operation.
      const hung = await createPage(owner, 'visibility-hung', { grant: 2 });
      const { ports, release } = hangingPorts();
      const started = Date.now();
      const outcome = await runLegacyVisibilityOperation(crowi, { pageId: hung._id, actorId: owner._id, toGrant: 4 }, { ports, followUpWaitMs: 50 });
      expect(Date.now() - started).toBeLessThan(5000);
      expect(outcome.kind).toBe('applied');
      expect(outcome.kind === 'applied' && outcome.page.grant).toBe(4);
      const operation = await latestOperation('page-transition', owner._id);
      expect(operation?.state).toBe('pending');
      expect(readOperationProgress(operation as never).domainApplied).toBe(true);
      expect(await markerOf(hung._id)).not.toBeNull();
      await sweep();
      expect((await latestOperation('page-transition', owner._id))?.state).toBe('succeeded');
      expect(await markerOf(hung._id)).toBeNull();
      expect((await pages().findOne({ _id: hung._id }))?.grant).toBe(4);
      // The old holder wakes up after the sweep took over: its lease is gone, and it changes nothing.
      const writes = capturePageWrites();
      release();
      await crowi.drainSideEffects();
      expect(writes).toEqual([]);
      expect((await latestOperation('page-transition', owner._id))?.state).toBe('succeeded');
    });

    it('answers a claim add and a claim remove once the actor holds the change, whatever the obligations do', async () => {
      const owner = await makeUser(crowi);
      await enableArmsForTest('page-marker-producers');

      for (const failure of ['unsaved', 'hung'] as const) {
        const claimant = await makeUser(crowi);
        const page = await createPage(owner, `claim-${failure}`, { grant: 2 });
        for (const action of ['add', 'remove'] as const) {
          const command = action === 'add' ? 'link-claim-add' : 'link-claim-remove';
          const hanging = hangingPorts();
          if (failure === 'unsaved') failInvalidationSave();
          const options = failure === 'unsaved' ? { ports: createRecordingPorts().ports } : { ports: hanging.ports, followUpWaitMs: 50 };
          const input = action === 'add' ? await linkClaim(crowi, page._id, claimant._id) : { pageId: page._id, actorId: claimant._id, action };
          const outcome = await runClaimChangeOperation(crowi, input, options);
          jest.restoreAllMocks();
          expect({ failure, action, kind: outcome.kind }).toEqual({ failure, action, kind: 'applied' });
          if (action === 'add') expect(outcome.kind === 'applied' && outcome.granted).toBe(true);
          expect(await claimsOf(claimant._id)).toEqual(action === 'add' ? [String(page._id)] : []);
          const operation = await latestOperation('claim-change', claimant._id, command);
          expect({ failure, action, state: operation?.state }).toEqual({ failure, action, state: 'pending' });
          expect(readOperationProgress(operation as never).claimActorDone).toBe(true);
          await sweep();
          expect({ failure, action, state: (await latestOperation('claim-change', claimant._id, command))?.state }).toEqual({
            failure,
            action,
            state: 'succeeded',
          });
          hanging.release();
          await crowi.drainSideEffects();
          expect((await latestOperation('claim-change', claimant._id, command))?.state).toBe('succeeded');
          expect(await claimsOf(claimant._id)).toEqual(action === 'add' ? [String(page._id)] : []);
        }
      }
    });
  });

  describe('D-4b: source取得/列挙→link Page CASでmarker miss、marker→link Page CAS失敗、actor CAS先行/除去CAS先行、旧Page CASをN+2後に再送、各境界crash/sweep・遅延relationで非復活', () => {
    it('turns a visibility away when a claim wrote the source after it was read, refuses a claim under the marker, and retires a claim whose Page write is resent after the release', async () => {
      const owner = await makeUser(crowi);
      await enableArmsForTest('page-marker-producers');
      const ports = createRecordingPorts().ports;

      // The claim writes the Page after the visibility read its source: the marker misses and a fresh request includes the claimant.
      const early = await makeUser(crowi);
      const page = await createPage(owner, 'source-moved', { grant: 2 });
      const realFind = userAuthorizationState.findUserIdsWithPageClaimPrimary;
      let injected = false;
      jest.spyOn(userAuthorizationState, 'findUserIdsWithPageClaimPrimary').mockImplementation(async (c, pageId, options) => {
        if (!injected) {
          injected = true;
          await runClaimChangeOperation(crowi, await linkClaim(crowi, page._id, early._id), { ports });
        }
        return realFind(c, pageId, options);
      });
      expect((await runLegacyVisibilityOperation(crowi, { pageId: page._id, actorId: owner._id, toGrant: 4 }, { ports })).kind).toBe('retry');
      jest.restoreAllMocks();
      const untouched = await pages().findOne({ _id: page._id });
      expect({ grant: untouched?.grant, marker: untouched?.accessPolicyTransition ?? null }).toEqual({ grant: 2, marker: null });
      expect(await listedOf(page._id)).toContain(String(early._id));
      expect((await runLegacyVisibilityOperation(crowi, { pageId: page._id, actorId: owner._id, toGrant: 4 }, { ports })).kind).toBe('applied');
      expect(await claimsOf(early._id)).toEqual([]);

      // A claim under the marker is refused and writes nothing.
      const late = await makeUser(crowi);
      const held = await createPage(owner, 'under-marker', { grant: 2 });
      const realChange = visibilityCommand.changePageVisibility;
      let claimUnderMarker: Awaited<ReturnType<typeof runClaimChangeOperation>> | null = null;
      jest.spyOn(visibilityCommand, 'changePageVisibility').mockImplementation(async (c, input) => {
        if (input.mode === 'marker' && !claimUnderMarker)
          claimUnderMarker = await runClaimChangeOperation(crowi, await linkClaim(crowi, held._id, late._id), { ports });
        return realChange(c, input);
      });
      expect((await runLegacyVisibilityOperation(crowi, { pageId: held._id, actorId: owner._id, toGrant: 4 }, { ports })).kind).toBe('applied');
      jest.restoreAllMocks();
      // Refused (the legacy decision reports the forbidden read before the marker) and nothing is written.
      expect(['not-found', 'not-granted']).toContain((claimUnderMarker as { kind: string } | null)?.kind);
      expect(await listedOf(held._id)).toEqual([String(owner._id)]);
      expect((await readPageLinkClaimSlotPrimary(crowi, { userId: late._id, pageId: held._id })).reservation).toBeNull();

      // The claim reserved and stopped before its Page write; the visibility then ran to its release (N+2). The resent claim retires.
      const stalled = await makeUser(crowi);
      const resent = await createPage(owner, 'resent', { grant: 2 });
      // Every Page write of the claim's three attempts fails before it lands: the claim stays reserved and unlatched.
      onPageSet('grantedUsers', { throwBefore: true, times: 3 });
      expect((await runClaimChangeOperation(crowi, await linkClaim(crowi, resent._id, stalled._id), { ports })).kind).toBe('not-found');
      jest.restoreAllMocks();
      expect((await readPageLinkClaimSlotPrimary(crowi, { userId: stalled._id, pageId: resent._id })).reservation).not.toBeNull();
      const generationBefore = (await evidenceOf(resent._id)).accessGeneration;
      expect((await runLegacyVisibilityOperation(crowi, { pageId: resent._id, actorId: owner._id, toGrant: 2 }, { ports })).kind).toBe('applied');
      expect((await evidenceOf(resent._id)).accessGeneration).toBe(generationBefore + 2);
      const writes = capturePageWrites();
      await sweep(ports);
      expect(writes.filter((write) => write.update.$set && 'grantedUsers' in write.update.$set && !('grant' in write.update.$set))).toEqual([]);
      jest.restoreAllMocks();
      expect(await listedOf(resent._id)).not.toContain(String(stalled._id));
      expect(await claimsOf(stalled._id)).toEqual([]);
      expect((await readPageLinkClaimSlotPrimary(crowi, { userId: stalled._id, pageId: resent._id })).reservation).toBeNull();
      expect((await pageLinkClaimModule.readPageLinkClaims(crowi, { userId: stalled._id })).map((row) => String(row.pageId))).not.toContain(String(resent._id));
    });
  });

  describe('D-4a/D-4b: actor世代再読の直前/直後にvisibility barrierを置き予約tupleで昇格拒否、旧Page証拠で予約再作成ゼロ、予約だけのcrashをsweep、同epochの配列競合retry、失効後予約cleanup、512拒否で両authorityのPage不変', () => {
    it('binds the promotion to the reservation tuple, sweeps a reservation-only crash, retries a same-epoch array race, retires an expired reservation and refuses the 513th slot without touching the Page', async () => {
      const owner = await makeUser(crowi);
      const ports = createRecordingPorts().ports;

      // The barrier lands before or after the actor generation is re-read: either way the reservation tuple is gone.
      for (const order of ['before-reread', 'after-reread'] as const) {
        const actor = await makeUser(crowi);
        const pageId = new Types.ObjectId();
        const reservation = { userId: actor._id, pageId, reservationId: new Types.ObjectId(), sourceGeneration: 0 };
        expect((await reservePageLinkClaimSlot(crowi, { ...reservation, expectedGeneration: 0 })).kind).toBe('reserved');
        let generation = (await readUserAuthorizationState(crowi, actor._id)).generation;
        const barrier = async () => {
          const state = await readUserAuthorizationState(crowi, actor._id);
          await compareAndSetClaims(crowi, { userId: actor._id, expectedGeneration: state.generation, next: state.claims, removePageId: pageId });
        };
        if (order === 'before-reread') {
          await barrier();
          generation = (await readUserAuthorizationState(crowi, actor._id)).generation;
        } else {
          await barrier();
        }
        const promoted = await promotePageLinkClaimSlot(crowi, { ...reservation, expectedGeneration: order === 'before-reread' ? generation : generation + 1 });
        expect({ order, kind: promoted.kind }).toEqual({ order, kind: 'superseded' });
        // Nothing re-creates the reservation from the old evidence.
        expect((await readPageLinkClaimSlotPrimary(crowi, { userId: actor._id, pageId })).reservation).toBeNull();
      }

      await enableArmsForTest('page-marker-producers');
      // A crash right after the reservation: the sweep continues on the same epoch and completes the claim.
      const resumed = await makeUser(crowi);
      const page = await createPage(owner, 'reservation-crash', { grant: 2 });
      // Every Page write of the claim's three attempts fails before it lands: the claim stays reserved and unlatched.
      onPageSet('grantedUsers', { throwBefore: true, times: 3 });
      expect((await runClaimChangeOperation(crowi, await linkClaim(crowi, page._id, resumed._id), { ports })).kind).toBe('not-found');
      jest.restoreAllMocks();
      await sweep(ports);
      expect(await claimsOf(resumed._id)).toEqual([String(page._id)]);
      expect(await listedOf(page._id)).toContain(String(resumed._id));

      // The listed array changes under the claim on the same epoch: the claim writes again from the fresh array.
      const racer = await makeUser(crowi);
      const bystander = new Types.ObjectId();
      const raced = await createPage(owner, 'array-race', { grant: 2 });
      onPageSet('grantedUsers', { before: () => pages().updateOne({ _id: raced._id }, { $push: { grantedUsers: bystander } } as never) });
      expect((await runClaimChangeOperation(crowi, await linkClaim(crowi, raced._id, racer._id), { ports })).kind).toBe('applied');
      jest.restoreAllMocks();
      expect(await listedOf(raced._id)).toEqual([String(owner._id), String(bystander), String(racer._id)]);

      // The Page moved to another epoch before the claim's Page write: the reservation is retired and the Page is untouched.
      const expired = await makeUser(crowi);
      const moved = await createPage(owner, 'expired', { grant: 2 });
      onPageSet('grantedUsers', { throwBefore: true, times: 3 });
      expect((await runClaimChangeOperation(crowi, await linkClaim(crowi, moved._id, expired._id), { ports })).kind).toBe('not-found');
      jest.restoreAllMocks();
      await pages().updateOne({ _id: moved._id }, { $set: { accessGeneration: 7 } });
      await sweep(ports);
      expect((await readPageLinkClaimSlotPrimary(crowi, { userId: expired._id, pageId: moved._id })).reservation).toBeNull();
      expect(await listedOf(moved._id)).toEqual([String(owner._id)]);

      // 512 claims: the 513th Page is refused before any Page write, under legacy and model authority alike.
      const full = await makeUser(crowi);
      await actorStates().insertOne({
        userId: full._id,
        generation: 1,
        roleIds: [],
        claims: Array.from({ length: 512 }, () => ({ pageId: new Types.ObjectId() })),
        claimReservations: [],
        roleIdsReceipt: null,
        createdAt: new Date(),
      });
      const capped = await createPage(owner, 'capped', { grant: 2 });
      let writes = capturePageWrites();
      expect((await runClaimChangeOperation(crowi, await linkClaim(crowi, capped._id, full._id), { ports })).kind).toBe('not-found');
      expect(writes.filter((write) => write.update.$set && 'grantedUsers' in write.update.$set)).toEqual([]);
      jest.restoreAllMocks();
      expect(await listedOf(capped._id)).toEqual([String(owner._id)]);

      const head = await publishPolicy(crowi, [binding('linkClaimant', '*', 'read'), binding('user', owner._id, 'manage')]);
      const governed = await insertRawPage({
        status: 'published',
        grant: 2,
        creator: owner._id,
        grantedUsers: [owner._id],
        redirectTo: null,
        revision: new Types.ObjectId(),
        effectiveAccessPolicyId: head._id,
        accessGeneration: 1,
      });
      setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
      writes = capturePageWrites();
      expect((await runClaimChangeOperation(crowi, await linkClaim(crowi, governed, full._id), { ports })).kind).toBe('not-found');
      expect(writes.filter((write) => write.update.$set && 'grantedUsers' in write.update.$set)).toEqual([]);
      setRequestAuthorityForTests(crowi, null);
      expect(await listedOf(governed)).toEqual([String(owner._id)]);
    });
  });

  describe('E-1/D-4: Uのclaim opがPage latch後pending→visibility barrierで除去→restrictedへ変更→リンク再openは新key/新予約/Page CASでclaim再取得、旧opのsweepが新claimを消さない。latch前claim異入力404、検索後latch競合・busy/結果不明、Page確認済みprogress未保存を旧要求へ吸収しない、latched旧leaseがbusyでも新要求を開始', () => {
    it('starts a new claim once the earlier one latched, keeps the new claim through the old sweep, and refuses a different input or a busy unlatched attempt', async () => {
      const owner = await makeUser(crowi);
      const user = await makeUser(crowi);
      await enableArmsForTest('page-marker-producers');
      const ports = createRecordingPorts().ports;
      const page = await createPage(owner, 'e1', { grant: 2 });

      // U's claim latches its Page write and stops before the promotion: its lease is still live.
      jest.spyOn(userAuthorizationState, 'promotePageLinkClaimSlot').mockRejectedValueOnce(crash());
      await expect(runClaimChangeOperation(crowi, await linkClaim(crowi, page._id, user._id), { ports })).rejects.toThrow('simulated crash');
      jest.restoreAllMocks();
      const old = await latestOperation('claim-change', user._id);
      expect(readOperationProgress(old as never).domainApplied).toBe(true);

      // The owner restricts the Page to themselves (the barrier removes U), then opens it to restricted again.
      expect((await runLegacyVisibilityOperation(crowi, { pageId: page._id, actorId: owner._id, toGrant: 4 }, { ports })).kind).toBe('applied');
      expect((await runLegacyVisibilityOperation(crowi, { pageId: page._id, actorId: owner._id, toGrant: 2 }, { ports })).kind).toBe('applied');
      expect(await listedOf(page._id)).not.toContain(String(user._id));

      // U opens the link again while the latched old lease is still live: a new operation with a new key claims the Page.
      expect((await runClaimChangeOperation(crowi, await linkClaim(crowi, page._id, user._id), { ports })).kind).toBe('applied');
      const fresh = await latestOperation('claim-change', user._id);
      expect(String(fresh?._id)).not.toBe(String(old?._id));
      expect(fresh?.idempotencyKey).not.toBe(old?.idempotencyKey);
      expect(String((fresh?.intent as { reservationId: Types.ObjectId }).reservationId)).not.toBe(
        String((old?.intent as { reservationId: Types.ObjectId }).reservationId),
      );
      // The old operation's sweep finishes it without taking the new claim away.
      await sweep(ports);
      expect(await claimsOf(user._id)).toEqual([String(page._id)]);
      expect(await listedOf(page._id)).toContain(String(user._id));

      // An unlatched earlier attempt with a different input is refused with the generic not-found, and nothing new starts.
      const other = await makeUser(crowi);
      const second = await createPage(owner, 'e1-mismatch', { grant: 2 });
      // Every Page write of the claim's three attempts fails before it lands: the claim stays reserved and unlatched.
      onPageSet('grantedUsers', { throwBefore: true, times: 3 });
      expect((await runClaimChangeOperation(crowi, await linkClaim(crowi, second._id, other._id), { ports })).kind).toBe('not-found');
      jest.restoreAllMocks();
      const unlatched = await latestOperation('claim-change', other._id);
      expect((await runClaimChangeOperation(crowi, { pageId: second._id, actorId: other._id, action: 'remove' }, { ports })).kind).toBe('not-found');
      expect(await operations().countDocuments({ kind: 'claim-change', actorKey: other._id.toHexString() })).toBe(1);
      // The same input while that attempt's lease is live is busy: pending, never guessed as unapplied.
      expect((await runClaimChangeOperation(crowi, await linkClaim(crowi, second._id, other._id), { ports })).kind).toBe('not-found');
      expect(await operations().countDocuments({ kind: 'claim-change', actorKey: other._id.toHexString() })).toBe(1);
      expect(await listedOf(second._id)).not.toContain(String(other._id));
      // Once the lease lapses, the same input resumes that very operation.
      await expireLease(operations() as never, unlatched?._id as Types.ObjectId);
      expect((await runClaimChangeOperation(crowi, await linkClaim(crowi, second._id, other._id), { ports })).kind).toBe('applied');
      expect(String((await latestOperation('claim-change', other._id))?._id)).toBe(String(unlatched?._id));
    });
  });

  describe('V-1手順5/A-1a のlease再取得・旧保持者再送、fence不変、barrier中断はmarker維持、invalidation後lease lossは次holderがclear、D-6 のlatch前だけHTTP400・latch後は200とoperation pending、raw error秘匿', () => {
    it('resumes a visibility under a new lease with the same fence, keeps the marker through an interrupted barrier, and answers only a latched change as applied', async () => {
      const owner = await makeUser(crowi);
      const claimant = await makeUser(crowi);
      await enableArmsForTest('page-marker-producers');
      const ports = createRecordingPorts().ports;

      // The holder stops after the marker; the next holder resumes with the same fence and finishes.
      const page = await createPage(owner, 'v1-resume', { grant: 2 });
      await ensurePageLinkShare(crowi, { pageId: page._id, actorId: owner._id });
      jest.spyOn(visibilityCommand, 'changePageVisibility').mockRejectedValueOnce(crash());
      await expect(runLegacyVisibilityOperation(crowi, { pageId: page._id, actorId: owner._id, toGrant: 4 }, { ports })).rejects.toThrow('simulated crash');
      jest.restoreAllMocks();
      const markerBefore = (await pages().findOne({ _id: page._id }))?.accessPolicyTransition;
      expect(markerBefore).toMatchObject({ kind: 'visibility' });
      const realChange = visibilityCommand.changePageVisibility;
      let fenceUsed: unknown;
      jest.spyOn(visibilityCommand, 'changePageVisibility').mockImplementation(async (c, input) => {
        if (input.mode === 'marker') fenceUsed = input.marker['accessPolicyTransition.fence'];
        return realChange(c, input);
      });
      await sweep(ports);
      jest.restoreAllMocks();
      expect(fenceUsed).toBe(markerBefore?.fence);
      expect(await pages().findOne({ _id: page._id })).toMatchObject({ grant: 4, accessPolicyTransition: null });
      expect(await readPageLinkShare(crowi, page._id)).toBeNull();

      // The barrier is interrupted: the marker stays, the change is not latched and the answer is the retry (400).
      const barred = await createPage(owner, 'v1-barrier', { grant: 2 });
      await pages().updateOne({ _id: barred._id }, { $set: { grantedUsers: [owner._id, claimant._id] } });
      await ensurePageLinkShare(crowi, { pageId: barred._id, actorId: owner._id });
      jest.spyOn(userAuthorizationState, 'compareAndSetClaims').mockRejectedValueOnce(crash());
      await expect(runLegacyVisibilityOperation(crowi, { pageId: barred._id, actorId: owner._id, toGrant: 4 }, { ports })).rejects.toThrow('simulated crash');
      jest.restoreAllMocks();
      expect((await pages().findOne({ _id: barred._id }))?.accessPolicyTransition).toMatchObject({ kind: 'visibility' });
      const barredOperation = await latestOperation('page-transition', owner._id);
      expect(readOperationProgress(barredOperation as never).domainApplied).not.toBe(true);
      // Nothing the failure said is kept on the operation.
      expect(JSON.stringify(barredOperation)).not.toMatch(/simulated crash/);
      // Before the latch a lost holder answers the retry, never success.
      await operations().updateOne({ _id: barredOperation?._id }, { $set: { 'lease.until': new Date(Date.now() + 60_000) } });
      expect((await runLegacyVisibilityOperation(crowi, { pageId: barred._id, actorId: owner._id, toGrant: 4 }, { ports })).kind).toBe('retry');
      await sweep(ports);
      expect(await pages().findOne({ _id: barred._id })).toMatchObject({ grant: 4, accessPolicyTransition: null });
      expect(await readPageLinkShare(crowi, barred._id)).toBeNull();

      // The lease is lost right after the invalidation: the latched change still answers applied (200), the operation stays
      // pending with the marker standing, and the next holder clears it.
      const lost = await createPage(owner, 'v1-lease-loss', { grant: 2 });
      const realInvalidation = authorizationOperations.runInvalidationObligation;
      jest.spyOn(authorizationOperations, 'runInvalidationObligation').mockImplementationOnce(async (handle, context) => {
        const result = await realInvalidation(handle, context);
        await expireLease(operations() as never, handle.id);
        await operations().updateOne({ _id: handle.id }, { $set: { 'lease.token': 'someone-else' } });
        return result;
      });
      expect((await runLegacyVisibilityOperation(crowi, { pageId: lost._id, actorId: owner._id, toGrant: 4 }, { ports })).kind).toBe('applied');
      jest.restoreAllMocks();
      expect((await pages().findOne({ _id: lost._id }))?.accessPolicyTransition).toMatchObject({ kind: 'visibility' });
      expect((await latestOperation('page-transition', owner._id))?.state).toBe('pending');
      await sweep(ports);
      expect(await pages().findOne({ _id: lost._id })).toMatchObject({ grant: 4, accessPolicyTransition: null });
    });
  });

  describe('E-1/D-4: Uのclaim opがPage latch後pending→visibility barrierで除去→restrictedへ変更→リンク再openは新key/新予約/Page CASでclaim再取得、旧opのsweepが新claimを消さない。latch前claim異入力404、検索後latch競合・busy/結果不明、Page確認済みprogress未保存を旧要求へ吸収しない、latched旧leaseがbusyでも新要求を開始', () => {
    it('does not absorb a request into an attempt whose Page write landed without its latch, and decides every new operation on the Page as it stands', async () => {
      const owner = await makeUser(crowi);
      const user = await makeUser(crowi);
      await enableArmsForTest('page-marker-producers');
      const ports = createRecordingPorts().ports;

      // The claim's Page write lands, and the latch is lost with the process.
      const page = await createPage(owner, 'latch-supplement', { grant: 2 });
      const realAdvance = authorizationOperations.advanceOperationProgress;
      jest.spyOn(authorizationOperations, 'advanceOperationProgress').mockImplementation(async (handle, patch) => {
        if (handle.operation.command === 'link-claim-add' && 'domainApplied' in patch) throw crash();
        return realAdvance(handle, patch);
      });
      await expect(runClaimChangeOperation(crowi, await linkClaim(crowi, page._id, user._id), { ports })).rejects.toThrow('simulated crash');
      jest.restoreAllMocks();
      const old = await latestOperation('claim-change', user._id);
      expect(readOperationProgress(old as never).domainApplied).not.toBe(true);
      expect(await listedOf(page._id)).toContain(String(user._id));
      await expireLease(operations() as never, old?._id as Types.ObjectId);

      // The same request again: the primary shows the change, so the old attempt's latch is supplemented and a new operation answers.
      expect((await runClaimChangeOperation(crowi, await linkClaim(crowi, page._id, user._id), { ports })).kind).toBe('applied');
      const fresh = await latestOperation('claim-change', user._id);
      expect(String(fresh?._id)).not.toBe(String(old?._id));
      expect(readOperationProgress((await readAuthorizationOperationPrimary(crowi, old?._id as Types.ObjectId)) as never).domainApplied).toBe(true);
      await sweep(ports);
      expect(await claimsOf(user._id)).toEqual([String(page._id)]);

      // A different request of the family after an add whose Page write landed without its latch: the add is classified
      // under its lease before the inputs are compared, its latch is supplemented, and the remove starts as a new operation.
      const remover = await makeUser(crowi);
      const landed = await createPage(owner, 'latch-then-remove', { grant: 2 });
      jest.spyOn(authorizationOperations, 'advanceOperationProgress').mockImplementation(async (handle, patch) => {
        if (handle.operation.command === 'link-claim-add' && 'domainApplied' in patch) throw crash();
        return realAdvance(handle, patch);
      });
      await expect(runClaimChangeOperation(crowi, await linkClaim(crowi, landed._id, remover._id), { ports })).rejects.toThrow('simulated crash');
      jest.restoreAllMocks();
      const landedAdd = await latestOperation('claim-change', remover._id, 'link-claim-add');
      expect(readOperationProgress(landedAdd as never).domainApplied).not.toBe(true);
      await expireLease(operations() as never, landedAdd?._id as Types.ObjectId);
      expect((await runClaimChangeOperation(crowi, { pageId: landed._id, actorId: remover._id, action: 'remove' }, { ports })).kind).toBe('applied');
      expect(readOperationProgress((await readAuthorizationOperationPrimary(crowi, landedAdd?._id as Types.ObjectId)) as never).domainApplied).toBe(true);
      const removal = await latestOperation('claim-change', remover._id, 'link-claim-remove');
      expect(removal).not.toBeNull();
      expect(readOperationProgress(removal as never).claimActorDone).toBe(true);
      expect(await operations().countDocuments({ kind: 'claim-change', actorKey: remover._id.toHexString() })).toBe(2);

      // The same order with an add that never landed and whose lease lapsed: the add is still its own unapplied attempt
      // once classified, so the different request is refused with the generic not-found and nothing new starts.
      const refused = await makeUser(crowi);
      const unlanded = await createPage(owner, 'unlatched-then-remove', { grant: 2 });
      onPageSet('grantedUsers', { throwBefore: true, times: 3 });
      expect((await runClaimChangeOperation(crowi, await linkClaim(crowi, unlanded._id, refused._id), { ports })).kind).toBe('not-found');
      jest.restoreAllMocks();
      const unlandedAdd = await latestOperation('claim-change', refused._id);
      await expireLease(operations() as never, unlandedAdd?._id as Types.ObjectId);
      expect((await runClaimChangeOperation(crowi, { pageId: unlanded._id, actorId: refused._id, action: 'remove' }, { ports })).kind).toBe('not-found');
      expect(await operations().countDocuments({ kind: 'claim-change', actorKey: refused._id.toHexString() })).toBe(1);
      expect(readOperationProgress((await readAuthorizationOperationPrimary(crowi, unlandedAdd?._id as Types.ObjectId)) as never).domainApplied).not.toBe(true);
      expect(await listedOf(unlanded._id)).not.toContain(String(refused._id));

      // A visibility attempt that was found unlatched but latched before it was acquired: the new operation is decided at
      // `manage` on the Page as it stands, where the actor is no longer listed — refused, and nothing changes.
      const manager = await makeUser(crowi);
      const governed = await createPage(owner, 'reauthorize', { grant: 2 });
      await pages().updateOne({ _id: governed._id }, { $set: { grantedUsers: [owner._id, manager._id] } });
      jest.spyOn(userAuthorizationState, 'compareAndSetClaims').mockRejectedValueOnce(crash());
      await expect(runLegacyVisibilityOperation(crowi, { pageId: governed._id, actorId: manager._id, toGrant: 1 }, { ports })).rejects.toThrow(
        'simulated crash',
      );
      jest.restoreAllMocks();
      const unlatched = await latestOperation('page-transition', manager._id);
      expect(readOperationProgress(unlatched as never).domainApplied).not.toBe(true);
      // Meanwhile the attempt finished elsewhere and the owner restricted the Page to themselves.
      await pages().updateOne(
        { _id: governed._id },
        { $set: { grant: 4, grantedUsers: [owner._id], accessPolicyTransition: null }, $inc: { accessGeneration: 1 } },
      );
      await expireLease(operations() as never, unlatched?._id as Types.ObjectId);
      const realBegin = authorizationOperations.beginAuthorizationOperation;
      jest.spyOn(authorizationOperations, 'beginAuthorizationOperation').mockImplementationOnce(async (c, input) => {
        const begun = await realBegin(c, input);
        if (begun.kind === 'resume') {
          await operations().updateOne({ _id: begun.operation._id }, { $set: { 'progress.domainApplied': true } });
          begun.operation.progress = { ...readOperationProgress(begun.operation), domainApplied: true };
        }
        return begun;
      });
      expect((await runLegacyVisibilityOperation(crowi, { pageId: governed._id, actorId: manager._id, toGrant: 1 }, { ports })).kind).toBe('not-found');
      jest.restoreAllMocks();
      expect(await pages().findOne({ _id: governed._id })).toMatchObject({ grant: 4, grantedUsers: [owner._id] });
      expect(await operations().countDocuments({ kind: 'page-transition', actorKey: manager._id.toHexString() })).toBe(1);
    });
  });

  describe('D-4a のPage CAS後中断・ack/progress喪失readback・claimActorDone未達sweep、同一actorの異なる2 Pageで両Page CAS成功→一方の昇格stale→世代再読して両ACL/claimへ収束、actor/relation間中断、removeの個別operation', () => {
    it('answers a claim with the Page its write was confirmed on, never with a body or ACL another request wrote afterwards', async () => {
      const owner = await makeUser(crowi);
      for (const arm of ['off', 'page-marker-producers'] as const) {
        if (arm !== 'off') await enableArmsForTest(arm);
        const claimant = await makeUser(crowi);
        const page = await createPage(owner, `confirmed-${arm}`, { grant: 2 });
        const collection = mongoose.model('Page').collection;
        const original = (collection.updateOne as (...args: unknown[]) => Promise<unknown>).bind(collection);
        let fired = false;
        jest.spyOn(collection, 'updateOne').mockImplementation((async (filter: unknown, update: { $set?: Record<string, unknown> }, ...rest: unknown[]) => {
          const result = await original(filter, update, ...rest);
          if (!fired && update?.$set && 'grantedUsers' in update.$set && !('grant' in update.$set)) {
            fired = true;
            await updatePageForTest(page._id, '# later', owner);
          }
          return result;
        }) as never);
        const outcome = await runClaimChangeOperation(crowi, await linkClaim(crowi, page._id, claimant._id), { ports: createRecordingPorts().ports });
        jest.restoreAllMocks();
        expect(fired).toBe(true);
        expect(outcome.kind).toBe('applied');
        if (outcome.kind !== 'applied') continue;
        expect({ arm, body: (outcome.page.revision as unknown as { body: string }).body }).toEqual({ arm, body: `# confirmed-${arm}` });
        expect(outcome.page.grantedUsers.map(String)).toContain(String(claimant._id));
      }
    });
  });

  describe('W-5 の同じsnapshotでwriter/reader/sweep on/off、未ロード例外、API/CLI双方、G-1/G-2を2 entryへ接続', () => {
    it('reads one boot snapshot for writers, readers and the sweep, refuses to run without it, and wires G-1 and G-2 to the two closure entries', async () => {
      const owner = await makeUser(crowi);
      const page = await createPage(owner, 'w5');

      // Off: a stage-less candidate and no revision sweep stage.
      expect(getActivationSnapshot(crowi).arms['revision-staging']).toBe(false);
      const writes = capturePageWrites();
      await updatePageForTest(page._id, '# off', owner);
      jest.restoreAllMocks();
      expect(writes.length).toBeGreaterThan(0);
      expect(await revisions().countDocuments({ page: page._id, authorizationStage: { $exists: true } })).toBe(0);
      const offSweep = await sweepAuthorizationOperations(crowi, createAdminAuthorizationDispatcher(crowi, createRecordingPorts().ports), { batchSize: 10 });
      expect(offSweep.counts.publishedRevisions).toBe(0);
      expect(offSweep.nextCursor).toBeNull();

      // On: the same writer stages and publishes, and the sweep publishes a canonical stage whose own publish was lost.
      await enableArmsForTest('revision-staging');
      const updated = await updatePageForTest(page._id, '# on', owner);
      const revisionId = (updated.revision as unknown as { _id: Types.ObjectId })._id;
      await revisions().updateOne(
        { _id: revisionId },
        { $set: { authorizationStage: { id: new Types.ObjectId(), pageId: page._id, accessVectorDigest: 'lost-publish' } } },
      );
      expect((await findReachableRevision(crowi, revisionId, await evidenceOf(page._id)))?._id).toEqual(revisionId);
      const swept = await sweepStagedRevisions(crowi, { after: null, batchSize: 10 });
      expect(swept.published).toBeGreaterThanOrEqual(1);
      expect(Object.hasOwn((await revisions().findOne({ _id: revisionId })) ?? {}, 'authorizationStage')).toBe(false);

      // A process whose snapshot was never loaded refuses to write or sweep: it never reads "disabled".
      const unloaded = Object.create(crowi);
      expect(() => getActivationSnapshot(unloaded)).toThrow(/not loaded/);
      const outcome = await withPageWriteAuthorization(crowi, { pageId: page._id, actorId: owner._id, level: 'edit' }, async (attempt) => {
        const Revision = crowi.model('Revision');
        const evidence = getProtectedPageWriteBaseEvidence(attempt.contextFor('markdown').base);
        const candidate = await Revision.prepareRevision(
          { _id: page._id, path: page.path, revision: evidence.revision as Types.ObjectId, contentType: 'markdown' } as never,
          '# unloaded',
          owner as never,
          {
            contentType: 'markdown',
          },
        );
        await expect(
          commitContentPointerWrite(unloaded, { context: attempt.contextFor('markdown'), revision: candidate, write: async () => ({ matchedCount: 1 }) }),
        ).rejects.toThrow(/not loaded/);
        expect(await revisions().countDocuments({ _id: candidate._id })).toBe(0);
        return true;
      });
      expect(outcome).toEqual({ kind: 'ok', value: true });
      await expect(sweepAuthorizationOperations(unloaded, createAdminAuthorizationDispatcher(crowi), { batchSize: 10 })).rejects.toThrow(/not loaded/);
      // Readers and creators refuse at their entry, before their first query or insert.
      const revisionReads = jest.spyOn(crowi.model('Revision').collection, 'find');
      await expect(findReachableRevision(unloaded, revisionId, await evidenceOf(page._id))).rejects.toThrow(/not loaded/);
      await expect(findReachableRevisions(unloaded, [revisionId], await evidenceOf(page._id))).rejects.toThrow(/not loaded/);
      expect(revisionReads).not.toHaveBeenCalled();
      revisionReads.mockRestore();
      const Page = crowi.model('Page');
      const refusedPath = nextPath('unloaded-create');
      jest.spyOn(activationSnapshot, 'getActivationSnapshot').mockImplementation(() => {
        throw new Error('authorization activation snapshot is not loaded: the activationState boot step has not run');
      });
      await expect(Page.createPage(refusedPath, '# never', owner as never, { creation: creationFor(owner) })).rejects.toThrow(/not loaded/);
      await expect(Page.createDraftPage(nextPath('unloaded-draft'), '# never', owner as never)).rejects.toThrow(/not loaded/);
      jest.restoreAllMocks();
      expect(await pages().countDocuments({ path: refusedPath })).toBe(0);

      // G-1 and G-2 are the two closure entries, evaluated in-process by the same gate the API boot and the CLI migration use.
      expect(await ACTIVATION_CLOSURE_CHECKS['page-write-source-gate'](crowi)).toBe(await isMutationWriteClosureReady());
      expect(await ACTIVATION_CLOSURE_CHECKS['user-pinned-writers-interlocked'](crowi)).toBe(await areUserPinnedWritersInterlocked());
      // Every content-pointer writer, the collab pointer included, carries its whole arm, and every user-reachable
      // pinned writer is interlocked.
      expect(await isMutationWriteClosureReady()).toBe(true);
      expect(await areUserPinnedWritersInterlocked()).toBe(true);
      expect(activationReadinessGate.assertActivationReady).toBe(assertActivationReady);
      expect((await assertActivationReady(crowi, 'page-marker-producers')).ok).toBe(false);
    });
  });
});

describe('creation publication pointer write (RFC-0026 C-2(e), AC-24)', () => {
  const pages = () => crowi.model('Page').collection;
  let actor: Awaited<ReturnType<typeof makeUser>>;

  beforeEach(async () => {
    actor = await makeUser(crowi);
    await enableArmsForTest('page-marker-producers');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await resetArmsForTest();
    await pages().deleteMany({ $or: [{ path: { $regex: '^/ac24w/' } }, { 'creationReceipt.requestedPath': { $regex: '^/ac24w/' } }] });
  });

  const user = async () => crowi.model('User').findById(actor._id);
  const create = async (path: string) => crowi.model('Page').createPage(path, 'body', await user(), { creation: creationFor(actor as never) });

  async function pending(path: string): Promise<Types.ObjectId> {
    try {
      await withPointerGateHeld(crowi, () => create(path));
    } catch (err) {
      if (err instanceof CreationNotPublishedError) return err.pageId;
      throw err;
    }
    throw new Error('expected a pending creation');
  }

  async function publishWith(path: string, updatedAt: Date | undefined) {
    const pageId = await pending(path);
    // An old date on the pending row, so a current `updatedAt` afterwards can only come from the publication.
    await pages().updateOne({ _id: pageId }, { $set: { updatedAt: new Date('2000-01-01T00:00:00.000Z') } });
    const receipt = (await pages().findOne({ _id: pageId }))?.creationReceipt;
    const begun = await beginCreationPublicationWrite(crowi, pageId);
    if (begun.kind !== 'ok') throw new Error(begun.kind);
    const seed = await loadStagedCreationSeed(crowi, { revisionId: receipt.seedRevisionId, pageId, stageId: receipt.seedStageId });
    if (seed.kind !== 'ok') throw new Error(seed.kind);
    await commitContentPointerWrite(crowi, {
      context: issueCreationPublicationContentWrite({
        actorId: actor._id,
        base: begun.base,
        contentType: receipt.contentType,
        pointer: { effectiveAccessPolicyId: null, authorizationPath: path },
        reauthorize: async () => true,
        updatedAt,
      }),
      revision: seed.revision,
      write: (filter, update) => pages().updateOne(filter, update),
    });
    return pages().findOne({ _id: pageId });
  }

  it('publishes with the updatedAt the context names, and with the time of the write when it names none', async () => {
    const named = new Date('2019-04-05T06:07:08.000Z');
    expect((await publishWith('/ac24w/updated-at', named))?.updatedAt).toEqual(named);

    const before = Date.now();
    const row = await publishWith('/ac24w/updated-now', undefined);
    expect(row?.updatedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(row?.lastUpdateUser).toEqual(actor._id);
  });

  it('reuses the fixed stage of a prepared creation on resend: no second seed is staged', async () => {
    const pageId = await pending('/ac24w/reuse');
    const before = await pages().findOne({ _id: pageId });
    const again = await pending('/ac24w/reuse');
    expect(again.equals(pageId)).toBe(true);
    const after = await pages().findOne({ _id: pageId });
    expect(String(after?.creationReceipt?.seedStageId)).toBe(String(before?.creationReceipt?.seedStageId));
    expect(await crowi.model('Revision').countDocuments({ page: pageId })).toBe(1);
  });

  it('a creation whose own staged seed is gone does not publish', async () => {
    const pageId = await pending('/ac24w/no-seed');
    await crowi.model('Revision').collection.deleteMany({ page: pageId });
    expect(await finishHierarchyCreation(crowi, { pageId, requester: { kind: 'internal' } })).toEqual({ kind: 'pending', pageId, code: 'seed-missing' });
    expect((await pages().findOne({ _id: pageId }))?.creationReceipt?.state).toBe('prepared');
  });

  it('a lost reply to the publication is decided by reading the receipt back', async () => {
    const pageId = await pending('/ac24w/lost-reply');
    const actual = protectedPageWrite.commitCreationPublication;
    jest.spyOn(protectedPageWrite, 'commitCreationPublication').mockImplementationOnce(async (c, input) => {
      await actual(c, input);
      throw new AuthorizationModelOperationalError('protected-page-write');
    });
    const finished = await finishHierarchyCreation(crowi, { pageId, requester: { kind: 'internal' } });
    expect(finished.kind).toBe('created');
    expect((await pages().findOne({ _id: pageId }))?.creationReceipt?.state).toBe('published');
  });

  it('with the marker arm off, and for a redirect stub, the ordinary seed runs and no receipt is written', async () => {
    const stub = await crowi
      .model('Page')
      .createPage('/ac24w/stub', 'redirect /ac24w/elsewhere', await user(), { creation: creationFor(actor as never), redirectTo: '/ac24w/elsewhere' });
    expect((await pages().findOne({ _id: stub._id }))?.creationReceipt ?? null).toBeNull();
    await resetArmsForTest();
    const plain = await create('/ac24w/arm-off');
    const row = await pages().findOne({ _id: plain._id });
    expect({ path: row?.path, receipt: row?.creationReceipt ?? null, marker: row?.accessPolicyTransition ?? null }).toEqual({
      path: '/ac24w/arm-off',
      receipt: null,
      marker: null,
    });
  });
});

describe('runLegacyVisibilityOperation/runClaimChangeOperation/createPage/prepareHierarchyCreationに対するFのtoken/plugin/background・新規/replayのfreeze、frozen新規create拒否、model非PUBLIC初期ACLはportal正規化/seed前409、public/省略は親継承、token/plugin/background/system共通', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const cutover = require('src/test/cutover-fixtures') as typeof import('src/test/cutover-fixtures');
  const fixtures = require('src/test/authorization-fixtures') as typeof import('src/test/authorization-fixtures');
  const hierarchy = require('src/test/hierarchy-fixtures') as typeof import('src/test/hierarchy-fixtures');
  const policies = require('src/models/page-access-policy') as typeof import('src/models/page-access-policy');
  const writeService = require('./page-authorization-write') as typeof import('./page-authorization-write');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const pages = () => fixtures.collectionOf('pages');
  const PREFIX = '/ac13-write-freeze';
  let owner: { _id: Types.ObjectId };
  let claimant: { _id: Types.ObjectId };

  beforeEach(async () => {
    owner = await makeUser(crowi);
    claimant = await makeUser(crowi);
  });

  afterEach(async () => {
    setRequestAuthorityForTests(crowi, null);
    await cutover.resetCutover(crowi);
    await resetArmsForTest();
    await crowi.drainSideEffects();
    await pages().deleteMany({ $or: [{ path: { $regex: `^${PREFIX}` } }, { 'creationReceipt.requestedPath': { $regex: `^${PREFIX}` } }] });
  });

  const counts = async () => ({
    operations: await fixtures.collectionOf('authorizationoperations').countDocuments({}),
    states: await fixtures.collectionOf('userauthorizationstates').countDocuments({ userId: claimant._id }),
  });

  it.each([
    ['the marker arm off', false],
    ['the marker arm on', true],
  ])('refuses a new and a resent visibility change and a new claim while frozen, with %s, before any operation or reservation', async (_label, armed) => {
    const page = await hierarchy.readyPage(`${PREFIX}/v-${hierarchy.randomTag()}`, owner, { grant: 2, grantedUsers: [owner._id] });
    if (armed) await enableArmsForTest('page-marker-producers');
    const before = await counts();
    const row = await pages().findOne({ _id: page._id });
    await cutover.withCutoverSnapshot(crowi, { mode: 'frozen' }, async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(runLegacyVisibilityOperation(crowi, { pageId: page._id, actorId: owner._id, toGrant: 4 })).rejects.toMatchObject({
          code: 'authorization-frozen',
        });
      }
      await expect(runClaimChangeOperation(crowi, await linkClaim(crowi, page._id, claimant._id))).rejects.toMatchObject({
        code: 'authorization-frozen',
      });
      // The owner's own read through the claim path needs no write and is answered.
      expect((await runClaimChangeOperation(crowi, await linkClaim(crowi, page._id, owner._id))).kind).toBe('applied');
    });
    expect(await counts()).toEqual(before);
    expect(await pages().findOne({ _id: page._id })).toEqual(row);
  });

  it('refuses every new Page while frozen for a user, a plugin or background job, and a system creation alike', async () => {
    const user = await crowi.model('User').findById(owner._id);
    await enableArmsForTest('page-marker-producers');
    await cutover.withCutoverSnapshot(crowi, { mode: 'frozen' }, async () => {
      for (const creation of [writeService.userPageCreation(owner._id), writeService.systemPageCreation('registration')]) {
        await expect(crowi.model('Page').createPage(`${PREFIX}/frozen-${creation.kind}`, 'x', user as never, { creation })).rejects.toMatchObject({
          code: 'authorization-frozen',
        });
      }
      await expect(crowi.model('Page').createDraftPage(`${PREFIX}/frozen-draft`, 'x', user as never)).rejects.toMatchObject({ code: 'authorization-frozen' });
    });
    expect(await pages().countDocuments({ $or: [{ path: { $regex: `^${PREFIX}` } }, { 'creationReceipt.requestedPath': { $regex: `^${PREFIX}` } }] })).toBe(0);
  });

  it('under the model authority refuses a private initial ACL before the portal rewrite and the seed, for every entry, and inherits for a default one', async () => {
    const user = await crowi.model('User').findById(owner._id);
    await enableArmsForTest('page-marker-producers');
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    const root = await policies.readPolicyByScope(crowi, { kind: 'root' });
    await cutover.withCutoverSnapshot(crowi, { mode: 'model' }, async () => {
      const staged = jest.spyOn(revisionStagingModule, 'stageProtectedRevision');
      for (const [path, grant] of [
        [`${PREFIX}/owner`, 4],
        [`${PREFIX}/specified`, 3],
        [`${PREFIX}/portal/`, 4],
      ] as const) {
        for (const creation of [writeService.userPageCreation(owner._id), writeService.systemPageCreation('registration')]) {
          await expect(crowi.model('Page').createPage(path, 'x', user as never, { creation, grant })).rejects.toMatchObject({ code: 'authorization-frozen' });
        }
      }
      // An initial ACL naming anyone but the creator is the same private intent, whatever the grant says.
      expect(() =>
        writeService.assertLegacyAuthorizationWritable(crowi, {
          kind: 'initial-acl',
          grant: 1,
          grantedUsers: [String(owner._id), String(claimant._id)],
          creatorId: String(owner._id),
        }),
      ).toThrow(expect.objectContaining({ code: 'authorization-frozen' }));
      expect(staged).not.toHaveBeenCalled();
      expect(await pages().countDocuments({ 'creationReceipt.requestedPath': { $regex: `^${PREFIX}` } })).toBe(0);

      for (const [path, grant] of [
        [`${PREFIX}/public`, 1],
        [`${PREFIX}/omitted`, undefined],
      ] as const) {
        const created = await crowi.model('Page').createPage(path, 'x', user as never, { creation: writeService.userPageCreation(owner._id), grant });
        expect(String((await pages().findOne({ _id: created._id }))?.effectiveAccessPolicyId)).toBe(String(root?._id));
      }
    });
  });
});

describe('refusal explanation through the write wrapper', () => {
  afterEach(() => {
    setRequestAuthorityForTests(crowi, null);
    jest.restoreAllMocks();
  });

  const readOnlyPage = async () => {
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    const actor = await makeUser(crowi);
    const head = await publishPolicy(crowi, [binding('user', actor._id, 'read')]);
    const id = await pageUnder(head, { creator: new Types.ObjectId() });
    return { actor, id };
  };

  it('hands the begin refusal to the caller without running the callback or evaluating a second read', async () => {
    const { actor, id } = await readOnlyPage();
    const fn = jest.fn();
    const outcome = await withPageWriteAuthorization(crowi, { pageId: id, actorId: actor._id, level: 'edit' }, fn);
    expect(outcome).toEqual({ kind: 'denied', decision: 'deny-forbidden', refusal: { requiredLevel: 'edit' } });
    expect(fn).not.toHaveBeenCalled();
  });

  it('carries the final refusal of a typed denial, and treats a one-argument or message-only denial as unexplained', async () => {
    const { actor, id } = await readOnlyPage();
    const refusal = { requiredLevel: 'edit' } as const;
    const typed = await withPageWriteAuthorization(crowi, { pageId: id, actorId: actor._id, level: 'read' }, async () => {
      throw new ProtectedPageWriteDeniedError('deny-forbidden', refusal);
    });
    expect(typed).toEqual({ kind: 'denied', decision: 'deny-forbidden', refusal });
    const plain = await withPageWriteAuthorization(crowi, { pageId: id, actorId: actor._id, level: 'read' }, async () => {
      throw new ProtectedPageWriteDeniedError('deny-hidden');
    });
    expect(plain).toEqual({ kind: 'denied', decision: 'deny-hidden' });
    await expect(
      withPageWriteAuthorization(crowi, { pageId: id, actorId: actor._id, level: 'read' }, async () => {
        throw new Error('page write denied');
      }),
    ).rejects.toThrow('page write denied');
  });

  it('makes no diagnosis-only read for a successful write', async () => {
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    const actor = await makeUser(crowi);
    const head = await publishPolicy(crowi, [binding('user', actor._id, 'edit')]);
    const id = await pageUnder(head, { creator: new Types.ObjectId() });
    const spy = jest.spyOn(getPageAuthorizationService(crowi), 'decideRevisionPage');
    const fn = jest.fn(async () => 'ok');
    const outcome = await withPageWriteAuthorization(crowi, { pageId: id, actorId: actor._id, level: 'edit' }, fn);
    expect(outcome).toMatchObject({ kind: 'ok' });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('keeps the diagnoses of two concurrent refused requests separate', async () => {
    const { actor, id } = await readOnlyPage();
    const other = await makeUser(crowi);
    const hidden = await pageUnder(await publishPolicy(crowi, [binding('user', other._id, 'edit')]), { creator: new Types.ObjectId() });
    const [readable, unreadable] = await Promise.all([
      withPageWriteAuthorization(crowi, { pageId: id, actorId: actor._id, level: 'edit' }, jest.fn()),
      withPageWriteAuthorization(crowi, { pageId: hidden, actorId: actor._id, level: 'edit' }, jest.fn()),
    ]);
    expect(readable).toEqual({ kind: 'denied', decision: 'deny-forbidden', refusal: { requiredLevel: 'edit' } });
    expect(unreadable.kind).toBe('denied');
    expect(unreadable).not.toHaveProperty('refusal');
  });
});
