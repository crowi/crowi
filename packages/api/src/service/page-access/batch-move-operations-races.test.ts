import type { BatchMoveEntry } from '@crowi/api-contract';
import { Types } from 'mongoose';
import * as batchModel from 'src/models/batch-move';
import * as grantModel from 'src/models/page-access-grant';
import * as policyModel from 'src/models/page-access-policy';
import { type PolicySnapshotHead, readPolicyByScope } from 'src/models/page-access-policy';
import type { UserDocument } from 'src/models/user';
import { runJointRenameEffects } from 'src/service/page-history/commands/rename';
import * as transition from 'src/service/page-history/transition';
import {
  binding,
  clearCollections,
  collectionOf,
  joinRole,
  makeRole,
  makeUser,
  newId,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { expireLease } from 'src/test/authorization-operation-fixtures';
import { acceptingDispatcher, armOff, armOn, loadUser, randomTag, readyPage } from 'src/test/hierarchy-fixtures';
import { pushRevisionForTest } from 'src/test/page-write-helpers';
import { crowi } from 'src/test/setup';
import * as searchIndex from 'src/util/page-search-index';
import * as anchorResolver from './anchor-resolver';
import { batchMoveExtension, executeBatchMoveCommand } from './batch-move-operations';
import * as planner from './batch-move-planner';
import * as pageTransition from './page-transition';

/** What can change around a batch while it runs: none of it may leave the batch wrong. */

type Row = Record<string, any>;

const pages = () => collectionOf('pages');
const revisions = () => collectionOf('revisions' as never);
const operations = () => collectionOf('authorizationoperations');

let sequence = 0;
const nextKey = () => `batch-race-${Date.now().toString(36)}-${(sequence++).toString(36).padStart(8, '0')}`;

describe('batch move execution under concurrent change', () => {
  let alice: { _id: Types.ObjectId };
  let bob: { _id: Types.ObjectId };
  let user: UserDocument;
  let root: PolicySnapshotHead;
  let tag: string;

  beforeAll(async () => {
    await batchModel.ensureBatchMoveIndexes(crowi);
    alice = await makeUser(crowi);
    bob = await makeUser(crowi);
    user = await loadUser(alice._id);
    root = (await readPolicyByScope(crowi, { kind: 'root' })) as PolicySnapshotHead;
  });

  beforeEach(async () => {
    tag = `/bmr-${randomTag()}`;
    await armOn('model');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await armOff();
    await clearCollections('pages', 'authorizationoperations', 'pagehistoryoperations');
    for (const name of ['batch_move_pages', 'batch_move_entries', 'pagehistoryevents', 'pointeroperationgates']) {
      await collectionOf(name as never).deleteMany({});
    }
    await resetNonRootPolicies();
  });

  const under = (path: string) => `${tag}${path}`;
  const move = (from: string, to: string, extra: Partial<BatchMoveEntry> = {}): BatchMoveEntry => ({ from_path: under(from), to_path: under(to), ...extra });
  const page = (path: string, head = root) => readyPage(under(path), alice, { head });
  const rowOf = async (id: Types.ObjectId) => (await pages().findOne({ _id: id })) as Row;
  const save = async (id: Types.ObjectId, body: string) => {
    const stored = await crowi.model('Page').findById(id);
    await pushRevisionForTest(stored as never, await crowi.model('Revision').prepareRevision(stored as never, body, user, { format: 'markdown' }), user);
  };

  /** A Page that is the anchor of its own policy. */
  async function anchor(path: string, bindings = [binding('user', alice._id, 'manage')]) {
    const created = await page(path);
    const head = await publishPolicy(crowi, bindings, { kind: 'page', anchorPageId: created._id });
    await pages().updateOne({ _id: created._id }, { $set: { effectiveAccessPolicyId: head._id, authorizationPath: under(path) } });
    return { _id: created._id, head };
  }

  const tokenOf = async (moves: BatchMoveEntry[]): Promise<string> => {
    const planned = await planner.planBatchMove(crowi, { actor: user, moves });
    if (!planned.ok || !planned.plan.previewToken) throw new Error(`no token: ${JSON.stringify(planned.ok ? planned.plan.conflicts : planned.refusal)}`);
    return planned.plan.previewToken;
  };
  const execute = (moves: BatchMoveEntry[], token: string, key: string) =>
    executeBatchMoveCommand(crowi, { actor: user, moves, previewToken: token, idempotencyKey: key, source: 'web', dispatcher: acceptingDispatcher() });
  const expire = async (key: string) => expireLease(operations(), ((await operations().findOne({ idempotencyKey: key })) as Row)._id);

  /** Run `change` right after the re-plan under the gate, the last look before anything is sealed. */
  const afterReplan = (change: () => Promise<unknown>) => {
    const original = planner.planBatchMove;
    let calls = 0;
    jest.spyOn(planner, 'planBatchMove').mockImplementation(async (...args) => {
      const result = await original(...args);
      if (++calls === 2) await change();
      return result;
    });
  };

  async function expectRefusedUntouched(moves: BatchMoveEntry[], token: string, ids: Types.ObjectId[], change: () => Promise<unknown>) {
    const before = await Promise.all(ids.map(async (id) => (await rowOf(id)).path));
    afterReplan(change);
    const key = nextKey();
    expect(await execute(moves, token, key)).toMatchObject({ kind: 'failed' });
    for (const [index, id] of ids.entries()) expect(await rowOf(id)).toMatchObject({ path: before[index], accessPolicyTransition: null });
    expect(await pages().countDocuments({ accessPolicyTransition: { $ne: null } })).toBe(0);
  }

  it('leaves the revision paths of the other Page of a chain when the effects of a stale drive arrive late (AC-17)', async () => {
    const a = await page('/a');
    const b = await page('/b');
    for (const [created, path] of [
      [a, '/a'],
      [b, '/b'],
    ] as const) {
      await save(created._id, path);
    }
    const moves = [move('/a', '/b'), move('/b', '/c')];
    expect(await execute(moves, await tokenOf(moves), nextKey())).toMatchObject({ kind: 'completed' });
    // A Revision written before Revisions named their Page still follows its path.
    const legacy = (await revisions().insertOne({ path: under('/b'), body: 'legacy' })).insertedId;

    await runJointRenameEffects(crowi, { pageId: b._id, fromPath: under('/b'), toPath: under('/c') });

    for (const row of await revisions().find({ page: a._id }).toArray()) expect(row.path).toBe(under('/b'));
    expect((await revisions().findOne({ _id: legacy }))?.path).toBe(under('/c'));
  });

  it('refuses when the destination area can no longer be edited once the Pages are sealed (AC-19)', async () => {
    const role = await makeRole(crowi);
    await joinRole(crowi, role, alice._id);
    await anchor('/s', [binding('role', role, 'manage'), binding('user', bob._id, 'manage')]);
    const moved = await anchor('/s/x');
    const moves = [move('/s/x', '/s/y')];
    const token = await tokenOf(moves);
    const original = pageTransition.setPageAccessTransition;
    jest.spyOn(pageTransition, 'setPageAccessTransition').mockImplementation(async (...args) => {
      const result = await original(...args);
      await collectionOf('userauthorizationstates').updateOne({ userId: alice._id, roleIds: role }, { $pull: { roleIds: role }, $inc: { generation: 1 } });
      return result;
    });

    expect(await execute(moves, token, nextKey())).toMatchObject({ kind: 'failed' });
    expect(await rowOf(moved._id)).toMatchObject({ path: under('/s/x'), accessPolicyTransition: null });
  });

  it('refuses when a Page is published under a moving folder after the re-plan (AC-13)', async () => {
    const a = await page('/f/a');
    const moves = [move('/f', '/g')];
    await expectRefusedUntouched(moves, await tokenOf(moves), [a._id], () => page('/f/late'));
  });

  it('refuses when a Page is published where a moving anchor would cover it (AC-13)', async () => {
    const x = await anchor('/x');
    const moves = [move('/x', '/y')];
    await expectRefusedUntouched(moves, await tokenOf(moves), [x._id], () => page('/y/late'));
  });

  it('refuses when a Page is published under an anchor that moves without it (AC-13)', async () => {
    const x = await anchor('/x');
    const moves = [{ page_id: String(x._id), to_path: under('/y') }];
    await expectRefusedUntouched(moves, await tokenOf(moves), [x._id], () => page('/x/late', x.head));
  });

  it('refuses when a Page is published at the other trailing-slash form of a destination after the re-plan (AC-13)', async () => {
    const a = await page('/a');
    const moves = [move('/a', '/b')];
    await expectRefusedUntouched(moves, await tokenOf(moves), [a._id], () => page('/b/'));
  });

  it('moves an anchor up to its parent path, which still covers the Pages left below it (AC-7)', async () => {
    const x = await anchor('/x/y');
    const child = await page('/x/y/child', x.head);
    const moves = [{ page_id: String(x._id), to_path: under('/x') }];

    expect(await execute(moves, await tokenOf(moves), nextKey())).toMatchObject({ kind: 'completed' });

    expect((await rowOf(x._id)).path).toBe(under('/x'));
    expect((await rowOf(child._id)).path).toBe(under('/x/y/child'));
  });

  it('keeps its lease while the sealed Pages are checked, however slow each policy read is (AC-21)', async () => {
    const anchors = [];
    for (const name of ['/p1', '/p2', '/p3', '/p4']) anchors.push(await anchor(name));
    const moves = anchors.map((_, i) => move(`/p${i + 1}`, `/q${i + 1}`));
    const token = await tokenOf(moves);
    const key = nextKey();
    let checking = false;
    const recheck = batchMoveExtension.recheck;
    jest.spyOn(batchMoveExtension, 'recheck').mockImplementation(async (...args) => {
      checking = args[2] === 'after-mark';
      try {
        return await recheck(...args);
      } finally {
        checking = false;
      }
    });
    // Each policy read takes 14 of the lease's 30 seconds: two between renewals fit, three do not.
    let slowed = 0;
    for (const [module, name] of [
      [policyModel, 'readCurrentPolicy'],
      [grantModel, 'readCurrentPolicyGrants'],
    ] as const) {
      const target = module as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const original = target[name];
      jest.spyOn(target, name).mockImplementation(async (...args: unknown[]) => {
        if (checking) {
          slowed++;
          await operations().updateOne({ idempotencyKey: key }, [{ $set: { 'lease.until': { $subtract: ['$lease.until', 14_000] } } }]);
        }
        return original(...args);
      });
    }

    expect(await execute(moves, token, key)).toMatchObject({ kind: 'completed' });
    expect(slowed).toBeGreaterThanOrEqual(4);
  });

  it('renews its lease as often for three Pages as for one while it lists what to mark', async () => {
    const renewals: number[] = [];
    const scan = batchMoveExtension.scan;
    jest.spyOn(batchMoveExtension, 'scan').mockImplementation((target, operation, after, control) => {
      if (after) return scan(target, operation, after, control);
      const index = renewals.push(0) - 1;
      const renew = () => {
        renewals[index]++;
        return control.renew();
      };
      return scan(target, operation, after, { ...control, renew });
    });
    const renewalsFor = async (folder: string, count: number) => {
      for (let i = 0; i < count; i++) await page(`${folder}/${i}`);
      const moves = [move(folder, `${folder}-moved`, { include_descendants: true })];
      renewals.length = 0;
      expect(await execute(moves, await tokenOf(moves), nextKey())).toMatchObject({ kind: 'completed' });
      return Math.max(...renewals);
    };

    expect(await renewalsFor('/three', 3)).toBe(await renewalsFor('/one', 1));
  });

  it('judges MANAGE on the bindings as they are after the other checks of the sealed Pages (AC-19)', async () => {
    const x = await anchor('/x');
    const moves = [move('/x', '/y')];
    const token = await tokenOf(moves);
    // The binding is lowered while the region around the moving anchor is being read.
    let lowered = false;
    const scan = anchorResolver.scanRegion;
    const recheck = batchMoveExtension.recheck;
    jest.spyOn(batchMoveExtension, 'recheck').mockImplementation(async (...args) => {
      if (args[2] === 'after-mark') {
        jest.spyOn(anchorResolver, 'scanRegion').mockImplementation(async (...scanArgs) => {
          lowered = true;
          return scan(...scanArgs);
        });
      }
      return recheck(...args);
    });
    const grants = grantModel.readCurrentPolicyGrants;
    jest.spyOn(grantModel, 'readCurrentPolicyGrants').mockImplementation(async (...args) => {
      const bindings = await grants(...args);
      return lowered ? bindings.map((entry) => ({ ...entry, level: 'edit' as const })) : bindings;
    });

    expect(await execute(moves, token, nextKey())).toMatchObject({ kind: 'failed' });
    expect(await rowOf(x._id)).toMatchObject({ path: under('/x'), accessPolicyTransition: null });
  });

  it('records the revision the Page moved with, not one saved before the records were rebuilt (AC-18)', async () => {
    const a = await page('/a');
    await save(a._id, 'at the move');
    const moved = (await rowOf(a._id)).revision;
    const moves = [move('/a', '/b')];
    const token = await tokenOf(moves);
    const key = nextKey();
    const original = transition.exitJointTransition;
    const spy = jest.spyOn(transition, 'exitJointTransition').mockImplementation(async (...args) => {
      await original(...args);
      throw new Error('crash');
    });
    await expect(execute(moves, token, key)).rejects.toThrow('crash');
    spy.mockRestore();
    await save(a._id, 'saved afterwards');
    await expire(key);

    expect(await execute(moves, token, key)).toMatchObject({ kind: 'completed' });
    const row = (await collectionOf('batch_move_pages' as never).findOne({ pageId: a._id })) as Row;
    expect(String(row.post.revision)).toBe(String(moved));
  });

  it.each([
    ['the same body', false],
    ['another body', true],
  ])('answers a concurrent request with the same key and %s by the operation accepted first (AC-15)', async (_label, differs) => {
    await page('/a');
    await page('/c');
    const moves = [move('/a', '/b')];
    const other = differs ? [move('/c', '/d')] : moves;
    const token = await tokenOf(moves);
    const otherToken = await tokenOf(other);
    const key = nextKey();
    const original = planner.planBatchMove;
    let first: unknown;
    jest.spyOn(planner, 'planBatchMove').mockImplementationOnce(async (...args) => {
      // The other request is accepted, and stops holding its seals, between this one's lookup and its plan.
      jest.spyOn(searchIndex, 'indexPageInSearchByIdStrict').mockResolvedValue({ ok: false, reason: 'SEARCH_UNAVAILABLE' } as never);
      first = await execute(moves, token, key);
      return original(...args);
    });

    const second = await execute(other, otherToken, key);

    if (differs) expect(second).toEqual({ kind: 'idempotency-conflict' });
    else expect(second).toMatchObject({ kind: 'pending', operationId: (first as Row).operationId });
  });

  it('gives a redirect stub its first Revision when the stop was right after its insert (AC-17)', async () => {
    await page('/a');
    const moves = [move('/a', '/b', { create_redirect: true })];
    const token = await tokenOf(moves);
    const Revision = crowi.model('Revision') as unknown as { prepareRevision: (...args: unknown[]) => Promise<unknown> };
    const original = Revision.prepareRevision;
    let failed = false;
    jest.spyOn(Revision, 'prepareRevision').mockImplementation(async (...args) => {
      if (!failed && String(args[1]).startsWith('redirect ')) {
        failed = true;
        throw new Error('crash');
      }
      return original.apply(Revision, args);
    });
    const key = nextKey();
    const first = await execute(moves, token, key).catch(() => null);
    if (first?.kind !== 'completed') {
      await expire(key);
      expect(await execute(moves, token, key)).toMatchObject({ kind: 'completed' });
    }

    expect(failed).toBe(true);
    const stub = (await pages().findOne({ path: under('/a') })) as Row;
    expect(await revisions().findOne({ _id: stub.revision, page: stub._id })).toMatchObject({ body: `redirect ${under('/b')}` });
  });
});
