import type { SearchDriver } from '@crowi/plugin-api';
import type { Types } from 'mongoose';
import { type PolicySnapshotHead, readPolicyByScope } from 'src/models/page-access-policy';
import {
  binding,
  clearCollections,
  collectionOf,
  countDatabaseCalls,
  makeUser,
  newId,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { expireLease } from 'src/test/authorization-operation-fixtures';
import {
  acceptingDispatcher,
  armOff,
  armOn,
  confirmationOf,
  hierarchyKey,
  planFor,
  randomTag,
  readyPage,
  runHierarchyCommand,
} from 'src/test/hierarchy-fixtures';
import { crowi } from 'src/test/setup';
import * as renameModule from '../page-history/commands/rename';
import * as materializeModule from '../page-history/materialize';
import * as historyOperationModule from '../page-history/operation';
import * as eventCommandModule from '../page-history/page-event-command';
import * as transitionModule from '../page-history/transition';
import { openSearchMaintenanceContext, repairPageSearchWork } from '../page-search-work';
import * as resolverModule from './anchor-resolver';
import * as operationsModule from './authorization-operations';
import { hierarchyMoveExtension, registerHierarchyMoveExtension } from './hierarchy-operations';
import * as pageTransitionModule from './page-transition';
import * as throttledModule from './throttled-renew';

/**
 * A subtree move processed 100 Pages at a time: what it leaves must be what one Page at a time left, at a fraction of
 * the database calls, and a stop at any point must finish on a resume without a second history entry or redirect.
 */

const pages = () => collectionOf('pages');
const revisions = () => collectionOf('revisions');
const operations = () => collectionOf('authorizationoperations');
const events = () => collectionOf('pagehistoryevents' as never);
const children = () => collectionOf('pagehistoryoperations' as never);
const gates = () => collectionOf('pointeroperationgates' as never);

type Actor = { _id: Types.ObjectId };
type Row = Record<string, any>;

let owner: Actor;
let root: PolicySnapshotHead;

const prefixOf = () => `/hb-${randomTag()}`;
const stored = async (id: Types.ObjectId) => (await pages().findOne({ _id: id })) as Row;
const byPath = async (path: string) => (await pages().findOne({ path })) as Row | null;
const markedCount = () => pages().countDocuments({ accessPolicyTransition: { $ne: null } });

/** Let the pending operations of this test be taken over by the next delivery. */
async function expireHolders(): Promise<void> {
  for (const row of await operations().find({ state: 'pending' }).toArray()) await expireLease(operations(), row._id as Types.ObjectId);
}

/** A tracked Page under the root policy, as the application creates one. */
const plain = (path: string, options: Parameters<typeof readyPage>[2] = {}) => readyPage(path, owner, { head: root, ...options });

/** A subtree of `count` Pages copied from one really created Page, so every row has the shape the application writes. */
async function region(prefix: string, count: number): Promise<Types.ObjectId[]> {
  const template = await plain(prefix);
  const page = (await pages().findOne({ _id: template._id })) as Row;
  const revision = (await revisions().findOne({ _id: page.revision })) as Row;
  const ids: Types.ObjectId[] = [template._id as Types.ObjectId];
  const pageRows: Row[] = [];
  const revisionRows: Row[] = [];
  for (let i = 1; i < count; i++) {
    const id = newId();
    const revisionId = newId();
    const path = `${prefix}/m${i}`;
    pageRows.push({ ...page, _id: id, path, authorizationPath: path, revision: revisionId, ...(page.currentRevision ? { currentRevision: revisionId } : {}) });
    revisionRows.push({ ...revision, _id: revisionId, page: id, path });
    ids.push(id);
  }
  if (count > 1) {
    await pages().insertMany(pageRows as never);
    await revisions().insertMany(revisionRows as never);
  }
  return ids;
}

const subtreeMove = (pageId: Types.ObjectId, newPath: string, createRedirect = false) => ({
  command: 'subtree-rename' as const,
  actor: owner,
  pageId,
  oldPath: null,
  newPath,
  includeDescendants: true,
  createRedirect,
  strategy: null,
});

type Move =
  | ReturnType<typeof subtreeMove>
  | (Omit<ReturnType<typeof subtreeMove>, 'command' | 'strategy'> & { command: 'rename'; strategy: null | 'adopt-destination' });

/** A move as the web sends it: the model preview's confirmation with the request, one key kept for resends. */
async function prepared(move: Move) {
  const plan = await planFor(move);
  return { ...move, ...confirmationOf(plan), idempotencyKey: hierarchyKey() };
}

const run = async (move: Move) => runHierarchyCommand(await prepared(move));

/** Every Page of a region after a move: at its new path, two generations and one epoch on, unmarked, history tracked. */
async function expectMoved(ids: Types.ObjectId[], from: string, to: string, before: Map<string, Row>): Promise<void> {
  const rows = (await pages()
    .find({ _id: { $in: ids } })
    .toArray()) as Row[];
  const wrong = rows.flatMap((row) => {
    const was = before.get(String(row._id)) as Row;
    const path = `${to}${(was.path as string).slice(from.length)}`;
    const ok =
      row.path === path &&
      row.authorizationPath === path &&
      String(row.effectiveAccessPolicyId) === String(root._id) &&
      row.accessGeneration === (was.accessGeneration ?? 0) + 2 &&
      row.collabLifecycleVersion === (was.collabLifecycleVersion ?? 0) + 1 &&
      row.accessPolicyTransition == null;
    return ok ? [] : [row.path];
  });
  expect({ rows: rows.length, wrong }).toEqual({ rows: ids.length, wrong: [] });
  const revisionPaths = (await revisions()
    .find({ page: { $in: ids } })
    .toArray()) as Row[];
  const byPage = new Map(rows.map((row) => [String(row._id), row.path]));
  expect(revisionPaths.filter((revision) => revision.path !== byPage.get(String(revision.page))).map((revision) => revision.path)).toEqual([]);
}

const snapshotOf = async (ids: Types.ObjectId[]) =>
  new Map(
    (
      (await pages()
        .find({ _id: { $in: ids } })
        .toArray()) as Row[]
    ).map((row) => [String(row._id), row]),
  );

/** One `page_renamed` per Page for this operation's group, and nothing more. */
async function renameEventsOf(ids: Types.ObjectId[], groupOperationId: string): Promise<number> {
  const found = (await events()
    .find({ page: { $in: ids }, kind: 'page_renamed', operationId: groupOperationId })
    .toArray()) as Row[];
  expect(new Set(found.map((event) => String(event.page))).size).toBe(found.length);
  return found.length;
}

const groupOf = async (key: string): Promise<string> => {
  const parent = (await operations().findOne({ idempotencyKey: key })) as Row;
  return ((await children().findOne({ parentAuthorizationOperationId: parent._id, command: 'hierarchy_subtree_rename' })) as Row).groupOperationId;
};

/** The first call of `target[name]` for which `matches` holds does `during`, then stops the process by throwing. */
function stopOnce<T extends Record<string, any>>(
  target: T,
  name: keyof T & string,
  matches: (args: any[]) => boolean = () => true,
  during?: (real: (...args: any[]) => any, args: any[]) => Promise<unknown>,
) {
  const real = target[name] as (...args: any[]) => any;
  let stopped = false;
  return jest.spyOn(target, name as never).mockImplementation((async (...args: any[]) => {
    if (!stopped && matches(args)) {
      stopped = true;
      if (during) await during(real, args);
      throw new Error(`stopped at ${name}`);
    }
    return real.apply(target, args);
  }) as never);
}

/** A driver that records how many writes run at once and which ids it was told to remove; `failing` names Pages whose write throws. */
function recordingDriver(failing: Set<string> = new Set()) {
  const state = { inFlight: 0, most: 0, removed: [] as string[] };
  const write = async (id: string) => {
    state.most = Math.max(state.most, ++state.inFlight);
    await new Promise((resolve) => setImmediate(resolve));
    state.inFlight -= 1;
    if (failing.has(id)) throw Object.assign(new Error('backend refused'), { code: 'SEARCH_INDEX_WRITE_FAILED' });
  };
  const driver = {
    index: async (doc: { _id?: unknown; id?: unknown }) => write(String(doc.id ?? doc._id)),
    remove: async (id: string) => {
      state.removed.push(String(id));
      await write(String(id));
    },
  } as unknown as SearchDriver;
  return { driver, state, failing };
}

async function withDriver<T>(driver: SearchDriver, fn: () => Promise<T>): Promise<T> {
  if (!crowi.pluginRegistries) throw new Error('pluginRegistries not initialized');
  const original = crowi.pluginRegistries.active.search;
  crowi.pluginRegistries.active.search = driver;
  try {
    return await fn();
  } finally {
    crowi.pluginRegistries.active.search = original;
  }
}

const reset = async () => {
  jest.restoreAllMocks();
  await armOff();
  await clearCollections('pages', 'revisions', 'authorizationoperations', 'pagehistoryoperations', 'pagehistoryevents');
  await gates().deleteMany({});
  await resetNonRootPolicies();
};

beforeAll(async () => {
  registerHierarchyMoveExtension();
  owner = await makeUser(crowi);
  root = (await readPolicyByScope(crowi, { kind: 'root' })) as PolicySnapshotHead;
});

describe('a large subtree (100 and 250 Pages)', () => {
  const sizes = [100, 250] as const;
  const made = new Map<number, { prefix: string; ids: Types.ObjectId[] }>();
  const counts = new Map<string, number>();
  let redirectsAtOnce = 0;

  beforeAll(async () => {
    for (const size of sizes) {
      const prefix = prefixOf();
      made.set(size, { prefix, ids: await region(prefix, size) });
    }
    await armOn('model');
  });

  afterAll(reset);

  /** Count the calls of one move, without the listeners a save event reaches. */
  async function counted(size: number, to: string, createRedirect: boolean): Promise<{ from: string; key: string }> {
    const tree = made.get(size) as { prefix: string; ids: Types.ObjectId[] };
    const before = await snapshotOf(tree.ids);
    const request = await prepared(subtreeMove(tree.ids[0], to, createRedirect));
    jest.spyOn(crowi.event('Page'), 'emit').mockReturnValue(true);
    // Without a search driver, as the limit is stated.
    const { result, count } = await withDriver(undefined as never, () => countDatabaseCalls(() => runHierarchyCommand(request)));
    jest.restoreAllMocks();
    expect(result.kind).toBe('completed');
    counts.set(`${size}:${createRedirect}`, count);
    await expectMoved(tree.ids, tree.prefix, to, before);
    expect(await renameEventsOf(tree.ids, await groupOf(request.idempotencyKey))).toBe(size);
    const from = tree.prefix;
    tree.prefix = to;
    return { from, key: request.idempotencyKey };
  }

  it('moves every Page without and with redirects, in calls that grow by the Page', async () => {
    for (const size of sizes) await counted(size, `${made.get(size)?.prefix}-b`, false);

    const Page = crowi.model('Page');
    let inFlight = 0;
    const create = Page.createPage.bind(Page);
    for (const size of sizes) {
      jest.spyOn(Page, 'createPage').mockImplementation(async (...args: Parameters<typeof create>) => {
        redirectsAtOnce = Math.max(redirectsAtOnce, ++inFlight);
        await new Promise((resolve) => setImmediate(resolve));
        try {
          return await create(...args);
        } finally {
          inFlight -= 1;
        }
      });
      const { from } = await counted(size, `${made.get(size)?.prefix}-c`, true);
      const stubs = (await pages()
        .find({ path: { $regex: `^${from}(/|$)` } })
        .toArray()) as Row[];
      expect({ stubs: stubs.length, redirects: stubs.filter((stub) => stub.redirectTo === null) }).toEqual({ stubs: size, redirects: [] });
    }

    expect((counts.get('250:false') as number) - (counts.get('100:false') as number)).toBeLessThanOrEqual(150 * 2);
    expect((counts.get('250:true') as number) - (counts.get('100:true') as number)).toBeLessThanOrEqual(150 * 30);
    expect(redirectsAtOnce).toBeGreaterThanOrEqual(2);
    expect(redirectsAtOnce).toBeLessThanOrEqual(8);
  });

  it('reindexes with 2 to 8 writes at once', async () => {
    const { driver, state } = recordingDriver();
    const tree = made.get(100) as { prefix: string; ids: Types.ObjectId[] };
    // The save events would index on their own beside the release's reindex.
    jest.spyOn(crowi.event('Page'), 'emit').mockReturnValue(true);
    await withDriver(driver, async () => expect((await run(subtreeMove(tree.ids[0], `${tree.prefix}-d`))).kind).toBe('completed'));
    jest.restoreAllMocks();
    tree.prefix = `${tree.prefix}-d`;
    expect(state.most).toBeGreaterThanOrEqual(2);
    expect(state.most).toBeLessThanOrEqual(8);
  });
});

describe('path moves in batches', () => {
  beforeEach(async () => {
    await armOn('model');
  });
  afterEach(reset);

  describe('AC-3 / AC-4: redirects', () => {
    it('leaves the same redirect a move of one Page leaves, and none over a Page that took the path', async () => {
      const prefix = prefixOf();
      const top = await plain(prefix);
      const child = await plain(`${prefix}/c`);
      const taken = await plain(`${prefix}/d`);
      const real = renameModule.syncVacatedRevisionPaths;
      jest.spyOn(renameModule, 'syncVacatedRevisionPaths').mockImplementationOnce(async (c, moves) => {
        await real(c, moves);
        await pages().insertOne({ path: `${prefix}/d`, redirectTo: null, status: 'published', grant: 1, grantedUsers: [owner._id], creator: owner._id });
      });

      const request = await prepared(subtreeMove(top._id as Types.ObjectId, `${prefix}-to`, true));
      expect((await runHierarchyCommand(request)).kind).toBe('completed');

      for (const [from, page] of [
        [prefix, top],
        [`${prefix}/c`, child],
      ] as const) {
        const stub = (await byPath(from)) as Row;
        expect(stub).toMatchObject({
          redirectTo: `${prefix}-to${from.slice(prefix.length)}`,
          status: 'published',
          grant: 1,
          grantedUsers: [owner._id],
        });
        expect(stub.accessPolicyTransition ?? null).toBeNull();
        expect(String(stub.effectiveAccessPolicyId)).toBe(String(root._id));
        expect(String(stub._id)).not.toBe(String(page._id));
        expect(await revisions().findOne({ _id: stub.revision })).toMatchObject({ path: from, body: `redirect ${stub.redirectTo}` });
      }
      const renamed = (await events().find({ kind: 'page_renamed' }).toArray()) as Row[];
      const created = Object.fromEntries(renamed.map((event) => [event.payload.fromPath, event.payload.redirectCreated]));
      expect(created).toEqual({ [prefix]: true, [`${prefix}/c`]: true, [`${prefix}/d`]: false });
      expect(String((await stored(taken._id as Types.ObjectId)).path)).toBe(`${prefix}-to/d`);
    });

    it('replaces every redirect of the way there on the way back, with their rows and search entries', async () => {
      const prefix = prefixOf();
      const ids = await region(prefix, 4);
      expect((await run(subtreeMove(ids[0], `${prefix}-to`, true))).kind).toBe('completed');
      const stubs = (await pages()
        .find({ redirectTo: { $ne: null } })
        .toArray()) as Row[];
      expect(stubs).toHaveLength(4);
      const { driver, state } = recordingDriver();

      await withDriver(driver, async () => expect((await run(subtreeMove(ids[0], prefix))).kind).toBe('completed'));

      expect(await pages().countDocuments({ redirectTo: { $ne: null } })).toBe(0);
      expect(await revisions().countDocuments({ page: { $in: stubs.map((stub) => stub._id) } })).toBe(0);
      expect(stubs.every((stub) => state.removed.includes(String(stub._id)))).toBe(true);
      expect(await markedCount()).toBe(0);
    });
  });

  describe('AC-5: destinations over the moved set', () => {
    it('refuses a move under itself without changing anything, and moves a subtree to a trailing slash', async () => {
      const prefix = prefixOf();
      const top = await plain(prefix);
      await plain(`${prefix}/a`);
      await plain(`${prefix}/a/a`);
      const before = await pages().find({}).toArray();

      const outcome = await runHierarchyCommand({ ...subtreeMove(top._id as Types.ObjectId, `${prefix}/a`), strategy: null });
      expect(outcome).toMatchObject({ kind: 'refused', refusal: { status: 400, body: { error: { code: 'PAGE_RENAME_TREE_FAILED' } } } });
      expect(await pages().find({}).toArray()).toEqual(before);

      const slashed = `${prefix}-s/`;
      expect((await run(subtreeMove(top._id as Types.ObjectId, slashed))).kind).toBe('completed');
      expect((await pages().find({}).toArray()).map((page) => page.path).sort()).toEqual([`${prefix}-s/`, `${prefix}-s/a`, `${prefix}-s/a/a`]);
    });
  });

  describe('AC-6: a resend finishes a move stopped at any point', () => {
    const stops: [string, (context: { prefix: string; ids: Types.ObjectId[] }) => jest.SpyInstance][] = [
      [
        'while the children are inserted',
        () => {
          const model = crowi.model('PageHistoryOperation');
          const real = model.insertMany.bind(model);
          return jest.spyOn(model, 'insertMany').mockImplementation((async (docs: unknown[]) => {
            await real(docs.slice(0, 1) as never);
            throw new Error('stopped');
          }) as never);
        },
      ],
      ['after the replaced redirects were removed', () => jest.spyOn(transitionModule, 'enterJointTransitionsBatch').mockRejectedValue(new Error('stopped'))],
      [
        'while the paths are written',
        () => {
          const real = transitionModule.enterJointTransitionsBatch;
          let calls = 0;
          return jest.spyOn(transitionModule, 'enterJointTransitionsBatch').mockImplementation((async (c, items, input) => {
            if (calls++ === 0) await real(c, items.slice(0, 1), input);
            throw new Error('stopped');
          }) as never);
        },
      ],
      [
        'after a redirect and before it was recorded',
        () => stopOnce(historyOperationModule as never, 'recordJointChildProgress' as never, ([, , patch]) => 'stubCreated' in patch),
      ],
      [
        'while the Pages are released',
        () =>
          stopOnce(
            eventCommandModule as never,
            'runMarkerReleaseEventBatch' as never,
            () => true,
            async (real, [c, input]) => real(c, { ...input, items: input.items.slice(0, 1) }),
          ),
      ],
      [
        'after every release and before the strict barrier was recorded',
        () => stopOnce(operationsModule as never, 'advanceOperationProgress' as never, ([, patch]) => patch.strictDone === true),
      ],
      [
        'before `released` was recorded',
        () =>
          stopOnce(historyOperationModule as never, 'recordJointChildProgressMany' as never, ([, entries]) =>
            entries.some((entry: Row) => 'released' in entry.patch),
          ),
      ],
      [
        'while the children are ended',
        () =>
          stopOnce(
            historyOperationModule as never,
            'completeJointChildOperations' as never,
            () => true,
            async (real, [c, list, result]) => real(c, list.slice(0, 1), result),
          ),
      ],
    ];

    it.each(stops)('%s', async (_name, stop) => {
      const prefix = prefixOf();
      const ids = await region(prefix, 3);
      // A move there and back leaves redirects for the second move to replace.
      expect((await run(subtreeMove(ids[0], `${prefix}-x`, true))).kind).toBe('completed');
      const request = await prepared(subtreeMove(ids[0], prefix, true));
      stop({ prefix, ids });

      const first = await runHierarchyCommand(request).then(
        (outcome) => outcome.kind,
        () => 'stopped',
      );
      expect(['stopped', 'pending']).toContain(first);
      jest.restoreAllMocks();
      await expireHolders();
      expect((await runHierarchyCommand(request)).kind).toBe('completed');

      expect(await markedCount()).toBe(0);
      expect(await operations().countDocuments({ state: 'pending' })).toBe(0);
      expect(await renameEventsOf(ids, await groupOf(request.idempotencyKey))).toBe(3);
      expect(
        (
          await pages()
            .find({ _id: { $in: ids } })
            .toArray()
        )
          .map((page) => page.path)
          .sort(),
      ).toEqual([prefix, `${prefix}/m1`, `${prefix}/m2`]);
      const stubs = (await pages()
        .find({ redirectTo: { $ne: null } })
        .toArray()) as Row[];
      expect(stubs.map((stub) => stub.path).sort()).toEqual([`${prefix}-x`, `${prefix}-x/m1`, `${prefix}-x/m2`]);
      for (const stub of stubs) expect((await revisions().findOne({ _id: stub.revision }))?.path).toBe(stub.path);
      expect(await children().countDocuments({ result: null })).toBe(0);
    });

    it('while the markers are placed', async () => {
      const prefix = prefixOf();
      const ids = await region(prefix, 101);
      const request = await prepared(subtreeMove(ids[0], `${prefix}-to`));
      const real = pageTransitionModule.setPageAccessTransitionsBatch;
      let calls = 0;
      jest.spyOn(pageTransitionModule, 'setPageAccessTransitionsBatch').mockImplementation(async (c, input) => {
        if (++calls === 2) throw new Error('stopped');
        return real(c, input);
      });
      await expect(runHierarchyCommand(request)).rejects.toThrow('stopped');
      expect(await markedCount()).toBe(100);

      jest.restoreAllMocks();
      await expireHolders();
      expect((await runHierarchyCommand(request)).kind).toBe('completed');
      expect(await markedCount()).toBe(0);
      expect(await renameEventsOf(ids, await groupOf(request.idempotencyKey))).toBe(101);
    });

    it.each(['rename', 'trash'] as const)('keeps the redirect revision of a one-Page %s at the vacated path', async (command) => {
      const prefix = prefixOf();
      const page = await plain(prefix);
      const request =
        command === 'rename'
          ? await prepared({ ...subtreeMove(page._id as Types.ObjectId, `${prefix}-to`, true), command, includeDescendants: false })
          : {
              command,
              actor: owner,
              pageId: page._id as Types.ObjectId,
              idempotencyKey: hierarchyKey(),
              ...confirmationOf(await planFor({ ...subtreeMove(page._id as Types.ObjectId, ''), command, newPath: null, createRedirect: true } as never)),
            };
      stopOnce(historyOperationModule as never, 'recordJointChildProgress' as never, ([, , patch]) => 'stubCreated' in patch);
      await expect(runHierarchyCommand(request as never)).rejects.toThrow('stopped');

      jest.restoreAllMocks();
      await expireHolders();
      expect((await runHierarchyCommand(request as never)).kind).toBe('completed');
      const stub = (await byPath(prefix)) as Row;
      expect((await revisions().findOne({ _id: stub.revision }))?.path).toBe(prefix);
    });
  });

  describe('AC-7: a move stopped after the marker release finishes on a resume', () => {
    it.each(['tracked', 'untracked', 'tracked after its release'] as const)('a one-Page rename, %s', async (kind) => {
      const prefix = prefixOf();
      const page = await plain(prefix);
      if (kind !== 'tracked') await pages().updateOne({ _id: page._id }, { $unset: { historyTracking: '', historySequence: '' }, $set: { revision: null } });
      const request = await prepared({ ...subtreeMove(page._id as Types.ObjectId, `${prefix}-to`), command: 'rename', includeDescendants: false });
      stopOnce(historyOperationModule as never, 'recordJointChildProgress' as never, ([, , patch]) => 'released' in patch);
      await expect(runHierarchyCommand(request)).rejects.toThrow('stopped');
      expect((await stored(page._id as Types.ObjectId)).accessPolicyTransition).toBeNull();
      // An edit after the release starts history tracking: no move entry exists for it, and none is owed.
      if (kind === 'tracked after its release') {
        await pages().updateOne({ _id: page._id }, { $set: { historyTracking: { state: 'ready', trackingStartedAt: new Date() }, historySequence: 1 } });
      }

      jest.restoreAllMocks();
      await expireHolders();
      expect((await runHierarchyCommand(request)).kind).toBe('completed');
      expect(await operations().countDocuments({ state: 'pending' })).toBe(0);
      expect(await events().countDocuments({ page: page._id, kind: 'page_renamed' })).toBe(kind === 'tracked' ? 1 : 0);
    });
  });

  describe('AC-8: a reindex failure in the second unit', () => {
    it('releases the first unit and what was indexed, and finishes once the driver recovers', async () => {
      const prefix = prefixOf();
      const ids = await region(prefix, 104);
      const last = ids[ids.length - 1];
      const { driver, failing } = recordingDriver(new Set([String(last)]));
      const request = await prepared(subtreeMove(ids[0], `${prefix}-to`));

      await withDriver(driver, async () => {
        expect((await runHierarchyCommand(request)).kind).toBe('pending');
        const marked = (
          await pages()
            .find({ accessPolicyTransition: { $ne: null } })
            .toArray()
        ).map((page) => String(page._id));
        expect(marked).toContain(String(last));
        expect(marked.length).toBeLessThanOrEqual(4);
        failing.clear();
        await expireHolders();
        expect((await repairPageSearchWork(crowi, { context: openSearchMaintenanceContext({ isolation: 'drained' }) })).kind).toBe('repaired');
        expect((await runHierarchyCommand(request)).kind).toBe('completed');
      });
      expect(await markedCount()).toBe(0);
      expect(await renameEventsOf(ids, await groupOf(request.idempotencyKey))).toBe(104);
    });
  });

  describe('AC-10: a Page whose followed policy changes', () => {
    it.each(['after the entry was staged', 'before the move entry was written'] as const)('records both entries once, stopped %s', async (at) => {
      const prefix = prefixOf();
      const dest = await plain(`${prefix}-dest`);
      const head = await publishPolicy(crowi, [binding('user', owner._id, 'manage')], { kind: 'page', anchorPageId: dest._id as Types.ObjectId });
      await pages().updateOne({ _id: dest._id }, { $set: { effectiveAccessPolicyId: head._id, authorizationPath: dest.path } });
      const top = await plain(prefix);
      const child = await plain(`${prefix}/c`);
      const request = await prepared({ ...subtreeMove(top._id as Types.ObjectId, `${prefix}-dest/top`), strategy: 'adopt-destination' as never });
      if (at === 'after the entry was staged') {
        let writes = 0;
        const real = eventCommandModule.runMarkerReleaseEventBatch;
        jest.spyOn(eventCommandModule, 'runMarkerReleaseEventBatch').mockImplementation(async (c, input) => {
          const answered = await real(c, input);
          if (input.keepMarker && writes++ === 0) throw new Error('stopped');
          return answered;
        });
        jest.spyOn(materializeModule, 'materializePendingPageEvents').mockResolvedValue(undefined);
      } else {
        stopOnce(eventCommandModule as never, 'runMarkerReleaseEventBatch' as never, ([, input]) => !input.keepMarker);
      }

      await expect(runHierarchyCommand(request)).rejects.toThrow('stopped');
      jest.restoreAllMocks();
      await expireHolders();
      expect((await runHierarchyCommand(request)).kind).toBe('completed');

      for (const page of [top, child]) {
        const history = (await events()
          .find({ page: page._id, kind: { $in: ['access_policy_changed', 'page_renamed'] } })
          .sort({ sequence: 1 })
          .toArray()) as Row[];
        expect(history.map((event) => event.kind)).toEqual(['access_policy_changed', 'page_renamed']);
      }
      expect(await markedCount()).toBe(0);
    });
  });

  describe('AC-11: the Pages a change of an own policy re-points', () => {
    it.each(['rename', 'subtree-rename', 'trash'] as const)('%s writes the pointer and one follow entry on the Page left behind', async (command) => {
      const prefix = prefixOf();
      const anchor = await plain(prefix);
      const head = await publishPolicy(crowi, [binding('user', owner._id, 'manage')], { kind: 'page', anchorPageId: anchor._id as Types.ObjectId });
      await pages().updateOne({ _id: anchor._id }, { $set: { effectiveAccessPolicyId: head._id, authorizationPath: prefix } });
      const stays = await plain(`${prefix}/stays`);
      await pages().updateOne({ _id: stays._id }, { $set: { effectiveAccessPolicyId: head._id } });
      const move =
        command === 'trash'
          ? { command, actor: owner, pageId: anchor._id as Types.ObjectId, idempotencyKey: hierarchyKey() }
          : { ...subtreeMove(anchor._id as Types.ObjectId, `${prefix}-to`), command, includeDescendants: false, idempotencyKey: hierarchyKey() };
      const plan = await planFor({
        oldPath: null,
        newPath: null,
        includeDescendants: false,
        createRedirect: command === 'trash',
        strategy: null,
        ...move,
      } as never);

      expect((await runHierarchyCommand({ ...move, ...confirmationOf(plan) } as never)).kind).toBe('completed');

      expect(String((await stored(stays._id as Types.ObjectId)).effectiveAccessPolicyId)).toBe(String(root._id));
      const follows = (await events().find({ page: stays._id, kind: 'access_policy_changed' }).toArray()) as Row[];
      expect(follows.map((event) => event.payload.action)).toEqual(['follow']);
      expect((await stored(stays._id as Types.ObjectId)).accessPolicyTransition).toBeNull();
      if (command === 'trash') {
        expect(
          (
            await runHierarchyCommand({
              command: 'restore',
              actor: owner,
              pageId: anchor._id as Types.ObjectId,
              ...confirmationOf(
                await planFor({
                  command: 'restore',
                  actor: owner,
                  pageId: anchor._id as Types.ObjectId,
                  oldPath: null,
                  newPath: null,
                  includeDescendants: false,
                  createRedirect: false,
                  strategy: null,
                }),
              ),
            })
          ).kind,
        ).toBe('completed');
        expect(String((await stored(stays._id as Types.ObjectId)).effectiveAccessPolicyId)).toBe(String(head._id));
        const again = (await events().find({ page: stays._id, kind: 'access_policy_changed' }).sort({ sequence: 1 }).toArray()) as Row[];
        expect(again.map((event) => event.payload.action)).toEqual(['follow', 'follow']);
      }
    });
  });

  describe('AC-12: a refused move gives everything back', () => {
    async function refusedUnderGate(tamper: (id: Types.ObjectId) => Promise<void>) {
      const prefix = prefixOf();
      const ids = await region(prefix, 3);
      const request = await prepared(subtreeMove(ids[0], `${prefix}-to`));
      const recheck = hierarchyMoveExtension.recheck.bind(hierarchyMoveExtension);
      jest.spyOn(hierarchyMoveExtension, 'recheck').mockImplementation(async (c, operation, phase) => {
        if (phase === 'after-mark') await tamper(ids[1]);
        return recheck(c, operation, phase);
      });
      return { ids, outcome: await runHierarchyCommand(request), prefix };
    }

    it('takes every marker off and returns the gate when the target changed', async () => {
      const { ids, outcome, prefix } = await refusedUnderGate(async (id) => {
        await children().updateOne({ page: id }, { $set: { 'sealedSource.path': '/elsewhere' } });
      });
      expect(outcome).toMatchObject({ kind: 'failed', code: 'preview-stale' });
      expect(await markedCount()).toBe(0);
      expect((await gates().findOne({}))?.operationId ?? null).toBeNull();
      expect((await stored(ids[1])).path).toBe(`${prefix}/m1`);
    });

    it('does the same when the authority was taken away', async () => {
      const real = resolverModule.authorizeStructuralPolicy;
      let marked = false;
      jest.spyOn(resolverModule, 'authorizeStructuralPolicy').mockImplementation(async (c, input) => {
        if (marked) return { kind: 'deny', decision: 'deny-forbidden' } as never;
        return real(c, input);
      });
      const { outcome } = await refusedUnderGate(async () => {
        marked = true;
      });
      expect(outcome).toMatchObject({ kind: 'failed', code: 'structural-forbidden' });
      expect(await markedCount()).toBe(0);
      expect((await gates().findOne({}))?.operationId ?? null).toBeNull();
    });

    it('waits for recovery, holding the gate, when a marked row became unreadable', async () => {
      const { ids, outcome } = await refusedUnderGate(async (id) => {
        await pages().updateOne({ _id: id }, { $set: { authorizationPath: 5 } });
      });
      expect(outcome.kind).toBe('pending');
      const operation = (await operations().findOne({ state: 'pending' })) as Row;
      expect(operation.progress.recoveryCode).toBe('marker-source-mismatch');
      expect((await gates().findOne({}))?.operationId).toEqual(operation._id);
      expect((await stored(ids[1])).accessPolicyTransition).not.toBeNull();
    });
  });

  describe('AC-13: the path writes', () => {
    it('writes the other Pages and waits for recovery when one no longer matches', async () => {
      const prefix = prefixOf();
      const ids = await region(prefix, 3);
      const real = transitionModule.enterJointTransitionsBatch;
      jest.spyOn(transitionModule, 'enterJointTransitionsBatch').mockImplementationOnce(async (c, items, input) => {
        await pages().updateOne({ _id: ids[1] }, { $set: { creator: newId() } });
        return real(c, items, input);
      });
      expect((await run(subtreeMove(ids[0], `${prefix}-to`))).kind).toBe('pending');
      const operation = (await operations().findOne({ state: 'pending' })) as Row;
      expect(operation.progress).toMatchObject({ recovery: 'required', recoveryCode: 'marker-source-mismatch', recoveryPageId: String(ids[1]) });
      expect((await stored(ids[1])).path).toBe(`${prefix}/m1`);
      expect((await stored(ids[2])).path).toBe(`${prefix}-to/m2`);
    });

    it('stays pending when the write fails twice, and finishes on a resume', async () => {
      const prefix = prefixOf();
      const ids = await region(prefix, 3);
      const request = await prepared(subtreeMove(ids[0], `${prefix}-to`));
      const failing = jest.spyOn(transitionModule, 'enterJointTransitionsBatch').mockRejectedValue(new Error('write failed'));
      expect((await runHierarchyCommand(request)).kind).toBe('pending');
      expect(failing).toHaveBeenCalledTimes(2);
      expect((await operations().findOne({ state: 'pending' }))?.progress?.recovery).not.toBe('required');

      jest.restoreAllMocks();
      await expireHolders();
      expect((await runHierarchyCommand(request)).kind).toBe('completed');
    });
  });

  describe('a move stopped between its release and its end', () => {
    it('has recorded every released Page, so an earlier version can finish it', async () => {
      const prefix = prefixOf();
      const ids = await region(prefix, 101);
      const real = hierarchyMoveExtension.batch?.release as NonNullable<typeof hierarchyMoveExtension.batch>['release'];
      let units = 0;
      jest.spyOn(hierarchyMoveExtension.batch as NonNullable<typeof hierarchyMoveExtension.batch>, 'release').mockImplementation(async (...args) => {
        if (units++ > 0) throw new Error('stopped before the second unit');
        return real(...args);
      });
      await expect(run(subtreeMove(ids[0], `${prefix}-to`))).rejects.toThrow('stopped before the second unit');

      const members = (await children()
        .find({ page: { $in: ids }, command: 'hierarchy_subtree_rename_member' })
        .toArray()) as Row[];
      const released = members.filter((child) => child.jointProgress?.released === true);
      expect(released).toHaveLength(members.length - (await markedCount()));
      expect(released.length).toBeGreaterThan(0);
      expect(released.every((child) => child.jointProgress.eventless === false)).toBe(true);
    });

    it('records the search latch only once every marked row was indexed', async () => {
      const prefix = prefixOf();
      const ids = await region(prefix, 3);
      let kept: unknown;
      const beforeClear = hierarchyMoveExtension.beforeClear.bind(hierarchyMoveExtension);
      jest.spyOn(hierarchyMoveExtension, 'beforeClear').mockImplementation(async (c, operation, renew) => {
        const answered = await beforeClear(c, operation, renew);
        const row = await stored(ids[1]);
        kept = row.authorizationPath;
        await pages().updateOne({ _id: ids[1] }, { $set: { authorizationPath: 5 } });
        return answered;
      });
      const request = await prepared(subtreeMove(ids[0], `${prefix}-to`));
      const { driver } = recordingDriver();
      const indexed = jest.spyOn(driver, 'index');
      await withDriver(driver, async () => {
        expect((await runHierarchyCommand(request)).kind).toBe('pending');
        const operation = (await operations().findOne({ state: 'pending' })) as Row;
        expect(operation.progress.strictDone ?? false).toBe(false);

        jest.spyOn(hierarchyMoveExtension, 'beforeClear').mockImplementation(beforeClear);
        await pages().updateOne({ _id: ids[1] }, { $set: { authorizationPath: kept } });
        await expireHolders();
        indexed.mockClear();
        expect((await runHierarchyCommand(request)).kind).toBe('completed');
        expect(indexed.mock.calls.map(([doc]) => String((doc as Row).id ?? (doc as Row)._id))).toContain(String(ids[1]));
      });
    });
  });

  describe('AC-15: a lost lease', () => {
    it.each(['at the path writes', 'at the release'] as const)('writes nothing more when lost %s', async (at) => {
      const prefix = prefixOf();
      const ids = await region(prefix, 3);
      let lost = false;
      const real = throttledModule.createThrottledRenewer;
      jest.spyOn(throttledModule, 'createThrottledRenewer').mockImplementation((renew, now) => {
        const throttled = real(renew, now);
        return async () => (lost ? 'lease-lost' : throttled());
      });
      if (at === 'at the path writes') {
        const recheck = hierarchyMoveExtension.recheck.bind(hierarchyMoveExtension);
        jest.spyOn(hierarchyMoveExtension, 'recheck').mockImplementation(async (c, operation, phase) => {
          const answered = await recheck(c, operation, phase);
          lost = phase === 'after-mark';
          return answered;
        });
      } else {
        const beforeClear = hierarchyMoveExtension.beforeClear.bind(hierarchyMoveExtension);
        jest.spyOn(hierarchyMoveExtension, 'beforeClear').mockImplementation(async (c, operation) => {
          const answered = await beforeClear(c, operation);
          lost = true;
          return answered;
        });
      }

      expect((await run(subtreeMove(ids[0], `${prefix}-to`, true))).kind).toBe('pending');

      expect(await markedCount()).toBe(3);
      expect(await events().countDocuments({ kind: 'page_renamed' })).toBe(0);
      if (at === 'at the path writes') expect((await stored(ids[1])).path).toBe(`${prefix}/m1`);
    });
  });

  it('stops between units once the deadline has passed, with its lease given back, and finishes on the next drive', async () => {
    const takeOver = async (operationId: Types.ObjectId) => {
      const reclaimed = await operationsModule.reclaimAuthorizationOperation(crowi, operationId, 'unit-deadline');
      if (reclaimed.kind !== 'ok') throw new Error(`not reclaimed: ${reclaimed.kind}`);
      return reclaimed;
    };
    const hour = 60 * 60 * 1000;
    const stages = [
      { module: pageTransitionModule, name: 'setPageAccessTransitionsBatch', marked: 100 },
      { module: transitionModule, name: 'enterJointTransitionsBatch', marked: 102 },
      { module: eventCommandModule, name: 'runMarkerReleaseEventBatch', marked: 2 },
    ] as { module: Record<string, any>; name: string; marked: number }[];
    for (const { module, name, marked } of stages) {
      const prefix = prefixOf();
      const ids = await region(`${prefix}/src`, 102);
      const before = await snapshotOf(ids);
      const request = await prepared(subtreeMove(ids[0], `${prefix}/dst`));
      // The request itself dies before it marks anything, which leaves its operation to the drives below.
      const died = stopOnce(pageTransitionModule, 'setPageAccessTransitionsBatch');
      await runHierarchyCommand(request).catch(() => undefined);
      expect(died).toHaveBeenCalled();
      died.mockRestore();
      expect(await markedCount()).toBe(0);
      await expireHolders();
      const operationId = (await operations().findOne({ idempotencyKey: request.idempotencyKey }))?._id as Types.ObjectId;
      const dispatcher = acceptingDispatcher();

      const first = await takeOver(operationId);
      const realNow = Date.now;
      const clock = jest.spyOn(Date, 'now');
      const real = module[name];
      const unit = jest.spyOn(module, name).mockImplementation(async (...args: any[]) => {
        const result = await real(...args);
        clock.mockImplementation(() => realNow() + 2 * hour);
        return result;
      });
      try {
        await dispatcher.dispatch(first.operation, first.token, { deadline: Date.now() + hour });
      } finally {
        clock.mockRestore();
        unit.mockRestore();
      }
      expect(await markedCount()).toBe(marked);

      const second = await takeOver(operationId);
      await dispatcher.dispatch(second.operation, second.token);
      expect(await operations().findOne({ _id: operationId })).toMatchObject({ state: 'succeeded' });
      await expectMoved(ids, `${prefix}/src`, `${prefix}/dst`, before);
      expect(await renameEventsOf(ids, await groupOf(request.idempotencyKey))).toBe(102);
    }
  });
});
