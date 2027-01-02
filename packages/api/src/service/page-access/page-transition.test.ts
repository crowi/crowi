import mongoose, { type Types } from 'mongoose';
import type { PageAccessTransition } from 'src/models/access-components';
import { readAuthorizationOperationPrimary, terminalize } from 'src/models/authorization-operation';
import { PAGE_WRITE_SITES } from 'src/service/page-access/page-write-registry';
import * as pageEventCommand from 'src/service/page-history/page-event-command';
import { enterTransition } from 'src/service/page-history/transition';
import * as evaluator from 'src/service/page-authorization-evaluator';
import { clearCollections, collectionOf, expectRedactedOperationalError, hexOf, insertRawPage, newDriverFailure, newId } from 'src/test/authorization-fixtures';
import { beginInput, created, createRecordingPorts, expireLease } from 'src/test/authorization-operation-fixtures';
import { crowi } from 'src/test/setup';
import {
  type AuthorizationOperationPorts,
  advanceOperationProgress,
  type BeginAuthorizationOperationInput,
  beginAuthorizationOperation,
  createAuthorizationOperationDispatcher,
  createDefaultAuthorizationPorts,
  createOperationHandle,
  type DispatchContext,
  reclaimAuthorizationOperation,
  renewAuthorizationOperation,
  sweepAuthorizationOperations,
} from './authorization-operations';
import type { PointerFinal } from './authorization-operation-types';
import {
  buildCreationMarker,
  classifyMarkedPage,
  clearPageAccessTransition,
  computeFence,
  markerFenceMatches,
  PAGE_TRANSITION_MARKER_ATTEMPTS,
  PAGE_TRANSITION_OVERWRITES,
  type PageTransitionFinal,
  type PageTransitionIntent,
  type PageTransitionKind,
  readPageTransitionIntent,
  repairTerminalPageTransition,
  resolveFinalForPage,
  PageTransitionInputError,
  setPageAccessTransition,
  setPageAccessTransitionFromSource,
  setPageAccessTransitionsBatch,
  writePagesUnderAccessTransitionBatch,
  writePageUnderAccessTransition,
} from './page-transition';
import { createPageTransitionEvidenceInspector, createPageTransitionResumer, runCreatedPageTransition } from './page-transition-resumer';

const pages = () => collectionOf('pages');
const operations = () => collectionOf('authorizationoperations');
const TARGET = 'a'.repeat(64);

/** A real, published Page at accessGeneration 1 unless the test says otherwise. */
const seedPage = (fields: Record<string, unknown> = {}) =>
  insertRawPage({ status: 'published', grant: 1, redirectTo: null, creator: newId(), grantedUsers: [], accessGeneration: 1, ...fields });

/** `count` Pages in ascending `_id` order, the order in which a region is walked. */
async function seedSorted(count: number, fields: Record<string, unknown> = {}): Promise<Types.ObjectId[]> {
  const ids: Types.ObjectId[] = [];
  for (let i = 0; i < count; i++) ids.push(await seedPage(fields));
  return ids.sort((a, b) => hexOf(a).localeCompare(hexOf(b)));
}

const transitionIntent = (kind: PageTransitionKind, pageIds: readonly Types.ObjectId[]) => ({
  audit: { action: 'page-transition' },
  invalidation: { kind: 'page-transition-operation', operationId: hexOf(newId()) },
  transition: { kind, targetDigest: TARGET, ...(kind === 'lifecycle' ? { status: 'deleted' } : {}), region: { kind: 'pages', pageIds: pageIds.map(hexOf) } },
});

async function transitionOp(kind: PageTransitionKind, pageIds: readonly Types.ObjectId[], over: Partial<BeginAuthorizationOperationInput> = {}) {
  const input = beginInput({ kind: 'page-transition', command: 'transition', intent: transitionIntent(kind, pageIds), ...over });
  return { input, begun: created(await beginAuthorizationOperation(crowi, input)) };
}

const intentOf = (kind: PageTransitionKind, pageIds: readonly Types.ObjectId[]): PageTransitionIntent => ({
  kind,
  targetDigest: TARGET,
  ...(kind === 'lifecycle' ? { status: 'deleted' } : {}),
  region: { kind: 'pages', pageIds: pageIds.map(hexOf) },
});

const contextOf = (ports: AuthorizationOperationPorts): DispatchContext => ({ ports, portNotRegistered: () => undefined });

/** A finished operation as the primary would return it: a success, or a failure that applied nothing. */
const finishedAs = (id: Types.ObjectId, state: 'succeeded' | 'failed') => ({
  _id: id,
  state,
  result: state === 'succeeded' ? { kind: 'applied' } : { kind: 'failed', failure: { kind: 'conflict', code: 'marker-contention' } },
  progress: { firstDurableStep: state === 'succeeded' },
});

/** The finished operation a terminal repair is judged on, read back from the primary. */
const finishedOperation = async (id: Types.ObjectId) => {
  const row = await readAuthorizationOperationPrimary(crowi, id);
  if (!row) throw new Error('setup: the operation must exist');
  return row;
};

/** Expire the holder's lease and take the operation over as a new holder. */
async function reclaim(id: Types.ObjectId) {
  await expireLease(operations(), id);
  const reclaimed = await reclaimAuthorizationOperation(crowi, id, 'sweeper');
  if (reclaimed.kind !== 'ok') throw new Error(`not reclaimable: ${reclaimed.kind}`);
  return reclaimed;
}

/** A crashed operation taken over by a new holder that runs the page-transition resumer with `ports`. */
async function resumeWith(ports: AuthorizationOperationPorts, id: Types.ObjectId) {
  const reclaimed = await reclaim(id);
  const outcome = await createPageTransitionResumer({ ports }).resume(crowi, reclaimed.operation, reclaimed.token, contextOf(ports));
  return { outcome, reclaimed };
}

const stateOf = async (id: Types.ObjectId) =>
  (await operations().findOne({ _id: id })) as unknown as {
    state: string;
    result: { kind: string; failure?: { kind: string; code: string } } | null;
    progress: Record<string, unknown>;
  };

/** A resolver that answers with a fixed policy and the path itself as the authorization path, and remembers who asked. */
function fakePointer() {
  const recording = createRecordingPorts();
  const policyByPath = new Map<string, Types.ObjectId>();
  const askedPaths: string[] = [];
  const override = new Map<string, PointerFinal>();
  const state = { available: true };
  const finalFor = (path: string): PointerFinal => {
    const forced = override.get(path);
    if (forced) return forced;
    if (!policyByPath.has(path)) policyByPath.set(path, newId());
    return { effectiveAccessPolicyId: policyByPath.get(path) as Types.ObjectId, authorizationPath: path };
  };
  recording.ports.pointerFinalResolver = async (_crowi, page) => {
    askedPaths.push(page.path);
    return state.available ? finalFor(page.path) : { kind: 'unavailable' };
  };
  return { ...recording, askedPaths, finalFor, override, state };
}

/** Run `hook` after every raw Page evidence load, so a test can interleave a writer between the read and the write that follows it. */
function afterEvidenceLoad(hook: (pageId: Types.ObjectId, evidence: evaluator.PageVersionEvidence | null) => Promise<void>) {
  const original = evaluator.loadRawPageVersionEvidence;
  return jest.spyOn(evaluator, 'loadRawPageVersionEvidence').mockImplementation(async (c, id) => {
    const evidence = await original(c, id);
    await hook(id, evidence);
    return evidence;
  });
}

/** Change a grant on every unmarked read of `pageId`, so each marker install misses. */
const churnGrantOf = (pageId: Types.ObjectId) => {
  const counter = { reads: 0 };
  const spy = afterEvidenceLoad(async (id, evidence) => {
    if (!id.equals(pageId) || !evidence || evidence.accessPolicyTransition) return;
    counter.reads += 1;
    const current = evidence.raw.grant.present ? evidence.raw.grant.value : 1;
    await pages().updateOne({ _id: pageId }, { $set: { grant: current === 2 ? 3 : 2 } });
  });
  return { counter, spy };
};

const markerOf = async (pageId: Types.ObjectId): Promise<PageAccessTransition> => {
  const evidence = await evaluator.loadRawPageVersionEvidence(crowi, pageId);
  if (!evidence?.accessPolicyTransition) throw new Error('page carries no marker');
  return evidence.accessPolicyTransition;
};

const setMarker = async (operationId: Types.ObjectId, pageId: Types.ObjectId, kind: PageTransitionKind = 'pointer') => {
  const placed = await setPageAccessTransition(crowi, { operationId, kind, targetDigest: TARGET, pageId });
  if (placed.kind !== 'set') throw new Error(`marker not set: ${placed.kind}`);
  return placed;
};

