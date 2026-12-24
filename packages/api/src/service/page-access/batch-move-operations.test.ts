import type { BatchMoveEntry } from '@crowi/api-contract';
import { Types } from 'mongoose';
import * as batchModel from 'src/models/batch-move';
import { type PolicySnapshotHead, readPolicyByScope } from 'src/models/page-access-policy';
import * as gateModel from 'src/models/pointer-operation-gate';
import type { UserDocument } from 'src/models/user';
import * as renameCommand from 'src/service/page-history/commands/rename';
import { jointSubtreeGroupOperationId } from 'src/service/page-history/commands/subtree-rename';
import * as deletion from 'src/service/page-history/deletion';
import * as historyOperation from 'src/service/page-history/operation';
import * as transition from 'src/service/page-history/transition';
import { clearCollections, collectionOf, makeUser, newId, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import { expireLease } from 'src/test/authorization-operation-fixtures';
import { acceptingDispatcher, armOff, armOn, loadUser, randomTag, rawStub, readyPage } from 'src/test/hierarchy-fixtures';
import { pushRevisionForTest } from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';
import * as searchIndex from 'src/util/page-search-index';
import { snapshotOfEvidence } from '../page-authorization';
import { loadRawPageVersionEvidence } from '../page-authorization-evaluator';
import { authorizePagesRead } from '../page-authorization-read';
import { runAdminAuthorizationSweep } from './admin-sweep';
import * as operations from './authorization-operations';
import { executeBatchMoveCommand } from './batch-move-operations';
import * as planner from './batch-move-planner';
import * as hierarchy from './hierarchy-operations';
import * as pageTransition from './page-transition';
import { readPageTransitionIntent } from './page-transition';

/**
 * The execution of a batch move: it lands every Page, resumes from any stop, and whatever happens, leaves every Page
 * readable by exactly the people who could read it before.
 */

type Actor = { _id: Types.ObjectId };
type Row = Record<string, any>;

const pages = () => collectionOf('pages');
const operationsCollection = () => collectionOf('authorizationoperations');
const batchPages = () => collectionOf('batch_move_pages' as never);
const events = () => collectionOf('pagehistoryevents' as never);

let sequence = 0;
const nextKey = () => `batch-${Date.now().toString(36)}-${(sequence++).toString(36).padStart(8, '0')}`;

/** The fields a batch must never change, per Page. */
const permissionsOf = (page: Row) => ({
  effectiveAccessPolicyId: String(page.effectiveAccessPolicyId ?? null),
  grant: page.grant ?? null,
  grantedUsers: (page.grantedUsers ?? []).map(String),
  status: page.status ?? null,
});

describe('batch move execution', () => {
  let alice: Actor;
  let user: UserDocument;
  let root: PolicySnapshotHead;
  let tag: string;

  beforeAll(async () => {
    await batchModel.ensureBatchMoveIndexes(crowi);
    alice = await makeUser(crowi);
    user = await loadUser(alice._id);
    root = (await readPolicyByScope(crowi, { kind: 'root' })) as PolicySnapshotHead;
  });

  beforeEach(async () => {
    tag = `/bmx-${randomTag()}`;
    await armOn('model');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await armOff();
    await clearCollections('pages', 'authorizationoperations', 'pagehistoryoperations');
    for (const name of ['batch_move_pages', 'batch_move_entries', 'pagehistoryevents', 'backlinks', 'pointeroperationgates']) {
      await collectionOf(name as never).deleteMany({});
    }
    await resetNonRootPolicies();
  });

  const under = (path: string) => `${tag}${path}`;
  const move = (from: string, to: string, extra: Partial<BatchMoveEntry> = {}): BatchMoveEntry => ({ from_path: under(from), to_path: under(to), ...extra });
  const page = (path: string) => readyPage(under(path), alice, { head: root });
  const rowOf = async (id: Types.ObjectId) => (await pages().findOne({ _id: id })) as Row;

  const previewToken = async (moves: BatchMoveEntry[]): Promise<string> => {
    const planned = await planner.planBatchMove(crowi, { actor: user, moves });
    if (!planned.ok || !planned.plan.previewToken) throw new Error(`no token: ${JSON.stringify(planned.ok ? planned.plan.conflicts : planned.refusal)}`);
    return planned.plan.previewToken;
  };

  const execute = (moves: BatchMoveEntry[], token: string, key: string) =>
    executeBatchMoveCommand(crowi, {
      actor: user,
      moves,
      previewToken: token,
      idempotencyKey: key,
      source: 'web',
      dispatcher: acceptingDispatcher(),
    });

  const operationOf = async (key: string) => (await operationsCollection().findOne({ idempotencyKey: key })) as Row;

  /** A process that died: the operation is left as it is, and its lease runs out. */
  const expire = async (key: string) => expireLease(operationsCollection(), (await operationOf(key))._id);

  /** What a batch never writes, whatever happens to it: policy rows and permission history. */
  const policyFootprint = async () =>
    Promise.all([
      ...['pageaccesspolicies', 'pageaccessgrants', 'pageaccesssnapshotmanifests', 'pagelinkclaims'].map((name) =>
        collectionOf(name as never).countDocuments({}),
      ),
      events().countDocuments({ kind: 'access_policy_changed' }),
    ]);

  const readable = async (ids: readonly Types.ObjectId[]) => {
    for (const id of ids) {
      const row = await rowOf(id);
      expect({ path: row.path, marker: row.accessPolicyTransition ?? null }).toEqual({ path: row.path, marker: null });
    }
    const snapshots = [];
    for (const id of ids) {
      const evidence = await loadRawPageVersionEvidence(crowi, id);
      if (!evidence) throw new Error('page gone');
      snapshots.push(snapshotOfEvidence(evidence));
    }
    const decisions = await authorizePagesRead(crowi, snapshots, alice._id, 'read', { lifecycle: 'any' });
    expect([...decisions.values()]).toEqual(ids.map(() => 'allow'));
  };

  /**
   * The standard batch: a chain (`/a -> /b -> /c`), a move leaving a redirect (`/d -> /e`), and a move onto a redirect
   * stub (`/f -> /g`).
   */
  async function scenario() {
    const a = await page('/a');
    const b = await page('/b');
    const d = await page('/d');
    const f = await page('/f');
    const stub = await rawStub(under('/g'), under('/gone'), { head: root });
    const moves = [move('/a', '/b'), move('/b', '/c'), move('/d', '/e', { create_redirect: true }), move('/f', '/g')];
    const ids = [a._id, b._id, d._id, f._id];
    const finals = [under('/b'), under('/c'), under('/e'), under('/g')];
    const before = await Promise.all(ids.map(async (id) => permissionsOf(await rowOf(id))));
    const footprint = await policyFootprint();
    return { moves, ids, finals, stub, before, footprint, token: await previewToken(moves) };
  }

  type Scenario = Awaited<ReturnType<typeof scenario>>;

  /** The one end state every run of the standard batch arrives at. */
  async function expectFinished(s: Scenario, key: string) {
    const operation = await operationOf(key);
    expect(operation.state).toBe('succeeded');
    for (const [index, id] of s.ids.entries()) {
      const row = await rowOf(id);
      expect(row.path).toBe(s.finals[index]);
      expect(row.authorizationPath).toBe(s.finals[index]);
      expect(permissionsOf(row)).toEqual(s.before[index]);
      const history = await events().find({ page: id, kind: 'page_renamed' }).toArray();
      expect(history).toHaveLength(1);
      expect(history[0].operationId).toBe(jointSubtreeGroupOperationId(operation._id));
      const revisions = await collectionOf('revisions' as never)
        .find({ page: id })
        .toArray();
      expect(revisions.map((revision: Row) => revision.path)).toEqual(revisions.map(() => s.finals[index]));
    }
    await readable(s.ids);
    expect(await policyFootprint()).toEqual(s.footprint);
    expect(await pages().countDocuments({ path: under('/d'), redirectTo: under('/e') })).toBe(1);
    expect(await pages().countDocuments({ path: under('/g') })).toBe(1);
    expect(await pages().findOne({ _id: s.stub })).toBeNull();
    expect(await pages().countDocuments({ accessPolicyTransition: { $ne: null } })).toBe(0);
    expect(await collectionOf('pointeroperationgates' as never).countDocuments({ operationId: { $ne: null } })).toBe(0);
    const rows = await batchPages().find({ batchId: operation._id }).toArray();
    expect(rows.map((row: Row) => row.status).sort()).toEqual(['deleted', 'released', 'released', 'released', 'released']);
  }

  /** Nothing moved and no seal is left: every Page is where it was, readable as before. */
  async function expectUntouched(s: Scenario) {
    for (const [index, id] of s.ids.entries()) expect((await rowOf(id)).path).toBe(under(['/a', '/b', '/d', '/f'][index]));
    expect((await pages().findOne({ _id: s.stub }))?.accessPolicyTransition ?? null).toBeNull();
    for (const id of s.ids) expect((await rowOf(id)).accessPolicyTransition ?? null).toBeNull();
    expect(await events().countDocuments({ kind: 'page_renamed' })).toBe(0);
    expect(await policyFootprint()).toEqual(s.footprint);
  }

  /**
   * Make one call of `name` die, before or after its effect, then let a resend finish the batch. `match` picks the
   * calls that count, so a stop position is named by what is written rather than by how many writes came first.
   */
  type Crash = { label: string; module: object; name: string; when: 'before' | 'after'; call?: number; match?: (args: any[]) => boolean };

  const crash = ({ module, name, when, call = 0, match = () => true }: Crash) => {
    const target = module as Record<string, (...args: unknown[]) => unknown>;
    const original = target[name];
    let calls = 0;
    const spy = jest.spyOn(target, name).mockImplementation((async (...args: unknown[]) => {
      if (!match(args) || calls++ !== call) return original(...args);
      if (when === 'after') await original(...args);
      throw new Error('crash');
    }) as never);
    return { spy, fired: () => calls > call };
  };

  const both = (label: string, module: object, name: string, call = 0, match?: Crash['match']): Crash[] =>
    (['before', 'after'] as const).map((when) => ({ label: `${label} (${when})`, module, name, when, call, match }));

  const row = (label: string, match: (input: Row) => boolean, call = 0) => both(label, batchModel, 'updateBatchMovePage', call, ([, input]) => match(input));
  const childRecord = (label: string, key: string, call = 0) => both(label, historyOperation, 'recordJointChildProgress', call, ([, , patch]) => key in patch);

  const crashes: Crash[] = [
    ...both('the seal of a member', pageTransition, 'setPageAccessTransition', 1),
    ...both('the history root and member records', historyOperation, 'createJointChildOperation', 2),
    ...both('the sealing of a source', historyOperation, 'sealJointChildSource', 1),
    ...both('the marking of a redirect stub', hierarchy, 'markRedirectStub'),
    ...both('a stub removal', hierarchy, 'removeSealedStub'),
    // `before` the record of the second is the stop where the stub is gone and its child does not say so.
    ...both('the physical stub removal', deletion, 'deletePageWithMode'),
    ...childRecord('the stub removal record', 'deleted'),
    ...both('the first path write', transition, 'enterJointTransition'),
    ...both('a later path write', transition, 'enterJointTransition', 2),
    ...both('the move effects', renameCommand, 'runJointRenameEffects'),
    ...both('the redirect stub', renameCommand, 'createJointRedirectStub'),
    ...row('the first moved row', (input) => input.status === 'moved'),
    ...row('a later moved row', (input) => input.status === 'moved', 2),
    ...row('a released row', (input) => input.status === 'released'),
    ...row('a later released row', (input) => input.status === 'released', 2),
    ...row('the stub row', (input) => input.role === 'stub'),
    ...both('a marker release', transition, 'exitJointTransition'),
    ...both('a later marker release', transition, 'exitJointTransition', 2),
    ...childRecord('the redirect decision', 'stubCreated'),
    ...childRecord('a later redirect decision', 'stubCreated', 2),
    ...childRecord('a release record', 'released'),
    ...childRecord('a later release record', 'released', 3),
    ...childRecord('the removed stub cleanup record', 'cleanupDone'),
    ...childRecord('the removed stub search record', 'strictDone'),
    ...both('the gate release', gateModel, 'releasePointerOperationGate'),
    ...both('the strict reindex', searchIndex, 'indexPageInSearchByIdStrict', 1),
    ...[0, 1, 2, 3, 4, 5, 6].flatMap((call) => both(`progress write ${call}`, operations, 'advanceOperationProgress', call)),
    ...both('a child completion', historyOperation, 'completeJointChildOperation', 1),
  ];

  it.each(crashes)('finishes to the same state after a stop at $label (AC-17 / AC-18 / AC-20)', async (point) => {
    const s = await scenario();
    const key = nextKey();
    const injected = crash(point);

    // Some stops are thrown to the caller; one inside a cleanup step leaves the operation pending instead.
    const stopped = await execute(s.moves, s.token, key).then(
      (outcome) => outcome.kind,
      () => 'thrown',
    );
    expect(['thrown', 'pending']).toContain(stopped);
    expect({ fired: injected.fired(), stopped }).toMatchObject({ fired: true });
    injected.spy.mockRestore();

    await expire(key);
    expect(await execute(s.moves, s.token, key)).toMatchObject({ kind: 'completed' });
    await expectFinished(s, key);
  });

  it('records the finished rows with the Pages as they are (AC-18)', async () => {
    const s = await scenario();
    const key = nextKey();
    expect(await execute(s.moves, s.token, key)).toMatchObject({ kind: 'completed' });
    await expectFinished(s, key);
    const operation = await operationOf(key);
    const rows = await batchPages().find({ batchId: operation._id }).toArray();
    for (const row of rows as Row[]) {
      if (row.role === 'stub') {
        expect(row).toMatchObject({ status: 'deleted', post: null });
        continue;
      }
      const current = await rowOf(row.pageId);
      expect(row.status).toBe('released');
      expect(row.post).toMatchObject({ path: current.path, generation: current.accessGeneration, status: current.status });
      expect(String(row.post.pointer)).toBe(String(current.effectiveAccessPolicyId));
      expect(String(row.post.revision)).toBe(String(current.revision));
      expect(current.collabLifecycleVersion).toBe(row.expected.collabLifecycleVersion + 1);
    }
  });

  it('resumes by the sweep once a lease ran out (AC-16)', async () => {
    const s = await scenario();
    const key = nextKey();
    const injected = crash({ label: 'mid', module: transition, name: 'enterJointTransition', when: 'after', call: 1 });
    await expect(execute(s.moves, s.token, key)).rejects.toThrow('crash');
    injected.spy.mockRestore();
    await expire(key);

    await runAdminAuthorizationSweep(crowi, acceptingDispatcher());
    await expectFinished(s, key);
  });

  it('ends failed without moving anything when its rows were never written', async () => {
    const s = await scenario();
    const key = nextKey();
    const injected = crash({ label: 'rows', module: batchModel, name: 'createBatchMoveRows', when: 'before' });
    await expect(execute(s.moves, s.token, key)).rejects.toThrow('crash');
    injected.spy.mockRestore();
    await expire(key);

    expect(await execute(s.moves, s.token, key)).toMatchObject({ kind: 'failed', code: 'preview-stale' });
    await expectUntouched(s);
    expect(await Promise.all(s.ids.map(async (id) => permissionsOf(await rowOf(id))))).toEqual(s.before);
    await readable(s.ids);
  });

  /** A change made once `members` members are sealed, while the sealing goes on. */
  const changeWhileSealing = (members: number, change: () => Promise<unknown>) => {
    const original = pageTransition.setPageAccessTransition;
    let calls = 0;
    jest.spyOn(pageTransition, 'setPageAccessTransition').mockImplementation(async (...args) => {
      const result = await original(...args);
      if (++calls === members) await change();
      return result;
    });
  };

  it.each([
    ['the content', { currentRevision: new Types.ObjectId() }],
    ['a permission field', { grant: 4 }],
  ])('releases every seal and moves nothing when %s changes while sealed (AC-13 / AC-20)', async (_label, set) => {
    const s = await scenario();
    changeWhileSealing(1, () => pages().updateOne({ _id: s.ids[3] }, { $set: set }));
    const key = nextKey();

    expect(await execute(s.moves, s.token, key)).toMatchObject({ kind: 'failed', code: 'preview-stale' });

    expect((await operationOf(key)).state).toBe('failed');
    await expectUntouched(s);
    // Apart from what this test rewrote itself, no permission field differs.
    const after = await Promise.all(s.ids.map(async (id) => permissionsOf(await rowOf(id))));
    expect(after).toEqual(s.before.map((permissions, index) => (index === 3 ? { ...permissions, ...set, currentRevision: undefined } : permissions)));
    await readable(s.ids);
  });

  it.each([
    ['before a Page seal', { module: pageTransition, name: 'clearPageAccessTransition', when: 'before' as const, call: 1 }],
    ['after a Page seal', { module: pageTransition, name: 'clearPageAccessTransition', when: 'after' as const, call: 1 }],
    ['before the stub seal', { module: hierarchy, name: 'unmarkRedirectStub', when: 'before' as const }],
    ['after the stub seal', { module: hierarchy, name: 'unmarkRedirectStub', when: 'after' as const }],
  ])('finishes releasing the seals after a stop %s is released (AC-17 / AC-20)', async (label, point) => {
    const s = await scenario();
    changeWhileSealing(1, () => pages().updateOne({ _id: s.ids[3] }, { $set: { currentRevision: new Types.ObjectId() } }));
    const injected = crash({ label, ...point });
    const key = nextKey();

    const stopped = await execute(s.moves, s.token, key).then(
      (outcome) => outcome.kind,
      () => 'thrown',
    );
    expect(['thrown', 'pending']).toContain(stopped);
    expect(injected.fired()).toBe(true);
    injected.spy.mockRestore();
    await expire(key);

    expect(await execute(s.moves, s.token, key)).toMatchObject({ kind: 'failed', code: 'preview-stale' });
    await expectUntouched(s);
    expect(await Promise.all(s.ids.map(async (id) => permissionsOf(await rowOf(id))))).toEqual(s.before);
    await readable(s.ids);
  });

  it('keeps the seals and asks for a person when a permission field changes on a sealed Page (AC-19)', async () => {
    const s = await scenario();
    changeWhileSealing(s.ids.length, () => pages().updateOne({ _id: s.ids[1] }, { $set: { grant: 4 } }));
    const key = nextKey();

    expect(await execute(s.moves, s.token, key)).toMatchObject({ kind: 'pending' });

    expect((await operationOf(key)).progress.recovery).toBe('required');
    expect((await rowOf(s.ids[1])).accessPolicyTransition).toBeTruthy();
    for (const [index, id] of s.ids.entries()) expect((await rowOf(id)).path).toBe(under(['/a', '/b', '/d', '/f'][index]));
  });

  it.each(['a Page', 'the replaced stub'])('waits while another operation holds %s, then finishes (AC-13)', async (held) => {
    const s = await scenario();
    const target = held === 'a Page' ? s.ids[3] : s.stub;
    const generation = (await pages().findOne({ _id: target }))?.accessGeneration;
    const original = pageTransition.setPageAccessTransition;
    let placed = false;
    jest.spyOn(pageTransition, 'setPageAccessTransition').mockImplementation(async (...args) => {
      if (!placed) {
        placed = true;
        await pages().updateOne(
          { _id: target },
          { $set: { accessPolicyTransition: { operationId: newId(), kind: 'hierarchy', fence: 'f'.repeat(64), sourceDigestInputs: {} } } },
        );
      }
      return original(...args);
    });
    const key = nextKey();

    expect(await execute(s.moves, s.token, key)).toMatchObject({ kind: 'pending' });
    jest.restoreAllMocks();
    await pages().updateOne({ _id: target }, { $set: { accessPolicyTransition: null, accessGeneration: generation ?? 0 } });
    if (generation === undefined) await pages().updateOne({ _id: target }, { $unset: { accessGeneration: 1 } });

    await expire(key);
    expect(await execute(s.moves, s.token, key)).toMatchObject({ kind: 'completed' });
    await expectFinished(s, key);
  });

  it('keeps every seal when the search fails and continues after the cursor (AC-15)', async () => {
    const s = await scenario();
    const original = searchIndex.indexPageInSearchByIdStrict;
    const indexed: string[] = [];
    let failing = true;
    jest.spyOn(searchIndex, 'indexPageInSearchByIdStrict').mockImplementation(async (...args) => {
      if (failing && indexed.length === 2) return { ok: false, reason: 'SEARCH_UNAVAILABLE' } as never;
      indexed.push(String(args[1]));
      return original(...args);
    });
    const key = nextKey();

    expect(await execute(s.moves, s.token, key)).toMatchObject({ kind: 'pending' });
    for (const id of s.ids) expect((await rowOf(id)).accessPolicyTransition).toBeTruthy();
    const done = [...indexed];

    failing = false;
    await expire(key);
    expect(await execute(s.moves, s.token, key)).toMatchObject({ kind: 'completed' });
    // The two Pages already indexed are not indexed again by the marked-Page barrier.
    expect(indexed.filter((id) => done.includes(id))).toHaveLength(done.length);
    await expectFinished(s, key);
  });

  it('gives its lease back at the deadline, takes over at once on a resend, and refuses another body (AC-15)', async () => {
    const s = await scenario();
    const realNow = Date.now.bind(Date);
    const original = planner.planBatchMove;
    let calls = 0;
    jest.spyOn(planner, 'planBatchMove').mockImplementation(async (...args) => {
      const result = await original(...args);
      // The second plan is the re-check under the gate: the clock passes the request budget there.
      if (++calls === 2) jest.spyOn(Date, 'now').mockImplementation(() => realNow() + 60_000);
      return result;
    });
    const key = nextKey();

    expect(await execute(s.moves, s.token, key)).toMatchObject({ kind: 'pending', retryAt: null });
    expect((await operationOf(key)).progress.extensionSealed).toBe(true);
    jest.restoreAllMocks();

    expect(await execute([...s.moves].reverse(), s.token, key)).toEqual({ kind: 'idempotency-conflict' });
    const replanned = jest.spyOn(planner, 'planBatchMove');
    expect(await execute(s.moves, s.token, key)).toMatchObject({ kind: 'completed' });
    expect(replanned).not.toHaveBeenCalled();
    await expectFinished(s, key);
  });

  it('replays a finished batch without planning again', async () => {
    const s = await scenario();
    const key = nextKey();
    await execute(s.moves, s.token, key);
    const replanned = jest.spyOn(planner, 'planBatchMove');
    expect(await execute(s.moves, s.token, key)).toMatchObject({ kind: 'completed' });
    expect(replanned).not.toHaveBeenCalled();
  });

  it('moves a batch back over the redirect stub the first one left (AC-11)', async () => {
    const a = await page('/a');
    const forward = [move('/a', '/b', { create_redirect: true })];
    expect(await execute(forward, await previewToken(forward), nextKey())).toMatchObject({ kind: 'completed' });

    const back = [move('/b', '/a')];
    const key = nextKey();
    expect(await execute(back, await previewToken(back), key)).toMatchObject({ kind: 'completed' });

    expect((await rowOf(a._id)).path).toBe(under('/a'));
    expect(await pages().countDocuments({ path: under('/a') })).toBe(1);
    await readable([a._id]);
  });

  it('reindexes, re-registers relative backlinks by the new path, and advances the collab version (AC-10)', async () => {
    const source = await page('/docs/from');
    const oldSibling = await page('/docs/sibling');
    const newSibling = await page('/moved/sibling');
    const revision = await crowi.model('Revision').prepareRevision(source, '[s](./sibling)', user, { format: 'markdown' });
    await pushRevisionForTest(source, revision, user);
    const version = (await rowOf(source._id)).collabLifecycleVersion ?? 0;
    const indexed = jest.spyOn(searchIndex, 'indexPageInSearchByIdStrict');
    const moves = [move('/docs/from', '/moved/from')];

    expect(await execute(moves, await previewToken(moves), nextKey())).toMatchObject({ kind: 'completed' });

    expect((await rowOf(source._id)).collabLifecycleVersion).toBe(version + 1);
    expect(indexed.mock.calls.map((call) => call[1])).toContain(String(source._id));
    const backlinks = async () =>
      (
        await collectionOf('backlinks' as never)
          .find({ fromPage: source._id })
          .toArray()
      ).map((row: Row) => String(row.page));
    for (let attempt = 0; attempt < 100 && !(await backlinks()).includes(String(newSibling._id)); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(await backlinks()).toEqual([String(newSibling._id)]);
    expect(await backlinks()).not.toContain(String(oldSibling._id));
  });

  describe('a release whose records were lost (AC-26)', () => {
    const untrack = (id: Types.ObjectId) => pages().updateOne({ _id: id }, { $unset: { historyTracking: 1 } });
    const save = (id: Types.ObjectId) => pages().updateOne({ _id: id }, { $set: { historyTracking: { state: 'ready' } } });

    async function single(options: { untracked: boolean }) {
      const a = await page('/a');
      if (options.untracked) await untrack(a._id);
      const moves = [move('/a', '/b')];
      return { a, moves, token: await previewToken(moves), key: nextKey() };
    }

    const childOf = async () => (await collectionOf('pagehistoryoperations').findOne({ command: 'hierarchy_subtree_rename_member' })) as Row;

    it('completes a tracked Page by its history event', async () => {
      const { a, moves, token, key } = await single({ untracked: false });
      const injected = crash({ label: 'after release', module: transition, name: 'exitJointTransition', when: 'after' });
      await expect(execute(moves, token, key)).rejects.toThrow('crash');
      injected.spy.mockRestore();
      await expire(key);

      expect(await execute(moves, token, key)).toMatchObject({ kind: 'completed' });
      expect((await childOf()).jointProgress).toMatchObject({ released: true, eventless: false });
      await readable([a._id]);
    });

    it('completes a Page without history that was saved before the resume', async () => {
      const { a, moves, token, key } = await single({ untracked: true });
      const injected = crash({ label: 'after release', module: transition, name: 'exitJointTransition', when: 'after' });
      await expect(execute(moves, token, key)).rejects.toThrow('crash');
      injected.spy.mockRestore();
      await save(a._id);
      await expire(key);

      expect(await execute(moves, token, key)).toMatchObject({ kind: 'completed' });
      expect((await childOf()).jointProgress).toMatchObject({ released: true, eventless: true });
      await readable([a._id]);
    });

    it.each(['before', 'after'] as const)('completes a Page without history after a stop %s the untracked release is recorded', async (when) => {
      const { a, moves, token, key } = await single({ untracked: true });
      const injected = crash({
        label: 'untracked record',
        module: historyOperation,
        name: 'recordJointChildProgress',
        when,
        match: ([, , patch]) => 'releaseUntracked' in patch,
      });
      await expect(execute(moves, token, key)).rejects.toThrow('crash');
      expect(injected.fired()).toBe(true);
      injected.spy.mockRestore();
      await expire(key);

      expect(await execute(moves, token, key)).toMatchObject({ kind: 'completed' });
      expect((await childOf()).jointProgress).toMatchObject({ released: true, eventless: true });
      await readable([a._id]);
    });

    it('completes after a second stop right after the cleanup recorded it', async () => {
      const { a, moves, token, key } = await single({ untracked: true });
      const first = crash({ label: 'after release', module: transition, name: 'exitJointTransition', when: 'after' });
      await expect(execute(moves, token, key)).rejects.toThrow('crash');
      first.spy.mockRestore();
      await expire(key);
      const second = crash({ label: 'after cleanup row', module: batchModel, name: 'updateBatchMovePage', when: 'after' });
      await expect(execute(moves, token, key)).rejects.toThrow('crash');
      second.spy.mockRestore();
      await save(a._id);
      await expire(key);

      expect(await execute(moves, token, key)).toMatchObject({ kind: 'completed' });
      await readable([a._id]);
    });

    it('stays pending when neither the evidence nor the record proves the release', async () => {
      const { a, moves, token, key } = await single({ untracked: false });
      const injected = crash({ label: 'before release', module: transition, name: 'exitJointTransition', when: 'before' });
      await expect(execute(moves, token, key)).rejects.toThrow('crash');
      injected.spy.mockRestore();
      // Unsealed by something else, without a history entry.
      await pages().updateOne({ _id: a._id }, { $set: { accessPolicyTransition: null }, $inc: { accessGeneration: 1 } });
      await expire(key);

      expect(await execute(moves, token, key)).toMatchObject({ kind: 'pending' });
      expect((await operationOf(key)).state).toBe('pending');
    });
  });

  it('keeps the operation small and free of per-Page lists (AC-21)', async () => {
    const s = await scenario();
    const key = nextKey();
    await execute(s.moves, s.token, key);
    const operation = await operationOf(key);
    expect(readPageTransitionIntent(operation as never)).toBeTruthy();
    expect(JSON.stringify([operation.intent, operation.progress, operation.result])).not.toContain(String(s.ids[0]));
    expect(operation.result).toMatchObject({ kind: 'applied', command: 'batch-move', entryCount: 4, pageCount: 4 });
  });
});
