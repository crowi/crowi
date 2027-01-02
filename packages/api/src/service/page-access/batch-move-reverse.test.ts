import { BATCH_MOVE_MAX_ENTRIES, BATCH_MOVE_REVERSE_NOTICE, type BatchMoveEntry, type BatchMoveReverse } from '@crowi/api-contract';
import type { Types } from 'mongoose';
import { ensureBatchMoveIndexes } from 'src/models/batch-move';
import * as policies from 'src/models/page-access-policy';
import { type PolicySnapshotHead, readPolicyByScope } from 'src/models/page-access-policy';
import type { UserDocument } from 'src/models/user';
import { binding, clearCollections, collectionOf, makeUser, newId, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import { bulkPages, fabricateBatch } from 'src/test/batch-move-fixtures';
import { acceptingDispatcher, armOff, armOn, loadUser, randomTag, rawStub, readyPage } from 'src/test/hierarchy-fixtures';
import { crowi } from 'src/test/setup';
import { AuthorizationUnstableError } from '../page-authorization';
import * as authorizationRead from '../page-authorization-read';
import { executeBatchMoveCommand } from './batch-move-operations';
import * as planner from './batch-move-planner';
import { buildBatchMoveReverse, type ReverseRow, takeReverseTable } from './batch-move-reverse';

/** The reverse table of a finished batch: which rows it proposes, what it names, and what it never tells. */

type Actor = { _id: Types.ObjectId };

const pages = () => collectionOf('pages');
/** Before every batch: a Page that was not created after it. */
const OLD = new Date('2020-01-01T00:00:00Z');

let sequence = 0;
const nextKey = () => `batch-reverse-${Date.now().toString(36)}-${(sequence++).toString(36).padStart(8, '0')}`;

describe('batch move reverse table', () => {
  let alice: Actor;
  let user: UserDocument;
  let root: PolicySnapshotHead;
  let tag: string;

  beforeAll(async () => {
    await ensureBatchMoveIndexes(crowi);
    alice = await makeUser(crowi);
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
    for (const name of ['batch_move_pages', 'batch_move_entries', 'pagehistoryevents', 'backlinks', 'pointeroperationgates']) {
      await collectionOf(name as never).deleteMany({});
    }
    await resetNonRootPolicies();
  });

  const at = (path: string) => `${tag}${path}`;
  const move = (from: string, to: string, extra: Partial<BatchMoveEntry> = {}): BatchMoveEntry => ({ from_path: at(from), to_path: at(to), ...extra });
  const folder = (from: string, to: string) => move(from, to, { include_descendants: true });
  const page = (path: string) => readyPage(at(path), alice, { head: root });
  const pathOf = async (id: Types.ObjectId) => (await pages().findOne({ _id: id }))?.path as string;
  const setPath = (id: Types.ObjectId, path: string, extra: Record<string, unknown> = {}) =>
    pages().updateOne({ _id: id }, { $set: { path, authorizationPath: path, ...extra } });

  const preview = async (moves: BatchMoveEntry[]) => {
    const planned = await planner.planBatchMove(crowi, { actor: user, moves });
    if (!planned.ok) throw new Error(`refused: ${JSON.stringify(planned.refusal)}`);
    return planned.plan;
  };

  /** Preview and execute a table, expecting it to run without conflicts. */
  const run = async (moves: BatchMoveEntry[]): Promise<string> => {
    const plan = await preview(moves);
    expect(plan.conflicts).toEqual([]);
    const outcome = await executeBatchMoveCommand(crowi, {
      actor: user,
      moves,
      previewToken: plan.previewToken as string,
      idempotencyKey: nextKey(),
      source: 'web',
      dispatcher: acceptingDispatcher(),
    });
    if (outcome.kind !== 'completed') throw new Error(`not completed: ${JSON.stringify(outcome)}`);
    return outcome.operationId;
  };

  const reverseOf = async (operationId: string): Promise<BatchMoveReverse> => {
    const outcome = await buildBatchMoveReverse(crowi, { operationId, actor: user });
    if (outcome.kind !== 'ok') throw new Error(`no table: ${outcome.kind}`);
    return outcome.reverse;
  };

  /** One entry per pair of paths, its Page already at the destination, written as a finished batch without running one. */
  const movedBy = async (...pairs: [from: string, to: string][]) => {
    const ids = await bulkPages(
      pairs.map(([, to]) => at(to)),
      { creator: alice._id, policyId: root._id, createdAt: OLD },
    );
    const operationId = await fabricateBatch({
      actorId: alice._id,
      entries: pairs.map(([from, to], i) => ({
        fromPath: at(from),
        toPath: at(to),
        includeDescendants: false,
        movers: [{ pageId: ids[i], fromPath: at(from), toPath: at(to) }],
      })),
    });
    return { ids, operationId };
  };

  /** The same for one folder entry that carried each of `names` along. */
  const folderMoved = async (from: string, to: string, names: string[]) => {
    const ids = await bulkPages(
      names.map((name) => at(`${to}/${name}`)),
      { creator: alice._id, policyId: root._id, createdAt: OLD },
    );
    const operationId = await fabricateBatch({
      actorId: alice._id,
      entries: [
        {
          fromPath: at(from),
          toPath: at(to),
          includeDescendants: true,
          movers: names.map((name, i) => ({ pageId: ids[i], fromPath: at(`${from}/${name}`), toPath: at(`${to}/${name}`) })),
        },
      ],
    });
    return { ids, operationId };
  };

  /** A policy of its own on a Page, leaving `actor` out unless named. */
  const ownPolicy = (pageId: Types.ObjectId, owner: Types.ObjectId, extra: { _id: Types.ObjectId; level: string }[] = []) =>
    publishPolicy(crowi, [binding('user', owner, 'manage'), ...extra.map((e) => binding('user', e._id, e.level))], { kind: 'page', anchorPageId: pageId });
  const protect = (pageId: Types.ObjectId, head: PolicySnapshotHead) => pages().updateOne({ _id: pageId }, { $set: { effectiveAccessPolicyId: head._id } });
  const policiesOf = (ids: Types.ObjectId[]) => Promise.all(ids.map(async (id) => String((await pages().findOne({ _id: id }))?.effectiveAccessPolicyId)));

  const nobodyCanRead = async (path: string, owner: Types.ObjectId) => {
    const [id] = await bulkPages([at(path)], { creator: owner, policyId: root._id, createdAt: OLD });
    await protect(id, await ownPolicy(id, owner));
    return id;
  };

  it('returns what was created later and what was renamed inside, with where each lands (AC-3)', async () => {
    const top = await page('/a');
    const child = await page('/a/x');
    const stub = await rawStub(at('/b/left'), at('/elsewhere'), { head: root });
    await pages().updateOne({ _id: stub }, { $set: { createdAt: OLD } });
    const operationId = await run([folder('/a', '/b')]);
    const later = await page('/b/new');
    await setPath(child._id, at('/b/renamed'));
    await rawStub(at('/b/x'), at('/b/renamed'), { head: root });

    const reverse = await reverseOf(operationId);

    expect(reverse).toMatchObject({ operationId, state: 'succeeded', remaining: 0, notice: BATCH_MOVE_REVERSE_NOTICE });
    expect(reverse.moves).toEqual([{ page_id: String(top._id), to_path: at('/a'), include_descendants: true, create_redirect: false }]);
    expect(reverse.entries[0]).toMatchObject({
      index: 0,
      fromPath: at('/a'),
      toPath: at('/b'),
      form: 'folder',
      reason: null,
      message: null,
      moveIndexes: [0],
      remaining: 0,
      pageCount: 3,
      comesAlong: [{ path: at('/b/new'), returnsTo: at('/a/new') }],
      renamedInside: [{ path: at('/b/renamed'), originalPath: at('/a/x'), returnsTo: at('/a/renamed') }],
      notReturned: [],
    });
    await run(reverse.moves);
    expect([await pathOf(top._id), await pathOf(later._id), await pathOf(child._id)]).toEqual([at('/a'), at('/a/new'), at('/a/renamed')]);
  });

  it('returns a folder with no page of its own as a folder, a page later created at it included (AC-3)', async () => {
    const child = await page('/dir/x');
    const operationId = await run([folder('/dir', '/moved')]);
    const atFolder = await page('/moved');

    const reverse = await reverseOf(operationId);

    expect(reverse.moves).toEqual([{ from_path: at('/moved'), to_path: at('/dir'), include_descendants: true, create_redirect: false }]);
    expect(reverse.entries[0]).toMatchObject({ form: 'folder', pageCount: 2, comesAlong: [{ path: at('/moved'), returnsTo: at('/dir') }] });
    await run(reverse.moves);
    expect([await pathOf(child._id), await pathOf(atFolder._id)]).toEqual([at('/dir/x'), at('/dir')]);
  });

  it('returns one page at a time when the folder holds older pages, and leaves them (AC-5)', async () => {
    const {
      ids: [one, two],
      operationId,
    } = await folderMoved('/a', '/b', ['x', 'y']);
    // Neither was created after the batch: one predates it, one has no creation date at all. No history is read.
    const [older] = await bulkPages([at('/b/old')], { creator: alice._id, policyId: root._id, createdAt: OLD });
    const [undated] = await bulkPages([at('/b/undated')], { creator: alice._id, policyId: root._id, createdAt: null });

    const reverse = await reverseOf(operationId);

    expect(reverse.entries[0]).toMatchObject({ form: 'pages', reason: 'OTHER_PAGES_INSIDE', comesAlong: [], renamedInside: [] });
    expect(reverse.moves).toEqual(
      [one, two].map((id) => ({ page_id: String(id), to_path: expect.any(String), include_descendants: false, create_redirect: false })),
    );
    await run(reverse.moves);
    expect(await Promise.all([one, two, older, undated].map(pathOf))).toEqual([at('/a/x'), at('/a/y'), at('/b/old'), at('/b/undated')]);
  });

  it('leaves an older page that moved in from elsewhere, whether or not it has history (AC-5)', async () => {
    const one = await page('/a/x');
    const moved = await page('/other/old');
    await pages().updateOne({ _id: moved._id }, { $set: { createdAt: OLD } });
    const operationId = await run([folder('/a', '/b')]);
    await run([move('/other/old', '/b/old')]);
    const expected = { form: 'pages', reason: 'OTHER_PAGES_INSIDE', comesAlong: [], renamedInside: [] };

    const withHistory = await reverseOf(operationId);
    await collectionOf('pagehistoryevents' as never).deleteMany({});
    const reverse = await reverseOf(operationId);

    expect(withHistory.entries[0]).toMatchObject(expected);
    expect(reverse.entries[0]).toMatchObject(expected);
    await run(reverse.moves);
    expect([await pathOf(one._id), await pathOf(moved._id)]).toEqual([at('/a/x'), at('/b/old')]);
  });

  it('treats the destination of another entry inside the folder as other pages (AC-5)', async () => {
    const one = await page('/a/x');
    const two = await page('/c/y');
    const operationId = await run([folder('/a', '/x'), folder('/c', '/x/sub')]);

    const reverse = await reverseOf(operationId);

    expect(reverse.entries.map((e) => [e.form, e.reason])).toEqual([
      ['pages', 'OTHER_PAGES_INSIDE'],
      ['folder', null],
    ]);
    await run(reverse.moves);
    expect([await pathOf(one._id), await pathOf(two._id)]).toEqual([at('/a/x'), at('/c/y')]);
  });

  it('names no path and no count of a draft or a private page that was already there (AC-5)', async () => {
    const other = await makeUser(crowi);
    const { operationId } = await folderMoved('/a', '/b', ['x']);
    await nobodyCanRead('/b/secret', other._id);
    const [draft] = await bulkPages([at('/b/draft')], { creator: other._id, policyId: root._id, createdAt: OLD, fields: { status: 'draft', grant: 4 } });

    const reverse = await reverseOf(operationId);

    expect(reverse.entries[0]).toMatchObject({ form: 'pages', reason: 'OTHER_PAGES_INSIDE', pageCount: 1, notReturned: [] });
    expect(JSON.stringify(reverse)).not.toContain('secret');
    expect(JSON.stringify(reverse)).not.toContain('/b/draft');
    await run(reverse.moves);
    expect(await pathOf(draft)).toBe(at('/b/draft'));
  });

  it('previews a two-row table although the destination holds thousands of pages (AC-6)', async () => {
    const { operationId } = await folderMoved('/a', '/b', ['x', 'y']);
    await bulkPages(
      Array.from({ length: 4_100 }, (_, i) => at(`/b/n${i}`)),
      { creator: alice._id, policyId: root._id, createdAt: OLD },
    );

    const reverse = await reverseOf(operationId);

    expect(reverse.moves).toHaveLength(2);
    expect((await preview(reverse.moves)).conflicts).toEqual([]);
  });

  it('returns the pages still in place when the top page moved away (AC-7)', async () => {
    const [top, child] = await bulkPages([at('/elsewhere'), at('/b/x')], { creator: alice._id, policyId: root._id, createdAt: OLD });
    const operationId = await fabricateBatch({
      actorId: alice._id,
      entries: [
        {
          fromPath: at('/a'),
          toPath: at('/b'),
          includeDescendants: true,
          movers: [
            { pageId: top, fromPath: at('/a'), toPath: at('/b') },
            { pageId: child, fromPath: at('/a/x'), toPath: at('/b/x') },
          ],
        },
      ],
    });

    const reverse = await reverseOf(operationId);

    expect(reverse.entries[0]).toMatchObject({
      form: 'pages',
      reason: 'TOP_PAGE_NOT_THERE',
      notReturned: [{ path: at('/elsewhere'), originalPath: at('/a'), reason: 'MOVED_AWAY' }],
    });
    expect(reverse.moves).toEqual([expect.objectContaining({ page_id: String(child), to_path: at('/a/x') })]);
  });

  it('leaves out an entry whose pages all went away, naming why (AC-7)', async () => {
    const {
      ids: [moved, trashed, back],
      operationId,
    } = await movedBy(['/a', '/b'], ['/c', '/d'], ['/e', '/f'], ['/g/h', '/g']);
    await setPath(moved, at('/elsewhere'));
    await setPath(trashed, `/trash${at('/d')}`, { status: 'deleted' });
    await setPath(back, at('/e'));

    const reverse = await reverseOf(operationId);

    expect(reverse.moves).toEqual([]);
    expect(reverse.remaining).toBe(0);
    expect(reverse.entries.map((e) => [e.form, e.reason, e.notReturned.map((n) => n.reason)])).toEqual([
      ['left-out', 'NOTHING_TO_RETURN', ['MOVED_AWAY']],
      ['left-out', 'NOTHING_TO_RETURN', ['TRASHED']],
      ['left-out', 'NOTHING_TO_RETURN', ['ALREADY_BACK']],
      ['left-out', 'NOTHING_TO_RETURN', ['RETURNS_BELOW_ITSELF']],
    ]);
  });

  it('returns a folder moved up a level one page at a time, without the page that would land below itself (AC-7)', async () => {
    const top = await page('/b/x');
    const child = await page('/b/x/c');
    const operationId = await run([folder('/b/x', '/b')]);

    const reverse = await reverseOf(operationId);

    expect(reverse.entries[0]).toMatchObject({
      form: 'pages',
      reason: 'RETURNS_BELOW_ITSELF',
      notReturned: [{ path: at('/b'), originalPath: at('/b/x'), reason: 'RETURNS_BELOW_ITSELF' }],
    });
    expect(reverse.moves).toEqual([expect.objectContaining({ page_id: String(child._id), to_path: at('/b/x/c') })]);
    await run(reverse.moves);
    expect([await pathOf(top._id), await pathOf(child._id)]).toEqual([at('/b'), at('/b/x/c')]);
  });

  it('proposes only what moved for a batch closed halfway, whatever the rows say (AC-8)', async () => {
    const [moved, stayed, planned] = await bulkPages([at('/y/1'), at('/x/2'), at('/y/3')], { creator: alice._id, policyId: root._id, createdAt: OLD });
    const operationId = await fabricateBatch({
      actorId: alice._id,
      state: 'failed',
      entries: [
        { fromPath: at('/x/1'), toPath: at('/y/1'), includeDescendants: false, movers: [{ pageId: moved, fromPath: at('/x/1'), toPath: at('/y/1') }] },
        {
          fromPath: at('/x/2'),
          toPath: at('/y/2'),
          includeDescendants: false,
          movers: [{ pageId: stayed, fromPath: at('/x/2'), toPath: at('/y/2'), status: 'planned' }],
        },
        {
          fromPath: at('/x/3'),
          toPath: at('/y/3'),
          includeDescendants: false,
          movers: [{ pageId: planned, fromPath: at('/x/3'), toPath: at('/y/3'), status: 'planned' }],
        },
      ],
    });

    const reverse = await reverseOf(operationId);

    expect(reverse.state).toBe('failed');
    expect(reverse.moves.map((m) => m.page_id)).toEqual([String(moved), String(planned)]);
    expect(reverse.entries[1].notReturned).toEqual([{ path: at('/x/2'), originalPath: at('/x/2'), reason: 'ALREADY_BACK' }]);
  });

  it('answers alike for a mover that is unreadable and one that is gone (AC-10)', async () => {
    const other = await makeUser(crowi);
    const {
      ids: [hidden, gone],
      operationId,
    } = await movedBy(['/a/x', '/b/x'], ['/c/x', '/d/x']);
    await protect(hidden, await ownPolicy(hidden, other._id));
    await pages().deleteOne({ _id: gone });

    const reverse = await reverseOf(operationId);

    expect(reverse.notice).toBe(BATCH_MOVE_REVERSE_NOTICE);
    expect(reverse.entries.map((e) => ({ form: e.form, notReturned: e.notReturned, pageCount: e.pageCount }))).toEqual([
      { form: 'left-out', notReturned: [], pageCount: 0 },
      { form: 'left-out', notReturned: [], pageCount: 0 },
    ]);
  });

  it('is not changed by a later page the caller cannot read (AC-10)', async () => {
    const other = await makeUser(crowi);
    const [child] = await bulkPages([at('/b/x')], { creator: alice._id, policyId: root._id, createdAt: OLD });
    const operationId = await fabricateBatch({
      actorId: alice._id,
      entries: [{ fromPath: at('/a'), toPath: at('/b'), includeDescendants: true, movers: [{ pageId: child, fromPath: at('/a/x'), toPath: at('/b/x') }] }],
    });
    const before = await reverseOf(operationId);
    expect(before.entries[0].form).toBe('folder');
    const [late] = await bulkPages([at('/b/hidden')], { creator: other._id, policyId: root._id });
    await protect(late, await ownPolicy(late, other._id));

    const after = await reverseOf(operationId);

    expect(after).toEqual(before);
  });

  it('tells no new path of a page moved into a private area after the filter was built (AC-10)', async () => {
    const other = await makeUser(crowi);
    const {
      ids: [child],
      operationId,
    } = await movedBy(['/a/x', '/b/x']);
    const own = await ownPolicy(child, other._id);
    const original = authorizationRead.readViewer;
    jest.spyOn(authorizationRead, 'readViewer').mockImplementation(async (...args) => {
      const viewer = await original(...args);
      await setPath(child, at('/vault/x'), { effectiveAccessPolicyId: own._id });
      return viewer;
    });

    const reverse = await reverseOf(operationId);

    expect(JSON.stringify(reverse)).not.toContain('/vault');
    expect(reverse.moves).toEqual([]);
  });

  it('discards the whole answer when the caller lost read after the filter was built (AC-10)', async () => {
    const other = await makeUser(crowi);
    const child = await page('/a/x');
    const anchor = await page('/p');
    const shared = await ownPolicy(anchor._id, other._id, [{ _id: alice._id, level: 'manage' }]);
    await protect(child._id, shared);
    await protect(anchor._id, shared);
    const operationId = await fabricateBatch({
      actorId: alice._id,
      entries: [
        { fromPath: at('/p/old'), toPath: at('/a/x'), includeDescendants: false, movers: [{ pageId: child._id, fromPath: at('/p/old'), toPath: at('/a/x') }] },
      ],
    });
    const original = authorizationRead.readViewer;
    jest.spyOn(authorizationRead, 'readViewer').mockImplementation(async (...args) => {
      const viewer = await original(...args);
      // The head of P moves to a revision without the caller, then someone else renames the mover inside P.
      const head = (await collectionOf('pageaccesspolicies').findOne({ _id: shared._id })) as { headRevision: string };
      const next = newId().toHexString();
      for (const name of ['pageaccesssnapshotmanifests', 'pageaccessgrants'] as const) {
        const rows = await collectionOf(name).find({ policyId: shared._id, policyRevision: head.headRevision }).toArray();
        const kept = rows.filter((row) => String(row.principalId) !== String(alice._id));
        if (kept.length) await collectionOf(name).insertMany(kept.map(({ _id, ...row }) => ({ ...row, policyRevision: next, ownerOperationId: newId() })));
      }
      await collectionOf('pageaccesspolicies').updateOne({ _id: shared._id }, { $set: { headRevision: next, headPrincipals: [`user:${other._id}`] } });
      await setPath(child._id, at('/vault/x'));
      return viewer;
    });

    await expect(buildBatchMoveReverse(crowi, { operationId, actor: user })).rejects.toThrow(AuthorizationUnstableError);
  });

  it('keeps a private area out of the pages table and the rest previews (AC-25)', async () => {
    const other = await makeUser(crowi);
    const anchor = await page('/a/area');
    const inside = await page('/a/area/x');
    const lone = await page('/a/lone');
    const plain = await page('/a/plain');
    const area = await ownPolicy(anchor._id, alice._id);
    await protect(anchor._id, area);
    await protect(inside._id, area);
    await protect(lone._id, await ownPolicy(lone._id, alice._id));
    await bulkPages([at('/b/already')], { creator: alice._id, policyId: root._id, createdAt: OLD });
    const all = [anchor, inside, lone, plain].map((p) => p._id);
    const before = await policiesOf(all);
    const operationId = await run([folder('/a', '/b')]);

    const reverse = await reverseOf(operationId);

    expect(reverse.entries[0]).toMatchObject({ form: 'pages', reason: 'OTHER_PAGES_INSIDE' });
    expect(reverse.entries[0].notReturned.map((n) => [n.originalPath, n.reason])).toEqual([
      [at('/a/area'), 'OWN_ACCESS_AREA'],
      [at('/a/area/x'), 'OWN_ACCESS_AREA'],
    ]);
    expect(reverse.moves.map((m) => m.page_id)).toEqual([String(lone._id), String(plain._id)]);
    await run(reverse.moves);
    expect([await pathOf(lone._id), await pathOf(plain._id), await pathOf(anchor._id)]).toEqual([at('/a/lone'), at('/a/plain'), at('/b/area')]);
    // The same policy on every Page, so the same people read each of them as before the batch.
    expect(await policiesOf(all)).toEqual(before);
  });

  it.each([
    {
      form: 'a folder that moved up a level (R-3)',
      reason: 'RETURNS_BELOW_ITSELF',
      source: '/b/x',
      destination: '/b',
      breakFolder: async () => undefined,
    },
    {
      form: 'a folder whose top page moved away (R-4)',
      reason: 'TOP_PAGE_NOT_THERE',
      source: '/a',
      destination: '/b',
      breakFolder: async (topId: Types.ObjectId) => {
        await setPath(topId, at('/elsewhere'));
      },
    },
  ])('keeps a private area out of $form (AC-25)', async ({ reason, source, destination, breakFolder }) => {
    const top = await page(source);
    const anchor = await page(`${source}/area`);
    const inside = await page(`${source}/area/x`);
    const plain = await page(`${source}/plain`);
    const area = await ownPolicy(anchor._id, alice._id);
    await protect(anchor._id, area);
    await protect(inside._id, area);
    const before = await policiesOf([anchor._id, inside._id, plain._id]);
    const operationId = await run([folder(source, destination)]);
    await breakFolder(top._id);

    const reverse = await reverseOf(operationId);

    expect(reverse.entries[0]).toMatchObject({ form: 'pages', reason });
    expect(reverse.entries[0].notReturned.filter((n) => n.reason === 'OWN_ACCESS_AREA').map((n) => n.originalPath)).toEqual([
      at(`${source}/area`),
      at(`${source}/area/x`),
    ]);
    expect(reverse.moves.map((m) => m.page_id)).toEqual([String(plain._id)]);
    await run(reverse.moves);
    expect(await pathOf(plain._id)).toBe(at(`${source}/plain`));
    expect(await policiesOf([anchor._id, inside._id, plain._id])).toEqual(before);
  });

  it('keeps out the area whose anchor is the top page of the folder itself (AC-25)', async () => {
    const top = await page('/a');
    const child = await page('/a/x');
    const other = await page('/c');
    const area = await ownPolicy(top._id, alice._id);
    await protect(top._id, area);
    await protect(child._id, area);
    const before = await policiesOf([top._id, child._id, other._id]);
    const operationId = await run([folder('/a', '/b'), move('/c', '/d')]);
    await bulkPages([at('/b/already')], { creator: alice._id, policyId: area._id, createdAt: OLD });

    const reverse = await reverseOf(operationId);

    // Every candidate is inside the area, so nothing of the entry is left to move.
    expect(reverse.entries[0]).toMatchObject({ form: 'left-out', reason: 'NOTHING_TO_RETURN', moveIndexes: [] });
    expect(reverse.entries[0].notReturned.map((n) => [n.originalPath, n.reason])).toEqual([
      [at('/a'), 'OWN_ACCESS_AREA'],
      [at('/a/x'), 'OWN_ACCESS_AREA'],
    ]);
    expect(reverse.moves.map((m) => m.page_id)).toEqual([String(other._id)]);
    await run(reverse.moves);
    expect(await pathOf(other._id)).toBe(at('/c'));
    expect(await policiesOf([top._id, child._id, other._id])).toEqual(before);
  });

  it('returns one row per page when the area is anchored above the destination of the entry (AC-25)', async () => {
    const anchor = await page('/area');
    const area = await ownPolicy(anchor._id, alice._id);
    await protect(anchor._id, area);
    const one = await readyPage(at('/area/a/x'), alice, { head: area });
    const two = await readyPage(at('/area/a/y'), alice, { head: area });
    const before = await policiesOf([one._id, two._id]);
    const operationId = await run([folder('/area/a', '/area/b')]);
    await bulkPages([at('/area/b/already')], { creator: alice._id, policyId: area._id, createdAt: OLD });

    const reverse = await reverseOf(operationId);

    expect(reverse.entries[0]).toMatchObject({ form: 'pages', reason: 'OTHER_PAGES_INSIDE', notReturned: [] });
    expect(reverse.moves.map((m) => m.page_id)).toEqual([String(one._id), String(two._id)]);
    await run(reverse.moves);
    expect([await pathOf(one._id), await pathOf(two._id)]).toEqual([at('/area/a/x'), at('/area/a/y')]);
    expect(await policiesOf([one._id, two._id])).toEqual(before);
  });

  it.each([
    [
      'a page is created under it later',
      async (anchorId: Types.ObjectId, head: PolicySnapshotHead) => {
        await bulkPages([at('/b/anchor/late')], { creator: alice._id, policyId: head._id });
      },
    ],
    [
      'the page under it is one the caller cannot read',
      async (_anchorId: Types.ObjectId, head: PolicySnapshotHead) => {
        await bulkPages([at('/b/anchor/secret')], { creator: newId(), policyId: head._id, fields: { status: 'draft', grant: 4 } });
      },
    ],
  ])('leaves out an anchor that had nothing under it when %s (AC-25)', async (_label, addUnder) => {
    const {
      ids: [anchor, plain],
      operationId,
    } = await folderMoved('/a', '/b', ['anchor', 'plain']);
    const head = await ownPolicy(anchor, alice._id);
    await protect(anchor, head);
    await bulkPages([at('/b/already')], { creator: alice._id, policyId: root._id, createdAt: OLD });
    await addUnder(anchor, head);

    const reverse = await reverseOf(operationId);

    expect(reverse.entries[0].notReturned.map((n) => n.reason)).toEqual(['OWN_ACCESS_AREA']);
    expect(reverse.moves.map((m) => m.page_id)).toEqual([String(plain)]);
    expect((await preview(reverse.moves)).conflicts).toEqual([]);
  });

  it.each([
    {
      anchorState: 'one the caller cannot read',
      breakAnchor: async (anchorId: Types.ObjectId) => {
        const elsewhere = await nobodyCanRead('/b/other-area', (await makeUser(crowi))._id);
        const head = await pages().findOne({ _id: elsewhere });
        await pages().updateOne({ _id: anchorId }, { $set: { effectiveAccessPolicyId: head?.effectiveAccessPolicyId } });
      },
    },
    {
      anchorState: 'trashed',
      breakAnchor: async (anchorId: Types.ObjectId) => {
        await pages().updateOne({ _id: anchorId }, { $set: { status: 'deleted' } });
      },
    },
    {
      anchorState: 'deleted',
      breakAnchor: async (anchorId: Types.ObjectId) => {
        await pages().deleteOne({ _id: anchorId });
      },
    },
    {
      anchorState: 'readable but no longer on that policy',
      breakAnchor: async (anchorId: Types.ObjectId) => {
        await protect(anchorId, root);
      },
    },
    {
      anchorState: 'behind a policy head that is missing',
      breakAnchor: async () => {
        const original = policies.readCurrentPolicies;
        jest.spyOn(policies, 'readCurrentPolicies').mockImplementation(async (...args) => (await original(...args)).filter((head) => !head.anchorPageId));
      },
    },
  ])('excludes a candidate whose anchor is $anchorState, and returns root-policy pages (AC-25)', async ({ breakAnchor }) => {
    const [anchor, covered, plain] = await bulkPages([at('/b/private-anchor'), at('/b/covered'), at('/b/plain')], {
      creator: alice._id,
      policyId: root._id,
      createdAt: OLD,
    });
    const head = await ownPolicy(anchor, alice._id);
    await protect(anchor, head);
    await protect(covered, head);
    const movers = [
      { pageId: covered, fromPath: at('/a/covered'), toPath: at('/b/covered') },
      { pageId: plain, fromPath: at('/a/plain'), toPath: at('/b/plain') },
    ];
    const operationId = await fabricateBatch({
      actorId: alice._id,
      entries: movers.map((mover) => ({ fromPath: mover.fromPath, toPath: mover.toPath, includeDescendants: false, movers: [mover] })),
    });
    // While the anchor is sound, the covered Page is one row: its anchor is outside the entry.
    expect((await reverseOf(operationId)).moves.map((m) => m.page_id)).toEqual([String(covered), String(plain)]);
    await breakAnchor(anchor);

    const reverse = await reverseOf(operationId);

    expect(reverse.moves.map((m) => m.page_id)).toEqual([String(plain)]);
    expect(reverse.entries[0].notReturned).toEqual([{ path: at('/b/covered'), originalPath: at('/a/covered'), reason: 'OWN_ACCESS_AREA' }]);
    expect(JSON.stringify(reverse)).not.toContain('private-anchor');
  });

  describe('order and split', () => {
    const row = (from: string, to: string, isFolder = false, entryIndex = 0): ReverseRow => ({
      entryIndex,
      from,
      to,
      folder: isFolder,
      move: { from_path: from, to_path: to },
    });
    const froms = (rows: ReverseRow[]) => rows.map((r) => r.from);

    it('keeps the order of the entries when everything fits (AC-26)', () => {
      const rows = [row('/c/1', '/b/1'), row('/b/1', '/a/1')];
      expect(froms(takeReverseTable(rows, 2).table)).toEqual(['/c/1', '/b/1']);
    });

    it('puts the row that frees a path before the row that needs it, chains longer than the limit included (AC-26)', () => {
      const chain = [...[1, 2, 3].map((i) => row(`/c/${i}`, `/b/${i}`)), ...[1, 2, 3].map((i) => row(`/b/${i}`, `/a/${i}`, false, 1))];

      const first = takeReverseTable(chain, 4);

      expect(froms(first.table)).toEqual(['/b/1', '/c/1', '/b/2', '/c/2']);
      expect(first.remaining).toBe(2);
    });

    it('keeps rows that use each other’s paths in one table, cutting before them (AC-26)', () => {
      const rows = [row('/x', '/y'), row('/l', '/r', true), row('/r', '/l', true)];

      const first = takeReverseTable(rows, 2);

      expect(froms(first.table)).toEqual(['/x']);
      expect(first).toMatchObject({ remaining: 2, unfit: [] });
    });

    it('orders a folder row around the page rows inside its paths (AC-26)', () => {
      const rows = [row('/b', '/a', true), row('/a/new', '/c/new')];
      expect(froms(takeReverseTable([...rows, row('/z', '/w')], 2).table)).toEqual(['/a/new', '/b']);
    });

    it('takes a group larger than a table out, and what waits for it, keeping the rest (AC-26)', () => {
      const swap = [row('/l', '/r', true), ...Array.from({ length: 3 }, (_, i) => row(`/r/${i}`, `/l/${i}`))];
      const waiting = row('/w', '/l/0');
      const rows = [...swap, waiting, row('/free', '/elsewhere')];

      const result = takeReverseTable(rows, 3);

      expect(froms(result.table)).toEqual(['/free']);
      expect(result.remaining).toBe(0);
      expect(froms(result.unfit).sort()).toEqual(['/l', '/r/0', '/r/1', '/r/2', '/w']);
    });

    it('returns two swapped folders in the same table (AC-26)', async () => {
      const left = await page('/l/a');
      const right = await page('/r/b');
      const operationId = await run([folder('/l', '/r'), folder('/r', '/l')]);

      const reverse = await reverseOf(operationId);

      expect(reverse.entries.map((e) => e.form)).toEqual(['folder', 'folder']);
      expect(reverse.moves).toHaveLength(2);
      await run(reverse.moves);
      expect([await pathOf(left._id), await pathOf(right._id)]).toEqual([at('/l/a'), at('/r/b')]);
    });

    it('names the pages of a swap too large for one batch (AC-26)', async () => {
      jest.replaceProperty(planner, 'MAX_BATCH_ENTRIES', 1);
      await page('/l/a');
      await page('/r/b');
      const operationId = await fabricateBatch({
        actorId: alice._id,
        entries: [
          {
            fromPath: at('/l'),
            toPath: at('/r'),
            includeDescendants: true,
            movers: [{ pageId: (await pages().findOne({ path: at('/r/b') }))?._id as Types.ObjectId, fromPath: at('/l/b'), toPath: at('/r/b') }],
          },
          {
            fromPath: at('/r'),
            toPath: at('/l'),
            includeDescendants: true,
            movers: [{ pageId: (await pages().findOne({ path: at('/l/a') }))?._id as Types.ObjectId, fromPath: at('/r/a'), toPath: at('/l/a') }],
          },
        ],
      });

      const reverse = await reverseOf(operationId);

      expect(reverse).toMatchObject({ moves: [], remaining: 0 });
      expect(reverse.entries.map((e) => [e.form, e.reason])).toEqual([
        ['left-out', 'NOTHING_TO_RETURN'],
        ['left-out', 'NOTHING_TO_RETURN'],
      ]);
      expect(reverse.entries.map((e) => e.notReturned.map((n) => n.reason))).toEqual([['TOO_MANY_TO_SWAP'], ['TOO_MANY_TO_SWAP']]);
    });

    it('hands out the rest as later tables, and each runs (AC-26)', async () => {
      jest.replaceProperty(planner, 'MAX_BATCH_ENTRIES', 1);
      const one = await page('/a/x');
      const two = await page('/a/y');
      await bulkPages([at('/b/old')], { creator: alice._id, policyId: root._id, createdAt: OLD });
      const operationId = await fabricateBatch({
        actorId: alice._id,
        entries: [one, two].map((p, i) => ({
          fromPath: at(`/c/${i}`),
          toPath: p.path,
          includeDescendants: false,
          movers: [{ pageId: p._id, fromPath: at(`/c/${i}`), toPath: p.path }],
        })),
      });

      const first = await reverseOf(operationId);
      expect(first).toMatchObject({ remaining: 1 });
      expect(first.moves).toHaveLength(1);
      await run(first.moves);
      const second = await reverseOf(operationId);
      expect(second).toMatchObject({ remaining: 0 });
      await run(second.moves);
      expect([await pathOf(one._id), await pathOf(two._id)]).toEqual([at('/c/0'), at('/c/1')]);
    });

    it('splits a 300-page folder with another page inside into tables of 100, the first of which previews (AC-26)', async () => {
      expect(BATCH_MOVE_MAX_ENTRIES).toBe(planner.MAX_BATCH_ENTRIES);
      const ids = await bulkPages(
        Array.from({ length: 300 }, (_, i) => at(`/b/p${String(i).padStart(3, '0')}`)),
        { creator: alice._id, policyId: root._id, createdAt: OLD },
      );
      await bulkPages([at('/b/other')], { creator: alice._id, policyId: root._id, createdAt: OLD });
      const movers = ids.map((pageId, i) => {
        const name = `p${String(i).padStart(3, '0')}`;
        return { pageId, fromPath: at(`/a/${name}`), toPath: at(`/b/${name}`) };
      });
      const operationId = await fabricateBatch({
        actorId: alice._id,
        entries: [{ fromPath: at('/a'), toPath: at('/b'), includeDescendants: true, movers }],
      });

      const first = await reverseOf(operationId);
      expect(first).toMatchObject({ remaining: 200 });
      expect(first.moves).toHaveLength(100);
      expect(first.entries[0]).toMatchObject({ form: 'pages', remaining: 200, pageCount: 100 });
      expect((await preview(first.moves)).conflicts).toEqual([]);

      // The first table came back, and a part of the second on its own.
      await pages().bulkWrite(
        movers.slice(0, 150).map(({ pageId, fromPath }) => ({
          updateOne: { filter: { _id: pageId }, update: { $set: { path: fromPath, authorizationPath: fromPath } } },
        })),
      );
      const later = await reverseOf(operationId);
      expect(later.moves).toHaveLength(100);
      expect(later.remaining).toBe(50);
    }, 120_000);
  });
});
