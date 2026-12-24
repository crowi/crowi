import type { BatchMoveEntry } from '@crowi/api-contract';
import type { Types } from 'mongoose';
import * as batchModel from 'src/models/batch-move';
import { type PolicySnapshotHead, readPolicyByScope } from 'src/models/page-access-policy';
import type { UserDocument } from 'src/models/user';
import { executeBatchMoveCommand } from 'src/service/page-access/batch-move-operations';
import * as planner from 'src/service/page-access/batch-move-planner';
import { snapshotOfEvidence } from 'src/service/page-authorization';
import { loadRawPageVersionEvidence } from 'src/service/page-authorization-evaluator';
import { authorizePagesRead } from 'src/service/page-authorization-read';
import { jointSubtreeGroupOperationId } from 'src/service/page-history/commands/subtree-rename';
import * as historyOperation from 'src/service/page-history/operation';
import { clearCollections, collectionOf, makeUser, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import { expireLease } from 'src/test/authorization-operation-fixtures';
import { acceptingDispatcher, armOff, armOn, loadUser, randomTag, rawStub, readyPage } from 'src/test/hierarchy-fixtures';
import { crowi } from 'src/test/setup';

type Actor = { _id: Types.ObjectId };
export type Row = Record<string, any>;

export const pages = () => collectionOf('pages');
const operationsCollection = () => collectionOf('authorizationoperations');
export const batchPages = () => collectionOf('batch_move_pages' as never);
const events = () => collectionOf('pagehistoryevents' as never);

let sequence = 0;
export const nextKey = () => `batch-${Date.now().toString(36)}-${(sequence++).toString(36).padStart(8, '0')}`;

/** The fields a batch must never change, per Page. */
export const permissionsOf = (page: Row) => ({
  effectiveAccessPolicyId: String(page.effectiveAccessPolicyId ?? null),
  grant: page.grant ?? null,
  grantedUsers: (page.grantedUsers ?? []).map(String),
  status: page.status ?? null,
});

/**
 * Make one call of `name` die, before or after its effect, then let a resend finish the batch. `match` picks the
 * calls that count, so a stop position is named by what is written rather than by how many writes came first.
 */
export type Crash = { label: string; module: object; name: string; when: 'before' | 'after'; call?: number; match?: (args: any[]) => boolean };

export const crash = ({ module, name, when, call = 0, match = () => true }: Crash) => {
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

export const both = (label: string, module: object, name: string, call = 0, match?: Crash['match']): Crash[] =>
  (['before', 'after'] as const).map((when) => ({ label: `${label} (${when})`, module, name, when, call, match }));

export const row = (label: string, match: (input: Row) => boolean, call = 0) =>
  both(label, batchModel, 'updateBatchMovePage', call, ([, input]) => match(input));
export const childRecord = (label: string, key: string, call = 0) =>
  both(label, historyOperation, 'recordJointChildProgress', call, ([, , patch]) => key in patch);

/** The shared setup of the suites that execute a batch move. Call inside a `describe`. */
export function useBatchMoveExecution() {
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

  const previewed = async (moves: BatchMoveEntry[]) => {
    const planned = await planner.planBatchMove(crowi, { actor: user, moves });
    if (!planned.ok || !planned.plan.previewToken) throw new Error(`no token: ${JSON.stringify(planned.ok ? planned.plan.conflicts : planned.refusal)}`);
    return { planned, token: planned.plan.previewToken };
  };
  const previewToken = async (moves: BatchMoveEntry[]): Promise<string> => (await previewed(moves)).token;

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
    return { moves, ids, finals, stub, before, footprint, ...(await previewed(moves)) };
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

  /** Stop the standard batch at `point`, let its lease run out, and resend it: it must arrive at the one end state. */
  async function expectFinishesAfter(point: Crash) {
    const s = await scenario();
    const key = nextKey();
    // Planning is most of the queries of a batch, and every stop lies after the plan that opens the execution: that one
    // is answered with the preview's. The re-check under the gate still plans for real.
    const planned = jest.spyOn(planner, 'planBatchMove').mockResolvedValueOnce(s.planned);
    const injected = crash(point);

    // Some stops are thrown to the caller; one inside a cleanup step leaves the operation pending instead.
    const stopped = await execute(s.moves, s.token, key).then(
      (outcome) => outcome.kind,
      () => 'thrown',
    );
    expect(['thrown', 'pending']).toContain(stopped);
    expect({ fired: injected.fired(), stopped }).toMatchObject({ fired: true });
    injected.spy.mockRestore();
    planned.mockRestore();

    await expire(key);
    expect(await execute(s.moves, s.token, key)).toMatchObject({ kind: 'completed' });
    await expectFinished(s, key);
  }

  return {
    user: () => user,
    under,
    move,
    page,
    rowOf,
    previewToken,
    execute,
    operationOf,
    expire,
    readable,
    scenario,
    expectFinished,
    expectUntouched,
    expectFinishesAfter,
  };
}
