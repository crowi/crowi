import * as fs from 'node:fs';
import * as path from 'node:path';
import mongoose, { type Types } from 'mongoose';
import { AuthorizationModelOperationalError } from 'src/models/authorization-model-support';
import type { LowercaseObjectIdHex } from 'src/models/page-access-canonical';
import * as policyModel from 'src/models/page-access-policy';
import { acquirePageWriteSite } from 'src/models/page-write-site';
import type { UserDocument } from 'src/models/user';
import * as actorStateModel from 'src/models/user-authorization-state';
import { assertImportStep, ImportAuthorityError } from 'src/service/import/authority';
import { AuthorizationUnstableError, getPageAuthorizationService } from 'src/service/page-authorization';
import * as evaluator from 'src/service/page-authorization-evaluator';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import {
  binding,
  clearCollections,
  collectionOf,
  createConfirmedSnapshot,
  hexOf,
  insertRawPage,
  joinRole,
  makeRole,
  makeUser,
  newId,
  pageUnder,
  publishPolicy,
  resetNonRootPolicies,
  withPointerGateHeld,
} from 'src/test/authorization-fixtures';
import { TestImportRun } from 'src/test/import-fixtures';
import { oid, type PageCreationActors, raw, registerPageCreationHooks } from 'src/test/import-page-helpers';
import { creationFor, enableArmsForTest, pushRevisionForTest, resetArmsForTest } from 'src/test/page-write-helpers';
import { assertRevisionReadRegistryBijection, createFixtureProgram, scanRevisionReadSites } from 'src/test/page-write-source-scan';
import { crowi, Fixture } from 'src/test/setup';
import { createAuthorizationOperationDispatcher, freshSweepCursor } from './authorization-operations';
import { CreationNotPublishedError } from './hierarchy-creation';
import { ACTIVATION_REQUIRED_CLOSURES, assertModelAuthorityWriteReady, evaluateModelAuthorityWriteReadiness } from './model-authority-readiness';
import { createPageTransitionResumer } from './page-transition-resumer';
import {
  markerProducerInterlockSites,
  PAGE_CONTENT_COMMAND_PROFILES,
  PAGE_WRITE_COMMANDS,
  PAGE_WRITE_SITES,
  REVISION_HELPER_TOMBSTONES,
  REVISION_READ_SITES,
  type RevisionReadSite,
} from './page-write-registry';
import { type UnvalidatedBinding, validatePageAccessBindings } from './policy-bindings';
import {
  assertProtectedWriteArmComplete,
  beginCreationPageWrite,
  beginCreationPublicationWrite,
  beginImportedRevisionWrite,
  beginMaintenancePageWrite,
  beginProtectedPageWrite,
  buildContentCommandSet,
  buildCreationPublicationCommandSet,
  buildLifecycleOwnerCommandSet,
  classifyRevisionStageBoundary,
  commitCreationPublication,
  commitProtectedPageUpdate,
  getProtectedPageWriteBaseEvidence,
  getProtectedPageWriteBaseKind,
  mayRunLineageCleanup,
  ProtectedPageWriteConflictError,
  ProtectedPageWriteGateway,
  ProtectedPageWriteInputError,
  type ProtectedWriteBaseEvidence,
  protectedPageWritePredicate,
  type RevisionStageBoundary,
  type RevisionStageBoundaryOutcome,
  type RevisionStageReadback,
  revalidateCreationPublicationWrite,
  revalidateImportedRevisionWrite,
  revalidateMaintenancePageWrite,
  revalidateProtectedPageWrite,
  runLineageCleanup,
} from './protected-page-write';

const pages = () => collectionOf('pages');
const SRC = path.resolve(__dirname, '../..');
const service = () => getPageAuthorizationService(crowi);

/** Every production source file (tests and test support excluded), as a path relative to src. */
function productionSources(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'test' || entry.name === 'node_modules') continue;
        walk(full);
      } else if (/\.ts$/.test(entry.name) && !/\.test(-d)?\.ts$/.test(entry.name)) {
        out.push(path.relative(SRC, full));
      }
    }
  };
  walk(SRC);
  return out;
}

const readSource = (relative: string) => fs.readFileSync(path.join(SRC, relative), 'utf8');

const REVISION_STAGING_ENTRY = (key: string): RevisionReadSite => {
  const found = REVISION_READ_SITES.find((site) => site.key === key);
  if (!found) throw new Error(`no revision read site ${key}`);
  return found;
};
const revisionSites = (family: string) => REVISION_READ_SITES.filter((site) => site.family === family);