describe('page transition', () => {
  afterEach(async () => {
    jest.restoreAllMocks();
    await clearCollections('authorizationoperations');
    await pages().deleteMany({ path: /^\/authz-/ });
  });

  describe('the visibility kind', () => {
    describe('V-1 の fixed-source mismatch、kind不一致、grant/grantedUsers final、N+1/N+2、terminal repair', () => {
      it('places the marker only on the fixed source, rejects another kind, clears at the grant and listed-user final through N+1 and N+2, and repairs a finished operation', async () => {
        const owner = newId();
        const reader = newId();
        const pageId = await seedPage({ grant: 2, creator: owner, grantedUsers: [owner, reader], revision: newId() });
        const source = {
          sourceGeneration: 1,
          effectiveAccessPolicyId: { present: false as const },
          path: (await pages().findOne({ _id: pageId }))?.path as string,
          status: { present: true as const, value: 'published' },
          creator: { present: true as const, value: owner },
          grant: { present: true as const, value: 2 },
          grantedUsers: { present: true as const, value: [owner, reader] },
        };
        const operationId = newId();
        const placement = { operationId, kind: 'visibility' as const, targetDigest: TARGET, pageId, source };

        // The array moved after the source was fixed: no marker, and the caller starts again from a new source.
        await pages().updateOne({ _id: pageId }, { $set: { grantedUsers: [owner] } });
        expect(await setPageAccessTransitionFromSource(crowi, placement)).toEqual({ kind: 'source-moved' });
        expect((await pages().findOne({ _id: pageId }))?.accessPolicyTransition ?? null).toBeNull();
        await pages().updateOne({ _id: pageId }, { $set: { grantedUsers: [owner, reader] } });

        // On the fixed source: the marker and N+1.
        const placed = await setPageAccessTransitionFromSource(crowi, placement);
        expect(placed).toMatchObject({ kind: 'set', generation: 2 });
        const marker = (await pages().findOne({ _id: pageId }))?.accessPolicyTransition as PageAccessTransition;
        expect(marker).toMatchObject({ kind: 'visibility' });

        // A clear of another kind is not this marker's.
        expect(await clearPageAccessTransition(crowi, { pageId, marker, targetDigest: TARGET, kind: 'pointer', mode: 'never-applied' })).toEqual({
          kind: 'marker-conflict',
        });
        // A visibility final names only grant and the listed users.
        await expect(
          clearPageAccessTransition(crowi, {
            pageId,
            marker,
            targetDigest: TARGET,
            kind: 'visibility',
            mode: 'applied',
            final: { grant: 4, path: '/elsewhere' },
          }),
        ).rejects.toBeInstanceOf(PageTransitionInputError);
        // Before the domain write the applied clear matches nothing; after it, it clears and moves to N+2.
        const final = { grant: 4, grantedUsers: [owner] };
        expect(await clearPageAccessTransition(crowi, { pageId, marker, targetDigest: TARGET, kind: 'visibility', mode: 'applied', final })).toEqual({
          kind: 'zero-match',
        });
        await pages().updateOne({ _id: pageId }, { $set: { grant: 4, grantedUsers: [owner] } });
        expect(await clearPageAccessTransition(crowi, { pageId, marker, targetDigest: TARGET, kind: 'visibility', mode: 'applied', final })).toEqual({
          kind: 'cleared',
        });
        expect(await pages().findOne({ _id: pageId })).toMatchObject({ accessPolicyTransition: null, accessGeneration: 3, grant: 4 });

        // A finished operation's marker: at the final it is cleared as applied, at the source as never applied.
        const intent: PageTransitionIntent = { kind: 'visibility', targetDigest: TARGET, target: final, region: { kind: 'pages', pageIds: [] } };
        for (const [label, applied] of [
          ['applied', true],
          ['never-applied', false],
        ] as const) {
          const repaired = await seedPage({ grant: 2, creator: owner, grantedUsers: [owner, reader], revision: newId() });
          const repairedSource = { ...source, path: (await pages().findOne({ _id: repaired }))?.path as string };
          const finishedId = newId();
          expect(
            await setPageAccessTransitionFromSource(crowi, {
              operationId: finishedId,
              kind: 'visibility',
              targetDigest: TARGET,
              pageId: repaired,
              source: repairedSource,
            }),
          ).toMatchObject({ kind: 'set' });
          if (applied) await pages().updateOne({ _id: repaired }, { $set: { grant: 4, grantedUsers: [owner] } });
          const evidence = await evaluator.loadRawPageVersionEvidence(crowi, repaired);
          if (!evidence) throw new Error('setup: the Page must be readable');
          const result = await repairTerminalPageTransition(crowi, {
            operation: finishedAs(finishedId, applied ? 'succeeded' : 'failed'),
            intent: { ...intent, region: { kind: 'pages', pageIds: [hexOf(repaired)] } },
            evidence,
            ports: createRecordingPorts().ports,
          });
          expect({ label, result }).toEqual({ label, result: { kind: 'cleared', mode: label } });
          expect(await pages().findOne({ _id: repaired })).toMatchObject({ accessPolicyTransition: null, accessGeneration: 3, grant: applied ? 4 : 2 });
        }
      });
    });
  });

  describe('the marker and its fence', () => {
    it('keeps Page fences immutable across operation lease reclaim', async () => {
      const pageId = await seedPage();
      const { begun } = await transitionOp('pointer', [pageId]);
      const first = await setMarker(begun.operation._id, pageId);
      expect(first).toMatchObject({ replay: false, generation: 2 });
      const before = await markerOf(pageId);

      const reclaimed = await reclaim(begun.operation._id);
      expect(reclaimed.token).not.toBe(begun.token);

      // The new holder derives the same marker: nothing about the holder is in the fence.
      const again = await setPageAccessTransition(crowi, { operationId: begun.operation._id, kind: 'pointer', targetDigest: TARGET, pageId });
      expect(again).toMatchObject({ kind: 'set', replay: true, generation: 2 });
      const after = await markerOf(pageId);
      expect(after.fence).toBe(before.fence);
      expect(after.fence).toBe(first.fence.fence);
      expect(
        computeFence({ operationId: begun.operation._id, kind: 'pointer', targetDigest: TARGET, pageId, sourceDigestInputs: after.sourceDigestInputs }),
      ).toBe(after.fence);
      expect((await pages().findOne({ _id: pageId }))?.accessGeneration).toBe(2);
    });

    it('keeps a valid list of region prefixes and reads an empty list or a relative element as malformed', () => {
      const read = (prefixes: unknown) =>
        readPageTransitionIntent({
          intent: { transition: { kind: 'hierarchy', targetDigest: TARGET, region: { kind: 'path-prefix', prefix: '/a', prefixes } } },
        });
      expect(read(['/a', '/b/c'])?.region).toEqual({ kind: 'path-prefix', prefix: '/a', prefixes: ['/a', '/b/c'] });
      for (const bad of [[], ['/a', 'b'], ['/a', 1], '/a']) expect(read(bad)).toBeNull();
    });

    it('uses Page-only transitions while policy and actor operations remain marker-free', async () => {
      expect(Object.keys(PAGE_TRANSITION_OVERWRITES).sort()).toEqual(['hierarchy', 'lifecycle', 'pointer', 'visibility']);
      // Only a Page transition intent is readable as one; a policy or an actor operation has no such shape.
      for (const kind of ['policy', 'actor', 'claim', 'role']) {
        expect(
          readPageTransitionIntent({ intent: { transition: { kind, targetDigest: TARGET, region: { kind: 'pages', pageIds: [hexOf(newId())] } } } }),
        ).toBeNull();
      }
      expect(readPageTransitionIntent({ intent: transitionIntent('pointer', [newId()]) })).not.toBeNull();

      // The marker carries an operation, a kind, a fence and the Page's own source — no policy or actor descriptor.
      const pageId = await seedPage();
      const { begun } = await transitionOp('pointer', [pageId]);
      await setMarker(begun.operation._id, pageId);
      const stored = (await pages().findOne({ _id: pageId }))?.accessPolicyTransition as Record<string, unknown>;
      expect(Object.keys(stored).sort()).toEqual(['fence', 'kind', 'operationId', 'sourceDigestInputs']);
      const schema = crowi.model('Page').schema.path('accessPolicyTransition') as unknown as { schema: { paths: Record<string, unknown> } };
      expect(Object.keys(schema.schema.paths).sort()).toEqual(['fence', 'kind', 'operationId', 'sourceDigestInputs']);

      // A non-Page operation kind never leaves a marker behind: a role write and a membership change begin and end on their own rows.
      const role = created(await beginAuthorizationOperation(crowi, beginInput({ kind: 'role-write' })));
      const membership = created(await beginAuthorizationOperation(crowi, beginInput({ kind: 'membership-change' })));
      for (const op of [role, membership])
        expect(await terminalize(crowi, { id: op.operation._id, token: op.token, result: { kind: 'applied' } })).toBe('terminalized');
      expect(await pages().countDocuments({ 'accessPolicyTransition.operationId': { $in: [role.operation._id, membership.operation._id] } })).toBe(0);
    });

    it('sets one marker with Page local source digest inputs and advances generation once under idempotent replay', async () => {
      const creator = newId();
      const member = newId();
      const policy = newId();
      const pageId = await seedPage({
        accessGeneration: 4,
        creator,
        grant: 3,
        grantedUsers: [member],
        effectiveAccessPolicyId: policy,
        path: '/authz-source-inputs',
      });
      const opId = newId();

      const first = await setPageAccessTransition(crowi, { operationId: opId, kind: 'pointer', targetDigest: TARGET, pageId });
      expect(first).toMatchObject({ kind: 'set', replay: false, generation: 5 });
      const row = await pages().findOne({ _id: pageId });
      expect(row?.accessGeneration).toBe(5);
      expect(row?.accessPolicyTransition.kind).toBe('pointer');
      expect(row?.accessPolicyTransition.operationId.equals(opId)).toBe(true);
      const source = row?.accessPolicyTransition.sourceDigestInputs;
      expect(source.sourceGeneration).toBe(4);
      expect(source.path).toBe('/authz-source-inputs');
      expect(source.grant).toEqual({ present: true, value: 3 });
      expect(source.status).toEqual({ present: true, value: 'published' });
      expect(source.creator.value.equals(creator)).toBe(true);
      expect(source.effectiveAccessPolicyId.value.equals(policy)).toBe(true);
      expect(source.grantedUsers.value).toHaveLength(1);
      expect(source.grantedUsers.value[0].equals(member)).toBe(true);
      expect(Object.keys(source).sort()).toEqual(['creator', 'effectiveAccessPolicyId', 'grant', 'grantedUsers', 'path', 'sourceGeneration', 'status']);

      // Replays — same operation, any number of times — read back the marker and never move the generation again.
      for (let i = 0; i < 3; i++) {
        expect(await setPageAccessTransition(crowi, { operationId: opId, kind: 'pointer', targetDigest: TARGET, pageId })).toMatchObject({
          kind: 'set',
          replay: true,
          generation: 5,
        });
      }
      expect((await pages().findOne({ _id: pageId }))?.accessGeneration).toBe(5);
    });

    it('builds every region Page marker through the shared constructor with source generation zero all six present insert values and generation one', async () => {
      const pageId = newId();
      const creator = newId();
      const opId = newId();
      const insert = {
        effectiveAccessPolicyId: null,
        path: '/authz-created-in-region',
        status: 'published',
        creator,
        grant: 1,
        grantedUsers: [] as Types.ObjectId[],
      };
      const built = buildCreationMarker({ operationId: opId, kind: 'pointer', targetDigest: TARGET, pageId, insert });

      expect(built.sourceDigestInputs.sourceGeneration).toBe(0);
      expect(built.sourceDigestInputs.path).toBe(insert.path);
      for (const field of ['effectiveAccessPolicyId', 'status', 'creator', 'grant', 'grantedUsers'] as const) {
        expect(built.sourceDigestInputs[field]).toMatchObject({ present: true });
      }
      expect(built.sourceDigestInputs.effectiveAccessPolicyId).toEqual({ present: true, value: null });
      expect(Object.isFrozen(built)).toBe(true);
      expect(built.fence).toBe(
        computeFence({ operationId: opId, kind: 'pointer', targetDigest: TARGET, pageId, sourceDigestInputs: built.sourceDigestInputs }),
      );

      // The Page is inserted at generation 1 together with the marker, which is exactly a marker installed on a fresh Page.
      await insertRawPage({
        _id: pageId,
        path: insert.path,
        status: 'published',
        grant: 1,
        creator,
        grantedUsers: [],
        effectiveAccessPolicyId: null,
        redirectTo: null,
        accessGeneration: 1,
        accessPolicyTransition: { operationId: opId, kind: 'pointer', fence: built.fence, sourceDigestInputs: built.sourceDigestInputs },
      });
      const marker = await markerOf(pageId);
      expect(markerFenceMatches(marker, { kind: 'pointer', targetDigest: TARGET, pageId })).toBe(true);
      // A different Page cannot be given this marker's fence, and a different rule does not reproduce it.
      expect(markerFenceMatches(marker, { kind: 'pointer', targetDigest: 'b'.repeat(64), pageId })).toBe(false);
      expect(markerFenceMatches(marker, { kind: 'pointer', targetDigest: TARGET, pageId: newId() })).toBe(false);
      // Nor does another kind: the fence matches the marker's own kind, and the caller's kind must be that one.
      expect(markerFenceMatches(marker, { kind: 'lifecycle', targetDigest: TARGET, pageId })).toBe(false);

      // Released as never applied it goes 1 -> 2, the same clear every marker uses.
      expect(await clearPageAccessTransition(crowi, { pageId, marker, targetDigest: TARGET, kind: 'pointer', mode: 'never-applied' })).toEqual({
        kind: 'cleared',
      });
      expect(await pages().findOne({ _id: pageId })).toMatchObject({ accessPolicyTransition: null, accessGeneration: 2 });
    });

    it('moves marker at N to domain write at N plus one without advancing generation and clears to N plus two', async () => {
      const updates: { filter: Record<string, unknown>; update: Record<string, unknown> }[] = [];
      const Page = mongoose.model('Page');
      const original = Page.collection.updateOne.bind(Page.collection);
      jest.spyOn(Page.collection, 'updateOne').mockImplementation(((filter: Record<string, unknown>, update: Record<string, unknown>, ...rest: unknown[]) => {
        updates.push({ filter, update });
        return (original as (...args: unknown[]) => unknown)(filter, update, ...rest);
      }) as never);

      for (const n of [0, 3]) {
        const pageId = await seedPage({ accessGeneration: n });
        // Generation 0 is a MISSING field: an explicit `null` stored by a raw insert would be a different row.
        if (n === 0) await pages().updateOne({ _id: pageId }, { $unset: { accessGeneration: '' } });
        updates.length = 0;
        const opId = newId();
        const set = await setMarker(opId, pageId);
        expect(set.generation).toBe(n + 1);
        expect((await pages().findOne({ _id: pageId }))?.accessGeneration).toBe(n + 1);

        const marker = await markerOf(pageId);
        const finalValues = { effectiveAccessPolicyId: newId(), authorizationPath: '/authz-final' };
        expect(
          await writePageUnderAccessTransition(crowi, { pageId, marker, targetDigest: TARGET, kind: 'pointer', final: finalValues, renew: async () => 'ok' }),
        ).toEqual({ kind: 'written' });
        // The domain write did not move the generation, the marker, or the stub condition.
        expect(await pages().findOne({ _id: pageId })).toMatchObject({ accessGeneration: n + 1, redirectTo: null, authorizationPath: '/authz-final' });
        expect((await pages().findOne({ _id: pageId }))?.accessPolicyTransition.fence).toBe(marker.fence);

        expect(await clearPageAccessTransition(crowi, { pageId, marker, targetDigest: TARGET, kind: 'pointer', mode: 'applied', final: finalValues })).toEqual({
          kind: 'cleared',
        });
        expect(await pages().findOne({ _id: pageId })).toMatchObject({ accessPolicyTransition: null, accessGeneration: n + 2 });

        // Install and clear name the generation in a literal $set; the domain write does not touch it; none uses $inc.
        expect(updates).toHaveLength(3);
        expect(updates[0].update).toEqual({ $set: expect.objectContaining({ accessGeneration: n + 1 }) });
        expect(Object.keys(updates[1].update)).toEqual(['$set']);
        expect(Object.keys((updates[1].update as { $set: Record<string, unknown> }).$set).sort()).toEqual(['authorizationPath', 'effectiveAccessPolicyId']);
        expect(updates[2].update).toEqual({ $set: { accessPolicyTransition: null, accessGeneration: n + 2 } });
        for (const { update } of updates) expect(Object.keys(update)).not.toContain('$inc');
        // Every predicate pins the real-Page condition.
        for (const { filter } of updates) expect(filter.redirectTo).toBeNull();
      }
    });
  });

  describe('marker installation races', () => {
    it('rederives the target from current source after a grant change zero matches marker installation', async () => {
      const pageId = await seedPage({ grant: 1 });
      let changed = false;
      const spy = afterEvidenceLoad(async (id) => {
        if (!id.equals(pageId) || changed) return;
        changed = true;
        await pages().updateOne({ _id: pageId }, { $set: { grant: 2 } });
      });

      const result = await setPageAccessTransition(crowi, { operationId: newId(), kind: 'pointer', targetDigest: TARGET, pageId });
      expect(result).toMatchObject({ kind: 'set', replay: false, generation: 2 });
      // Read twice: the write of the first derivation matched nothing, and the second read saw the new grant.
      expect(spy).toHaveBeenCalledTimes(2);
      const marker = await markerOf(pageId);
      expect(marker.sourceDigestInputs.grant).toEqual({ present: true, value: 2 });
      expect(markerFenceMatches(marker, { kind: 'pointer', targetDigest: TARGET, pageId })).toBe(true);
      expect(marker.fence).toBe(result.kind === 'set' ? result.fence.fence : '');
    });

    it('stops the marker source rederivation loop on the ninth zero match with busy before-start for created or busy conflict for resume or reclaim and recovery required after a marker exists', async () => {
      expect(PAGE_TRANSITION_MARKER_ATTEMPTS).toBe(9);
      const [first, churned] = await seedSorted(2);

      // The primitive itself: nine reads, nine misses, no marker.
      const direct = churnGrantOf(churned);
      expect(await setPageAccessTransition(crowi, { operationId: newId(), kind: 'pointer', targetDigest: TARGET, pageId: churned })).toEqual({
        kind: 'source-mismatch-exhausted',
      });
      expect(direct.counter.reads).toBe(9);
      expect((await pages().findOne({ _id: churned }))?.accessPolicyTransition).toBeUndefined();
      jest.restoreAllMocks();
      await pages().updateOne({ _id: churned }, { $set: { grant: 1 } });

      // Created, no marker yet: a before-start failure with the code `busy`.
      churnGrantOf(churned);
      const fresh = await transitionOp('pointer', [churned]);
      expect(
        await runCreatedPageTransition(
          crowi,
          fresh.begun.operation,
          fresh.begun.token,
          fresh.begun.freshStartPermit,
          contextOf(createDefaultAuthorizationPorts()),
        ),
      ).toBe('failed');
      expect(await stateOf(fresh.begun.operation._id)).toMatchObject({ state: 'failed', result: { failure: { kind: 'before-start', code: 'busy' } } });
      jest.restoreAllMocks();

      // Resumed or reclaimed, no marker yet: a conflict with the same code.
      churnGrantOf(churned);
      const resumed = await transitionOp('pointer', [churned]);
      const { outcome } = await resumeWith(createDefaultAuthorizationPorts(), resumed.begun.operation._id);
      expect(outcome).toBe('failed');
      expect(await stateOf(resumed.begun.operation._id)).toMatchObject({ state: 'failed', result: { failure: { kind: 'conflict', code: 'busy' } } });
      jest.restoreAllMocks();

      // A marker already placed on another Page: the operation stays pending and flagged, never terminal.
      churnGrantOf(churned);
      const partial = await transitionOp('pointer', [first, churned]);
      expect(
        await runCreatedPageTransition(
          crowi,
          partial.begun.operation,
          partial.begun.token,
          partial.begun.freshStartPermit,
          contextOf(createDefaultAuthorizationPorts()),
        ),
      ).toBe('pending');
      const flagged = await stateOf(partial.begun.operation._id);
      expect(flagged.state).toBe('pending');
      expect(flagged.progress).toMatchObject({ recovery: 'required', recoveryCode: 'marker-source-mismatch', recoveryPageId: hexOf(churned) });
      expect((await pages().findOne({ _id: first }))?.accessPolicyTransition.operationId.equals(partial.begun.operation._id)).toBe(true);
    });

    it('terminalizes a reclaimed holder with no markers as conflict on the ninth zero match', async () => {
      const [pageId] = await seedSorted(1);
      churnGrantOf(pageId);
      const { input, begun } = await transitionOp('pointer', [pageId]);
      const { outcome } = await resumeWith(createDefaultAuthorizationPorts(), begun.operation._id);
      expect(outcome).toBe('failed');
      const stored = await stateOf(begun.operation._id);
      expect(stored).toMatchObject({ state: 'failed', result: { kind: 'failed', failure: { kind: 'conflict', code: 'busy' } } });

      // The same request gets the saved failure back; it does not start over.
      jest.restoreAllMocks();
      expect(await beginAuthorizationOperation(crowi, input)).toEqual({ kind: 'replay', state: 'failed', result: stored.result });
    });

    it('distinguishes absent and present null in the fence digest while matching both through the same null or absent marker predicate', async () => {
      const legacy = await insertRawPage({ status: 'published', grant: 1, redirectTo: null, creator: newId(), grantedUsers: [] });
      const explicit = await insertRawPage({
        status: 'published',
        grant: 1,
        redirectTo: null,
        creator: newId(),
        grantedUsers: [],
        effectiveAccessPolicyId: null,
        accessGeneration: 0,
      });
      const opId = newId();

      // Both are generation 0 (absent or 0), and both take the marker through the one null-or-absent predicate.
      expect(await setPageAccessTransition(crowi, { operationId: opId, kind: 'pointer', targetDigest: TARGET, pageId: legacy })).toMatchObject({
        kind: 'set',
        generation: 1,
      });
      expect(await setPageAccessTransition(crowi, { operationId: opId, kind: 'pointer', targetDigest: TARGET, pageId: explicit })).toMatchObject({
        kind: 'set',
        generation: 1,
      });
      const absentMarker = await markerOf(legacy);
      const nullMarker = await markerOf(explicit);
      expect(absentMarker.sourceDigestInputs.effectiveAccessPolicyId).toEqual({ present: false });
      expect(nullMarker.sourceDigestInputs.effectiveAccessPolicyId).toEqual({ present: true, value: null });

      // The same Page and rule with the field absent versus null give different fences.
      const asNull = { ...absentMarker.sourceDigestInputs, effectiveAccessPolicyId: { present: true as const, value: null } };
      const fenceOf = (sourceDigestInputs: PageAccessTransition['sourceDigestInputs']) =>
        computeFence({ operationId: opId, kind: 'pointer', targetDigest: TARGET, pageId: legacy, sourceDigestInputs });
      expect(fenceOf(absentMarker.sourceDigestInputs)).not.toBe(fenceOf(asNull));

      // A write under the marker sees the two as one value: an absent field that becomes present null still matches.
      await pages().updateOne({ _id: legacy }, { $set: { effectiveAccessPolicyId: null } });
      const final = { effectiveAccessPolicyId: newId(), authorizationPath: '/authz-x' };
      for (const [pageId, marker] of [
        [legacy, absentMarker],
        [explicit, nullMarker],
      ] as const) {
        expect(await writePageUnderAccessTransition(crowi, { pageId, marker, targetDigest: TARGET, kind: 'pointer', final, renew: async () => 'ok' })).toEqual({
          kind: 'written',
        });
      }
      expect(await pages().countDocuments({ _id: { $in: [legacy, explicit] }, accessGeneration: 1 })).toBe(2);
    });

    it('terminalizes a redirect stub race before the first marker as before-start for created or conflict for resume or reclaim with the same code', async () => {
      const raceToStub = (pageId: Types.ObjectId) => {
        let done = false;
        return afterEvidenceLoad(async (id, evidence) => {
          if (!id.equals(pageId) || done || evidence?.accessPolicyTransition) return;
          done = true;
          await pages().updateOne({ _id: pageId }, { $set: { redirectTo: '/authz-elsewhere' } });
        });
      };

      const [createdPage, resumedPage] = await seedSorted(2);
      raceToStub(createdPage);
      const fresh = await transitionOp('pointer', [createdPage]);
      expect(
        await runCreatedPageTransition(
          crowi,
          fresh.begun.operation,
          fresh.begun.token,
          fresh.begun.freshStartPermit,
          contextOf(createDefaultAuthorizationPorts()),
        ),
      ).toBe('failed');
      expect(await stateOf(fresh.begun.operation._id)).toMatchObject({ state: 'failed', result: { failure: { kind: 'before-start', code: 'redirect-stub' } } });
      jest.restoreAllMocks();

      raceToStub(resumedPage);
      const resumed = await transitionOp('pointer', [resumedPage]);
      expect((await resumeWith(createDefaultAuthorizationPorts(), resumed.begun.operation._id)).outcome).toBe('failed');
      expect(await stateOf(resumed.begun.operation._id)).toMatchObject({ state: 'failed', result: { failure: { kind: 'conflict', code: 'redirect-stub' } } });

      // Neither stub carries a marker or a moved generation.
      for (const id of [createdPage, resumedPage])
        expect(await pages().findOne({ _id: id })).toMatchObject({ redirectTo: '/authz-elsewhere', accessGeneration: 1 });
      expect(await pages().countDocuments({ _id: { $in: [createdPage, resumedPage] }, accessPolicyTransition: { $exists: true } })).toBe(0);
    });
  });

  describe('a batch of markers and writes', () => {
    const renew = async () => 'ok' as const;
    const install = (operationId: Types.ObjectId, pageIds: readonly Types.ObjectId[]) =>
      setPageAccessTransitionsBatch(crowi, { operationId, kind: 'pointer', targetDigest: TARGET, pageIds, renew });
    const markedBy = (operationId: Types.ObjectId) => pages().countDocuments({ 'accessPolicyTransition.operationId': operationId });
    /** Change the grant of `pageId` after each of the first `times` batch reads of it, so the install misses it. */
    const churnBatchReads = (pageId: Types.ObjectId, times: number) => {
      const original = evaluator.loadRawPageVersionEvidenceMany;
      let reads = 0;
      return jest.spyOn(evaluator, 'loadRawPageVersionEvidenceMany').mockImplementation(async (c, ids) => {
        const entries = await original(c, ids);
        if (ids.some((id) => id.equals(pageId)) && reads++ < times) await pages().updateOne({ _id: pageId }, { $set: { grant: 1 + (reads % 2) } });
        return entries;
      });
    };

    afterEach(() => jest.restoreAllMocks());

    it('derives a moved source again and marks every member, and stops as exhausted after nine misses', async () => {
      const ids = await seedSorted(3);
      const once = newId();
      churnBatchReads(ids[1], 1);
      expect(await install(once, ids)).toEqual({ kind: 'done', placed: 3 });
      expect(await markedBy(once)).toBe(3);
      jest.restoreAllMocks();

      const more = await seedSorted(3);
      const always = newId();
      churnBatchReads(more[1], Number.POSITIVE_INFINITY);
      expect(await install(always, more)).toEqual({ kind: 'source-mismatch-exhausted', pageId: more[1] });
      expect(await markedBy(always)).toBe(2);
    });

    it('marks only the members before a busy one, and counts a replayed marker as not placed', async () => {
      const ids = await seedSorted(4);
      const operationId = newId();
      await setPageAccessTransition(crowi, { operationId, kind: 'pointer', targetDigest: TARGET, pageId: ids[0] });
      await setMarker(newId(), ids[2]);
      expect(await install(operationId, ids)).toEqual({ kind: 'busy', pageId: ids[2] });
      expect(await markedBy(operationId)).toBe(2);
    });

    it('writes the members that match, answers a mismatch for a diverged one, and writes only what is left on a retry', async () => {
      const ids = await seedSorted(3);
      const operationId = newId();
      await install(operationId, ids);
      const final: PageTransitionFinal = { effectiveAccessPolicyId: newId(), authorizationPath: '/a' };
      const marked = await Promise.all(ids.map(async (pageId) => ({ pageId, marker: await markerOf(pageId), final })));
      await pages().updateOne({ _id: ids[1] }, { $set: { creator: newId() } });
      const write = () => writePagesUnderAccessTransitionBatch(crowi, { kind: 'pointer', targetDigest: TARGET, pages: marked, renew });

      expect(await write()).toEqual({ kind: 'mismatch', pageId: ids[1] });
      const pointers = async () =>
        (
          await pages()
            .find({ _id: { $in: ids } }, { sort: { _id: 1 } })
            .toArray()
        ).map((row) => String(row.effectiveAccessPolicyId) === String(final.effectiveAccessPolicyId));
      expect(await pointers()).toEqual([true, false, true]);

      await pages().updateOne(
        { _id: ids[1] },
        { $set: { creator: marked[1].marker.sourceDigestInputs.creator.present ? marked[1].marker.sourceDigestInputs.creator.value : null } },
      );
      expect(await write()).toEqual({ kind: 'written' });
      expect(await pointers()).toEqual([true, true, true]);
    });

    it('waits instead of answering a mismatch when the resend after a partial match throws', async () => {
      const ids = await seedSorted(2);
      const operationId = newId();
      await install(operationId, ids);
      const final: PageTransitionFinal = { effectiveAccessPolicyId: newId(), authorizationPath: '/a' };
      const marked = await Promise.all(ids.map(async (pageId) => ({ pageId, marker: await markerOf(pageId), final })));
      // The first send answers a short match without applying; the resend fails without applying.
      const proto = mongoose.mongo.Collection.prototype as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      let sends = 0;
      jest.spyOn(proto, 'bulkWrite').mockImplementation(async () => {
        if (++sends === 1) return { matchedCount: 0 };
        throw new Error('connection reset');
      });

      expect(await writePagesUnderAccessTransitionBatch(crowi, { kind: 'pointer', targetDigest: TARGET, pages: marked, renew })).toEqual({ kind: 'pending' });
      expect(sends).toBe(2);
    });
  });

  describe('finals from the registered resolver', () => {
    it('derives distinct Page local fences from one rule digest and uses the registered fake resolver final for each canonical path at apply and repair time', async () => {
      const fake = fakePointer();
      const ids = await seedSorted(3);
      for (const [i, id] of ids.entries()) await pages().updateOne({ _id: id }, { $set: { path: `/authz-fence-${i}` } });
      const fencesSeen = new Map<string, string>();
      const resolve = fake.ports.pointerFinalResolver;
      fake.ports.pointerFinalResolver = async (c, page) => {
        const row = await pages().findOne({ _id: page._id });
        if (row?.accessPolicyTransition) fencesSeen.set(page.path, row.accessPolicyTransition.fence);
        return resolve(c, page);
      };

      const { begun } = await transitionOp('pointer', ids);
      expect(await runCreatedPageTransition(crowi, begun.operation, begun.token, begun.freshStartPermit, contextOf(fake.ports))).toBe('completed');

      // One rule digest, three Pages, three different fences; each Page ended at the final for its own path.
      expect(new Set(fencesSeen.values()).size).toBe(3);
      for (const [i, id] of ids.entries()) {
        const path = `/authz-fence-${i}`;
        expect(fake.askedPaths).toContain(path);
        const row = await pages().findOne({ _id: id });
        expect(row?.authorizationPath).toBe(path);
        expect(row?.effectiveAccessPolicyId.equals(fake.finalFor(path).effectiveAccessPolicyId)).toBe(true);
        expect(row?.accessGeneration).toBe(3);
      }

      // At repair time the resolver is asked again, for the path the Page has now.
      const leftover = await seedPage({ path: '/authz-fence-repair' });
      const lateOp = await transitionOp('pointer', [leftover]);
      await setMarker(lateOp.begun.operation._id, leftover);
      await pages().updateOne({ _id: leftover }, { $set: fake.finalFor('/authz-fence-repair') });
      await terminalize(crowi, { id: lateOp.begun.operation._id, token: lateOp.begun.token, result: { kind: 'applied' } });
      fake.askedPaths.length = 0;
      const evidence = await evaluator.loadRawPageVersionEvidence(crowi, leftover);
      if (!evidence) throw new Error('missing');
      expect(
        await repairTerminalPageTransition(crowi, {
          operation: await finishedOperation(lateOp.begun.operation._id),
          intent: intentOf('pointer', [leftover]),
          evidence,
          ports: fake.ports,
        }),
      ).toEqual({
        kind: 'cleared',
        mode: 'applied',
      });
      expect(fake.askedPaths).toEqual(['/authz-fence-repair']);
    });

    it('does not issue a pointer write or repair when the default resolver returns unavailable', async () => {
      const recording = createRecordingPorts();
      const unavailable: AuthorizationOperationPorts = { ...recording.ports, pointerFinalResolver: createDefaultAuthorizationPorts().pointerFinalResolver };
      const [pageId] = await seedSorted(1);
      const { begun } = await transitionOp('pointer', [pageId]);
      const updates: unknown[] = [];
      const Page = mongoose.model('Page');
      const original = Page.collection.updateOne.bind(Page.collection);
      jest.spyOn(Page.collection, 'updateOne').mockImplementation(((filter: unknown, update: Record<string, unknown>, ...rest: unknown[]) => {
        updates.push(update);
        return (original as (...args: unknown[]) => unknown)(filter, update, ...rest);
      }) as never);

      expect(await runCreatedPageTransition(crowi, begun.operation, begun.token, begun.freshStartPermit, contextOf(unavailable))).toBe('pending');
      const row = await pages().findOne({ _id: pageId });
      // Marked (the marking phase needs no pointer), but never written or released.
      expect(row?.accessPolicyTransition).toBeTruthy();
      expect(row?.accessGeneration).toBe(2);
      expect(row?.effectiveAccessPolicyId).toBeUndefined();
      expect(row?.authorizationPath).toBeUndefined();
      expect(updates).toHaveLength(1);
      expect(await stateOf(begun.operation._id)).toMatchObject({
        state: 'pending',
        progress: { recovery: 'required', recoveryCode: 'pointer-final-unavailable' },
      });

      // Repair of a finished operation's marker on a Page that is not at its source stops the same way.
      await pages().updateOne({ _id: pageId }, { $set: { effectiveAccessPolicyId: newId() } });
      const evidence = await evaluator.loadRawPageVersionEvidence(crowi, pageId);
      if (!evidence) throw new Error('missing');
      const before = await pages().findOne({ _id: pageId });
      expect(
        await repairTerminalPageTransition(crowi, {
          operation: finishedAs(begun.operation._id, 'succeeded'),
          intent: intentOf('pointer', [pageId]),
          evidence,
          ports: unavailable,
        }),
      ).toEqual({
        kind: 'recovery-required',
        code: 'pointer-final-unavailable',
      });
      expect(await pages().findOne({ _id: pageId })).toEqual(before);
    });

    it('zero matches a replay when a nullable source changes to a different nonnull value while allowing absent and null through the shared predicate', async () => {
      const final = { effectiveAccessPolicyId: newId(), authorizationPath: '/authz-replay' };
      const renew = async () => 'ok' as const;

      // Absent at the source, present null now: the same predicate matches.
      const absent = await insertRawPage({ status: 'published', grant: 1, redirectTo: null, creator: newId(), grantedUsers: [], accessGeneration: 1 });
      const absentOp = newId();
      await setMarker(absentOp, absent);
      const absentMarker = await markerOf(absent);
      await pages().updateOne({ _id: absent }, { $set: { effectiveAccessPolicyId: null } });
      expect(
        await writePageUnderAccessTransition(crowi, { pageId: absent, marker: absentMarker, targetDigest: TARGET, kind: 'pointer', final, renew }),
      ).toEqual({ kind: 'written' });

      // A preserved nullable field that became a different non-null value matches nothing.
      const changed = await seedPage({ status: null });
      await setMarker(newId(), changed);
      const changedMarker = await markerOf(changed);
      await pages().updateOne({ _id: changed }, { $set: { status: 'deleted' } });
      expect(
        await writePageUnderAccessTransition(crowi, { pageId: changed, marker: changedMarker, targetDigest: TARGET, kind: 'pointer', final, renew }),
      ).toEqual({ kind: 'zero-match' });
      expect(await pages().findOne({ _id: changed })).toMatchObject({ status: 'deleted', accessGeneration: 2 });
      expect((await pages().findOne({ _id: changed }))?.effectiveAccessPolicyId).toBeUndefined();

      // Same for the creator that a stale replay would otherwise overwrite around.
      const creatorChanged = await seedPage();
      await setMarker(newId(), creatorChanged);
      const creatorMarker = await markerOf(creatorChanged);
      await pages().updateOne({ _id: creatorChanged }, { $set: { creator: newId() } });
      expect(
        await writePageUnderAccessTransition(crowi, { pageId: creatorChanged, marker: creatorMarker, targetDigest: TARGET, kind: 'pointer', final, renew }),
      ).toEqual({ kind: 'zero-match' });
    });

    it('recomputes and clears a creation marker after the region page creator crashes', async () => {
      const pageId = newId();
      const creator = newId();
      const { begun } = await transitionOp('pointer', [pageId]);
      const built = buildCreationMarker({
        operationId: begun.operation._id,
        kind: 'pointer',
        targetDigest: TARGET,
        pageId,
        insert: { effectiveAccessPolicyId: null, path: '/authz-crashed-creator', status: 'published', creator, grant: 1, grantedUsers: [] },
      });
      await insertRawPage({
        _id: pageId,
        path: '/authz-crashed-creator',
        status: 'published',
        grant: 1,
        creator,
        grantedUsers: [],
        effectiveAccessPolicyId: null,
        redirectTo: null,
        accessGeneration: 1,
        accessPolicyTransition: { operationId: begun.operation._id, kind: 'pointer', fence: built.fence, sourceDigestInputs: built.sourceDigestInputs },
      });
      // The producer that created the Page died, and the operation failed without ever applying to it.
      await terminalize(crowi, {
        id: begun.operation._id,
        token: begun.token,
        result: { kind: 'failed', failure: { kind: 'conflict', code: 'marker-contention' } },
      });

      const dispatcher = createAuthorizationOperationDispatcher(crowi, { resumers: { 'page-transition': createPageTransitionResumer() } });
      const report = await sweepAuthorizationOperations(crowi, dispatcher);
      expect(report.issues).toEqual([]);
      // The fence was recomputed from the marker's own recorded source, found the Page still at it, and released it.
      expect(await pages().findOne({ _id: pageId })).toMatchObject({ accessPolicyTransition: null, accessGeneration: 2 });
    });

    it('replays marker write and clear at post marker generation after crash and lease reclaim', async () => {
      const fake = fakePointer();
      const ids = await seedSorted(2);
      const { begun } = await transitionOp('pointer', ids);
      // The holder marks both Pages and writes only the first, then dies.
      for (const id of ids) await setMarker(begun.operation._id, id);
      const handle = createOperationHandle(crowi, begun.operation, begun.token);
      expect(await advanceOperationProgress(handle, { firstDurableStep: true, applyStarted: true })).toBe('recorded');
      const firstMarker = await markerOf(ids[0]);
      const path0 = (await pages().findOne({ _id: ids[0] }))?.path as string;
      expect(
        await writePageUnderAccessTransition(crowi, {
          pageId: ids[0],
          marker: firstMarker,
          targetDigest: TARGET,
          kind: 'pointer',
          final: fake.finalFor(path0),
          renew: async () => 'ok',
        }),
      ).toEqual({ kind: 'written' });
      expect(await pages().countDocuments({ _id: { $in: ids }, accessGeneration: 2 })).toBe(2);

      const { outcome } = await resumeWith(fake.ports, begun.operation._id);
      expect(outcome).toBe('completed');
      for (const id of ids) {
        const row = await pages().findOne({ _id: id });
        expect(row).toMatchObject({ accessPolicyTransition: null, accessGeneration: 3 });
        expect(row?.authorizationPath).toBe(row?.path);
      }

      // Replaying the write and the clear at the old marker changes nothing more.
      const path1 = (await pages().findOne({ _id: ids[0] }))?.path as string;
      expect(
        await writePageUnderAccessTransition(crowi, {
          pageId: ids[0],
          marker: firstMarker,
          targetDigest: TARGET,
          kind: 'pointer',
          final: fake.finalFor(path1),
          renew: async () => 'ok',
        }),
      ).toEqual({ kind: 'zero-match' });
      expect(
        await clearPageAccessTransition(crowi, {
          pageId: ids[0],
          marker: firstMarker,
          targetDigest: TARGET,
          kind: 'pointer',
          mode: 'applied',
          final: fake.finalFor(path1),
        }),
      ).toEqual({ kind: 'zero-match' });
      expect((await pages().findOne({ _id: ids[0] }))?.accessGeneration).toBe(3);
    });
  });

  describe('partial operations and contention', () => {
    it('keeps a partial operation pending and gives each late Page its own fence before final scan and latch repair', async () => {
      const fake = fakePointer();
      const ids = await seedSorted(3);
      const { begun } = await transitionOp('pointer', ids);
      // The holder had marked the first Page when it died; the other two are late.
      await setMarker(begun.operation._id, ids[0]);

      fake.state.available = false;
      const first = await resumeWith(fake.ports, begun.operation._id);
      expect(first.outcome).toBe('pending');
      expect(await stateOf(begun.operation._id)).toMatchObject({
        state: 'pending',
        progress: { applyStarted: true, recovery: 'required', recoveryCode: 'pointer-final-unavailable' },
      });
      const fences = new Set<string>();
      for (const id of ids) {
        const marker = await markerOf(id);
        expect(marker.operationId.equals(begun.operation._id)).toBe(true);
        expect(markerFenceMatches(marker, { kind: 'pointer', targetDigest: TARGET, pageId: id })).toBe(true);
        fences.add(marker.fence);
      }
      expect(fences.size).toBe(3);

      // Once the resolver answers, the same operation scans, latches and releases every Page.
      fake.state.available = true;
      const second = await resumeWith(fake.ports, begun.operation._id);
      expect(second.outcome).toBe('completed');
      expect(await stateOf(begun.operation._id)).toMatchObject({ state: 'succeeded', progress: { domainApplied: true } });
      expect(await pages().countDocuments({ _id: { $in: ids }, accessPolicyTransition: null, accessGeneration: 3 })).toBe(3);
    });

    it('F-0 の既存回帰：pointer-final-unavailable の required 操作が resolver 回復後の直接 reclaim で completed になる', async () => {
      const fake = fakePointer();
      const ids = await seedSorted(2);
      const { input, begun } = await transitionOp('pointer', ids);
      fake.state.available = false;
      expect((await resumeWith(fake.ports, begun.operation._id)).outcome).toBe('pending');
      const flagged = await operations().findOne({ _id: begun.operation._id });
      expect(flagged).toMatchObject({ state: 'pending', progress: { recovery: 'required', recoveryCode: 'pointer-final-unavailable' } });

      // A resend of the same request is not a resume of a flagged operation: busy, with flag, token and lease untouched.
      await expireLease(operations(), begun.operation._id);
      const before = await operations().findOne({ _id: begun.operation._id });
      expect(await beginAuthorizationOperation(crowi, input)).toMatchObject({ kind: 'busy', operationId: begun.operation._id });
      expect(await operations().findOne({ _id: begun.operation._id })).toEqual(before);

      // The direct reclaim, once the resolver answers again, completes it.
      fake.state.available = true;
      expect((await resumeWith(fake.ports, begun.operation._id)).outcome).toBe('completed');
      expect(await stateOf(begun.operation._id)).toMatchObject({ state: 'succeeded' });
      expect(await pages().countDocuments({ _id: { $in: ids }, accessPolicyTransition: null })).toBe(2);
    });

    /** An older operation `older` holding one Page and a newer one that reaches it during marking. */
    async function contendedPair() {
      const [p0, p1] = await seedSorted(2);
      const older = await transitionOp('pointer', [p1]);
      const newer = await transitionOp('pointer', [p0, p1]);
      expect(hexOf(older.begun.operation._id) < hexOf(newer.begun.operation._id)).toBe(true);
      await setMarker(older.begun.operation._id, p1);
      return { p0, p1, older, newer };
    }

    it('abandons the newer never applied pending operation on marker contention with an older operation clears its markers to generation plus two and terminalizes as marker contention', async () => {
      const { p0, p1, older, newer } = await contendedPair();
      expect(
        await runCreatedPageTransition(
          crowi,
          newer.begun.operation,
          newer.begun.token,
          newer.begun.freshStartPermit,
          contextOf(createDefaultAuthorizationPorts()),
        ),
      ).toBe('failed');

      expect(await stateOf(newer.begun.operation._id)).toMatchObject({ state: 'failed', result: { failure: { kind: 'conflict', code: 'marker-contention' } } });
      // Its own marker went back to the source at N + 2; the older operation's marker is untouched.
      expect(await pages().findOne({ _id: p0 })).toMatchObject({ accessPolicyTransition: null, accessGeneration: 3 });
      expect((await pages().findOne({ _id: p0 }))?.effectiveAccessPolicyId).toBeUndefined();
      const held = await pages().findOne({ _id: p1 });
      expect(held?.accessPolicyTransition.operationId.equals(older.begun.operation._id)).toBe(true);
      expect(held?.accessGeneration).toBe(2);
      expect((await stateOf(older.begun.operation._id)).state).toBe('pending');
    });

    it('never abandons an operation after applyStarted and keeps fixed user choices pending until the registered fake resolver supplies pointer finals while the older operation retries busy markers', async () => {
      const fake = fakePointer();
      fake.state.available = false;
      const [p0, p1] = await seedSorted(2);
      const older = await transitionOp('pointer', [p0, p1]);
      const newer = await transitionOp('pointer', [p1]);
      const userChoices = JSON.stringify((await operations().findOne({ _id: newer.begun.operation._id }))?.intent);

      // The newer operation gets to p1 first and starts applying; it cannot finish without a final.
      expect(await runCreatedPageTransition(crowi, newer.begun.operation, newer.begun.token, newer.begun.freshStartPermit, contextOf(fake.ports))).toBe(
        'pending',
      );
      expect(await stateOf(newer.begun.operation._id)).toMatchObject({ state: 'pending', progress: { applyStarted: true } });

      // The older operation meets that marker: the newer one is not abandoned, and the older simply waits.
      expect(await runCreatedPageTransition(crowi, older.begun.operation, older.begun.token, older.begun.freshStartPermit, contextOf(fake.ports))).toBe(
        'pending',
      );
      expect((await stateOf(older.begun.operation._id)).state).toBe('pending');
      expect((await stateOf(newer.begun.operation._id)).state).toBe('pending');
      expect((await pages().findOne({ _id: p1 }))?.accessPolicyTransition.operationId.equals(newer.begun.operation._id)).toBe(true);

      // The finals arrive: the newer finishes, then the older retries the Page it found busy.
      fake.state.available = true;
      expect((await resumeWith(fake.ports, newer.begun.operation._id)).outcome).toBe('completed');
      expect((await resumeWith(fake.ports, older.begun.operation._id)).outcome).toBe('completed');
      expect(await pages().countDocuments({ _id: { $in: [p0, p1] }, accessPolicyTransition: null })).toBe(2);
      // Nothing about the fixed choices moved.
      expect(JSON.stringify((await operations().findOne({ _id: newer.begun.operation._id }))?.intent)).toBe(userChoices);
    });

    it('replays marker contention for the same key and creates a new operation only with the producer attempt key', async () => {
      const { newer } = await contendedPair();
      await runCreatedPageTransition(
        crowi,
        newer.begun.operation,
        newer.begun.token,
        newer.begun.freshStartPermit,
        contextOf(createDefaultAuthorizationPorts()),
      );
      const stored = await stateOf(newer.begun.operation._id);
      expect(stored.result?.failure).toEqual({ kind: 'conflict', code: 'marker-contention' });

      // Sending the same request again returns the terminal failure and starts nothing.
      const again = await beginAuthorizationOperation(crowi, newer.input);
      expect(again).toEqual({ kind: 'replay', state: 'failed', result: stored.result });
      expect(await operations().countDocuments({ kind: 'page-transition', idempotencyKey: newer.input.idempotencyKey })).toBe(1);

      // A producer that wants another attempt names it with a new key, and gets a new operation.
      const attempt = await beginAuthorizationOperation(crowi, { ...newer.input, idempotencyKey: `${newer.input.idempotencyKey}:attempt-2` });
      expect(attempt.kind).toBe('created');
      expect(attempt.kind === 'created' && attempt.operation._id.equals(newer.begun.operation._id)).toBe(false);
    });

    it('resumes a crashed remove anchor after a completed install anchor by using the registered fake resolver current final instead of broadening to root', async () => {
      const fake = fakePointer();
      const [pageId] = await seedSorted(1);
      const { begun } = await transitionOp('pointer', [pageId]);
      const path = (await pages().findOne({ _id: pageId }))?.path as string;

      // Removing the anchor would leave the Page under root...
      const rootFinal: PointerFinal = { effectiveAccessPolicyId: newId(), authorizationPath: null };
      fake.override.set(path, rootFinal);
      await setMarker(begun.operation._id, pageId);
      const handle = createOperationHandle(crowi, begun.operation, begun.token);
      await advanceOperationProgress(handle, { firstDurableStep: true, applyStarted: true });
      // ...then the operation crashes, and an install-anchor operation completes and changes what governs the path.
      const anchorFinal: PointerFinal = { effectiveAccessPolicyId: newId(), authorizationPath: path };
      fake.override.set(path, anchorFinal);
      fake.askedPaths.length = 0;

      expect((await resumeWith(fake.ports, begun.operation._id)).outcome).toBe('completed');
      const row = await pages().findOne({ _id: pageId });
      expect(row?.effectiveAccessPolicyId.equals(anchorFinal.effectiveAccessPolicyId as Types.ObjectId)).toBe(true);
      expect(row?.authorizationPath).toBe(path);
      expect(row?.effectiveAccessPolicyId.equals(rootFinal.effectiveAccessPolicyId as Types.ObjectId)).toBe(false);
      expect(fake.askedPaths).toContain(path);
      // No pointer value was ever part of what the operation fixed.
      const intent = JSON.stringify((await operations().findOne({ _id: begun.operation._id }))?.intent);
      expect(intent).not.toContain(hexOf(rootFinal.effectiveAccessPolicyId as Types.ObjectId));
      expect(intent).not.toContain(hexOf(anchorFinal.effectiveAccessPolicyId as Types.ObjectId));
    });

    it('marks a stale final written by a lease-lost holder as marker-value-diverged when the resumed holder final scan sees neither source nor current fake-resolver final', async () => {
      const fake = fakePointer();
      const [pageId] = await seedSorted(1);
      const { begun } = await transitionOp('pointer', [pageId]);
      const path = (await pages().findOne({ _id: pageId }))?.path as string;
      await setMarker(begun.operation._id, pageId);
      const handle = createOperationHandle(crowi, begun.operation, begun.token);
      await advanceOperationProgress(handle, { firstDurableStep: true, applyStarted: true });

      // The first holder writes the final it saw, then loses its lease.
      const stale: PointerFinal = { effectiveAccessPolicyId: newId(), authorizationPath: path };
      const marker = await markerOf(pageId);
      expect(
        await writePageUnderAccessTransition(crowi, { pageId, marker, targetDigest: TARGET, kind: 'pointer', final: stale, renew: async () => 'ok' }),
      ).toEqual({ kind: 'written' });
      // What governs the path has changed since.
      fake.override.set(path, { effectiveAccessPolicyId: newId(), authorizationPath: path });
      const before = await pages().findOne({ _id: pageId });

      expect((await resumeWith(fake.ports, begun.operation._id)).outcome).toBe('pending');
      expect(await stateOf(begun.operation._id)).toMatchObject({
        state: 'pending',
        progress: { recovery: 'required', recoveryCode: 'marker-value-diverged', recoveryPageId: hexOf(pageId) },
      });
      // It neither adopts the stale value nor overwrites it, and the marker stays.
      expect(await pages().findOne({ _id: pageId })).toEqual(before);
    });
  });

  describe('old holders and races', () => {
    it('interleaves old holder marker domain and clear writes after reclaim and rejects different state and early clear', async () => {
      const fake = fakePointer();
      const [pageId] = await seedSorted(1);
      const { begun } = await transitionOp('pointer', [pageId]);
      const path = (await pages().findOne({ _id: pageId }))?.path as string;
      const final = fake.finalFor(path);
      await setMarker(begun.operation._id, pageId);
      const marker = await markerOf(pageId);

      // The old holder's lease is taken over; everything it tries from here matches nothing or stops before the write.
      const newHolder = await reclaim(begun.operation._id);
      const oldRenew = () => renewAuthorizationOperation(crowi, begun.operation._id, begun.token);
      const newRenew = () => renewAuthorizationOperation(crowi, begun.operation._id, newHolder.token);
      expect(await oldRenew()).toBe('lease-lost');
      const untouched = await pages().findOne({ _id: pageId });
      expect(await writePageUnderAccessTransition(crowi, { pageId, marker, targetDigest: TARGET, kind: 'pointer', final, renew: oldRenew })).toEqual({
        kind: 'lease-lost',
      });
      expect(
        await clearPageAccessTransition(crowi, { pageId, marker, targetDigest: TARGET, kind: 'pointer', mode: 'applied', final, renew: oldRenew }),
      ).toEqual({ kind: 'lease-lost' });
      expect(await pages().findOne({ _id: pageId })).toEqual(untouched);

      // Early clear: the new holder cannot release a Page that is not yet at the final values.
      expect(
        await clearPageAccessTransition(crowi, { pageId, marker, targetDigest: TARGET, kind: 'pointer', mode: 'applied', final, renew: newRenew }),
      ).toEqual({ kind: 'zero-match' });
      expect(await pages().findOne({ _id: pageId })).toEqual(untouched);

      // Different state: another writer changed a preserved field, so the write matches nothing.
      await pages().updateOne({ _id: pageId }, { $set: { grant: 2 } });
      expect(await writePageUnderAccessTransition(crowi, { pageId, marker, targetDigest: TARGET, kind: 'pointer', final, renew: newRenew })).toEqual({
        kind: 'zero-match',
      });
      await pages().updateOne({ _id: pageId }, { $set: { grant: 1 } });

      // A different operation's fence is a conflict before any write.
      expect(await writePageUnderAccessTransition(crowi, { pageId, marker, targetDigest: 'c'.repeat(64), kind: 'pointer', final, renew: newRenew })).toEqual({
        kind: 'marker-conflict',
      });

      // The new holder's own write and clear then go through in order.
      expect(await writePageUnderAccessTransition(crowi, { pageId, marker, targetDigest: TARGET, kind: 'pointer', final, renew: newRenew })).toEqual({
        kind: 'written',
      });
      expect(
        await clearPageAccessTransition(crowi, { pageId, marker, targetDigest: TARGET, kind: 'pointer', mode: 'applied', final, renew: newRenew }),
      ).toEqual({ kind: 'cleared' });
      expect(await pages().findOne({ _id: pageId })).toMatchObject({ accessPolicyTransition: null, accessGeneration: 3 });
    });

    it('clears a late marker as never applied or as applied at the registered fake resolver final while the default unavailable resolver leaves recovery required and visibility verification stays in phase two', async () => {
      const fake = fakePointer();
      const unavailable: AuthorizationOperationPorts = { ...fake.ports, pointerFinalResolver: createDefaultAuthorizationPorts().pointerFinalResolver };
      const [untouched, applied, failedUntouched] = await seedSorted(3);
      const lateOp = await transitionOp('pointer', [untouched, applied]);
      for (const id of [untouched, applied]) await setMarker(lateOp.begun.operation._id, id);
      const path = (await pages().findOne({ _id: applied }))?.path as string;
      await pages().updateOne({ _id: applied }, { $set: fake.finalFor(path) });
      // The operation finished; these markers landed after it (late).
      await terminalize(crowi, { id: lateOp.begun.operation._id, token: lateOp.begun.token, result: { kind: 'applied' } });
      // Another operation failed before applying anything; its marker landed late too.
      const failedOp = await transitionOp('pointer', [failedUntouched]);
      await setMarker(failedOp.begun.operation._id, failedUntouched);
      await terminalize(crowi, {
        id: failedOp.begun.operation._id,
        token: failedOp.begun.token,
        result: { kind: 'failed', failure: { kind: 'conflict', code: 'marker-contention' } },
      });

      const repair = async (id: Types.ObjectId, ports: AuthorizationOperationPorts, operationId = lateOp.begun.operation._id) => {
        const evidence = await evaluator.loadRawPageVersionEvidence(crowi, id);
        if (!evidence) throw new Error('missing');
        return repairTerminalPageTransition(crowi, {
          operation: await finishedOperation(operationId),
          intent: intentOf('pointer', operationId === lateOp.begun.operation._id ? [untouched, applied] : [failedUntouched]),
          evidence,
          ports,
        });
      };

      // The default resolver cannot say what the applied Page should hold, so it stays recovery-required...
      expect(await repair(applied, unavailable)).toEqual({ kind: 'recovery-required', code: 'pointer-final-unavailable' });
      expect((await pages().findOne({ _id: applied }))?.accessPolicyTransition).toBeTruthy();
      // ...a succeeded operation's Page still at its source proves nothing about never applying: without a final it
      // cannot be judged, and with one it is neither, so it stays either way...
      expect(await repair(untouched, unavailable)).toEqual({ kind: 'recovery-required', code: 'pointer-final-unavailable' });
      expect(await repair(untouched, fake.ports)).toEqual({ kind: 'marker-of-terminal-operation' });
      expect((await pages().findOne({ _id: untouched }))?.accessPolicyTransition).toBeTruthy();
      // ...while a failed operation's untouched Page needs no resolver at all: it never applied.
      expect(await repair(failedUntouched, unavailable, failedOp.begun.operation._id)).toEqual({ kind: 'cleared', mode: 'never-applied' });
      expect(await pages().findOne({ _id: failedUntouched })).toMatchObject({ accessPolicyTransition: null, accessGeneration: 3 });
      // With the registered resolver the applied Page is released at its final.
      expect(await repair(applied, fake.ports)).toEqual({ kind: 'cleared', mode: 'applied' });
      expect(await pages().findOne({ _id: applied })).toMatchObject({ accessPolicyTransition: null, accessGeneration: 3 });
    });

    it('makes access-first history-first and simultaneous independent marker acquisition retry or report busy', async () => {
      const historyInput = (pageId: Types.ObjectId, path: string, operationId: string) => ({
        pageId,
        operationId,
        kind: 'rename',
        fromPath: path,
        toPath: `${path}-moved`,
        fromStatus: 'published',
        fromStatusPresent: true,
        toStatus: 'published',
        actor: null,
        source: 'web' as const,
        buildEvent: (() => {
          throw new Error('not reached');
        }) as never,
      });

      // Access first: the history transition cannot enter a marked Page.
      const accessFirst = await seedPage({ path: '/authz-access-first' });
      await setMarker(newId(), accessFirst);
      expect(await enterTransition(crowi, historyInput(accessFirst, '/authz-access-first', 'h-1'))).toBeNull();
      expect(await pages().findOne({ _id: accessFirst })).toMatchObject({ path: '/authz-access-first', accessGeneration: 2 });
      expect((await pages().findOne({ _id: accessFirst }))?.historyTransition).toBeUndefined();

      // History first: the marker is not installed, and the caller is told who holds the Page.
      const historyFirst = await seedPage({ path: '/authz-history-first' });
      await pages().updateOne({ _id: historyFirst }, { $set: { historyTransition: { operationId: 'h-2', kind: 'rename' } } });
      expect(await setPageAccessTransition(crowi, { operationId: newId(), kind: 'pointer', targetDigest: TARGET, pageId: historyFirst })).toEqual({
        kind: 'busy',
        heldBy: 'history',
      });
      expect((await pages().findOne({ _id: historyFirst }))?.accessPolicyTransition).toBeUndefined();
      expect((await pages().findOne({ _id: historyFirst }))?.accessGeneration).toBe(1);

      // Simultaneous: exactly one side acquires the Page, whichever interleaving happens.
      for (let i = 0; i < 8; i++) {
        const path = `/authz-simultaneous-${i}`;
        const pageId = await seedPage({ path });
        const [access, history] = await Promise.all([
          setPageAccessTransition(crowi, { operationId: newId(), kind: 'pointer', targetDigest: TARGET, pageId }),
          enterTransition(crowi, historyInput(pageId, path, `h-sim-${i}`)),
        ]);
        expect([access.kind === 'set', history !== null].filter(Boolean)).toHaveLength(1);
        const row = await pages().findOne({ _id: pageId });
        // Never both: a marker and a history transition on one Page.
        expect(Boolean(row?.accessPolicyTransition) && Boolean(row?.historyTransition)).toBe(false);
        if (access.kind !== 'set') expect(access).toEqual({ kind: 'busy', heldBy: 'history' });
      }
    });

    it('rejects a former-token sequence that latches or clears before immutable-fence final state', async () => {
      const fake = fakePointer();
      const [pageId] = await seedSorted(1);
      const { begun } = await transitionOp('pointer', [pageId]);
      const path = (await pages().findOne({ _id: pageId }))?.path as string;
      const final = fake.finalFor(path);
      await setMarker(begun.operation._id, pageId);
      const marker = await markerOf(pageId);
      const oldHandle = createOperationHandle(crowi, begun.operation, begun.token);
      const holder = await reclaim(begun.operation._id);
      const oldRenew = () => renewAuthorizationOperation(crowi, begun.operation._id, begun.token);

      // The former token can neither latch the domain as applied nor release the marker.
      expect(await advanceOperationProgress(oldHandle, { firstDurableStep: true, domainApplied: true })).toBe('lease-lost');
      expect(
        await clearPageAccessTransition(crowi, { pageId, marker, targetDigest: TARGET, kind: 'pointer', mode: 'applied', final, renew: oldRenew }),
      ).toEqual({ kind: 'lease-lost' });
      expect((await stateOf(begun.operation._id)).progress.domainApplied).toBeUndefined();
      expect((await pages().findOne({ _id: pageId }))?.accessPolicyTransition).toBeTruthy();

      // Even the current holder cannot clear ahead of the final state: the fence and values decide, not the latch.
      const newRenew = () => renewAuthorizationOperation(crowi, begun.operation._id, holder.token);
      expect(
        await clearPageAccessTransition(crowi, { pageId, marker, targetDigest: TARGET, kind: 'pointer', mode: 'applied', final, renew: newRenew }),
      ).toEqual({ kind: 'zero-match' });
      expect(await pages().findOne({ _id: pageId })).toMatchObject({ accessGeneration: 2 });
    });

    it('lets old and new holders race post-latch clear into one success and one idempotent completion', async () => {
      const fake = fakePointer();
      const ids = await seedSorted(2);
      const { begun } = await transitionOp('pointer', ids);
      for (const id of ids) await setMarker(begun.operation._id, id);
      const oldHandle = createOperationHandle(crowi, begun.operation, begun.token);
      const paths = await Promise.all(ids.map(async (id) => (await pages().findOne({ _id: id }))?.path as string));
      const markers = await Promise.all(ids.map(markerOf));
      for (const [i, id] of ids.entries()) {
        await writePageUnderAccessTransition(crowi, {
          pageId: id,
          marker: markers[i],
          targetDigest: TARGET,
          kind: 'pointer',
          final: fake.finalFor(paths[i]),
          renew: async () => 'ok',
        });
      }
      expect(await advanceOperationProgress(oldHandle, { firstDurableStep: true, applyStarted: true, domainApplied: true })).toBe('recorded');

      // The two holders clear the same Page at the same instant: exactly one release, and the generation moves once.
      const clearing = () =>
        clearPageAccessTransition(crowi, {
          pageId: ids[0],
          marker: markers[0],
          targetDigest: TARGET,
          kind: 'pointer',
          mode: 'applied',
          final: fake.finalFor(paths[0]),
        });
      const raced = await Promise.all([clearing(), clearing()]);
      expect(raced.map((r) => r.kind).sort()).toEqual(['cleared', 'zero-match']);
      expect((await pages().findOne({ _id: ids[0] }))?.accessGeneration).toBe(3);

      // The new holder finishes the rest, and the operation completes once even though a Page was released under its feet.
      const { outcome } = await resumeWith(fake.ports, begun.operation._id);
      expect(outcome).toBe('completed');
      expect(await pages().countDocuments({ _id: { $in: ids }, accessPolicyTransition: null, accessGeneration: 3 })).toBe(2);
      expect(fake.audits.size).toBe(1);
      expect(await stateOf(begun.operation._id)).toMatchObject({ state: 'succeeded', result: { kind: 'applied' } });
      // The old holder's late completion finds a finished operation and changes nothing.
      const late = createOperationHandle(crowi, begun.operation, begun.token);
      expect(await advanceOperationProgress(late, { audit: { appended: true } })).toBe('lease-lost');
      expect((await stateOf(begun.operation._id)).state).toBe('succeeded');
    });
  });

  describe('fault injection and phase four contracts', () => {
    it('resumes at N plus one after marker domain write latch clear audit and invalidation faults using registered fake resolver ports', async () => {
      const Page = mongoose.model('Page');
      const original = Page.collection.updateOne.bind(Page.collection);
      const writesPerRun = 6;

      // A crash at every Page write of the operation: two markers, two domain writes, two clears.
      for (let fault = 1; fault <= writesPerRun; fault++) {
        const fake = fakePointer();
        const ids = await seedSorted(2);
        const { begun } = await transitionOp('pointer', ids);
        let calls = 0;
        const spy = jest.spyOn(Page.collection, 'updateOne').mockImplementation(((...args: unknown[]) => {
          calls += 1;
          if (calls === fault) throw new Error('injected write fault');
          return (original as (...a: unknown[]) => unknown)(...args);
        }) as never);
        // The driver's own message never reaches the caller: it is the redacted operational error.
        const thrown = await runCreatedPageTransition(crowi, begun.operation, begun.token, begun.freshStartPermit, contextOf(fake.ports)).catch(
          (err: unknown) => err,
        );
        expect(thrown).toMatchObject({ name: 'AuthorizationModelOperationalError', code: 'operation-failed' });
        expect(JSON.stringify({ message: (thrown as Error).message, stack: (thrown as Error).stack })).not.toContain('injected write fault');
        spy.mockRestore();

        // Whatever it got to, no Page is ahead of N + 1 except by a completed clear, and none is half-marked.
        for (const id of ids) {
          const row = await pages().findOne({ _id: id });
          expect([1, 2, 3]).toContain(row?.accessGeneration);
          if (row?.accessPolicyTransition) expect(row.accessGeneration).toBe(2);
        }

        const { outcome } = await resumeWith(fake.ports, begun.operation._id);
        expect(outcome).toBe('completed');
        for (const id of ids) {
          const row = await pages().findOne({ _id: id });
          expect(row).toMatchObject({ accessPolicyTransition: null, accessGeneration: 3 });
          expect(row?.authorizationPath).toBe(row?.path);
        }
        expect(await stateOf(begun.operation._id)).toMatchObject({ state: 'succeeded' });
      }

      // Faults of the audit and of the invalidation publisher: the Pages are released, the operation waits, a later holder finishes.
      const fake = fakePointer();
      fake.failInvalidations(1);
      fake.failAudits(1);
      const ids = await seedSorted(2);
      const { begun } = await transitionOp('pointer', ids);
      expect(await runCreatedPageTransition(crowi, begun.operation, begun.token, begun.freshStartPermit, contextOf(fake.ports))).toBe('pending');
      expect(await stateOf(begun.operation._id)).toMatchObject({ state: 'pending', progress: { domainApplied: true } });
      expect(await pages().countDocuments({ _id: { $in: ids }, accessPolicyTransition: null, accessGeneration: 3 })).toBe(2);
      expect((await resumeWith(fake.ports, begun.operation._id)).outcome).toBe('completed');
      expect(fake.audits.size).toBe(1);
      expect(fake.publications).toHaveLength(1);
      expect(await pages().countDocuments({ _id: { $in: ids }, accessGeneration: 3 })).toBe(2);
    });

    it('routes the phase four anchor clear through the shared marker-pinned clear and advances N plus one to N plus two with the history event', async () => {
      // The clear a marker-owning history command will call is this one helper, and it is the only site that releases a marker.
      const transitionSites = PAGE_WRITE_SITES.filter((site) => site.key.startsWith('service/page-access/page-transition.ts#'));
      expect(transitionSites.map((site) => site.key).sort()).toEqual([
        'service/page-access/page-transition.ts#clearPageAccessTransition',
        'service/page-access/page-transition.ts#setPageAccessTransition',
        'service/page-access/page-transition.ts#writePageUnderAccessTransition',
      ]);
      // The one marker-named runner is the batch release, which pins each Page's own marker as the single command does.
      expect(Object.keys(pageEventCommand).filter((name) => /marker|fence|pinned/i.test(name))).toEqual(['runMarkerReleaseEventBatch']);

      // One literal $set moves N + 1 to N + 2 and releases the marker; there is no second clear CAS.
      const updates: Record<string, unknown>[] = [];
      const Page = mongoose.model('Page');
      const original = Page.collection.updateOne.bind(Page.collection);
      const pageId = await seedPage({ accessGeneration: 6 });
      await setMarker(newId(), pageId);
      const marker = await markerOf(pageId);
      jest.spyOn(Page.collection, 'updateOne').mockImplementation(((filter: unknown, update: Record<string, unknown>, ...rest: unknown[]) => {
        updates.push(update);
        return (original as (...args: unknown[]) => unknown)(filter, update, ...rest);
      }) as never);
      expect(await clearPageAccessTransition(crowi, { pageId, marker, targetDigest: TARGET, kind: 'pointer', mode: 'never-applied' })).toEqual({
        kind: 'cleared',
      });
      expect(updates).toEqual([{ $set: { accessPolicyTransition: null, accessGeneration: 8 } }]);
    });
  });

  describe('reproducible fences and settled evidence', () => {
    it('terminates a source mismatch only before any marker and keeps a later Page mismatch pending with a closed issue', async () => {
      const [first, churned] = await seedSorted(2);

      // Before any marker: terminal (covered by the ninth-miss case); with a marker already placed the operation is only flagged.
      churnGrantOf(churned);
      const { begun } = await transitionOp('pointer', [first, churned]);
      await expireLease(operations(), begun.operation._id);
      const fake = fakePointer();
      const dispatcher = createAuthorizationOperationDispatcher(crowi, {
        resumers: { 'page-transition': createPageTransitionResumer({ ports: fake.ports }) },
        ports: fake.ports,
      });
      const report = await sweepAuthorizationOperations(crowi, dispatcher);

      expect(await stateOf(begun.operation._id)).toMatchObject({
        state: 'pending',
        progress: { recovery: 'required', recoveryCode: 'marker-source-mismatch', recoveryPageId: hexOf(churned) },
      });
      // The report names the operation and the Page it holds, and nothing that could hold a value.
      expect(report.issues).toEqual([{ code: 'marker-of-recovery-required-operation', operationId: hexOf(begun.operation._id), pageId: hexOf(first) }]);
      expect((await pages().findOne({ _id: first }))?.accessPolicyTransition.operationId.equals(begun.operation._id)).toBe(true);
      expect((await pages().findOne({ _id: churned }))?.accessPolicyTransition).toBeUndefined();
    });

    it('keeps distinct member fences reproducible from one operation and rule digest without fixing pointer finals', async () => {
      const fake = fakePointer();
      const ids = await seedSorted(3);
      const { begun } = await transitionOp('pointer', ids);
      for (const id of ids) await setMarker(begun.operation._id, id);
      const fences = new Set<string>();
      for (const id of ids) {
        const marker = await markerOf(id);
        // From the operation id, the rule digest and the marker's own recorded source alone the fence is reproduced.
        expect(
          computeFence({ operationId: begun.operation._id, kind: 'pointer', targetDigest: TARGET, pageId: id, sourceDigestInputs: marker.sourceDigestInputs }),
        ).toBe(marker.fence);
        fences.add(marker.fence);
      }
      expect(fences.size).toBe(3);

      // What the resolver says later never enters a fence: the marker holds no final, and changing the answer changes nothing.
      const before = await Promise.all(ids.map(async (id) => (await markerOf(id)).fence));
      for (const id of ids)
        fake.override.set((await pages().findOne({ _id: id }))?.path as string, { effectiveAccessPolicyId: newId(), authorizationPath: '/authz-later' });
      const after = await Promise.all(ids.map(async (id) => (await markerOf(id)).fence));
      expect(after).toEqual(before);
      for (const id of ids) {
        const stored = JSON.stringify((await pages().findOne({ _id: id }))?.accessPolicyTransition);
        expect(stored).not.toContain('/authz-later');
        expect(stored).not.toContain('authorizationPath');
      }
      expect(JSON.stringify((await operations().findOne({ _id: begun.operation._id }))?.intent)).not.toContain('authorizationPath');
    });

    it('never infers applied from generation alone and fences an old holder from latch and clear', async () => {
      const fake = fakePointer();
      const [pageId] = await seedSorted(1);
      const { begun } = await transitionOp('pointer', [pageId]);
      const inspect = createPageTransitionEvidenceInspector(fake.ports);

      // Generation N + 2 with the source values and no marker is not "applied": nothing says this operation wrote it.
      const handle = createOperationHandle(crowi, begun.operation, begun.token);
      await advanceOperationProgress(handle, { firstDurableStep: true, applyStarted: true });
      await pages().updateOne({ _id: pageId }, { $set: { accessGeneration: 3 } });
      const current = (await readAuthorizationOperationPrimary(crowi, begun.operation._id))!;
      expect(await inspect(crowi, current)).toEqual({ kind: 'indeterminate', code: 'corrupt-evidence' });

      // A marker at N + 1 with the source values, before the latch, is only prepared; the values decide, not the counter.
      await pages().updateOne({ _id: pageId }, { $set: { accessGeneration: 1 } });
      await setMarker(begun.operation._id, pageId);
      const marked = (await readAuthorizationOperationPrimary(crowi, begun.operation._id))!;
      expect(await inspect(crowi, marked)).toEqual({ kind: 'prepared-only' });

      // After the latch, a marker Page that is not at the resolver's final does not count as applied either.
      const latched = await reclaim(begun.operation._id);
      const latchHandle = createOperationHandle(crowi, latched.operation, latched.token);
      expect(await advanceOperationProgress(latchHandle, { domainApplied: true })).toBe('recorded');
      const afterLatch = (await readAuthorizationOperationPrimary(crowi, begun.operation._id))!;
      expect(await inspect(crowi, afterLatch)).toEqual({ kind: 'indeterminate', code: 'corrupt-evidence' });

      // The former holder is fenced from both the latch and the clear.
      expect(await advanceOperationProgress(handle, { domainApplied: true })).toBe('lease-lost');
      const marker = await markerOf(pageId);
      expect(
        await clearPageAccessTransition(crowi, {
          pageId,
          marker,
          targetDigest: TARGET,
          kind: 'pointer',
          mode: 'applied',
          final: fake.finalFor((await pages().findOne({ _id: pageId }))?.path as string),
          renew: () => renewAuthorizationOperation(crowi, begun.operation._id, begun.token),
        }),
      ).toEqual({ kind: 'lease-lost' });
      expect((await pages().findOne({ _id: pageId }))?.accessPolicyTransition).toBeTruthy();
    });
  });
  describe('generation zero, marker ownership and completion values', () => {
    /** A marker that `operationId` would have placed on the Page over the same source, as a second operation of the same kind and rule. */
    const markerOfOperation = (operationId: Types.ObjectId, pageId: Types.ObjectId, from: PageAccessTransition): PageAccessTransition => ({
      operationId,
      kind: 'pointer',
      fence: computeFence({ operationId, kind: 'pointer', targetDigest: TARGET, pageId, sourceDigestInputs: from.sourceDigestInputs }),
      sourceDigestInputs: from.sourceDigestInputs,
    });

    /** Swap a Page's marker for `replacement` just before the first raw evidence load of that Page: it changed hands after it was listed. */
    const handOverOnFirstLoad = (pageId: Types.ObjectId, replacement: PageAccessTransition) => {
      const original = evaluator.loadRawPageVersionEvidence;
      let done = false;
      return jest.spyOn(evaluator, 'loadRawPageVersionEvidence').mockImplementation(async (c, id) => {
        if (!done && id.equals(pageId)) {
          done = true;
          await pages().updateOne({ _id: pageId }, { $set: { accessPolicyTransition: replacement } });
        }
        return original(c, id);
      });
    };

    /** A finished operation A whose marker is still on the Page, and a live operation B of the same kind and rule. */
    async function finishedWithLeftoverMarker() {
      const [pageId] = await seedSorted(1);
      const a = await transitionOp('pointer', [pageId]);
      await setMarker(a.begun.operation._id, pageId);
      await terminalize(crowi, { id: a.begun.operation._id, token: a.begun.token, result: { kind: 'applied' } });
      const b = await transitionOp('pointer', [pageId]);
      const markerA = await markerOf(pageId);
      return { pageId, a, b, markerA, markerB: markerOfOperation(b.begun.operation._id, pageId, markerA) };
    }

    it('places a marker only on a row whose generation is zero or missing and never on one that is present and null', async () => {
      const nullRow = await seedPage({ accessGeneration: null });
      const zeroRow = await seedPage({ accessGeneration: 0 });
      const missingRow = await seedPage({});
      await pages().updateOne({ _id: missingRow }, { $unset: { accessGeneration: '' } });
      expect(await pages().findOne({ _id: nullRow })).toMatchObject({ accessGeneration: null });

      const filters: Record<string, unknown>[] = [];
      const Page = mongoose.model('Page');
      const original = Page.collection.updateOne.bind(Page.collection);
      jest.spyOn(Page.collection, 'updateOne').mockImplementation(((filter: Record<string, unknown>, ...rest: unknown[]) => {
        filters.push(filter);
        return (original as (...args: unknown[]) => unknown)(filter, ...rest);
      }) as never);

      const operationId = newId();
      // The null row matches neither branch, so every re-read misses and the install gives up on the ninth.
      expect(await setPageAccessTransition(crowi, { operationId, kind: 'pointer', targetDigest: TARGET, pageId: nullRow })).toEqual({
        kind: 'source-mismatch-exhausted',
      });
      expect(filters).toHaveLength(PAGE_TRANSITION_MARKER_ATTEMPTS);
      expect(filters[0].$or).toEqual([{ accessGeneration: 0 }, { accessGeneration: { $exists: false } }]);
      const untouched = await pages().findOne({ _id: nullRow });
      expect(untouched?.accessGeneration).toBeNull();
      expect(untouched?.accessPolicyTransition ?? null).toBeNull();

      for (const pageId of [zeroRow, missingRow]) {
        expect(await setPageAccessTransition(crowi, { operationId, kind: 'pointer', targetDigest: TARGET, pageId })).toMatchObject({
          kind: 'set',
          generation: 1,
        });
      }
    });

    it('does not release or report a marker that another operation took over after the sweep listed the Page', async () => {
      const { pageId, a, b, markerA, markerB } = await finishedWithLeftoverMarker();
      // Between the listing of A's marker and the read that follows it, A's marker was released and B placed its own.
      expect(markerB.fence).not.toBe(markerA.fence);
      handOverOnFirstLoad(pageId, markerB);
      const before = { generation: 2 };

      const fake = fakePointer();
      const dispatcher = createAuthorizationOperationDispatcher(crowi, {
        resumers: { 'page-transition': createPageTransitionResumer({ ports: fake.ports }) },
        ports: fake.ports,
      });
      const report = await sweepAuthorizationOperations(crowi, dispatcher);

      // B's marker and the generation it holds are untouched, and nothing is said about A's leftover: it is B's Page now.
      const row = await pages().findOne({ _id: pageId });
      expect(row?.accessPolicyTransition?.operationId.equals(b.begun.operation._id)).toBe(true);
      expect(row?.accessGeneration).toBe(before.generation);
      expect(report.issues).toEqual([]);
      expect(report.counts.completed).toBe(0);
      expect(await stateOf(a.begun.operation._id)).toMatchObject({ state: 'succeeded' });
    });

    it('refuses to repair a Page whose marker belongs to a different operation than the finished one', async () => {
      const { pageId, a, markerB } = await finishedWithLeftoverMarker();
      await pages().updateOne({ _id: pageId }, { $set: { accessPolicyTransition: markerB } });
      const before = await pages().findOne({ _id: pageId });
      const evidence = await evaluator.loadRawPageVersionEvidence(crowi, pageId);
      if (!evidence) throw new Error('missing');

      const fake = fakePointer();
      expect(
        await repairTerminalPageTransition(crowi, {
          operation: await finishedOperation(a.begun.operation._id),
          intent: intentOf('pointer', [pageId]),
          evidence,
          ports: fake.ports,
        }),
      ).toEqual({
        kind: 'not-marked',
      });
      expect(await pages().findOne({ _id: pageId })).toEqual(before);
    });

    it('does not count a marker as this operation partial work when it changed hands after the Page was listed', async () => {
      const fake = fakePointer();
      const [pageId] = await seedSorted(1);
      const a = await transitionOp('pointer', [pageId]);
      const markerA = (await setMarker(a.begun.operation._id, pageId)) && (await markerOf(pageId));
      const inspect = createPageTransitionEvidenceInspector(fake.ports);
      const current = (await readAuthorizationOperationPrimary(crowi, a.begun.operation._id))!;
      // Without a hand-over the marker is A's partial work.
      expect(await inspect(crowi, current)).toEqual({ kind: 'prepared-only' });

      const other = newId();
      handOverOnFirstLoad(pageId, markerOfOperation(other, pageId, markerA));
      // With one, the Page is somebody else's and A has nothing there.
      expect(await inspect(crowi, current)).toEqual({ kind: 'absent' });
    });

    it('resolves the pointer of a hierarchy operation for the path the Page ends at and never for the path it has before the move', async () => {
      const [pageId] = await seedSorted(1);
      const asked: string[] = [];
      const policies = new Map<string, Types.ObjectId>();
      const ports: AuthorizationOperationPorts = {
        ...createDefaultAuthorizationPorts(),
        pointerFinalResolver: async (_c, page) => {
          asked.push(page.path);
          if (!policies.has(page.path)) policies.set(page.path, newId());
          return { effectiveAccessPolicyId: policies.get(page.path) as Types.ObjectId, authorizationPath: page.path };
        },
        hierarchyFinalResolver: async () => ({ path: '/moved/here', status: 'published' }),
      };

      const resolved = await resolveFinalForPage(crowi, intentOf('hierarchy', [pageId]), { _id: pageId, path: '/old/place' }, ports);
      expect(asked).toEqual(['/moved/here']);
      expect(resolved).toEqual({
        final: { path: '/moved/here', status: 'published', effectiveAccessPolicyId: policies.get('/moved/here'), authorizationPath: '/moved/here' },
        unavailable: false,
      });

      // A hierarchy that cannot say where the Page ends up never reaches the pointer resolver.
      asked.length = 0;
      const unplaced: AuthorizationOperationPorts = { ...ports, hierarchyFinalResolver: createDefaultAuthorizationPorts().hierarchyFinalResolver };
      expect(await resolveFinalForPage(crowi, intentOf('hierarchy', [pageId]), { _id: pageId, path: '/old/place' }, unplaced)).toEqual({
        final: null,
        unavailable: true,
      });
      expect(asked).toEqual([]);
    });

    it('rewrites the authorization path when the policy pointer is already the final one and clears only at the final path', async () => {
      const fake = fakePointer();
      const policy = newId();
      const [pageId] = await seedSorted(1, { effectiveAccessPolicyId: policy, authorizationPath: '/old-anchor' });
      const path = (await pages().findOne({ _id: pageId }))?.path as string;
      fake.override.set(path, { effectiveAccessPolicyId: policy, authorizationPath: '/new-anchor' });
      const { begun } = await transitionOp('pointer', [pageId]);

      expect(await runCreatedPageTransition(crowi, begun.operation, begun.token, begun.freshStartPermit, contextOf(fake.ports))).toBe('completed');
      const row = await pages().findOne({ _id: pageId });
      expect(row).toMatchObject({ authorizationPath: '/new-anchor', accessPolicyTransition: null, accessGeneration: 3 });
      expect(row?.effectiveAccessPolicyId.equals(policy)).toBe(true);
      expect(await stateOf(begun.operation._id)).toMatchObject({ state: 'succeeded' });
    });

    it('classifies and clears against the authorization path of the final values, which the source inputs do not record', async () => {
      const policy = newId();
      const [pageId] = await seedSorted(1, { effectiveAccessPolicyId: policy, authorizationPath: '/a' });
      await setMarker(newId(), pageId);
      const marker = await markerOf(pageId);
      const evidence = (await evaluator.loadRawPageVersionEvidence(crowi, pageId))!;
      const finalAt = (authorizationPath: string) => ({ effectiveAccessPolicyId: policy, authorizationPath });

      expect(evidence.authorizationPath).toBe('/a');
      expect(classifyMarkedPage(evidence, marker, 'pointer', finalAt('/a'))).toBe('final');
      // The policy pointer already equals the final one, but the path does not: not at the final, and the source fields still hold.
      expect(classifyMarkedPage(evidence, marker, 'pointer', finalAt('/b'))).toBe('source');

      // A clear that names another path matches nothing and leaves the marker and the generation as they were.
      const before = await pages().findOne({ _id: pageId });
      expect(await clearPageAccessTransition(crowi, { pageId, marker, targetDigest: TARGET, kind: 'pointer', mode: 'applied', final: finalAt('/b') })).toEqual({
        kind: 'zero-match',
      });
      expect(await pages().findOne({ _id: pageId })).toEqual(before);
      expect(await clearPageAccessTransition(crowi, { pageId, marker, targetDigest: TARGET, kind: 'pointer', mode: 'applied', final: finalAt('/a') })).toEqual({
        kind: 'cleared',
      });
    });
  });

  describe('releasing the markers after the latch', () => {
    /** Run `hook` once, while the operation publishes its invalidation: after the latch and before any marker is released. */
    const duringInvalidation = (ports: AuthorizationOperationPorts, hook: () => Promise<void>) => {
      const publish = ports.invalidationPublisher;
      ports.invalidationPublisher = async (c, target) => {
        await hook();
        return publish(c, target);
      };
    };

    const pageOf = async (pageId: Types.ObjectId) =>
      (await pages().findOne({ _id: pageId })) as unknown as {
        path: string;
        accessGeneration: number;
        accessPolicyTransition: { operationId: Types.ObjectId } | null;
      };

    it('keeps the operation pending and the marker in place when the final changes after the latch and the clear matches nothing', async () => {
      const fake = fakePointer();
      const [pageId] = await seedSorted(1);
      const path = (await pageOf(pageId)).path;
      const { begun } = await transitionOp('pointer', [pageId]);
      duringInvalidation(fake.ports, async () => {
        fake.override.set(path, { effectiveAccessPolicyId: newId(), authorizationPath: path });
      });

      expect(await runCreatedPageTransition(crowi, begun.operation, begun.token, begun.freshStartPermit, contextOf(fake.ports))).toBe('pending');
      expect(await stateOf(begun.operation._id)).toMatchObject({
        state: 'pending',
        progress: { domainApplied: true, recovery: 'required', recoveryCode: 'marker-value-diverged', recoveryPageId: hexOf(pageId) },
      });
      // The Page still holds this operation's marker at N + 1, and nothing after the release step ran.
      const row = await pageOf(pageId);
      expect(row.accessGeneration).toBe(2);
      expect(row.accessPolicyTransition?.operationId.equals(begun.operation._id)).toBe(true);
      expect(fake.audits.size).toBe(0);
    });

    it('keeps the operation pending and flags a marker whose fence no longer matches instead of counting it released', async () => {
      const fake = fakePointer();
      const [pageId] = await seedSorted(1);
      const { begun } = await transitionOp('pointer', [pageId]);
      duringInvalidation(fake.ports, async () => {
        await pages().updateOne({ _id: pageId }, { $set: { 'accessPolicyTransition.fence': 'b'.repeat(64) } });
      });

      expect(await runCreatedPageTransition(crowi, begun.operation, begun.token, begun.freshStartPermit, contextOf(fake.ports))).toBe('pending');
      expect(await stateOf(begun.operation._id)).toMatchObject({
        state: 'pending',
        progress: { recovery: 'required', recoveryCode: 'marker-conflict', recoveryPageId: hexOf(pageId) },
      });
      const row = await pageOf(pageId);
      expect(row.accessGeneration).toBe(2);
      expect(row.accessPolicyTransition?.operationId.equals(begun.operation._id)).toBe(true);
      expect(fake.audits.size).toBe(0);
    });

    it('still completes when another holder released the marker between the read and the clear', async () => {
      const fake = fakePointer();
      const [pageId] = await seedSorted(1);
      const path = (await pageOf(pageId)).path;
      const { begun } = await transitionOp('pointer', [pageId]);
      let armed = false;
      duringInvalidation(fake.ports, async () => {
        armed = true;
      });
      // The first read of the marked Page after the invalidation is the release step's: the other holder clears right behind it.
      const spy = afterEvidenceLoad(async (id, evidence) => {
        if (!armed || !id.equals(pageId) || !evidence?.accessPolicyTransition) return;
        armed = false;
        expect(
          await clearPageAccessTransition(crowi, {
            pageId,
            marker: evidence.accessPolicyTransition,
            targetDigest: TARGET,
            kind: 'pointer',
            mode: 'applied',
            final: fake.finalFor(path),
          }),
        ).toEqual({ kind: 'cleared' });
      });

      expect(await runCreatedPageTransition(crowi, begun.operation, begun.token, begun.freshStartPermit, contextOf(fake.ports))).toBe('completed');
      spy.mockRestore();
      expect(armed).toBe(false);
      expect(await pageOf(pageId)).toMatchObject({ accessPolicyTransition: null, accessGeneration: 3 });
      expect(await stateOf(begun.operation._id)).toMatchObject({ state: 'succeeded', result: { kind: 'applied' } });
    });
  });

  describe('the fixed lifecycle status of an intent', () => {
    /** A lifecycle intent whose fixed status is `status`; `omit` leaves the key out entirely. */
    const lifecycleIntent = (pageIds: readonly Types.ObjectId[], status: unknown, omit = false) => ({
      audit: { action: 'page-transition' },
      invalidation: { kind: 'page-transition-operation', operationId: hexOf(newId()) },
      transition: { kind: 'lifecycle', targetDigest: TARGET, ...(omit ? {} : { status }), region: { kind: 'pages', pageIds: pageIds.map(hexOf) } },
    });

    const invalidStatuses: Array<[string, unknown, boolean]> = [
      ['a number', 17, false],
      ['an unknown string', 'bogus', false],
      ['the empty string', '', false],
      ['the transitional renaming status', 'renaming', false],
      ['an object', { value: 'deleted' }, false],
      ['an array', ['deleted'], false],
      ['a boolean', true, false],
      ['a missing key', undefined, true],
    ];

    it('accepts null and every settled Page status and reads back exactly the fixed value', () => {
      for (const status of [null, 'published', 'wip', 'deleted', 'deprecated', 'draft']) {
        expect(readPageTransitionIntent({ intent: lifecycleIntent([newId()], status) })).toMatchObject({ kind: 'lifecycle', status });
      }
      for (const [label, status, omit] of invalidStatuses) {
        expect({ label, intent: readPageTransitionIntent({ intent: lifecycleIntent([newId()], status, omit) }) }).toEqual({ label, intent: null });
      }
      // Only a lifecycle operation carries a fixed status: another kind never reads one from its intent.
      const pointer = readPageTransitionIntent({ intent: transitionIntent('pointer', [newId()]) });
      expect(pointer).not.toBeNull();
      expect(pointer && 'status' in pointer).toBe(false);
    });

    it('ends a lifecycle operation whose fixed status is invalid as an invalid intent before any marker or Page write, for a created run and for a resumed one', async () => {
      const fake = fakePointer();
      for (const [label, status, omit] of invalidStatuses) {
        const [pageId] = await seedSorted(1);
        const begun = created(
          await beginAuthorizationOperation(
            crowi,
            beginInput({ kind: 'page-transition', command: 'transition', intent: lifecycleIntent([pageId], status, omit) }),
          ),
        );
        const outcome = await runCreatedPageTransition(crowi, begun.operation, begun.token, begun.freshStartPermit, contextOf(fake.ports));
        expect({ label, outcome }).toEqual({ label, outcome: 'failed' });
        expect(await stateOf(begun.operation._id)).toMatchObject({
          state: 'failed',
          result: { kind: 'failed', failure: { kind: 'invalid-intent', code: 'transition-intent-invalid' } },
        });
        // Nothing was marked or written: the Page still holds its status and generation, and no marker names the operation.
        expect(await pages().findOne({ _id: pageId })).toMatchObject({ status: 'published', accessGeneration: 1 });
        expect((await pages().findOne({ _id: pageId }))?.accessPolicyTransition ?? null).toBeNull();
        expect(await pages().countDocuments({ 'accessPolicyTransition.operationId': begun.operation._id })).toBe(0);
      }

      // A holder that takes the operation over later reaches the same terminal state.
      const [pageId] = await seedSorted(1);
      const crashed = created(
        await beginAuthorizationOperation(crowi, beginInput({ kind: 'page-transition', command: 'transition', intent: lifecycleIntent([pageId], 17) })),
      );
      const { outcome } = await resumeWith(fake.ports, crashed.operation._id);
      expect(outcome).toBe('failed');
      expect(await stateOf(crashed.operation._id)).toMatchObject({ state: 'failed', result: { failure: { kind: 'invalid-intent' } } });
      expect(await pages().findOne({ _id: pageId })).toMatchObject({ status: 'published', accessGeneration: 1 });
      expect((await pages().findOne({ _id: pageId }))?.accessPolicyTransition ?? null).toBeNull();
    });

    it('refuses a final status that is not a settled Page status before the write reaches the Page, and lets a settled one through', async () => {
      const pageId = await seedPage();
      const marker = (await setMarker(newId(), pageId, 'lifecycle')).fence;
      const stored = await markerOf(pageId);
      expect(marker.fence).toBe(stored.fence);
      for (const status of [17, 'bogus', 'renaming', {}, []]) {
        await expect(
          writePageUnderAccessTransition(crowi, {
            pageId,
            marker: stored,
            targetDigest: TARGET,
            kind: 'lifecycle',
            final: { status: status as never },
            renew: async () => 'ok',
          }),
        ).rejects.toMatchObject({ name: 'PageTransitionInputError' });
      }
      expect(await pages().findOne({ _id: pageId })).toMatchObject({ status: 'published', accessGeneration: 2 });
      expect(
        await writePageUnderAccessTransition(crowi, {
          pageId,
          marker: stored,
          targetDigest: TARGET,
          kind: 'lifecycle',
          final: { status: 'deleted' },
          renew: async () => 'ok',
        }),
      ).toEqual({ kind: 'written' });
      expect((await pages().findOne({ _id: pageId }))?.status).toBe('deleted');
    });
  });
  describe('the kind of a marker', () => {
    const KINDS: readonly PageTransitionKind[] = ['pointer', 'lifecycle', 'hierarchy'];
    const MISMATCHES = KINDS.flatMap((markerKind) => KINDS.filter((kind) => kind !== markerKind).map((kind) => [markerKind, kind] as const));

    /** Values a write of `kind` moves a seeded Page to, every one of them different from what the Page holds. */
    const movedFinalOf = (kind: PageTransitionKind): PageTransitionFinal => {
      if (kind === 'pointer') return { effectiveAccessPolicyId: newId(), authorizationPath: '/authz-pointer-final' };
      if (kind === 'lifecycle') return { status: 'deleted' };
      return { path: `/authz-moved-${hexOf(newId())}`, status: 'deleted', effectiveAccessPolicyId: newId(), authorizationPath: '/authz-moved' };
    };

    /** The values a seeded Page already holds, as the final of `kind`: a clear that trusted them would find the Page applied. */
    const heldFinalOf = (kind: PageTransitionKind, path: string): PageTransitionFinal => {
      if (kind === 'pointer') return { effectiveAccessPolicyId: null, authorizationPath: null };
      if (kind === 'lifecycle') return { status: 'published' };
      return { path, status: 'published', effectiveAccessPolicyId: null, authorizationPath: null };
    };

    const rowOf = (pageId: Types.ObjectId) => pages().findOne({ _id: pageId });

    it('refuses a write whose kind is not the kind of the marker and leaves the Page as it was', async () => {
      for (const [markerKind, kind] of MISMATCHES) {
        const pageId = await seedPage();
        await setMarker(newId(), pageId, markerKind);
        const marker = await markerOf(pageId);
        const before = await rowOf(pageId);

        const written = await writePageUnderAccessTransition(crowi, {
          pageId,
          marker,
          targetDigest: TARGET,
          kind,
          final: movedFinalOf(kind),
          renew: async () => 'ok',
        });
        expect({ markerKind, kind, written }).toEqual({ markerKind, kind, written: { kind: 'marker-conflict' } });
        expect(await rowOf(pageId)).toEqual(before);
      }
    });

    it('refuses a clear whose kind is not the kind of the marker, in both modes, and leaves the Page and its marker as they were', async () => {
      for (const [markerKind, kind] of MISMATCHES) {
        const pageId = await seedPage();
        await setMarker(newId(), pageId, markerKind);
        const marker = await markerOf(pageId);
        const before = await rowOf(pageId);

        const neverApplied = await clearPageAccessTransition(crowi, { pageId, marker, targetDigest: TARGET, kind, mode: 'never-applied' });
        expect({ markerKind, kind, neverApplied }).toEqual({ markerKind, kind, neverApplied: { kind: 'marker-conflict' } });
        const applied = await clearPageAccessTransition(crowi, {
          pageId,
          marker,
          targetDigest: TARGET,
          kind,
          mode: 'applied',
          final: heldFinalOf(kind, (before as unknown as { path: string }).path),
        });
        expect({ markerKind, kind, applied }).toEqual({ markerKind, kind, applied: { kind: 'marker-conflict' } });
        expect(await rowOf(pageId)).toEqual(before);

        // Refused for its kind alone: the marker's own kind releases the same Page.
        expect(await clearPageAccessTransition(crowi, { pageId, marker, targetDigest: TARGET, kind: markerKind, mode: 'never-applied' })).toEqual({
          kind: 'cleared',
        });
        expect(await rowOf(pageId)).toMatchObject({ accessPolicyTransition: null, accessGeneration: 3 });
      }
    });

    it('matches nothing when the marker the caller holds names a kind that the stored marker does not have', async () => {
      const pageId = await seedPage();
      await setMarker(newId(), pageId, 'lifecycle');
      const held = await markerOf(pageId);
      // The stored marker now disagrees with the snapshot, while its operation id and fence still equal the snapshot's.
      await pages().updateOne({ _id: pageId }, { $set: { 'accessPolicyTransition.kind': 'pointer' } });
      const before = await rowOf(pageId);

      expect(
        await writePageUnderAccessTransition(crowi, {
          pageId,
          marker: held,
          targetDigest: TARGET,
          kind: 'lifecycle',
          final: { status: 'deleted' },
          renew: async () => 'ok',
        }),
      ).toEqual({
        kind: 'zero-match',
      });
      expect(await clearPageAccessTransition(crowi, { pageId, marker: held, targetDigest: TARGET, kind: 'lifecycle', mode: 'never-applied' })).toEqual({
        kind: 'zero-match',
      });
      expect(await rowOf(pageId)).toEqual(before);
    });

    it('keeps the operation pending and flags a marker of another kind, consistent with its own fence, instead of releasing it', async () => {
      const fake = fakePointer();
      const [pageId] = await seedSorted(1);
      const { begun } = await transitionOp('pointer', [pageId]);
      // After the latch and before any marker is released, the marker becomes one that names another kind and carries the fence that kind produces.
      const publish = fake.ports.invalidationPublisher;
      fake.ports.invalidationPublisher = async (c, target) => {
        const held = await markerOf(pageId);
        const fence = computeFence({
          operationId: held.operationId,
          kind: 'lifecycle',
          targetDigest: TARGET,
          pageId,
          sourceDigestInputs: held.sourceDigestInputs,
        });
        await pages().updateOne({ _id: pageId }, { $set: { 'accessPolicyTransition.kind': 'lifecycle', 'accessPolicyTransition.fence': fence } });
        return publish(c, target);
      };

      expect(await runCreatedPageTransition(crowi, begun.operation, begun.token, begun.freshStartPermit, contextOf(fake.ports))).toBe('pending');
      expect(await stateOf(begun.operation._id)).toMatchObject({
        state: 'pending',
        progress: { recovery: 'required', recoveryCode: 'marker-conflict', recoveryPageId: hexOf(pageId) },
      });
      expect(await rowOf(pageId)).toMatchObject({ accessGeneration: 2, accessPolicyTransition: { kind: 'lifecycle' } });
      expect(fake.audits.size).toBe(0);
    });

    it('flags a marker that changed kind between the read and the clear as a marker conflict, not as a source mismatch', async () => {
      const fake = fakePointer();
      const [pageId] = await seedSorted(1);
      const { begun } = await transitionOp('pointer', [pageId]);
      let armed = false;
      const publish = fake.ports.invalidationPublisher;
      fake.ports.invalidationPublisher = async (c, target) => {
        armed = true;
        return publish(c, target);
      };
      // The first read of the marked Page after the latch is the release step's: the marker changes kind right behind it.
      afterEvidenceLoad(async (id, evidence) => {
        if (!armed || !id.equals(pageId) || !evidence?.accessPolicyTransition) return;
        armed = false;
        const held = evidence.accessPolicyTransition;
        const fence = computeFence({
          operationId: held.operationId,
          kind: 'lifecycle',
          targetDigest: TARGET,
          pageId,
          sourceDigestInputs: held.sourceDigestInputs,
        });
        await pages().updateOne({ _id: pageId }, { $set: { 'accessPolicyTransition.kind': 'lifecycle', 'accessPolicyTransition.fence': fence } });
      });

      expect(await runCreatedPageTransition(crowi, begun.operation, begun.token, begun.freshStartPermit, contextOf(fake.ports))).toBe('pending');
      expect(await stateOf(begun.operation._id)).toMatchObject({
        state: 'pending',
        progress: { domainApplied: true, recovery: 'required', recoveryCode: 'marker-conflict', recoveryPageId: hexOf(pageId) },
      });
      expect(await rowOf(pageId)).toMatchObject({ accessGeneration: 2, accessPolicyTransition: { kind: 'lifecycle' } });
    });

    it('does not latch the region as applied over a marker of another kind that the final scan reads', async () => {
      const fake = fakePointer();
      const [pageId] = await seedSorted(1);
      const { begun } = await transitionOp('pointer', [pageId]);
      let resolved = 0;
      const resolve = fake.ports.pointerFinalResolver;
      fake.ports.pointerFinalResolver = async (c, page) => {
        resolved += 1;
        return resolve(c, page);
      };
      // The apply step asks the resolver once, before its write; the next read of the marked Page is the final scan's.
      afterEvidenceLoad(async (id, evidence) => {
        if (resolved !== 1 || !id.equals(pageId) || !evidence?.accessPolicyTransition) return;
        resolved = -1;
        const held = evidence.accessPolicyTransition;
        held.kind = 'lifecycle';
        held.fence = computeFence({
          operationId: held.operationId,
          kind: 'lifecycle',
          targetDigest: TARGET,
          pageId,
          sourceDigestInputs: held.sourceDigestInputs,
        });
      });

      expect(await runCreatedPageTransition(crowi, begun.operation, begun.token, begun.freshStartPermit, contextOf(fake.ports))).toBe('pending');
      expect(resolved).toBe(-1);
      const state = await stateOf(begun.operation._id);
      expect(state).toMatchObject({ state: 'pending', progress: { recovery: 'required', recoveryCode: 'marker-conflict', recoveryPageId: hexOf(pageId) } });
      expect(state.progress.domainApplied).toBeUndefined();
      expect(fake.audits.size).toBe(0);
    });
  });

  describe('driver failures of the Page scans', () => {
    afterEach(() => jest.restoreAllMocks());

    /** Every driver cursor read fails: the Page listings of the marker sweep and of the region scan are cursor reads. */
    const failCursorReads = (injected: Error) => jest.spyOn(mongoose.mongo.FindCursor.prototype, 'toArray').mockRejectedValue(injected);

    it('maps a driver failure of the marker sweep listing to the redacted operational error', async () => {
      const fake = fakePointer();
      const dispatcher = createAuthorizationOperationDispatcher(crowi, { ports: fake.ports });
      const injected = newDriverFailure();
      failCursorReads(injected);

      const thrown = await sweepAuthorizationOperations(crowi, dispatcher, {
        cursor: { version: 1, operations: { done: true }, markers: { done: false, after: null }, revisions: { done: true } },
      }).catch((err: unknown) => err);
      expectRedactedOperationalError(thrown, injected);
    });

    it('maps a driver failure of the region and marker scan of a resumer to the redacted operational error', async () => {
      const fake = fakePointer();
      const [pageId] = await seedSorted(1);
      const { begun } = await transitionOp('pointer', [pageId]);
      const injected = newDriverFailure();
      failCursorReads(injected);

      const thrown = await runCreatedPageTransition(crowi, begun.operation, begun.token, begun.freshStartPermit, contextOf(fake.ports)).catch(
        (err: unknown) => err,
      );
      expectRedactedOperationalError(thrown, injected);
      // Nothing was written: the Page carries no marker.
      expect((await pages().findOne({ _id: pageId }))?.accessPolicyTransition ?? null).toBeNull();
    });
  });
});
