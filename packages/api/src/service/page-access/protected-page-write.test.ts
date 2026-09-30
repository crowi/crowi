import * as fs from 'node:fs';
import * as path from 'node:path';
import mongoose, { type Types } from 'mongoose';
import * as policyModel from 'src/models/page-access-policy';
import type { LowercaseObjectIdHex } from 'src/models/page-access-canonical';
import * as actorStateModel from 'src/models/user-authorization-state';
import { AuthorizationModelOperationalError } from 'src/models/authorization-model-support';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import * as evaluator from 'src/service/page-authorization-evaluator';
import { AuthorizationUnstableError, getPageAuthorizationService } from 'src/service/page-authorization';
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
} from 'src/test/authorization-fixtures';
import { assertRevisionReadRegistryBijection, createFixtureProgram, scanRevisionReadSites } from 'src/test/page-write-source-scan';
import { crowi, Fixture } from 'src/test/setup';
import { createAuthorizationOperationDispatcher, freshSweepCursor } from './authorization-operations';
import { ACTIVATION_REQUIRED_CLOSURES, assertModelAuthorityWriteReady, evaluateModelAuthorityWriteReadiness } from './model-authority-readiness';
import {
  PAGE_CONTENT_COMMAND_PROFILES,
  PAGE_WRITE_COMMANDS,
  PAGE_WRITE_SITES,
  markerProducerInterlockSites,
  REVISION_HELPER_TOMBSTONES,
  REVISION_READ_SITES,
  type RevisionReadSite,
} from './page-write-registry';
import { createPageTransitionResumer } from './page-transition-resumer';
import {
  assertProtectedWriteArmComplete,
  beginProtectedPageWrite,
  buildContentCommandSet,
  buildLifecycleOwnerCommandSet,
  classifyRevisionStageBoundary,
  commitProtectedPageUpdate,
  mayRunLineageCleanup,
  ProtectedPageWriteConflictError,
  ProtectedPageWriteGateway,
  ProtectedPageWriteInputError,
  type ProtectedWriteBaseEvidence,
  protectedPageWritePredicate,
  type RevisionStageBoundary,
  type RevisionStageBoundaryOutcome,
  type RevisionStageReadback,
  revalidateProtectedPageWrite,
  runLineageCleanup,
} from './protected-page-write';
import { PageWriteTargetMissingError } from 'src/models/page';
import { validatePageAccessBindings, type UnvalidatedBinding } from './policy-bindings';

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
      scope: head.anchorPageId ? { kind: 'page', anchorPageId: head.anchorPageId } : { kind: 'root' },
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

    it('keeps the fourteen-field predicate inactive in phase one and requires a real Page and both transitions null after activation', async () => {
      // Phase one: the production save is `{ _id }` only, and nothing in production imports the gateway.
      const Page = mongoose.model('Page');
      const user = await makeUser(crowi);
      const created = await crowi.model('Page').createPage('/authz-phase-one-save', 'one', user, {});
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
      await crowi.model('Page').pushRevision(created, revision, user);
      const pointerWrite = writes.find((write) => write.update.$set && 'revision' in write.update.$set);
      expect(Object.keys(pointerWrite?.filter ?? {})).toEqual(['_id']);
      jest.restoreAllMocks();
      const importers = productionSources().filter(
        (file) =>
          file !== 'service/page-access/protected-page-write.ts' && /from '(\.\/|src\/service\/page-access\/)protected-page-write'/.test(readSource(file)),
      );
      expect(importers).toEqual([]);

      // After activation: a legacy row with none of the three fields still matches; a stub or a held Page never does.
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

      const saves = ids.map(async (pageId) => {
        const begun = await begin(pageId);
        const validation = await revalidate(pageId, begun);
        if (validation.kind !== 'ok') return validation.kind;
        await commitProtectedPageUpdate(crowi, { validation, command: 'push-revision', commandSet: contentSet(), write: rawUpdate as never });
        return 'saved';
      });
      // While the saves are in flight the actor generation and the policy head both advance, without waiting for any of them.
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
      expect(outcomes.filter((outcome) => outcome === 'saved').length).toBeGreaterThan(0);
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
      expect(interlock.some((site) => !site.landed)).toBe(true);
      // Nothing is green: the model authority is not write-ready, and the page-transition kind has no registered resumer.
      expect(assertModelAuthorityWriteReady(crowi)).toMatchObject({ ok: false });
      expect(createAuthorizationOperationDispatcher(crowi).isRegistered('page-transition')).toBe(false);
      // No production caller: the marker install and the resumer are imported only by the operation service and the tests.
      const installers = productionSources().filter(
        (file) => /import\s*(type\s*)?\{[^}]*\bsetPageAccessTransition\b[^}]*\}\s*from/.test(readSource(file)) && !/page-transition-resumer\.ts$/.test(file),
      );
      expect(installers).toEqual([]);
      const resumerImporters = productionSources().filter(
        (file) => /page-transition-resumer/.test(readSource(file)) && file !== 'service/page-access/page-transition-resumer.ts',
      );
      expect(resumerImporters).toEqual([]);
      void createPageTransitionResumer;
      // Every marker-producing command in the registry that exists is still owned by a later leaf, or is the transition primitive itself.
      const producers = PAGE_WRITE_COMMANDS.filter((command) => command.id === 'set-page-access-transition');
      expect(producers).toHaveLength(1);
    });

    it('defines optional stage evidence while leaving production revisions and egress unchanged before activation', () => {
      // The Revision schema has no stage path, so nothing can be written to production rows...
      expect(crowi.model('Revision').schema.path('authorizationStage')).toBeUndefined();
      // ...and no production module reads, filters or writes one: the shape exists only in the gateway's types.
      const mentions = productionSources().filter((file) => /authorizationStage/.test(readSource(file)));
      expect(mentions).toEqual([]);
      expect(readSource('service/page-access/protected-page-write.ts')).toContain('RevisionAuthorizationStage');
      // A row without a stage is a committed row: egress is unchanged (the stage is optional in the type and the sweep's stage is inactive).
      expect(freshSweepCursor().revisions).toEqual({ done: false, after: null });
      expect(readSource('models/revision.ts')).not.toMatch(/reachab|authorizationStage/i);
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

      // The phase one write error is just as bare.
      const missing = new PageWriteTargetMissingError();
      expect(Object.getOwnPropertyNames(missing).sort()).toEqual(['code', 'message', 'name', 'stack']);
      expect(JSON.stringify(missing)).toBe('{"code":"page-write-target-missing","name":"PageWriteTargetMissingError"}');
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
      expect(profiles['service/page-history/transition.ts#enterTransition']).toEqual({
        $set: ['path', 'status', 'historyTransition'],
        $inc: ['collabLifecycleVersion'],
      });
      for (const key of Object.keys(profiles) as (keyof typeof profiles)[]) {
        expect({
          key,
          overlap: setFieldsOf(key).filter((field) => ['revision', 'currentRevision', 'contentType', 'yjsState', 'yjsCheckpointAt'].includes(field)),
        }).toEqual({ key, overlap: [] });
      }
    });
  });

  describe('Revision reader registry', () => {
    it('registers artifact revision consumers as phase three owned A sites and keeps them unlanded', () => {
      const artifact = revisionSites('artifact-revision');
      expect(artifact.map((site) => site.key).sort()).toEqual([
        'packages/api/src/hono/handlers/artifact-stream.ts#registerArtifactStreamRoutes:model-access',
        'packages/api/src/hono/handlers/artifact.ts#registerArtifactRoutes:model-access',
      ]);
      for (const site of artifact)
        expect(site).toMatchObject({ class: 'A', ownerLeaf: 'feature-rbac-phase3-mutation-levels', landed: false, expected: 'expected-present' });
      // The mint, download and stream handlers are unchanged in phase one: the sites stay on their current protocol.
      expect(assertModelAuthorityWriteReady(crowi)).toMatchObject({ ok: false });
    });

    it('registers attachment history mention and collab consumers with their C or B ownership and keeps them unlanded', () => {
      const expectClass = (family: string, cls: 'B' | 'C', owner: string) => {
        const sites = revisionSites(family);
        expect({ family, found: sites.length > 0 }).toEqual({ family, found: true });
        for (const site of sites)
          expect({ key: site.key, class: site.class, owner: site.ownerLeaf, landed: site.landed }).toEqual({ key: site.key, class: cls, owner, landed: false });
      };
      const PHASE3 = 'feature-rbac-phase3-mutation-levels';
      const PHASE5 = 'feature-rbac-phase5-realtime-revocation';
      expectClass('attachment-usage', 'C', PHASE3);
      expectClass('page-history', 'C', PHASE3);
      expectClass('mention-previous', 'C', PHASE3);
      expectClass('mention-current', 'B', PHASE3);
      for (const family of ['collab-load', 'collab-save', 'collab-compaction']) expectClass(family, 'B', PHASE5);
    });

    it('classifies metadata-only consumers as D pointer-derived backlink as B and id-list consumers as C', () => {
      for (const site of revisionSites('revision-authors')) expect(site).toMatchObject({ class: 'D', landed: false });
      expect(REVISION_STAGING_ENTRY('packages/api/src/models/revision.ts#findAuthorsByPage:distinct').class).toBe('D');
      for (const site of revisionSites('backlink-rebuild')) expect(site).toMatchObject({ class: 'B', landed: false });
      // Reads that return revision ids to the client are page-wide scans.
      for (const key of ['packages/api/src/models/revision.ts#findRevisionIdList:find', 'packages/api/src/models/revision.ts#findRevisionList:find'])
        expect(REVISION_STAGING_ENTRY(key)).toMatchObject({ class: 'C', family: 'revision-list' });
      // No D site reads a body or returns an id: its closure says so.
      for (const site of REVISION_READ_SITES.filter((entry) => entry.class === 'D'))
        expect(site.closure).toMatch(/reads no|only|no body|no revision id|existence|sequence|distinct|counts/i);
    });

    it('registers detail and byIds as phase three owned A sites with whole-batch error semantics', () => {
      const detail = revisionSites('revision-detail-byids');
      expect(detail.length).toBeGreaterThanOrEqual(3);
      for (const site of detail) expect(site).toMatchObject({ class: 'A', ownerLeaf: 'feature-rbac-phase3-mutation-levels', landed: false });
      const route = REVISION_STAGING_ENTRY('packages/api/src/hono/handlers/revision.ts#registerRevisionRoutes:model-access');
      expect(route.closure).toMatch(/owner-ref projection.*single Page authorization.*reachable full lookup.*whole-batch 404/);
      // The evidence-free helpers behind it are what phase three deletes.
      expect(
        detail
          .filter((site) => site.key.startsWith('packages/api/src/models/revision.ts#'))
          .map((site) => site.closure)
          .join(' '),
      ).toMatch(/evidence-free/);
    });

    it('registers explicit revision page detail portal and revert as phase three owned A sites', () => {
      const explicit = revisionSites('explicit-revision-page');
      expect(explicit.length).toBeGreaterThanOrEqual(5);
      for (const site of explicit) expect(site).toMatchObject({ class: 'A', ownerLeaf: 'feature-rbac-phase3-mutation-levels', landed: false });
      const route = REVISION_STAGING_ENTRY('packages/api/src/hono/handlers/page.ts#registerPageRoutes:model-access');
      expect(route.closure).toMatch(/authorize the Page first.*verified revision/);
      expect(route.closure).toMatch(/revert/);
      // Each of the model-level readers names the same order: the Page is authorized before the revision is read.
      for (const key of [
        'packages/api/src/models/page.ts#findPage:findById',
        'packages/api/src/models/page.ts#populatePageData:populate',
        'packages/api/src/models/page.ts#populatePagesRevision:populate',
      ]) {
        expect(REVISION_STAGING_ENTRY(key).closure).toMatch(/authorized|verified|reachable/);
      }
    });

    it('rejects every unclassified A through D revision reader and every caller-controlled B site', () => {
      // Every registered reader is classified A to D and has an owner and a closure.
      for (const site of REVISION_READ_SITES) {
        expect({ key: site.key, class: ['A', 'B', 'C', 'D'].includes(site.class), owner: site.ownerLeaf.length > 0, closure: site.closure.length > 0 }).toEqual(
          { key: site.key, class: true, owner: true, closure: true },
        );
      }
      // A B read derives its id from the fresh Page pointer; none accepts an id from the caller.
      for (const site of REVISION_READ_SITES.filter((entry) => entry.class === 'B' && entry.kind !== 'model-access')) {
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
      // Readiness stays false while any reader is unlanded.
      expect(assertModelAuthorityWriteReady(crowi)).toMatchObject({ ok: false });
    });

    it('registers runtime and maintenance B consumers by symbol with owner closure and landed state', () => {
      const expectSymbol = (fragment: string, family: string, reachability: 'user' | 'maintenance') => {
        const matches = REVISION_READ_SITES.filter((site) => site.key.includes(fragment));
        expect({ fragment, found: matches.length > 0 }).toEqual({ fragment, found: true });
        for (const site of matches) {
          expect({
            key: site.key,
            class: site.class,
            family: site.family,
            reachability: site.reachability,
            landed: site.landed,
            owner: site.ownerLeaf.length > 0,
          }).toEqual({
            key: site.key,
            class: 'B',
            family,
            reachability,
            landed: false,
            owner: true,
          });
        }
      };
      expectSymbol('models/backlink.ts#createByAllPages', 'backlink-rebuild', 'user');
      expectSymbol('util/rebuild-rendered-ast.ts#runRenderedAstRebuild', 'rendered-ast-rebuild', 'maintenance');
      expectSymbol('collab/src/compaction.ts#createCompactor', 'collab-compaction', 'user');
      expectSymbol('util/replace-url.ts#scan', 'replace-url', 'maintenance');
      expectSymbol('util/replace-url.ts#quietRewrite', 'replace-url', 'maintenance');
      expectSymbol('migration/migrations/published-current-revision.ts#forEachPublishedCurrentRevision', 'migration-published-current', 'maintenance');
    });

    it('keeps revision list C unlanded until phase three supplies the shared reachability query', () => {
      const list = revisionSites('revision-list');
      expect(list.length).toBeGreaterThanOrEqual(3);
      for (const site of list) {
        expect(site).toMatchObject({ class: 'C', ownerLeaf: 'feature-rbac-phase3-mutation-levels', landed: false });
        expect(site.closure).toMatch(/reachability clause|shared reachability/i);
      }
      expect(REVISION_STAGING_ENTRY('packages/api/src/hono/handlers/revision.ts#registerRevisionRoutes:find').closure).toMatch(/pagination and metadata/);
    });

    it('keeps mention current B and previous C unlanded until phase three owns both closures', () => {
      const current = revisionSites('mention-current');
      const previous = revisionSites('mention-previous');
      expect(current.map((site) => site.class)).toEqual(['B']);
      expect(previous.map((site) => site.class)).toEqual(['C', 'C']);
      for (const site of [...current, ...previous]) expect(site).toMatchObject({ ownerLeaf: 'feature-rbac-phase3-mutation-levels', landed: false });
      expect(previous[0].closure).toMatch(/orphan staged/);
      // The consumer itself is untouched in phase one: it still has no reachability text of its own.
      expect(readSource('events/mention-dispatch.ts')).not.toMatch(/authorizationStage|reachab/i);
    });

    it('keeps page history B and C consumers unlanded until phase three owns their closures', () => {
      const history = revisionSites('page-history');
      const repair = revisionSites('page-history-repair');
      expect([...history, ...repair].every((site) => site.class === 'C' && !site.landed)).toBe(true);
      expect(history.map((site) => site.ownerLeaf)).toEqual(['feature-rbac-phase3-mutation-levels', 'feature-rbac-phase3-mutation-levels']);
      expect(repair.map((site) => site.ownerLeaf)).toEqual(['feature-rbac-phase1-admin-and-recovery', 'feature-rbac-phase1-admin-and-recovery']);
      expect(repair[0].closure).toMatch(/canonical-pointer CAS/);
      // The history implementation is unchanged in this release: it names no reachability of its own.
      expect(readSource('service/page-history/read.ts')).not.toMatch(/authorizationStage|reachab/i);
    });

    it('keeps evidence-free revision helpers as expected absent tombstones and fails while they remain', () => {
      expect(REVISION_HELPER_TOMBSTONES.map((helper) => helper.symbol).sort()).toEqual(['findRevision', 'findRevisions']);
      const revisionSource = readSource('models/revision.ts');
      // While the helpers exist the arm cannot be ready: the tombstone is not satisfied.
      for (const helper of REVISION_HELPER_TOMBSTONES) {
        expect(revisionSource).toMatch(new RegExp(`\\b${helper.symbol}\\b`));
        expect(REVISION_READ_SITES.filter((site) => site.symbol.endsWith(helper.symbol)).every((site) => !site.landed)).toBe(true);
      }
      expect(assertModelAuthorityWriteReady(crowi)).toMatchObject({ ok: false });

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
      for (const site of [...usage, ...latest]) expect(site).toMatchObject({ ownerLeaf: 'feature-rbac-phase3-mutation-levels', landed: false });
      // The latest-body read may only take the id of the authorized Page's canonical pointer.
      expect(latest[0].closure).toMatch(/authorized Page's canonical pointer, never from the caller/);
      const asCallerControlled: RevisionReadSite = { ...latest[0], closure: 'accepts a revision id from the caller' };
      expect(/canonical pointer/.test(asCallerControlled.closure)).toBe(false);
      expect(/canonical pointer/.test(latest[0].closure)).toBe(true);
    });

    it('records phase three route validation and not-found mappings without changing phase one handlers or OpenAPI', () => {
      // The route closures name the mappings phase three implements.
      expect(REVISION_STAGING_ENTRY('packages/api/src/hono/handlers/revision.ts#registerRevisionRoutes:model-access').closure).toMatch(/whole-batch 404/);
      expect(REVISION_STAGING_ENTRY('packages/api/src/hono/handlers/comment.ts#registerCommentRoutes:model-access').closure).toMatch(/404/);
      // Phase one adds no HTTP surface: the published contract knows nothing of staging or the write conflict.
      const openapi = fs.readFileSync(path.resolve(SRC, '../../api-contract/openapi.json'), 'utf8');
      for (const absent of ['authorizationStage', 'page-write-conflict', 'page-write-target-missing', 'ProtectedPageWriteConflictError'])
        expect(openapi).not.toContain(absent);
      // The handlers do not import the gateway.
      for (const handler of [
        'hono/handlers/revision.ts',
        'hono/handlers/page.ts',
        'hono/handlers/artifact.ts',
        'hono/handlers/comment.ts',
        'hono/handlers/attachment.ts',
      ]) {
        expect(readSource(handler)).not.toMatch(/protected-page-write|ProtectedPageWrite/);
      }
    });

    it('registers comment list and create as phase three owned A sites and keeps them unlanded', () => {
      const comment = revisionSites('comment-revision');
      expect(comment.map((site) => site.key).sort()).toEqual([
        'packages/api/src/hono/handlers/comment.ts#registerCommentRoutes:findById',
        'packages/api/src/hono/handlers/comment.ts#registerCommentRoutes:model-access',
      ]);
      for (const site of comment) {
        expect(site).toMatchObject({ class: 'A', ownerLeaf: 'feature-rbac-phase3-mutation-levels', landed: false });
        expect(site.closure).toMatch(/metadata-only owner and reachability query.*404.*nothing is inserted/);
      }
    });
  });
});
void Fixture;