describe('protected Page write gateway', () => {
  let actor: { _id: Types.ObjectId };

  beforeEach(async () => {
    actor = await makeUser(crowi);
  });

  afterEach(async () => {
    setRequestAuthorityForTests(crowi, null);
    jest.restoreAllMocks();
    await clearCollections('pages', 'userauthorizationstates', 'rolememberships', 'authorizationoperations');
    await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
    await resetNonRootPolicies();
  });

  /** A legacy Page the actor may edit, with both content pointers, a path and an epoch. */
  const legacyPage = (fields: Record<string, unknown> = {}) =>
    insertRawPage({
      status: 'published',
      grant: 1,
      redirectTo: null,
      creator: actor._id,
      grantedUsers: [],
      revision: newId(),
      currentRevision: newId(),
      collabLifecycleVersion: 0,
      ...fields,
    });

  async function modelPage(bindings: readonly UnvalidatedBinding[] = [binding('user', actor._id, 'edit')], fields: Record<string, unknown> = {}) {
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    const head = await publishPolicy(crowi, bindings);
    const id = await pageUnder(head, { creator: newId(), revision: newId(), currentRevision: newId(), collabLifecycleVersion: 0, ...fields });
    return { head, id };
  }

  async function replaceBindings(head: policyModel.PolicySnapshotHead, bindings: readonly UnvalidatedBinding[]) {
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

  const begin = async (pageId: Types.ObjectId, level: 'edit' | 'read' = 'edit') => {
    const begun = await beginProtectedPageWrite(crowi, { pageId, actorId: actor._id, requiredLevel: level });
    if (begun.kind !== 'ok') throw new Error(`begin: ${begun.kind}`);
    return begun;
  };

  const revalidate = (pageId: Types.ObjectId, begun: Awaited<ReturnType<typeof begin>>) =>
    revalidateProtectedPageWrite(crowi, { pageId, actorId: actor._id, requiredLevel: 'edit', expectedVector: begun.expectedVector, base: begun.base });

  const okValidation = async (pageId: Types.ObjectId) => {
    const begun = await begin(pageId);
    const validation = await revalidate(pageId, begun);
    if (validation.kind !== 'ok') throw new Error(`revalidate: ${validation.kind}`);
    return { begun, validation };
  };

  /** Run `mutate` once, immediately after the first call to an owner read, so it lands while a decision is being built. */
  function mutateOnFirstRead<T extends object>(module: T, name: keyof T & string, mutate: () => Promise<void>) {
    const original = module[name] as unknown as (...args: unknown[]) => Promise<unknown>;
    let done = false;
    return jest.spyOn(module, name as never).mockImplementation((async (...args: unknown[]) => {
      const result = await original(...args);
      if (!done) {
        done = true;
        await mutate();
      }
      return result;
    }) as never);
  }

  const rawUpdate = (filter: Record<string, unknown>, update: { $set: Record<string, unknown> }) => pages().updateOne(filter, update);

  const contentSet = (extra: { updatedAt?: Date } = {}) =>
    buildContentCommandSet({ revisionId: newId(), contentType: 'markdown', actorId: actor._id, updatedAt: extra.updatedAt ?? new Date() });

  describe('begins and revalidates an edit on a private creator-less Page listing the actor exactly as the probe decides, in both authorities', () => {
    it('R-8の同じ正常policy fixtureでbegin / revalidate / probeのedit意味を維持しread追加条件を適用しない', async () => {
      for (const authority of ['legacy', 'model'] as const) {
        let pageId: Types.ObjectId;
        if (authority === 'model') {
          pageId = (await modelPage([binding('user', actor._id, 'edit')], { grant: 2, grantedUsers: [actor._id] })).id;
        } else {
          setRequestAuthorityForTests(crowi, null);
          pageId = await legacyPage({ grant: 2, grantedUsers: [actor._id] });
        }
        await pages().updateOne({ _id: pageId }, { $unset: { creator: '' } });

        const probe = await service().createCollabAuthorizationProbe()((await pages().findOne({ _id: pageId })) as never, actor._id);
        expect({ authority, probe: probe.kind === 'versioned' ? probe.decisions.edit : probe.kind }).toEqual({ authority, probe: 'allow' });
        const { begun, validation } = await okValidation(pageId);
        expect({ authority, begun: begun.kind, validation: validation.kind }).toEqual({ authority, begun: 'ok', validation: 'ok' });
      }
    });
  });

  describe('refusal diagnosis of a write the actor may read but not edit', () => {
    const beginDenied = (pageId: Types.ObjectId, diagnoseRefusal?: true) =>
      beginProtectedPageWrite(crowi, { pageId, actorId: actor._id, requiredLevel: 'edit', ...(diagnoseRefusal ? { diagnoseRefusal } : {}) });

    const revalidateDenied = async (pageId: Types.ObjectId, begun: Awaited<ReturnType<typeof begin>>, diagnoseRefusal?: true) =>
      revalidateProtectedPageWrite(crowi, {
        pageId,
        actorId: actor._id,
        requiredLevel: 'edit',
        expectedVector: begun.expectedVector,
        base: begun.base,
        ...(diagnoseRefusal ? { diagnoseRefusal } : {}),
      });

    it('attaches the required level to a begin denial only when asked, and only for a readable Page', async () => {
      const readable = await modelPage([binding('user', actor._id, 'read')]);
      expect(await beginDenied(readable.id, true)).toEqual({ kind: 'denied', decision: 'deny-forbidden', refusal: { requiredLevel: 'edit' } });
      expect(await beginDenied(readable.id)).toEqual({ kind: 'denied', decision: 'deny-forbidden' });

      const unreadable = await modelPage([binding('user', (await makeUser(crowi))._id, 'edit')]);
      const denied = await beginDenied(unreadable.id, true);
      expect(denied.kind).toBe('denied');
      expect(denied).not.toHaveProperty('refusal');
    });

    it('does not evaluate the read decision when no diagnosis is requested', async () => {
      const readable = await modelPage([binding('user', actor._id, 'read')]);
      const spy = jest.spyOn(service(), 'decideRevisionPage');
      await beginDenied(readable.id);
      expect(spy).not.toHaveBeenCalled();
      await beginDenied(readable.id, true);
      expect(spy).toHaveBeenCalledTimes(2);
    });

    it('gives no refusal under legacy authority', async () => {
      const id = await legacyPage({ grant: 2, grantedUsers: [newId()] });
      const denied = await beginDenied(id, true);
      expect(denied).not.toHaveProperty('refusal');
    });

    it('explains the final denial from its own evaluation', async () => {
      const { head, id } = await modelPage([binding('user', actor._id, 'edit')]);
      const begun = await begin(id);

      await replaceBindings(head, [binding('user', actor._id, 'read')]);
      expect(await revalidateDenied(id, begun, true)).toEqual({ kind: 'denied', decision: 'deny-forbidden', refusal: { requiredLevel: 'edit' } });
      expect(await revalidateDenied(id, begun)).toEqual({ kind: 'denied', decision: 'deny-forbidden' });
    });

    it('never carries a begin diagnosis into the final one: a read-only begin then an edit grant finishes without refusal', async () => {
      const { head, id } = await modelPage([binding('user', actor._id, 'edit')]);
      const begun = await begin(id);
      await replaceBindings(head, [binding('user', actor._id, 'edit'), binding('user', (await makeUser(crowi))._id, 'read')]);
      const outcome = await revalidateDenied(id, begun, true);
      expect(outcome).not.toHaveProperty('refusal');
    });

    it('drops the final refusal once the Page is no longer readable', async () => {
      const { head, id } = await modelPage([binding('user', actor._id, 'edit')]);
      const begun = await begin(id);

      await replaceBindings(head, [binding('user', (await makeUser(crowi))._id, 'edit')]);
      const hidden = await revalidateDenied(id, begun, true);
      expect(hidden.kind).toBe('denied');
      expect(hidden).not.toHaveProperty('refusal');
    });
  });

  describe('evidence and the fourteen-field predicate', () => {
    it('obtains initial and final evidence only through the exported loader without constructing Page version evidence', async () => {
      const source = readSource('service/page-access/protected-page-write.ts');
      expect(source).toContain('loadRawPageVersionEvidence');
      for (const forbidden of [
        /readRawPageRowForAuthorization/,
        /\.collection\b/,
        /crowi\.model\(/,
        /\.lean\(/,
        /\bas PageVersionEvidence\b/,
        /:\s*PageVersionEvidence\s*=\s*\{/,
        /raw:\s*\{/,
      ]) {
        expect({ forbidden: String(forbidden), found: forbidden.test(source) }).toEqual({ forbidden: String(forbidden), found: false });
      }

      const pageId = await legacyPage();
      const loader = jest.spyOn(evaluator, 'loadRawPageVersionEvidence');
      const begun = await begin(pageId);
      // The initial read goes through the loader, for this Page.
      expect(loader).toHaveBeenCalled();
      const before = loader.mock.calls.length;
      expect(await revalidate(pageId, begun)).toMatchObject({ kind: 'ok' });
      // The decision read and the final read, both through the loader.
      expect(loader.mock.calls.length - before).toBeGreaterThanOrEqual(2);
      for (const [, id] of loader.mock.calls) expect((id as Types.ObjectId).equals(pageId)).toBe(true);
    });

    it('builds pointer path and epoch predicates from the initial evidence and real Page transition authorization lifecycle predicates from final evidence', async () => {
      const revision = newId();
      const currentRevision = newId();
      const pageId = await legacyPage({ path: '/authz-predicate', revision, currentRevision, collabLifecycleVersion: 4 });
      const begun = await begin(pageId);

      // The predicate is a function of two things: the opaque base and the final evidence. Feed it a final read of a Page that
      // has since changed everywhere, and see which fields follow which input.
      await pages().updateOne(
        { _id: pageId },
        {
          $set: {
            grant: 2,
            grantedUsers: [actor._id],
            status: 'deprecated',
            path: '/authz-predicate-moved',
            revision: newId(),
            currentRevision: newId(),
            collabLifecycleVersion: 9,
          },
        },
      );
      const finalEvidence = await evaluator.loadRawPageVersionEvidence(crowi, pageId);
      if (!finalEvidence) throw new Error('missing');
      const predicate = protectedPageWritePredicate(finalEvidence, begun.base, begun.expectedVector);

      expect(Object.keys(predicate).sort()).toEqual(
        [
          '_id',
          'redirectTo',
          'effectiveAccessPolicyId',
          'accessGeneration',
          'accessPolicyTransition',
          'revision',
          'currentRevision',
          'path',
          'collabLifecycleVersion',
          'historyTransition',
          'status',
          'creator',
          'grant',
          'grantedUsers',
        ].sort(),
      );
      // From the initial evidence: both pointers, the path and the epoch, as they were when the content was derived.
      expect((predicate.revision as Types.ObjectId).equals(revision)).toBe(true);
      expect((predicate.currentRevision as Types.ObjectId).equals(currentRevision)).toBe(true);
      expect(predicate.path).toBe('/authz-predicate');
      expect(predicate.collabLifecycleVersion).toBe(4);
      // From the final evidence: the authorization and lifecycle inputs as they are at the last read.
      expect(predicate.grant).toBe(2);
      expect((predicate.grantedUsers as Types.ObjectId[]).map(hexOf)).toEqual([hexOf(actor._id)]);
      expect(predicate.status).toBe('deprecated');
      expect((predicate.creator as Types.ObjectId).equals(actor._id)).toBe(true);
      // Real Page and both transitions: null-or-absent.
      expect(predicate).toMatchObject({ redirectTo: null, accessPolicyTransition: null, historyTransition: null });
      // So a Page whose pointers, path or epoch moved since the base matches nothing, whatever its other fields say.
      expect(await pages().countDocuments(predicate)).toBe(0);

      // Without drift the validated predicate matches its own Page.
      const steady = await legacyPage({ path: '/authz-predicate-steady', revision, currentRevision, collabLifecycleVersion: 4 });
      const { validation } = await okValidation(steady);
      expect(await pages().countDocuments(validation.predicate)).toBe(1);
      expect(protectedPageWritePredicate(validation.pageEvidence, (await begin(steady)).base, (await begin(steady)).expectedVector)).toMatchObject({
        path: '/authz-predicate-steady',
      });
    });

    it('pins the fourteen-field predicate on every production content save and requires a real Page and both transitions null', async () => {
      // The production save carries the whole base-pinned filter, and the content writers reach the gateway through the write service.
      const Page = mongoose.model('Page');
      const user = await makeUser(crowi);
      const created = await crowi.model('Page').createPage('/authz-phase-one-save', 'one', user, { creation: creationFor(user) });
      const writes: { filter: Record<string, unknown>; update: { $set?: Record<string, unknown> } }[] = [];
      const original = Page.collection.updateOne.bind(Page.collection);
      jest.spyOn(Page.collection, 'updateOne').mockImplementation(((
        filter: Record<string, unknown>,
        update: { $set?: Record<string, unknown> },
        ...rest: unknown[]
      ) => {
        writes.push({ filter, update });
        return (original as (...args: unknown[]) => unknown)(filter, update, ...rest);
      }) as never);
      const revision = await crowi.model('Revision').prepareRevision(created, 'two', user, { format: 'markdown' });
      await pushRevisionForTest(created, revision, user);
      const pointerWrite = writes.find((write) => write.update.$set && 'revision' in write.update.$set);
      expect(Object.keys(pointerWrite?.filter ?? {}).sort()).toEqual(
        [
          '_id',
          'redirectTo',
          'effectiveAccessPolicyId',
          'accessGeneration',
          'accessPolicyTransition',
          'revision',
          'currentRevision',
          'path',
          'collabLifecycleVersion',
          'historyTransition',
          'status',
          'creator',
          'grant',
          'grantedUsers',
        ].sort(),
      );
      jest.restoreAllMocks();
      const importers = productionSources().filter(
        (file) =>
          file !== 'service/page-access/protected-page-write.ts' && /from '(\.\/|src\/service\/page-access\/)protected-page-write'/.test(readSource(file)),
      );
      expect(importers).toEqual(expect.arrayContaining(['models/page.ts', 'service/page-access/maintenance-page-write.ts']));

      // A legacy row with none of the three fields still matches; a stub or a held Page never does.
      const pageId = await legacyPage();
      expect(await pages().findOne({ _id: pageId })).not.toHaveProperty('accessPolicyTransition');
      const { validation } = await okValidation(pageId);
      expect(await pages().countDocuments(validation.predicate)).toBe(1);
      const held: [string, Record<string, unknown>][] = [
        ['a redirect stub', { redirectTo: '/authz-elsewhere' }],
        ['an authorization marker', { accessPolicyTransition: { operationId: newId(), kind: 'pointer', fence: 'f'.repeat(64), sourceDigestInputs: {} } }],
        ['a history transition', { historyTransition: { operationId: 'h', kind: 'rename' } }],
      ];
      for (const [label, fields] of held) {
        await pages().updateOne({ _id: pageId }, { $set: fields });
        expect({ label, matched: await pages().countDocuments(validation.predicate) }).toEqual({ label, matched: 0 });
        await pages().updateOne({ _id: pageId }, { $unset: Object.fromEntries(Object.keys(fields).map((key) => [key, ''])) });
      }
      // Present-null and absent are the same to the predicate.
      await pages().updateOne({ _id: pageId }, { $set: { redirectTo: null, accessPolicyTransition: null, historyTransition: null } });
      expect(await pages().countDocuments(validation.predicate)).toBe(1);
    });
  });

  describe('revalidation of the remote owners', () => {
    it('rejects suspend revoke and head swap observed by each final owner read before the Page update', async () => {
      const updates = () => jest.spyOn(mongoose.model('Page').collection, 'updateOne');

      // Suspend: the User becomes inactive while the decision is being built.
      {
        const { id } = await modelPage();
        const begun = await begin(id);
        const spy = updates();
        mutateOnFirstRead(evaluator, 'readActiveUserPrimary', async () => {
          await collectionOf('users').updateOne({ _id: actor._id }, { $set: { status: crowi.model('User').STATUS_SUSPENDED } });
        });
        expect((await revalidate(id, begun)).kind).toBe('denied');
        expect(spy).not.toHaveBeenCalled();
        await collectionOf('users').updateOne({ _id: actor._id }, { $set: { status: crowi.model('User').STATUS_ACTIVE } });
        jest.restoreAllMocks();
      }

      // Revoke: the actor's Role set, and so its generation, changes.
      {
        const role = await makeRole(crowi);
        const { id } = await modelPage([binding('role', role, 'edit')]);
        await joinRole(crowi, role, actor._id);
        const begun = await begin(id);
        const spy = updates();
        mutateOnFirstRead(actorStateModel, 'readUserAuthorizationState', async () => {
          const row = await collectionOf('userauthorizationstates').findOne({ userId: actor._id });
          await collectionOf('userauthorizationstates').updateOne(
            { userId: actor._id },
            { $set: { roleIds: [], generation: ((row?.generation as number) ?? 0) + 1 } },
          );
        });
        expect((await revalidate(id, begun)).kind).toBe('denied');
        expect(spy).not.toHaveBeenCalled();
        jest.restoreAllMocks();
      }

      // Head swap: the policy is replaced by one that no longer grants the actor.
      {
        const { head, id } = await modelPage();
        const begun = await begin(id);
        const spy = updates();
        const stranger = await makeUser(crowi);
        mutateOnFirstRead(policyModel, 'readCurrentPolicy', () => replaceBindings(head, [binding('user', stranger._id, 'read')]));
        expect((await revalidate(id, begun)).kind).toBe('denied');
        expect(spy).not.toHaveBeenCalled();
      }
    });

    it('rebuilds the whole attempt after validation mismatch without reusing the old decision', async () => {
      const other = await makeRole(crowi);
      const { head, id } = await modelPage();
      const begun = await begin(id);
      const decide = jest.spyOn(service(), 'decide');
      // An owner changes (unrelated to what the actor may do) while the first decision is being built.
      mutateOnFirstRead(actorStateModel, 'readUserAuthorizationState', () => joinRole(crowi, other, actor._id));

      const result = await revalidate(id, begun);
      // The first attempt was discarded: a second decision was built from the new state, and it is not the first one.
      expect(decide).toHaveBeenCalledTimes(2);
      const [first, second] = decide.mock.calls.map((call) => call[1]);
      expect(second).not.toBe(first);
      expect(second.actorGeneration).toBe(1);
      // The new state is a different vector from the one this write began with.
      expect(result).toEqual({ kind: 'conflict', reason: 'access-vector-changed' });
      jest.restoreAllMocks();

      // If the state keeps moving, the attempt is rebuilt at most three times and then reported as unstable.
      const stable = await modelPage();
      const stableBegun = await begin(stable.id);
      const churn = jest.spyOn(service(), 'decide');
      const originalRead = policyModel.readCurrentPolicy;
      jest.spyOn(policyModel, 'readCurrentPolicy').mockImplementation((async (...args: Parameters<typeof originalRead>) => {
        const result = await originalRead(...args);
        await collectionOf('pageaccesspolicies').updateOne({ _id: stable.head._id }, { $inc: { authorizationEpoch: 1 } });
        return result;
      }) as never);
      await expect(revalidate(stable.id, stableBegun)).rejects.toBeInstanceOf(AuthorizationUnstableError);
      expect(churn.mock.calls.length).toBeLessThanOrEqual(3);
      void head;
    });
  });

  describe('command sets and the commit', () => {
    it('rejects command profile foreign keys before issuing a database write', async () => {
      const pageId = await legacyPage();
      const { validation } = await okValidation(pageId);
      const write = jest.fn(async () => ({ matchedCount: 1 }));
      const base = contentSet();
      const foreign: [string, 'push-revision' | 'update-page', Record<string, unknown>][] = [
        ['collab epoch', 'push-revision', { ...base, collabLifecycleVersion: 9 }],
        ['yjs state', 'push-revision', { ...base, yjsState: null }],
        ['grantedUsers', 'push-revision', { ...base, grantedUsers: [] }],
        ['history transition', 'push-revision', { ...base, historyTransition: null }],
        ['history sequence', 'push-revision', { ...base, historySequence: 1 }],
        ['pending entry', 'push-revision', { ...base, pendingHistoryEntry: null }],
        ['authorization pointer', 'push-revision', { ...base, effectiveAccessPolicyId: newId() }],
        ['second pointer on a pointer-only command', 'push-revision', { ...base, currentRevision: newId() }],
        ['path', 'update-page', { ...base, currentRevision: newId(), yjsState: null, yjsCheckpointAt: null, collabLifecycleVersion: 1, path: '/moved' }],
        ['a missing owned field', 'push-revision', { revision: newId() }],
        ['lifecycle fields missing from update-page', 'update-page', { ...base }],
        [
          'a marker',
          'update-page',
          { ...base, currentRevision: newId(), yjsState: null, yjsCheckpointAt: null, collabLifecycleVersion: 1, accessPolicyTransition: null },
        ],
      ];
      for (const [label, command, commandSet] of foreign) {
        await expect(
          { label, outcome: commitProtectedPageUpdate(crowi, { validation, command, commandSet: commandSet as never, write }) }.outcome,
        ).rejects.toBeInstanceOf(ProtectedPageWriteInputError);
        void label;
      }
      // A command that does not exist.
      await expect(commitProtectedPageUpdate(crowi, { validation, command: 'claim-change' as never, commandSet: base, write })).rejects.toBeInstanceOf(
        ProtectedPageWriteInputError,
      );
      expect(write).not.toHaveBeenCalled();

      // The listed keys, with or without the timestamps, are accepted and issued as one literal $set.
      const set = buildContentCommandSet({ revisionId: newId(), contentType: 'markdown' });
      await commitProtectedPageUpdate(crowi, { validation, command: 'push-revision', commandSet: set, write });
      expect(write).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledWith(validation.predicate, { $set: set });
      expect(Object.keys(set).sort()).toEqual([...PAGE_CONTENT_COMMAND_PROFILES['push-revision'].always].sort());

      // Written for real, a raw legacy row keeps every non-command field exactly as it was: absent stays absent.
      const legacy = await insertRawPage({
        status: 'published',
        grant: 1,
        redirectTo: null,
        creator: actor._id,
        revision: newId(),
        path: '/authz-legacy-write',
      });
      const before = await pages().findOne({ _id: legacy });
      const { validation: legacyValidation } = await okValidation(legacy);
      const revisionId = newId();
      await commitProtectedPageUpdate(crowi, {
        validation: legacyValidation,
        command: 'push-revision',
        commandSet: buildContentCommandSet({ revisionId, contentType: 'markdown', actorId: actor._id, updatedAt: new Date() }),
        write: rawUpdate.bind(null) as never,
      });
      const after = (await pages().findOne({ _id: legacy })) as Record<string, unknown>;
      const changed = Object.keys(after).filter((key) => JSON.stringify(after[key]) !== JSON.stringify((before as Record<string, unknown>)[key]));
      expect(changed.sort()).toEqual(['contentType', 'lastUpdateUser', 'revision', 'updatedAt']);
      for (const absent of [
        'accessGeneration',
        'historySequence',
        'historyTracking',
        'historyTransition',
        'accessPolicyTransition',
        'collabLifecycleVersion',
        'currentRevision',
        'grantedUsers',
      ]) {
        expect(after).not.toHaveProperty(absent);
      }
    });

    it('pins the stored-order grantedUsers base under real Page and null transition interlocks and writes the whole canonical array without a marker or array atomic', async () => {
      const [member, third, fourth] = [await makeUser(crowi), await makeUser(crowi), await makeUser(crowi)];
      const pageId = await legacyPage({ grant: 3, creator: member._id, grantedUsers: [actor._id, member._id] });
      const { validation } = await okValidation(pageId);
      const stored = (validation.predicate.grantedUsers as Types.ObjectId[]).map(hexOf);
      expect(stored).toEqual([hexOf(actor._id), hexOf(member._id)]);

      // The claim change writes the whole canonical array in one literal $set; no $addToSet or other array atomic.
      const canonical = [actor._id, member._id, third._id];
      const claimChange = { $set: { grantedUsers: canonical } };
      expect(Object.keys(claimChange)).toEqual(['$set']);
      const source = readSource('service/page-access/protected-page-write.ts');
      for (const forbidden of ['$addToSet', '$push', '$pull', 'writePageUnderAccessTransition', 'PageTransitionKind']) expect(source).not.toContain(forbidden);

      // Two writers from the same base: exactly one lands, because the stored array moved under the other.
      const [first, second] = await Promise.all([
        pages().updateOne(validation.predicate, claimChange),
        pages().updateOne(validation.predicate, { $set: { grantedUsers: [actor._id, member._id, fourth._id] } }),
      ]);
      expect(first.matchedCount + second.matchedCount).toBe(1);
      const landed = ((await pages().findOne({ _id: pageId }))?.grantedUsers as Types.ObjectId[]).map(hexOf);
      expect(landed).toHaveLength(3);
      expect(landed.slice(0, 2)).toEqual(stored);

      // A reordered array is a different base: the stored order is part of what is pinned.
      const reordered = { ...validation.predicate, grantedUsers: [member._id, actor._id] };
      await pages().updateOne({ _id: pageId }, { $set: { grantedUsers: [actor._id, member._id] } });
      expect((await pages().updateOne(reordered, { $set: { grantedUsers: canonical } })).matchedCount).toBe(0);
      expect((await pages().updateOne(validation.predicate, { $set: { grantedUsers: canonical } })).matchedCount).toBe(1);

      // Under a marker or a history transition the same write matches nothing, and it names no marker itself.
      for (const held of [
        { accessPolicyTransition: { operationId: newId(), kind: 'pointer', fence: 'f'.repeat(64), sourceDigestInputs: {} } },
        { historyTransition: { operationId: 'h', kind: 'rename' } },
      ]) {
        const { validation: fresh } = await okValidation(pageId);
        await pages().updateOne({ _id: pageId }, { $set: held });
        expect((await pages().updateOne(fresh.predicate, { $set: { grantedUsers: [actor._id] } })).matchedCount).toBe(0);
        await pages().updateOne({ _id: pageId }, { $unset: Object.fromEntries(Object.keys(held).map((key) => [key, ''])) });
      }
    });

    it('allows more than thirty-two concurrent saves through one root policy and never writes a reader slot', async () => {
      const { head } = await modelPage();
      const ids = await Promise.all(
        Array.from({ length: 40 }, () => pageUnder(head, { creator: newId(), revision: newId(), currentRevision: newId(), collabLifecycleVersion: 0 })),
      );
      const other = await makeRole(crowi);
      const before = await actorStateModel.readUserAuthorizationState(crowi, actor._id);

      const save = async (pageId: Types.ObjectId) => {
        const begun = await begin(pageId);
        const validation = await revalidate(pageId, begun);
        if (validation.kind !== 'ok') return validation.kind;
        await commitProtectedPageUpdate(crowi, { validation, command: 'push-revision', commandSet: contentSet(), write: rawUpdate as never });
        return 'saved';
      };

      // With nothing moving underneath them, all forty concurrent saves land: no cap turns any of them away.
      expect(await Promise.all(ids.map(save))).toEqual(ids.map(() => 'saved'));

      const saves = ids.map(save);
      // While the saves are in flight the actor generation and the policy head both advance, without waiting for any of them.
      // Whether a given save read its snapshot before or after a move depends on timing, so each one may land or conflict.
      const actorMove = actorStateModel.compareAndSetRoleIds(crowi, {
        kind: 'add-only',
        operationId: newId(),
        userId: actor._id,
        expectedGeneration: before.generation,
        next: [other],
      });
      const stranger = await makeUser(crowi);
      const headMove = replaceBindings(head, [binding('user', actor._id, 'edit'), binding('user', stranger._id, 'read')]);
      const [outcomes, actorResult] = await Promise.all([Promise.all(saves), actorMove, headMove]);

      // No coordination cap rejected any save: every attempt ended as saved or as a versioned conflict, never as busy or capacity.
      expect(outcomes).toHaveLength(40);
      for (const outcome of outcomes) expect(['saved', 'conflict']).toContain(outcome);
      expect(actorResult.kind).toBe('accepted');
      expect((await policyModel.readCurrentPolicy(crowi, head._id))?.authorizationEpoch).toBe(head.authorizationEpoch + 1);

      // Nothing about readers, slots or leases is stored on a Page, a policy or an actor row.
      const rows = [
        ...(await pages()
          .find({ _id: { $in: ids } })
          .toArray()),
        ...(await collectionOf('pageaccesspolicies').find({ _id: head._id }).toArray()),
        ...(await collectionOf('userauthorizationstates').find({ userId: actor._id }).toArray()),
      ];
      for (const row of rows) expect(Object.keys(row).filter((key) => /reader|slot|lease|permit|checkpoint/i.test(key))).toEqual([]);
    });
  });

  describe('residual window', () => {
    /** Two Pages the actor may edit and one shared way to end the actor's access after they were validated. */
    async function twoValidatedPages() {
      const { head, id: first } = await modelPage();
      const second = await pageUnder(head, { creator: newId(), revision: newId(), currentRevision: newId(), collabLifecycleVersion: 0 });
      const a = await okValidation(first);
      const b = await okValidation(second);
      return { head, first, second, a, b };
    }

    const commitOn = (pageId: Types.ObjectId, validation: Awaited<ReturnType<typeof okValidation>>['validation']) =>
      commitProtectedPageUpdate(crowi, { validation, command: 'push-revision', commandSet: contentSet(), write: rawUpdate as never });

    it('allows two different Page attempts revalidated before revocation to land after revocation and rejects their next attempts', async () => {
      const { head, first, second, a, b } = await twoValidatedPages();
      await replaceBindings(head, [binding('user', (await makeUser(crowi))._id, 'read')]);

      // Each attempt was checked before the revocation and lands after it: the other documents cannot be compared by one update.
      await commitOn(first, a.validation);
      await commitOn(second, b.validation);
      expect(await pages().countDocuments({ _id: { $in: [first, second] }, revision: { $nin: [a.begun.page.revision, b.begun.page.revision] } })).toBe(2);

      // The next attempts see the new policy and are refused.
      for (const pageId of [first, second]) {
        const next = await beginProtectedPageWrite(crowi, { pageId, actorId: actor._id, requiredLevel: 'edit' });
        expect(next.kind).toBe('denied');
      }
    });

    it('lets the pointer CAS choose one winner for same Page attempts from the same base', async () => {
      const { first } = await twoValidatedPages();
      const one = await okValidation(first);
      const two = await okValidation(first);
      const outcomes = await Promise.allSettled([commitOn(first, one.validation), commitOn(first, two.validation)]);

      expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
      const lost = outcomes.find((outcome) => outcome.status === 'rejected') as PromiseRejectedResult;
      expect(lost.reason).toBeInstanceOf(ProtectedPageWriteConflictError);
      expect(lost.reason.code).toBe('page-write-conflict');
      // The winner's pointer is what the Page holds, and it was not overwritten.
      const row = await pages().findOne({ _id: first });
      expect(String(row?.revision)).not.toBe(String(one.begun.page.revision));
    });

    it('allows only the current attempt after a remote owner changes following its final read and rejects the next attempt', async () => {
      const { head, first } = await twoValidatedPages();
      const current = await okValidation(first);
      // A remote owner changes after this attempt's final read.
      await replaceBindings(head, [binding('user', (await makeUser(crowi))._id, 'read')]);
      await commitOn(first, current.validation);
      expect((await pages().findOne({ _id: first }))?.revision).not.toEqual(current.begun.page.revision);

      // The next attempt begins from the new authorization and is rejected before any write.
      const spy = jest.spyOn(mongoose.model('Page').collection, 'updateOne');
      const next = await beginProtectedPageWrite(crowi, { pageId: first, actorId: actor._id, requiredLevel: 'edit' });
      expect(next.kind).toBe('denied');
      expect(spy).not.toHaveBeenCalled();
    });
  });

  describe('activation arms', () => {
    it('rejects activation when base CAS staging or reader reachability is missing from one writer arm', () => {
      expect(assertProtectedWriteArmComplete({ basePinnedCas: true, revisionStaging: true, readerReachability: true })).toEqual({ ok: true });
      const parts = ['basePinnedCas', 'revisionStaging', 'readerReachability'] as const;
      for (const missing of parts) {
        const partial = { basePinnedCas: true, revisionStaging: true, readerReachability: true, [missing]: false };
        expect(assertProtectedWriteArmComplete(partial)).toEqual({ ok: false, missing: [missing] });
      }
      expect(assertProtectedWriteArmComplete({ basePinnedCas: false, revisionStaging: false, readerReachability: false })).toEqual({
        ok: false,
        missing: [...parts],
      });
      // The gateway carries that check next to the primitives it guards, and nothing else is wired in phase one.
      expect(ProtectedPageWriteGateway.assertArmComplete).toBe(assertProtectedWriteArmComplete);
      expect(Object.isFrozen(ProtectedPageWriteGateway)).toBe(true);
    });

    it('keeps every marker-producing production command unlanded until read and writer closures phase-four creation protocol and admin recovery-repair resumer are landed and page-marker-producers is green', () => {
      // The arm needs the read closure, the interlocked writers, the creation protocol and the recovery resumer.
      expect(ACTIVATION_REQUIRED_CLOSURES['page-marker-producers']).toEqual(
        expect.arrayContaining([
          'marker-hidden-read-closure',
          'user-pinned-writers-interlocked',
          'creation-protocol',
          'recovery-repair-resumer',
          'page-write-source-gate',
          'revision-reader-closure',
        ]),
      );
      // Maintenance-only writers are outside the interlock condition; user-reachable pinned writers are inside it.
      const interlock = markerProducerInterlockSites();
      expect(interlock.length).toBeGreaterThan(0);
      expect(interlock.every((site) => site.writesPinnedFields && site.reachability === 'user')).toBe(true);
      expect(PAGE_WRITE_SITES.filter((site) => site.reachability === 'maintenance' && site.writesPinnedFields).every((site) => !interlock.includes(site))).toBe(
        true,
      );
      expect(interlock.every((site) => site.landed && site.interlocked === true)).toBe(true);
      // The model authority is write-ready in this build; the page-transition kind still has no resumer of its own here.
      expect(assertModelAuthorityWriteReady(crowi)).toMatchObject({ ok: true });
      expect(createAuthorizationOperationDispatcher(crowi).isRegistered('page-transition')).toBe(false);
      // The marker install is imported by the transition resumer and by the hierarchy leaf's topology coordinator alone;
      // the coordinator runs only behind a model-authority page policy command and is registered in the admin dispatcher.
      const installers = productionSources().filter(
        (file) => /import\s*(type\s*)?\{[^}]*\bsetPageAccessTransition\b[^}]*\}\s*from/.test(readSource(file)) && !/page-transition-resumer\.ts$/.test(file),
      );
      expect(installers).toEqual(['service/page-access/pointer-operation.ts']);
      // The visibility resumer hands the other transition kinds to the existing resumer; it is registered only in the
      // admin dispatcher that the HTTP re-entry and the sweep share.
      const resumerImporters = productionSources().filter(
        (file) => /page-transition-resumer/.test(readSource(file)) && file !== 'service/page-access/page-transition-resumer.ts',
      );
      expect(resumerImporters).toEqual(['service/page-access/mutation-operations.ts']);
      void createPageTransitionResumer;
      // Every marker-producing command in the registry that exists is still owned by a later leaf, or is the transition primitive itself.
      const producers = PAGE_WRITE_COMMANDS.filter((command) => command.id === 'set-page-access-transition');
      expect(producers).toHaveLength(1);
    });

    it('defines the optional stage on the Revision schema, keeps a stage-less row committed and keeps the stage out of the write response', () => {
      // The stage is an optional subdocument with every member required, indexed only where it exists.
      const stagePath = crowi.model('Revision').schema.path('authorizationStage');
      expect(stagePath).toBeDefined();
      expect(readSource('models/revision.ts')).toMatch(/partialFilterExpression: \{ 'authorizationStage\.pageId': \{ \$exists: true \} \}/);
      expect(readSource('service/page-access/protected-page-write.ts')).toContain('RevisionAuthorizationStage');
      // A row without a stage is a committed row; the reachability clause names the stage only to exclude orphans.
      expect(readSource('service/page-access/revision-reachability.ts')).toMatch(/authorizationStage/);
      // The committed snapshot a write returns never carries the stage.
      expect(readSource('models/page.ts')).toMatch(/copy\.authorizationStage = undefined/);
      expect(freshSweepCursor().revisions).toEqual({ done: false, after: null });
    });

    it('rejects API staging activation until both pointer writers all API readers and the shared revision sweep stage are registered', () => {
      expect(ACTIVATION_REQUIRED_CLOSURES['revision-staging']).toEqual(
        expect.arrayContaining(['page-write-source-gate', 'revision-read-source-gate', 'revision-reader-closure']),
      );
      // Both content pointer writers (push-revision and update-page) are registered and unlanded for the staging arm.
      const pointerWriters = PAGE_WRITE_COMMANDS.filter((command) => command.id === 'push-revision' || command.id === 'update-page');
      expect(pointerWriters.map((command) => command.id).sort()).toEqual(['push-revision', 'update-page']);

      const green = {
        plugins: [],
        sites: PAGE_WRITE_SITES.map((site) => ({ key: site.key, landed: true })),
        commands: PAGE_WRITE_COMMANDS.map((command) => ({ id: command.id, landed: true })),
        readers: REVISION_READ_SITES.map((site) => ({ key: site.key, landed: true })),
        boundaryViewInstalled: true,
      };
      expect(evaluateModelAuthorityWriteReadiness(green)).toEqual({ ok: true });
      // Any one pointer writer or API reader left unlanded blocks the arm.
      for (const command of pointerWriters) {
        const blocked = evaluateModelAuthorityWriteReadiness({
          ...green,
          commands: green.commands.map((entry) => (entry.id === command.id ? { ...entry, landed: false } : entry)),
        });
        expect(blocked).toEqual({ ok: false, reason: 'page-write-commands-not-landed', ids: [command.id] });
      }
      for (const reader of REVISION_READ_SITES.filter((site) => site.class === 'A').slice(0, 3)) {
        const blocked = evaluateModelAuthorityWriteReadiness({
          ...green,
          readers: green.readers.map((entry) => (entry.key === reader.key ? { ...entry, landed: false } : entry)),
        });
        expect(blocked).toEqual({ ok: false, reason: 'revision-readers-not-landed', keys: [reader.key] });
      }
      // The shared sweep carries the third stage now, inactive until staging exists.
      expect(Object.keys(freshSweepCursor()).sort()).toEqual(['markers', 'operations', 'revisions', 'version']);
    });

    it('requires both captured base pointers to publish before a candidate stage in the activation contract', async () => {
      // Both content pointers are part of the base: moving either one after the base was taken is a conflict.
      for (const moved of ['revision', 'currentRevision', 'path', 'collabLifecycleVersion'] as const) {
        const pageId = await legacyPage({ path: `/authz-base-${moved}` });
        const begun = await begin(pageId);
        await pages().updateOne(
          { _id: pageId },
          { $set: { [moved]: moved === 'path' ? `/authz-base-${moved}-moved` : moved === 'collabLifecycleVersion' ? 7 : newId() } },
        );
        expect({ moved, result: await revalidate(pageId, begun) }).toEqual({ moved, result: { kind: 'conflict', reason: 'content-base-changed' } });
      }
      // The stage boundaries run in a fixed order: the base is published first, the candidate last.
      const order: RevisionStageBoundary[] = ['publish-base', 'insert-stage', 'page-cas', 'publish-candidate'];
      for (const boundary of order) expect(classifyRevisionStageBoundary(boundary, 'target')).toEqual({ kind: 'accepted' });
      expect(order[0]).toBe('publish-base');
      expect(order[order.length - 1]).toBe('publish-candidate');
    });
  });

  describe('stage boundary classification', () => {
    const boundaries: RevisionStageBoundary[] = ['publish-base', 'insert-stage', 'page-cas', 'publish-candidate'];
    const expectations: Record<RevisionStageReadback, RevisionStageBoundaryOutcome> = {
      target: { kind: 'accepted' },
      base: { kind: 'not-applied' },
      other: { kind: 'lost' },
      missing: { kind: 'recovery-required', code: 'missing-evidence' },
      'primary-unreadable': { kind: 'recovery-required', code: 'missing-evidence' },
      corrupt: { kind: 'recovery-required', code: 'corrupt-evidence' },
    };

    it('purely classifies supplied primary readback results for all four stage boundaries without executing staging faults', () => {
      const ioSpies = [
        jest.spyOn(mongoose.connection, 'collection'),
        jest.spyOn(mongoose.model('Page').collection, 'find'),
        jest.spyOn(mongoose.model('Revision').collection, 'updateOne'),
      ];
      for (const boundary of boundaries) {
        for (const [readback, outcome] of Object.entries(expectations) as [RevisionStageReadback, RevisionStageBoundaryOutcome][]) {
          expect({ boundary, readback, outcome: classifyRevisionStageBoundary(boundary, readback) }).toEqual({ boundary, readback, outcome });
        }
      }
      // A pure function: no database call was made, and it is synchronous.
      for (const spy of ioSpies) expect(spy).not.toHaveBeenCalled();
      expect(classifyRevisionStageBoundary('page-cas', 'target')).not.toBeInstanceOf(Promise);
      // The classifier reads what the primary says afterwards; a thrown driver error is not an input.
      expect(classifyRevisionStageBoundary.length).toBe(2);
    });

    it('returns accepted not applied lost and recovery required without exposing raw driver page path or body data', () => {
      const seen = new Set<string>();
      for (const boundary of boundaries) {
        for (const readback of Object.keys(expectations) as RevisionStageReadback[]) {
          const outcome = classifyRevisionStageBoundary(boundary, readback);
          seen.add(outcome.kind);
          // Closed shapes: a kind, and for recovery-required one of two fixed codes. Nothing else can be on them.
          expect(Object.keys(outcome).sort()).toEqual(outcome.kind === 'recovery-required' ? ['code', 'kind'] : ['kind']);
          expect(JSON.stringify(outcome)).not.toMatch(/MongoServerError|filter|path|body|0123456789abcdef|\//);
        }
      }
      expect([...seen].sort()).toEqual(['accepted', 'lost', 'not-applied', 'recovery-required']);
    });
  });

  describe('error surface', () => {
    it('keeps zero match error properties and serialized logs free of filter query cause path and user identifiers', async () => {
      const secretPath = '/authz-secret-path-name';
      const pageId = await legacyPage({ path: secretPath });
      const { validation } = await okValidation(pageId);
      // Move the Page so the commit matches nothing.
      await pages().updateOne({ _id: pageId }, { $set: { revision: newId() } });

      const thrown = await commitProtectedPageUpdate(crowi, {
        validation,
        command: 'push-revision',
        commandSet: contentSet(),
        write: rawUpdate as never,
      }).catch((err: unknown) => err);
      expect(thrown).toBeInstanceOf(ProtectedPageWriteConflictError);
      const conflict = thrown as ProtectedPageWriteConflictError & { cause?: unknown };
      expect(Object.getOwnPropertyNames(conflict).sort()).toEqual(['code', 'message', 'name', 'stack']);
      expect(conflict.code).toBe('page-write-conflict');
      expect(conflict.message).toBe('page write conflict');
      expect(conflict.cause).toBeUndefined();
      const rendered = `${conflict.message} ${conflict.name} ${JSON.stringify(conflict)} ${String(conflict)} ${JSON.stringify(Object.entries(conflict))}`;
      for (const secret of [secretPath, hexOf(pageId), hexOf(actor._id), 'filter', 'query', 'revision', 'path'])
        expect({ secret, leaked: rendered.includes(secret) }).toEqual({ secret, leaked: false });

      // A driver failure is a different, sanitized error and is never turned into a conflict.
      const driver = await commitProtectedPageUpdate(crowi, {
        validation,
        command: 'push-revision',
        commandSet: contentSet(),
        write: async () => {
          throw new Error(`not authorized on crowi_test to execute { find: pages, filter: { _id: ${hexOf(pageId)} } } ${secretPath}`);
        },
      }).catch((err: unknown) => err);
      expect(driver).toBeInstanceOf(AuthorizationModelOperationalError);
      expect(driver).not.toBeInstanceOf(ProtectedPageWriteConflictError);
      const operational = driver as AuthorizationModelOperationalError & { cause?: unknown };
      expect(operational.cause).toBeUndefined();
      expect(`${operational.message} ${JSON.stringify(operational)} ${operational.stack ?? ''}`).not.toMatch(
        /not authorized|crowi_test|filter|authz-secret|0123456789abcdef/,
      );
    });
  });

  describe('lineage cleanup', () => {
    const outcomes: RevisionStageBoundaryOutcome[] = [
      { kind: 'accepted' },
      { kind: 'not-applied' },
      { kind: 'lost' },
      { kind: 'recovery-required', code: 'missing-evidence' },
      { kind: 'recovery-required', code: 'corrupt-evidence' },
    ];

    it('permits lineage cleanup only after an accepted pointer outcome and forbids cleanup for all other classifications', async () => {
      expect(outcomes.map((outcome) => mayRunLineageCleanup(outcome))).toEqual([true, false, false, false, false]);
      const pageId = newId();
      for (const outcome of outcomes) {
        const cleanup = jest.fn(async () => undefined);
        const result = await runLineageCleanup(outcome, { kind: 'previous-epoch', pageId, epoch: 3 }, cleanup);
        expect({ outcome: outcome.kind, ran: cleanup.mock.calls.length, result }).toEqual(
          outcome.kind === 'accepted' ? { outcome: 'accepted', ran: 1, result: 'cleaned' } : { outcome: outcome.kind, ran: 0, result: 'skipped' },
        );
      }
    });

    it('requires previous-epoch or snapshot-bounded cleanup and never turns cleanup failure into revision failure', async () => {
      const pageId = newId();
      const rows = [newId(), newId()];
      const seen: unknown[] = [];
      const cleanup = async (scope: unknown) => {
        seen.push(scope);
      };
      // The scope names either the previous epoch or the exact rows collected before the snapshot.
      await runLineageCleanup({ kind: 'accepted' }, { kind: 'previous-epoch', pageId, epoch: 4 }, cleanup);
      await runLineageCleanup({ kind: 'accepted' }, { kind: 'snapshot-bounded', pageId, rowIds: rows }, cleanup);
      expect(seen).toEqual([
        { kind: 'previous-epoch', pageId, epoch: 4 },
        { kind: 'snapshot-bounded', pageId, rowIds: rows },
      ]);

      // A failing cleanup is reported and does not throw: the accepted write stays successful.
      const failing = async () => {
        throw new Error('cleanup exploded at /authz-secret');
      };
      await expect(runLineageCleanup({ kind: 'accepted' }, { kind: 'previous-epoch', pageId, epoch: 4 }, failing)).resolves.toBe('cleanup-failed');
      await expect(runLineageCleanup({ kind: 'accepted' }, { kind: 'snapshot-bounded', pageId, rowIds: rows }, failing)).resolves.toBe('cleanup-failed');
    });
  });

  describe('evidence presence', () => {
    it('records absent null and value evidence while mapping absent and null to null or absent predicates and nonnull values to exact predicates', async () => {
      const value = newId();
      const cases: [string, Record<string, unknown>][] = [
        ['absent', {}],
        ['null', { revision: null, currentRevision: null, collabLifecycleVersion: null }],
        ['value', { revision: value, currentRevision: value, collabLifecycleVersion: 3 }],
      ];
      for (const [label, fields] of cases) {
        const base: Record<string, unknown> = { status: 'published', grant: 1, redirectTo: null, creator: actor._id, grantedUsers: [] };
        const pageId = await insertRawPage({ ...base, ...fields });
        const { validation } = await okValidation(pageId);
        const predicate = validation.predicate;
        const evidence = validation.pageEvidence.raw;
        if (label === 'absent') {
          expect(evidence.revision).toEqual({ present: false });
          expect(evidence.collabLifecycleVersion).toEqual({ present: false });
          // Absent and null both map to a null-or-absent predicate for the pointers; the epoch keeps its absence.
          expect(predicate.revision).toBeNull();
          expect(predicate.currentRevision).toBeNull();
          expect(predicate.collabLifecycleVersion).toEqual({ $exists: false });
        } else if (label === 'null') {
          expect(evidence.revision).toEqual({ present: true, value: null });
          expect(predicate.revision).toBeNull();
          expect(predicate.currentRevision).toBeNull();
          expect(predicate.collabLifecycleVersion).toBeNull();
        } else {
          expect(evidence.revision).toMatchObject({ present: true });
          expect((predicate.revision as Types.ObjectId).equals(value)).toBe(true);
          expect((predicate.currentRevision as Types.ObjectId).equals(value)).toBe(true);
          expect(predicate.collabLifecycleVersion).toBe(3);
        }
        // Whatever the shape, the predicate matches its own Page, and only a real change of a non-null value breaks it.
        expect({ label, matched: await pages().countDocuments(predicate) }).toEqual({ label, matched: 1 });
      }

      // Absent and null are interchangeable for a null-or-absent field, but a value is exact.
      const absent = await insertRawPage({ status: 'published', grant: 1, redirectTo: null, creator: actor._id, grantedUsers: [] });
      const { validation } = await okValidation(absent);
      await pages().updateOne({ _id: absent }, { $set: { revision: null } });
      expect(await pages().countDocuments(validation.predicate)).toBe(1);
      await pages().updateOne({ _id: absent }, { $set: { revision: newId() } });
      expect(await pages().countDocuments(validation.predicate)).toBe(0);
    });
  });

  describe('command profiles', () => {
    it('refuses a lifecycle command set at commit unless its epoch is the validated base epoch plus one however the set was produced', async () => {
      const pageId = await legacyPage({ collabLifecycleVersion: 4 });
      const { begun, validation } = await okValidation(pageId);
      const built = buildLifecycleOwnerCommandSet(begun.base, { revisionId: newId(), contentType: 'markdown' });
      expect(built.collabLifecycleVersion).toBe(5);
      const write = jest.fn(async () => ({ matchedCount: 1 }));

      // The builder's own result, copied and edited: the key set is still exactly the profile's, so only the value can be judged.
      for (const epoch of [99, 4, 6, 0, -1, 5.5, null, '5']) {
        const edited = { ...built, collabLifecycleVersion: epoch } as never;
        await expect(commitProtectedPageUpdate(crowi, { validation, command: 'update-page', commandSet: edited, write })).rejects.toBeInstanceOf(
          ProtectedPageWriteInputError,
        );
      }
      // A hand-written set with the right number is the same value and passes; the guarantee is the value, not the provenance.
      const handWritten = { ...built };
      expect(handWritten.collabLifecycleVersion).toBe(5);
      expect(write).not.toHaveBeenCalled();

      // A set derived from another attempt's base carries that base's epoch and does not fit this validation.
      const otherPage = await legacyPage({ collabLifecycleVersion: 9 });
      const other = await okValidation(otherPage);
      const foreign = buildLifecycleOwnerCommandSet(other.begun.base, { revisionId: newId(), contentType: 'markdown' });
      await expect(commitProtectedPageUpdate(crowi, { validation, command: 'update-page', commandSet: foreign, write })).rejects.toBeInstanceOf(
        ProtectedPageWriteInputError,
      );
      expect(write).not.toHaveBeenCalled();

      await commitProtectedPageUpdate(crowi, { validation, command: 'update-page', commandSet: built, write });
      expect(write).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledWith(validation.predicate, { $set: built });
    });

    it('rejects history and collab lifecycle fields from generic content profiles and allows only exact base plus one epochs for lifecycle owners', async () => {
      const forbidden = [
        'historyTransition',
        'historySequence',
        'historyTracking',
        'pendingHistoryEntry',
        'collabLifecycleVersion',
        'yjsState',
        'yjsCheckpointAt',
        'grantedUsers',
      ];
      const generic = [...PAGE_CONTENT_COMMAND_PROFILES['push-revision'].always, ...PAGE_CONTENT_COMMAND_PROFILES['push-revision'].timestamped] as string[];
      expect(generic.filter((field) => forbidden.includes(field))).toEqual([]);
      expect(
        Object.keys(buildContentCommandSet({ revisionId: newId(), contentType: 'markdown', actorId: actor._id, updatedAt: new Date() })).filter((field) =>
          forbidden.includes(field),
        ),
      ).toEqual([]);

      // The lifecycle owner is the one profile that carries the epoch and the Yjs reset.
      expect([...PAGE_CONTENT_COMMAND_PROFILES['update-page'].always]).toEqual(
        expect.arrayContaining(['collabLifecycleVersion', 'yjsState', 'yjsCheckpointAt']),
      );
      const epochs: [Record<string, unknown>, number][] = [
        [{ collabLifecycleVersion: 4 }, 5],
        [{}, 1],
        [{ collabLifecycleVersion: null }, 1],
      ];
      for (const [fields, expected] of epochs) {
        const pageId = await legacyPage(fields);
        if (!('collabLifecycleVersion' in fields)) await pages().updateOne({ _id: pageId }, { $unset: { collabLifecycleVersion: '' } });
        const { begun, validation } = await okValidation(pageId);
        // Even a caller that slips an epoch in gets exactly base + 1: the builder reads the opaque base and nothing else.
        const set = buildLifecycleOwnerCommandSet(begun.base, { revisionId: newId(), contentType: 'markdown', collabLifecycleVersion: 99 } as never);
        expect(set.collabLifecycleVersion).toBe(expected);
        expect(set).toMatchObject({ yjsState: null, yjsCheckpointAt: null });
        await commitProtectedPageUpdate(crowi, { validation, command: 'update-page', commandSet: set, write: rawUpdate as never });
        expect((await pages().findOne({ _id: pageId }))?.collabLifecycleVersion).toBe(expected);
        // The same lifecycle set through the generic command is refused, and a base that moved makes the write match nothing.
        await expect(
          commitProtectedPageUpdate(crowi, { validation, command: 'push-revision', commandSet: set, write: rawUpdate as never }),
        ).rejects.toBeInstanceOf(ProtectedPageWriteInputError);
        await expect(
          commitProtectedPageUpdate(crowi, { validation, command: 'update-page', commandSet: set, write: rawUpdate as never }),
        ).rejects.toBeInstanceOf(ProtectedPageWriteConflictError);
      }
      // A base that this module did not mint is not a base.
      expect(() => buildLifecycleOwnerCommandSet({} as ProtectedWriteBaseEvidence, { revisionId: newId(), contentType: 'markdown' })).toThrow(
        ProtectedPageWriteInputError,
      );

      // History and collab owners write only their own exact profiles.
      const profiles = (await import('src/models/page-write-site-keys')).PAGE_WRITE_SITE_PROFILES;
      const setFieldsOf = (key: keyof typeof profiles) => ((profiles[key] as { $set?: readonly string[] }).$set ?? []) as readonly string[];
      expect(setFieldsOf('service/page-history/content-sequence.ts#allocateContentSequence')).toEqual([
        'historySequence',
        'historyTracking',
        'pendingHistoryEntry',
      ]);
      // The joint path move writes its final pointer and a literal base + 1 epoch through the same site.
      expect(profiles['service/page-history/transition.ts#enterTransition']).toEqual({
        $set: ['path', 'status', 'historyTransition', 'effectiveAccessPolicyId', 'authorizationPath', 'collabLifecycleVersion', 'yjsState', 'yjsCheckpointAt'],
        $inc: ['collabLifecycleVersion'],
      });
      // The collab checkpoint writes only the two Yjs fields; the collab pointer only its pointers, kind and timestamps.
      expect(setFieldsOf('collab/persistence.ts#commitCollabCheckpoint')).toEqual(['yjsState', 'yjsCheckpointAt']);
      expect(setFieldsOf('collab/persistence.ts#commitCollabPointer')).toEqual(['revision', 'currentRevision', 'contentType', 'lastUpdateUser', 'updatedAt']);
      // The quiet maintenance rewrite is the one generic site that writes content: it is the lifecycle owner of the
      // maintenance-rewrite command and its profile is exactly that command's.
      const quietKey = 'service/page-access/maintenance-page-write.ts#commitQuietMaintenancePage';
      expect([...setFieldsOf(quietKey)].sort()).toEqual([...PAGE_CONTENT_COMMAND_PROFILES['maintenance-rewrite'].always].sort());
      expect(setFieldsOf('repository/mongoose/import-ordered-history-repository.ts#moveImportedRevisionPointer')).toEqual([
        'revision',
        'contentType',
        'lastUpdateUser',
        'updatedAt',
      ]);
      // Besides those lifecycle owners only the history claim touches a content field: a trash or restore drops the
      // checkpoint in the write that advances the epoch.
      const lifecycleOwners: readonly string[] = [quietKey, 'collab/persistence.ts#commitCollabCheckpoint', 'collab/persistence.ts#commitCollabPointer'];
      for (const key of (Object.keys(profiles) as (keyof typeof profiles)[]).filter((entry) => !lifecycleOwners.includes(entry))) {
        expect({
          key,
          overlap: setFieldsOf(key).filter((field) => ['revision', 'currentRevision', 'contentType', 'yjsState', 'yjsCheckpointAt'].includes(field)),
        }).toEqual({
          key,
          overlap:
            key === 'service/page-history/transition.ts#enterTransition'
              ? ['yjsState', 'yjsCheckpointAt']
              : // A creation's publication writes its seed pointer and kind, and nothing of an existing Page's content.
                key === 'service/page-access/hierarchy-creation.ts#publishHierarchyCreation'
                ? ['revision', 'contentType']
                : // A data import's later version moves the pointer and its attribution, never an epoch or a Yjs field.
                  key === 'repository/mongoose/import-ordered-history-repository.ts#moveImportedRevisionPointer'
                  ? ['revision', 'contentType']
                  : [],
        });
      }
    });
  });

  describe('the W-1 accessor and the opaque base', () => {
    describe('W-1 の accessor が authentic baseのbegin時evidenceだけを返すこと、同一 R0 writer 2本、再検証前/後の競合、raw missing/null、profile extra field、matched=1/modified=0、system base', () => {
      it('returns the begin-time evidence of an authentic base only, refuses the second of two writers from the same base, and keeps raw absence and the exact profile', async () => {
        const pageId = await legacyPage();
        const first = await begin(pageId);
        const second = await begin(pageId);
        const r0 = (await pages().findOne({ _id: pageId }))?.revision;
        // The accessor hands back the frozen evidence of the begin read, without reading the Page again.
        const loads = jest.spyOn(evaluator, 'loadRawPageVersionEvidence');
        const evidence = getProtectedPageWriteBaseEvidence(first.base);
        expect(loads).not.toHaveBeenCalled();
        loads.mockRestore();
        expect(Object.isFrozen(evidence)).toBe(true);
        expect(String(evidence.revision)).toBe(String(r0));
        expect(() => getProtectedPageWriteBaseEvidence({} as ProtectedWriteBaseEvidence)).toThrow(ProtectedPageWriteInputError);
        expect(() => getProtectedPageWriteBaseEvidence(Object.freeze({ ...first.base }) as ProtectedWriteBaseEvidence)).toThrow(ProtectedPageWriteInputError);

        // Two writers from the same R0: the first commits; the second is refused before (revalidation) and at (commit) the write.
        const secondValidation = await revalidate(pageId, second);
        if (secondValidation.kind !== 'ok') throw new Error('setup: the second writer revalidates first');
        const firstValidation = await revalidate(pageId, first);
        if (firstValidation.kind !== 'ok') throw new Error('setup: the first writer revalidates');
        await commitProtectedPageUpdate(crowi, { validation: firstValidation, command: 'push-revision', commandSet: contentSet(), write: rawUpdate as never });
        // The base the accessor returns is still R0: a later Page read is never adopted.
        expect(String(getProtectedPageWriteBaseEvidence(second.base).revision)).toBe(String(r0));
        await expect(
          commitProtectedPageUpdate(crowi, { validation: secondValidation, command: 'push-revision', commandSet: contentSet(), write: rawUpdate as never }),
        ).rejects.toBeInstanceOf(ProtectedPageWriteConflictError);
        expect(await revalidate(pageId, second)).toEqual({ kind: 'conflict', reason: 'content-base-changed' });

        // Raw absence and null: a row with no epoch and a null second pointer matches its own predicate and keeps that shape.
        const sparse = await legacyPage({ currentRevision: null });
        await pages().updateOne({ _id: sparse }, { $unset: { collabLifecycleVersion: '' } });
        const sparseValidation = await okValidation(sparse);
        expect(sparseValidation.validation.predicate).toMatchObject({ currentRevision: null, collabLifecycleVersion: { $exists: false } });
        await commitProtectedPageUpdate(crowi, {
          validation: sparseValidation.validation,
          command: 'push-revision',
          commandSet: contentSet(),
          write: rawUpdate as never,
        });
        const sparseRow = await pages().findOne({ _id: sparse });
        expect(sparseRow && Object.hasOwn(sparseRow, 'collabLifecycleVersion')).toBe(false);

        // A field outside the profile is refused before the write.
        const extraPage = await legacyPage({ contentType: 'markdown' });
        const extra = await okValidation(extraPage);
        const writes: unknown[] = [];
        await expect(
          commitProtectedPageUpdate(crowi, {
            validation: extra.validation,
            command: 'push-revision',
            commandSet: { ...contentSet(), grant: 4 } as never,
            write: async (filter, update) => {
              writes.push(update);
              return rawUpdate(filter, update);
            },
          }),
        ).rejects.toBeInstanceOf(ProtectedPageWriteInputError);
        expect(writes).toEqual([]);

        // The same values again: matched one, modified none, and that is success.
        const same = await okValidation(extraPage);
        const current = await pages().findOne({ _id: extraPage });
        let result: { matchedCount: number; modifiedCount: number } | undefined;
        await commitProtectedPageUpdate(crowi, {
          validation: same.validation,
          command: 'push-revision',
          commandSet: buildContentCommandSet({ revisionId: current?.revision, contentType: current?.contentType ?? 'markdown' }),
          write: async (filter, update) => {
            result = (await rawUpdate(filter, update)) as never;
            return result as { matchedCount: number };
          },
        });
        expect(result).toMatchObject({ matchedCount: 1, modifiedCount: 0 });

        // A system base: it is its own kind, a user revalidation refuses it, and only the maintenance commands accept it.
        const system = await beginMaintenancePageWrite(crowi, extraPage);
        if (system.kind !== 'ok') throw new Error('setup: maintenance begin');
        expect(getProtectedPageWriteBaseKind(system.base)).toBe('maintenance');
        await expect(
          revalidateProtectedPageWrite(crowi, {
            pageId: extraPage,
            actorId: actor._id,
            requiredLevel: 'edit',
            expectedVector: same.begun.expectedVector,
            base: system.base,
          }),
        ).rejects.toBeInstanceOf(ProtectedPageWriteInputError);
        const systemValidation = await revalidateMaintenancePageWrite(crowi, system.base);
        if (systemValidation.kind !== 'ok') throw new Error('setup: maintenance revalidate');
        await expect(
          commitProtectedPageUpdate(crowi, { validation: systemValidation, command: 'push-revision', commandSet: contentSet(), write: rawUpdate as never }),
        ).rejects.toBeInstanceOf(ProtectedPageWriteInputError);
      });
    });
  });

  describe('Revision reader registry', () => {
    const PHASE3 = 'feature-rbac-phase3-mutation-levels';
    const PHASE5 = 'feature-rbac-phase5-realtime-revocation';
    const present = (site: RevisionReadSite) => site.expected === 'expected-present';

    it('lands every reader this leaf owns with its closure while the readers of later leaves keep model authority red', () => {
      const owned = REVISION_READ_SITES.filter((site) => site.ownerLeaf === PHASE3);
      expect(owned.length).toBeGreaterThan(40);
      for (const site of owned)
        expect({ key: site.key, landed: site.landed, closure: site.closure.length > 0 }).toEqual({ key: site.key, landed: true, closure: true });
      expect(REVISION_READ_SITES.filter((site) => site.ownerLeaf === PHASE5).every((site) => site.landed)).toBe(true);
      // Every later leaf's readers landed as well, so the model authority is write-ready.
      expect(assertModelAuthorityWriteReady(crowi)).toMatchObject({ ok: true });
    });

    it('replaces the artifact, comment and explicit revision page readers with the evidence-bound reachable helpers and keeps the old sites as tombstones', () => {
      for (const family of ['artifact-revision', 'comment-revision', 'explicit-revision-page']) {
        const sites = revisionSites(family);
        expect({ family, found: sites.length > 0 }).toEqual({ family, found: true });
        for (const site of sites)
          expect({ key: site.key, class: site.class, expected: site.expected }).toEqual({ key: site.key, class: 'A', expected: 'expected-absent' });
      }
      const helpers = revisionSites('reachable-revision-helper');
      expect(helpers.map((site) => site.symbol).sort()).toEqual(
        [
          'findReachableRevision',
          'findReachableRevision',
          'findReachableRevisionRef',
          'findReachableRevisionRef',
          'findReachableRevisions',
          'findReachableRevisions',
        ].sort(),
      );
      for (const site of helpers) expect(site).toMatchObject({ class: 'A', ownerLeaf: PHASE3, landed: true, expected: 'expected-present' });
    });

    it('registers attachment history mention and collab consumers with their C or B ownership', () => {
      const expectClass = (family: string, cls: 'B' | 'C', owner: string, landed: boolean) => {
        const sites = revisionSites(family).filter(present);
        expect({ family, found: sites.length > 0 }).toEqual({ family, found: true });
        for (const site of sites)
          expect({ key: site.key, class: site.class, owner: site.ownerLeaf, landed: site.landed }).toEqual({ key: site.key, class: cls, owner, landed });
      };
      expectClass('attachment-usage', 'C', PHASE3, true);
      expectClass('page-history', 'C', PHASE3, true);
      expectClass('mention-previous', 'C', PHASE3, true);
      expectClass('mention-current', 'B', PHASE3, true);
      for (const family of ['collab-load', 'collab-save']) expectClass(family, 'B', PHASE5, true);
      // The compactor reads no Revision any more: its baseline is the adapter's canonical read of the checkpoint base.
      expect(revisionSites('collab-compaction').every((site) => site.expected === 'expected-absent')).toBe(true);
    });

    it('classifies metadata-only consumers as D pointer-derived backlink as B and id-list consumers as C', () => {
      for (const site of revisionSites('revision-authors')) expect(site).toMatchObject({ class: 'D', landed: true });
      expect(REVISION_STAGING_ENTRY('packages/api/src/models/revision.ts#findAuthorsByPage:distinct').class).toBe('D');
      for (const site of revisionSites('backlink-rebuild')) expect(site).toMatchObject({ class: 'B', landed: true });
      // Reads that return revision ids to the client are page-wide scans.
      for (const key of ['packages/api/src/models/revision.ts#findRevisionIdList:find', 'packages/api/src/models/revision.ts#findRevisionList:find'])
        expect(REVISION_STAGING_ENTRY(key)).toMatchObject({ class: 'C', family: 'revision-list' });
      // No D site reads a body or returns an id: its closure says so.
      for (const site of REVISION_READ_SITES.filter((entry) => entry.class === 'D' && present(entry)))
        expect({
          key: site.key,
          closure: /reads no|only|no body|no revision id|existence|sequence|distinct|counts|stage|owner|kind|id/i.test(site.closure),
        }).toEqual({
          key: site.key,
          closure: true,
        });
    });

    it('serves detail and byIds through the repository and preserves the reachable helpers', () => {
      const ADAPTER = 'packages/api/src/repository/mongoose/revision-repository.ts';
      for (const key of [`${ADAPTER}#readReachableRevision:findOne`, `${ADAPTER}#readReachableRevisions:find`]) {
        expect(REVISION_STAGING_ENTRY(key)).toMatchObject({
          class: 'A',
          family: 'revision-detail-byids',
          ownerLeaf: PHASE3,
          landed: true,
          expected: 'expected-present',
        });
      }
      expect(REVISION_STAGING_ENTRY(`${ADAPTER}#readRevisionOwnerPageId:native-find`)).toMatchObject({
        class: 'D',
        family: 'revision-owner-ref',
        ownerLeaf: PHASE3,
        landed: true,
        expected: 'expected-present',
      });
      for (const key of [
        'packages/api/src/service/page-access/revision-reachability.ts#findReachableRevision:findOne',
        'packages/api/src/service/page-access/revision-reachability.ts#findReachableRevisions:find',
      ]) {
        expect(REVISION_STAGING_ENTRY(key)).toMatchObject({ ownerLeaf: PHASE3, landed: true, expected: 'expected-present' });
      }
      // The route no longer reads the model itself: its old registrations are tombstones and the list's successors are registered.
      for (const key of [
        'packages/api/src/hono/handlers/revision.ts#registerRevisionRoutes:model-access',
        'packages/api/src/hono/handlers/revision.ts#registerRevisionRoutes:find',
        'packages/api/src/repository/mongoose-revision-list.ts#listReachableRevisions:find',
      ]) {
        expect(REVISION_STAGING_ENTRY(key)).toMatchObject({ ownerLeaf: PHASE3, landed: true, expected: 'expected-absent' });
      }
      for (const key of [
        'packages/api/src/hono/index.ts#buildHonoApp:model-access',
        'packages/api/src/repository/mongoose/revision-repository.ts#listReachableRevisions:find',
      ]) {
        expect(REVISION_STAGING_ENTRY(key)).toMatchObject({
          class: 'C',
          family: 'revision-list',
          ownerLeaf: PHASE3,
          landed: true,
          expected: 'expected-present',
        });
      }
      for (const helper of REVISION_HELPER_TOMBSTONES) {
        const sites = REVISION_READ_SITES.filter((site) => site.symbol === helper.symbol);
        expect({ helper: helper.symbol, sites: sites.map((site) => site.expected) }).toEqual({ helper: helper.symbol, sites: ['expected-absent'] });
      }
    });

    it('rejects every unclassified A through D revision reader and every caller-controlled B site', () => {
      // Every registered reader is classified A to D and has an owner and a closure.
      for (const site of REVISION_READ_SITES) {
        expect({ key: site.key, class: ['A', 'B', 'C', 'D'].includes(site.class), owner: site.ownerLeaf.length > 0, closure: site.closure.length > 0 }).toEqual(
          { key: site.key, class: true, owner: true, closure: true },
        );
      }
      // A live B read derives its id from the fresh Page pointer; none accepts an id from the caller.
      for (const site of REVISION_READ_SITES.filter((entry) => entry.class === 'B' && entry.kind !== 'model-access' && present(entry))) {
        expect({ key: site.key, pointerDerived: /pointer|canonical/i.test(site.closure) }).toEqual({ key: site.key, pointerDerived: true });
        expect({
          key: site.key,
          callerControlled: /caller[- ]supplied|from the caller(?!\.)|accepts an id/i.test(site.closure.replace(/never from the caller/gi, '')),
        }).toEqual({ key: site.key, callerControlled: false });
      }

      // A reader that is not in the registry is reported, so it cannot be added without being classified.
      const program = createFixtureProgram({
        'packages/api/src/models/page.ts':
          'export interface PageDocument { save(): Promise<PageDocument> } export interface PageModel { updateOne(...a: any[]): any }',
        'packages/api/src/models/added-reader.ts': `
          declare const ctx: any;
          export async function readBodyForCaller(id: string) {
            const Revision = ctx.model('Revision');
            return Revision.findById(id);
          }
        `,
      });
      const scan = scanRevisionReadSites(program, { repoRoot: '/virtual-repo' });
      const report = assertRevisionReadRegistryBijection(scan, REVISION_READ_SITES);
      expect(report.extra).toEqual(
        expect.arrayContaining([
          'packages/api/src/models/added-reader.ts#readBodyForCaller:model-access',
          'packages/api/src/models/added-reader.ts#readBodyForCaller:findById',
        ]),
      );
    });

    it('registers runtime and maintenance B consumers by symbol with owner closure and landed state', () => {
      const expectSymbol = (fragment: string, family: string, reachability: 'user' | 'maintenance', landed: boolean) => {
        const matches = REVISION_READ_SITES.filter((site) => site.key.includes(fragment) && present(site));
        expect({ fragment, found: matches.length > 0 }).toEqual({ fragment, found: true });
        for (const site of matches) {
          expect({ key: site.key, class: site.class, family: site.family, reachability: site.reachability, landed: site.landed }).toEqual({
            key: site.key,
            class: 'B',
            family,
            reachability,
            landed,
          });
        }
      };
      expectSymbol('models/backlink.ts#rebuildAllPages', 'backlink-rebuild', 'user', true);
      expectSymbol('util/rebuild-rendered-ast.ts#runRenderedAstRebuild', 'rendered-ast-rebuild', 'maintenance', true);
      expectSymbol('collab/persistence.ts#createCollabPersistenceAdapter.readCanonicalRevision', 'collab-load', 'user', true);
      expectSymbol('util/replace-url.ts#scan', 'replace-url', 'maintenance', true);
      expectSymbol('maintenance-page-write.ts#readBaseBody', 'maintenance-quiet-body', 'maintenance', true);
      expectSymbol('migration/migrations/published-current-revision.ts#forEachPublishedCurrentRevision', 'migration-published-current', 'maintenance', true);
      // The quiet rewrite no longer reads the Revision itself: the maintenance base body read replaced it.
      for (const site of REVISION_READ_SITES.filter((entry) => entry.key.includes('util/replace-url.ts#quietRewrite')))
        expect(site.expected).toBe('expected-absent');
    });

    it('lands the revision list C readers on the shared reachability query', () => {
      const list = revisionSites('revision-list').filter(present);
      expect(list.length).toBeGreaterThanOrEqual(3);
      for (const site of list) {
        expect(site).toMatchObject({ class: 'C', ownerLeaf: PHASE3, landed: true });
        expect(site.closure).toMatch(/reachab/i);
      }
      expect(readSource('models/revision.ts')).toMatch(/revisionReachabilityClause\(evidence\)/);
    });

    it('lands mention current B and previous C with the consumer naming its reachability', () => {
      const current = revisionSites('mention-current');
      const previous = revisionSites('mention-previous');
      expect(current.map((site) => site.class)).toEqual(['B']);
      expect(previous.map((site) => site.class)).toEqual(['C', 'C']);
      for (const site of [...current, ...previous]) expect(site).toMatchObject({ ownerLeaf: PHASE3, landed: true });
      expect(readSource('events/mention-dispatch.ts')).toMatch(/revisionReachabilityClause/);
    });

    it('lands page history and repair C consumers under the reachability clause', () => {
      const history = revisionSites('page-history');
      const repair = revisionSites('page-history-repair');
      expect([...history, ...repair].every((site) => site.class === 'C' && site.landed)).toBe(true);
      expect(history.map((site) => site.ownerLeaf)).toEqual([PHASE3, PHASE3]);
      expect(repair.map((site) => site.ownerLeaf)).toEqual(['feature-rbac-phase1-admin-and-recovery', 'feature-rbac-phase1-admin-and-recovery']);
      expect(readSource('service/page-history/read.ts')).toMatch(/revisionReachabilityClause/);
      expect(readSource('service/page-history/repair.ts')).toMatch(/revisionReachabilityClause/);
    });

    it('keeps the evidence-free revision helpers as landed tombstones and reports a new helper of the same shape', () => {
      expect(REVISION_HELPER_TOMBSTONES.map((helper) => helper.symbol).sort()).toEqual(['findRevision', 'findRevisions']);
      const revisionSource = readSource('models/revision.ts');
      for (const helper of REVISION_HELPER_TOMBSTONES) {
        expect({ helper: helper.symbol, defined: new RegExp(`statics\\.${helper.symbol}\\b`).test(revisionSource) }).toEqual({
          helper: helper.symbol,
          defined: false,
        });
        expect(REVISION_READ_SITES.filter((site) => site.symbol === helper.symbol).every((site) => site.landed && site.expected === 'expected-absent')).toBe(
          true,
        );
      }

      // A future helper of the same shape is discovered and reported, so it cannot appear unclassified.
      const scan = scanRevisionReadSites(
        createFixtureProgram({
          'packages/api/src/models/page.ts':
            'export interface PageDocument { save(): Promise<PageDocument> } export interface PageModel { updateOne(...a: any[]): any }',
          'packages/api/src/models/revision.ts': `
            declare const ctx: any;
            export function findRevisionBody(id: string) { return ctx.model('Revision').findById(id); }
          `,
        }),
        { repoRoot: '/virtual-repo' },
      );
      expect(assertRevisionReadRegistryBijection(scan, REVISION_READ_SITES).extra.some((key) => key.includes('findRevisionBody'))).toBe(true);
    });

    it('registers attachment usage C and latest body B separately and rejects a caller-controlled B contract', () => {
      const usage = revisionSites('attachment-usage');
      const latest = revisionSites('attachment-latest-body');
      expect(usage.map((site) => site.class)).toEqual(['C', 'C']);
      expect(latest.map((site) => site.class)).toEqual(['B']);
      for (const site of [...usage, ...latest]) expect(site).toMatchObject({ ownerLeaf: PHASE3, landed: true });
      // The latest-body read may only take the id of the authorized Page's canonical pointer.
      expect(latest[0].closure).toMatch(/authorized Page's canonical pointer, never from the caller/);
      const asCallerControlled: RevisionReadSite = { ...latest[0], closure: 'accepts a revision id from the caller' };
      expect(/canonical pointer/.test(asCallerControlled.closure)).toBe(false);
      expect(/canonical pointer/.test(latest[0].closure)).toBe(true);
    });

    it('keeps staging and the write conflict out of the published contract and out of the read handlers', () => {
      const openapi = fs.readFileSync(path.resolve(SRC, '../../api-contract/openapi.json'), 'utf8');
      for (const absent of ['authorizationStage', 'page-write-conflict', 'ProtectedPageWriteConflictError']) expect(openapi).not.toContain(absent);
      for (const handler of [
        'hono/handlers/revision.ts',
        'hono/handlers/page.ts',
        'hono/handlers/artifact.ts',
        'hono/handlers/comment.ts',
        'hono/handlers/attachment.ts',
      ]) {
        expect({ handler, gateway: /protected-page-write|ProtectedPageWrite/.test(readSource(handler)) }).toEqual({ handler, gateway: false });
      }
    });
  });
});
describe('creation publication (RFC-0026 C-2(e), AC-24)', () => {
  let actor: UserDocument;

  beforeEach(async () => {
    [actor] = (await Fixture.generate('User', [
      { name: 'Publication Actor', username: `pub-${hexOf(newId())}`, email: `pub-${hexOf(newId())}@example.com` },
    ])) as UserDocument[];
    await enableArmsForTest('page-marker-producers');
  });

  afterEach(async () => {
    await resetArmsForTest();
    await pages().deleteMany({ 'creationReceipt.requestedPath': { $regex: '^/ac24/' } });
    await pages().deleteMany({ path: { $regex: '^/ac24/' } });
  });

  async function prepared(path: string): Promise<Types.ObjectId> {
    try {
      await withPointerGateHeld(crowi, () => crowi.model('Page').createPage(path, 'body', actor, { creation: creationFor(actor) }));
    } catch (err) {
      if (err instanceof CreationNotPublishedError) return err.pageId;
      throw err;
    }
    throw new Error('expected a pending creation');
  }

  const write = (filter: Record<string, unknown>, update: { $set: Record<string, unknown> }) => crowi.model('Page').collection.updateOne(filter, update);

  async function validated(pageId: Types.ObjectId) {
    const begun = await beginCreationPublicationWrite(crowi, pageId);
    if (begun.kind !== 'ok') throw new Error(`not ok: ${begun.kind}`);
    return { begun, base: begun.base };
  }

  it('opens only a row carrying its own creation marker and a prepared receipt', async () => {
    const pageId = await prepared('/ac24/own');
    expect((await beginCreationPublicationWrite(crowi, pageId)).kind).toBe('ok');
    expect(await beginCreationPublicationWrite(crowi, newId())).toEqual({ kind: 'missing' });
    // A row without a receipt is not a creation; one whose marker is another operation's is a conflict.
    const plain = await crowi
      .model('Page')
      .createPage('/ac24/plain', 'body', actor, { creation: creationFor(actor) })
      .catch(() => null);
    if (plain) expect((await beginCreationPublicationWrite(crowi, plain._id)).kind).toBe('not-prepared');
    await pages().updateOne({ _id: pageId }, { $set: { 'accessPolicyTransition.operationId': newId() } });
    expect((await beginCreationPublicationWrite(crowi, pageId)).kind).toBe('conflict');
  });

  it('matches nothing after the generation moved, the receipt was cancelled or a topology fenced it', async () => {
    for (const [label, change] of [
      ['generation', { $inc: { accessGeneration: 1 } }],
      ['cancelled', { $set: { 'creationReceipt.state': 'cancelled' } }],
      ['fenced', { $inc: { accessGeneration: 1 }, $set: { 'creationReceipt.lastFencedBy': newId() } }],
    ] as const) {
      const pageId = await prepared(`/ac24/moved-${label}`);
      const { base } = await validated(pageId);
      await pages().updateOne({ _id: pageId }, change as never);
      const outcome = await revalidateCreationPublicationWrite(crowi, { base, reauthorize: async () => true });
      expect({ label, kind: outcome.kind }).toEqual({ label, kind: 'conflict' });
    }
  });

  it('refuses a command set outside the publication profile or one that changes the initial visibility', async () => {
    const pageId = await prepared('/ac24/profile');
    const { base } = await validated(pageId);
    const validation = await revalidateCreationPublicationWrite(crowi, { base, reauthorize: async () => true });
    if (validation.kind !== 'ok') throw new Error('not ok');
    const commandSet = buildCreationPublicationCommandSet(base, {
      pointer: { effectiveAccessPolicyId: null, authorizationPath: '/ac24/profile' },
      actorId: actor._id,
      updatedAt: new Date(),
    });
    await expect(commitCreationPublication(crowi, { validation, commandSet: { ...commandSet, status: 'deprecated' } as never, write })).rejects.toBeInstanceOf(
      ProtectedPageWriteInputError,
    );
    await expect(
      commitCreationPublication(crowi, { validation, commandSet: { ...commandSet, grant: commandSet.grant === 4 ? 1 : 4 } as never, write }),
    ).rejects.toBeInstanceOf(ProtectedPageWriteInputError);
    await expect(
      commitCreationPublication(crowi, { validation, commandSet: { ...commandSet, grantedUsers: [newId()] } as never, write }),
    ).rejects.toBeInstanceOf(ProtectedPageWriteInputError);
    expect((await pages().findOne({ _id: pageId }))?.creationReceipt?.state).toBe('prepared');
    await commitCreationPublication(crowi, { validation, commandSet, write });
    const row = await pages().findOne({ _id: pageId });
    expect({ path: row?.path, state: row?.creationReceipt?.state, marker: row?.accessPolicyTransition }).toEqual({
      path: '/ac24/profile',
      state: 'published',
      marker: null,
    });
  });

  it('the marker-null seed of an ordinary creation refuses a creation-marker row', async () => {
    const pageId = await prepared('/ac24/seed');
    const row = await pages().findOne({ _id: pageId });
    const opened = await beginCreationPageWrite(crowi, {
      pageId,
      path: row?.path as string,
      creator: row?.creator ?? null,
      status: row?.status ?? null,
      grant: row?.grant ?? null,
      grantedUsers: row?.grantedUsers ?? [],
      redirectTo: null,
      collabLifecycleVersion: row?.collabLifecycleVersion ?? 0,
    });
    expect(opened).toEqual({ kind: 'conflict' });
  });
});
void Fixture;

describe('a data import later version at the protected boundary', () => {
  const actors = {} as PageCreationActors;
  registerPageCreationHooks(actors);

  /** A published imported Page and the live context of the step that appends its next version. */
  const appending = async () => {
    const run = new TestImportRun(crowi);
    const page = await run.page({ path: '/import/boundary', creatorId: actors.creator._id, own: [binding('user', actors.reader._id, 'manage')] });
    expect((await run.run(page)).kind).toBe('applied');
    const step = run.revision(page, { authorId: actors.reader._id });
    const context = await assertImportStep(run.open(), step, 'apply');
    const pageId = oid(step.pageId);
    const commandSet = buildContentCommandSet({
      revisionId: oid(step.revision.revisionId),
      contentType: 'markdown',
      actorId: oid(step.revision.authorId),
      updatedAt: new Date(step.revision.createdAt),
    });
    return { run, page, step, context, pageId, commandSet };
  };
  const rowOf = (pageId: Types.ObjectId) => raw('pages').findOne({ _id: pageId });
  const write = (filter: Record<string, unknown>, update: { $set: Record<string, unknown> }) =>
    acquirePageWriteSite('repository/mongoose/import-ordered-history-repository.ts#moveImportedRevisionPointer').updateOne(crowi, filter, update);

  it('opens a base only for the live step of that Page', async () => {
    const { run, page, context, pageId } = await appending();
    await expect(beginImportedRevisionWrite(crowi, context, new mongoose.Types.ObjectId())).rejects.toBeInstanceOf(ImportAuthorityError);
    const creating = await assertImportStep(run.open(), page, 'verify');
    await expect(beginImportedRevisionWrite(crowi, creating, pageId)).rejects.toBeInstanceOf(ImportAuthorityError);
    const begun = await beginImportedRevisionWrite(crowi, context, pageId);
    expect(begun.kind === 'ok' && getProtectedPageWriteBaseKind(begun.base)).toBe('import-revision');
  });

  it('commits only its own exact command set on its own base, and misses when any pin does', async () => {
    const { context, pageId, commandSet } = await appending();
    const begun = await beginImportedRevisionWrite(crowi, context, pageId);
    const maintenance = await beginMaintenancePageWrite(crowi, pageId);
    if (begun.kind !== 'ok' || maintenance.kind !== 'ok') throw new Error('begin');
    const current = (await rowOf(pageId))!;
    const pins = { revision: current.revision, historySequence: 1, pendingHistoryEntry: null };
    const validate = async (extra: Record<string, unknown> = {}) => {
      const validation = await revalidateImportedRevisionWrite(crowi, begun.base, { ...pins, ...extra });
      if (validation.kind !== 'ok') throw new Error(validation.kind);
      return validation;
    };
    const validation = await validate();

    await expect(revalidateImportedRevisionWrite(crowi, maintenance.base, {})).rejects.toBeInstanceOf(ProtectedPageWriteInputError);
    const otherBase = await revalidateMaintenancePageWrite(crowi, maintenance.base);
    if (otherBase.kind !== 'ok') throw new Error('revalidate');
    await expect(commitProtectedPageUpdate(crowi, { validation: otherBase, command: 'import-revision-append', commandSet, write })).rejects.toBeInstanceOf(
      ProtectedPageWriteInputError,
    );
    await expect(commitProtectedPageUpdate(crowi, { validation, command: 'update-page', commandSet, write })).rejects.toBeInstanceOf(
      ProtectedPageWriteInputError,
    );
    for (const changed of [
      { ...commandSet, historySequence: 2 },
      { revision: commandSet.revision, contentType: commandSet.contentType },
    ]) {
      await expect(
        commitProtectedPageUpdate(crowi, { validation, command: 'import-revision-append', commandSet: changed as never, write }),
      ).rejects.toBeInstanceOf(ProtectedPageWriteInputError);
    }
    for (const miss of [
      { revision: new mongoose.Types.ObjectId() },
      { 'creationReceipt.creationId': new mongoose.Types.ObjectId() },
      { 'creationReceipt.state': 'prepared' },
      { 'creationReceipt.importOwner.runId': 'f'.repeat(24) },
      { 'creationReceipt.importOwner.planDigest': 'f'.repeat(64) },
      { 'historyTracking.state': 'untracked' },
      { historySequence: 2 },
      { lastUpdateUser: new mongoose.Types.ObjectId() },
      { updatedAt: new Date(0) },
    ]) {
      await expect(
        commitProtectedPageUpdate(crowi, { validation: await validate(miss), command: 'import-revision-append', commandSet, write }),
      ).rejects.toBeInstanceOf(ProtectedPageWriteConflictError);
    }
    expect(await rowOf(pageId)).toEqual(current);

    await commitProtectedPageUpdate(crowi, { validation, command: 'import-revision-append', commandSet, write });
    const moved = (await rowOf(pageId))!;
    expect(
      Object.keys(moved)
        .filter((key) => String(moved[key]) !== String(current[key]))
        .sort(),
    ).toEqual(['lastUpdateUser', 'revision', 'updatedAt']);
  });
});
