import type { SearchableDoc, SearchDriver } from '@crowi/plugin-api';
import { Types } from 'mongoose';
import { searchWorkRebuild } from 'src/migration/rebuilds';
import { claimPageSearchWork, enqueuePageSearchWork, readPageSearchWork } from 'src/models/page-search-work';
import * as cutoverState from 'src/service/page-access/cutover-state';
import { buildRecoveryReport } from 'src/service/page-access/recovery-inventory';
import { collectionOf } from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import { createPageViaApi, createTestUser } from 'src/test/test-helpers';
import { indexPageInSearch, indexPageInSearchById, indexPageInSearchByIdStrict, removePageFromSearch } from 'src/util/page-search-index';
import { runSearchRebuild } from 'src/util/search-rebuild';
import {
  drainPageSearchWork,
  inspectHeldPageSearchWork,
  openSearchMaintenanceContext,
  repairPageSearchWork,
  requestPageSearchSync,
  strictPageSearchSync,
} from './page-search-work';

/**
 * I (AC-15): every per-Page search write goes through a ticket and a token-owned worker. A driver call that failed
 * holds the row with a fixed code — later tickets queue behind it and no strict caller is acknowledged — until an
 * operator repairs it inside a maintenance stop.
 */

type Driver = SearchDriver & { indexed: string[]; fail: boolean };

const buildDriver = (): Driver => {
  const driver: Driver = {
    indexed: [],
    fail: false,
    async index(doc: SearchableDoc) {
      if (driver.fail) throw Object.assign(new Error('backend down'), { code: 'SEARCH_INDEX_WRITE_FAILED' });
      driver.indexed.push(String(doc.id));
    },
    async remove() {},
    async query() {
      return { total: 0, hits: [] };
    },
  };
  return driver;
};

const withDriver = async (driver: SearchDriver, fn: () => Promise<void>) => {
  if (!crowi.pluginRegistries) throw new Error('pluginRegistries not initialized');
  const original = crowi.pluginRegistries.active.search;
  crowi.pluginRegistries.active.search = driver;
  try {
    await fn();
  } finally {
    crowi.pluginRegistries.active.search = original;
  }
};

describe('page search work (I)', () => {
  const PREFIX = '/page-search-work-test/';
  let accessToken: string;

  beforeAll(async () => {
    const seeded = await createTestUser({ name: 'Search Work', username: 'searchWorkTester', email: 'search-work-tester@example.com' });
    accessToken = seeded.accessToken;
  });

  afterEach(async () => {
    await crowi.model('Page').deleteMany({ path: { $regex: `^${PREFIX}` } });
    await crowi.model('Page').db.collection('pagesearchworks').deleteMany({});
  });

  const settledPage = async (name: string): Promise<Types.ObjectId> => {
    const page = await createPageViaApi(accessToken, `${PREFIX}${name}`, '# body');
    await crowi.drainSideEffects();
    return new Types.ObjectId(String(page._id));
  };

  it('acknowledges a strict request only once its own ticket is written', async () => {
    const pageId = await settledPage('strict');
    const driver = buildDriver();
    await withDriver(driver, async () => {
      expect(await strictPageSearchSync(crowi, pageId, driver)).toEqual({ ok: true });
    });
    expect(driver.indexed).toEqual([String(pageId)]);
    const row = await readPageSearchWork(crowi, pageId);
    expect(row?.completed).toBe(row?.requested);
    expect(row?.ownerToken ?? null).toBeNull();
  });

  it('holds the row after a driver failure: later requests queue and fail with the recorded code, a drain skips it, nothing is retried by time', async () => {
    const pageId = await settledPage('held');
    const driver = buildDriver();
    driver.fail = true;
    await withDriver(driver, async () => {
      expect(await requestPageSearchSync(crowi, pageId, driver)).toEqual({ kind: 'blocked', reason: 'SEARCH_INDEX_WRITE_FAILED' });
      driver.fail = false;
      expect(await strictPageSearchSync(crowi, pageId, driver)).toEqual({ ok: false, reason: 'SEARCH_INDEX_WRITE_FAILED' });
      expect(driver.indexed).toEqual([]);
      const drained = await drainPageSearchWork(crowi);
      expect(drained.processed).toBe(0);
    });
    const held = await inspectHeldPageSearchWork(crowi);
    expect(held).toEqual([{ pageId: String(pageId), ticket: expect.any(Number), code: 'SEARCH_INDEX_WRITE_FAILED' }]);
    const row = await readPageSearchWork(crowi, pageId);
    expect(row?.requested).toBeGreaterThan(row?.completed ?? 0);
  });

  it('writes every owed page when each batch runs out of its time budget', async () => {
    const pageIds = [await settledPage('slow-1'), await settledPage('slow-2'), await settledPage('slow-3')];
    for (const pageId of pageIds) await enqueuePageSearchWork(crowi, pageId);
    const driver = buildDriver();
    const realNow = Date.now.bind(Date);
    let elapsed = 0;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + elapsed);
    const write = driver.index;
    driver.index = async (doc) => {
      await write(doc);
      elapsed += 6_000;
    };
    try {
      await withDriver(driver, async () => {
        const first = await drainPageSearchWork(crowi);
        expect(first.processed).toBe(1);
        expect(await searchWorkRebuild({ mode: 'retry' }).run({ crowi } as never, {} as never)).toMatchObject({
          processed: 2,
          failed: 0,
        });
      });
    } finally {
      clock.mockRestore();
    }
    expect([...driver.indexed].sort()).toEqual(pageIds.map(String).sort());
  });

  it('repairs a held row only inside a maintenance stop, then writes the tickets taken after it', async () => {
    const pageId = await settledPage('repair');
    const driver = buildDriver();
    driver.fail = true;
    await withDriver(driver, async () => {
      await requestPageSearchSync(crowi, pageId, driver);
      driver.fail = false;
      await enqueuePageSearchWork(crowi, pageId);

      expect(await repairPageSearchWork(crowi, { context: { isolation: 'drained' } })).toEqual({ kind: 'refused', reason: 'maintenance-required' });
      expect(await inspectHeldPageSearchWork(crowi)).toHaveLength(1);

      const repaired = await repairPageSearchWork(crowi, { context: openSearchMaintenanceContext({ isolation: 'drained' }) });
      expect(repaired).toEqual({ kind: 'repaired', acknowledged: [String(pageId)], failed: [] });
    });
    expect(await inspectHeldPageSearchWork(crowi)).toEqual([]);
    const row = await readPageSearchWork(crowi, pageId);
    expect(row?.completed).toBe(row?.requested);
    expect(driver.indexed.length).toBeGreaterThanOrEqual(2);
  });

  describe('a row whose worker was killed before it could say how its write ended', () => {
    const MINUTE = 60_000;
    /** What a killed process leaves: an owner, no recorded code, and callers that keep asking. */
    const abandoned = async (name: string, ownedForMs: number, fields: Record<string, unknown> = {}) => {
      const pageId = await settledPage(name);
      await enqueuePageSearchWork(crowi, pageId);
      if (!(await claimPageSearchWork(crowi, pageId))) throw new Error('not claimed');
      await collectionOf('pagesearchworks' as never).updateOne(
        { pageId } as never,
        { $set: { ownedAt: new Date(Date.now() - ownedForMs), ...fields } } as never,
      );
      await enqueuePageSearchWork(crowi, pageId);
      return pageId;
    };

    it('is listed after a while, however often the page is asked for again', async () => {
      const gone = await abandoned('gone', 6 * MINUTE);
      const older = await abandoned('gone-before-the-field', 0, { ownedAt: null });
      await abandoned('working', 0);
      const held = await inspectHeldPageSearchWork(crowi);
      expect(held.map((row) => [row.pageId, row.code]).sort()).toEqual(
        [String(gone), String(older)].sort().map((pageId) => [pageId, 'SEARCH_WORK_UNFINISHED']),
      );
      const report = await buildRecoveryReport(crowi);
      expect(report.categories['held-search-work'].items.map((item) => item.code)).toEqual(['SEARCH_WORK_UNFINISHED', 'SEARCH_WORK_UNFINISHED']);
    });

    it('is repaired in a maintenance stop without naming its page, even right after the kill', async () => {
      const pageId = await abandoned('killed-now', 0);
      const driver = buildDriver();
      await withDriver(driver, async () => {
        expect(await repairPageSearchWork(crowi, { context: openSearchMaintenanceContext({ isolation: 'drained' }) })).toEqual({
          kind: 'repaired',
          acknowledged: [String(pageId)],
          failed: [],
        });
      });
      const row = await readPageSearchWork(crowi, pageId);
      expect([row?.ownerToken, row?.completed]).toEqual([null, row?.requested]);
    });
  });

  it('keeps the owner of a row whose repair sync failed', async () => {
    const pageId = await settledPage('repair-fail');
    const driver = buildDriver();
    driver.fail = true;
    await withDriver(driver, async () => {
      await requestPageSearchSync(crowi, pageId, driver);
      const repaired = await repairPageSearchWork(crowi, { context: openSearchMaintenanceContext({ isolation: 'isolated-index' }), pageIds: [String(pageId)] });
      expect(repaired).toEqual({ kind: 'repaired', acknowledged: [], failed: [{ pageId: String(pageId), reason: 'SEARCH_INDEX_WRITE_FAILED' }] });
    });
    expect(await inspectHeldPageSearchWork(crowi)).toHaveLength(1);
  });

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  async function waitFor(check: () => Promise<boolean>) {
    for (let i = 0; i < 200; i++) {
      if (await check()) return;
      await sleep(10);
    }
    throw new Error('condition not reached');
  }

  /** A driver that records every call with whether a claimed owner held the row at that instant. */
  const recordingDriver = () => {
    const calls: { op: 'index' | 'remove'; id: string; owned: boolean; completed: number | null; doc?: SearchableDoc }[] = [];
    const ownedNow = async (id: string) => readPageSearchWork(crowi, new Types.ObjectId(id));
    const driver: SearchDriver & { calls: typeof calls } = {
      calls,
      async index(doc: SearchableDoc) {
        const row = await ownedNow(String(doc.id));
        calls.push({ op: 'index', id: String(doc.id), owned: !!row?.ownerToken, completed: row?.completed ?? null, doc });
      },
      async remove(id: string) {
        const row = await ownedNow(String(id));
        calls.push({ op: 'remove', id: String(id), owned: !!row?.ownerToken, completed: row?.completed ?? null });
      },
      async query() {
        return { total: 0, hits: [] };
      },
    };
    return driver;
  };

  it('two instances never write one Page at once, and a ticket taken after the owner captured its own is written again before it is acknowledged', async () => {
    const pageId = await settledPage('two');
    const initial = (await readPageSearchWork(crowi, pageId))?.completed ?? 0;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const driver = recordingDriver();
    const recordIndex = driver.index.bind(driver);
    let first = true;
    driver.index = async (doc) => {
      await recordIndex(doc);
      if (first) {
        first = false;
        await held;
      }
    };
    await withDriver(driver, async () => {
      const a = requestPageSearchSync(crowi, pageId, driver);
      await waitFor(async () => !!(await readPageSearchWork(crowi, pageId))?.ownerToken);
      const captured = (await readPageSearchWork(crowi, pageId))?.ownerTicket;
      // The other instance's strict request takes a later ticket and waits; it never takes the live owner over.
      const b = strictPageSearchSync(crowi, pageId, driver);
      await waitFor(async () => ((await readPageSearchWork(crowi, pageId))?.requested ?? 0) > (captured ?? 0));
      await sleep(50);
      expect(driver.calls).toHaveLength(1);
      release();
      expect(await a).toEqual({ kind: 'acked' });
      expect(await b).toEqual({ ok: true });
      // The second write started only after the first acknowledged exactly its captured ticket.
      expect(driver.calls.map((call) => call.completed)).toEqual([initial, captured]);
    });
    const row = await readPageSearchWork(crowi, pageId);
    expect(row?.completed).toBe(row?.requested);
  });

  it('writes what the Page is now: a stale event payload carries only the id, so a later grant and comment count are what is indexed', async () => {
    const pageId = await settledPage('fresh');
    const stale = await crowi.model('Page').findById(pageId);
    if (!stale) throw new Error('page missing');
    await crowi.model('Page').collection.updateOne({ _id: pageId }, { $set: { grant: 4, commentCount: 7 } });
    const driver = recordingDriver();
    await withDriver(driver, async () => {
      await indexPageInSearch(crowi, stale);
    });
    expect(driver.calls).toHaveLength(1);
    expect(driver.calls[0]?.doc?.meta).toMatchObject({ grant: 4, comment_count: 7 });
  });

  it('an old event that arrives after the Page was deleted removes its entry', async () => {
    const pageId = await settledPage('deleted');
    const stale = await crowi.model('Page').findById(pageId);
    if (!stale) throw new Error('page missing');
    await crowi.model('Page').collection.deleteOne({ _id: pageId });
    const driver = recordingDriver();
    await withDriver(driver, async () => {
      await indexPageInSearch(crowi, stale);
    });
    expect(driver.calls.map((call) => call.op)).toEqual(['remove']);
  });

  it('releases the owner only for a failure before the driver call, and the next request retries it', async () => {
    const pageId = await settledPage('pre-driver');
    const driver = recordingDriver();
    let available = false;
    driver.isIndexingAvailable = async () => {
      if (!available) throw Object.assign(new Error('cluster unreachable'), { code: 'SEARCH_INDEX_FETCH_FAILED' });
      return true;
    };
    await withDriver(driver, async () => {
      expect(await requestPageSearchSync(crowi, pageId, driver)).toMatchObject({ kind: 'failed' });
      const row = await readPageSearchWork(crowi, pageId);
      expect({ owner: row?.ownerToken ?? null, owed: (row?.requested ?? 0) > (row?.completed ?? 0) }).toEqual({ owner: null, owed: true });
      available = true;
      expect((await drainPageSearchWork(crowi)).processed).toBe(1);
    });
    expect(driver.calls.map((call) => call.op)).toEqual(['index']);
    const row = await readPageSearchWork(crowi, pageId);
    expect(row?.completed).toBe(row?.requested);
  });

  it('releases the owner when the index refused the mapping: no document was sent, so the next request writes it', async () => {
    const pageId = await settledPage('mapping');
    const driver = recordingDriver();
    const write = driver.index.bind(driver);
    driver.index = async () => {
      throw Object.assign(new Error('mapping'), { code: 'SEARCH_INDEX_MAP_FAILED' });
    };
    await withDriver(driver, async () => {
      expect(await strictPageSearchSync(crowi, pageId, driver)).toEqual({ ok: false, reason: 'SEARCH_INDEX_MAP_FAILED' });
      expect(await inspectHeldPageSearchWork(crowi)).toEqual([]);
      expect((await readPageSearchWork(crowi, pageId))?.ownerToken ?? null).toBeNull();
      driver.index = write;
      expect(await strictPageSearchSync(crowi, pageId, driver)).toEqual({ ok: true });
    });
  });

  it('a saved page whose mapping was refused for a moment is written by the same request, since nobody asks again', async () => {
    const pageId = await settledPage('mapping-event');
    const driver = recordingDriver();
    const write = driver.index.bind(driver);
    driver.index = async () => {
      driver.index = write;
      throw Object.assign(new Error('mapping'), { code: 'SEARCH_INDEX_MAP_FAILED' });
    };
    await withDriver(driver, async () => expect(await requestPageSearchSync(crowi, pageId, driver)).toEqual({ kind: 'acked' }));
    expect(driver.calls.map((call) => call.op)).toEqual(['index']);
  });

  it('a rejected driver write that lands late never acknowledges or releases the next save', async () => {
    const pageId = await settledPage('late');
    let land: () => void = () => undefined;
    const landed: string[] = [];
    const driver = buildDriver();
    driver.index = async (doc) => {
      // The request times out on the client while the backend still applies it later.
      land = () => landed.push(String(doc.id));
      throw Object.assign(new Error('timeout'), { code: 'SEARCH_INDEX_WRITE_FAILED' });
    };
    await withDriver(driver, async () => {
      expect(await requestPageSearchSync(crowi, pageId, driver)).toEqual({ kind: 'blocked', reason: 'SEARCH_INDEX_WRITE_FAILED' });
      const blocked = await readPageSearchWork(crowi, pageId);
      land();
      expect(landed).toEqual([String(pageId)]);
      // The next save and a strict caller both find the owner held, and neither is acknowledged.
      expect(await requestPageSearchSync(crowi, pageId, driver)).toEqual({ kind: 'held', code: 'SEARCH_INDEX_WRITE_FAILED' });
      expect(await strictPageSearchSync(crowi, pageId, driver)).toEqual({ ok: false, reason: 'SEARCH_INDEX_WRITE_FAILED' });
      const after = await readPageSearchWork(crowi, pageId);
      expect({ token: after?.ownerToken, completed: after?.completed }).toEqual({ token: blocked?.ownerToken, completed: blocked?.completed });
    });
  });

  it('every one of the four entrances writes the driver only under a claimed ticket', async () => {
    const pageId = await settledPage('entrances');
    const page = await crowi.model('Page').findById(pageId);
    if (!page) throw new Error('page missing');
    const driver = recordingDriver();
    await withDriver(driver, async () => {
      await indexPageInSearch(crowi, page);
      await indexPageInSearchById(crowi, String(pageId));
      expect(await indexPageInSearchByIdStrict(crowi, String(pageId))).toEqual({ ok: true });
      await crowi.model('Page').collection.deleteOne({ _id: pageId });
      await removePageFromSearch(crowi, page);
    });
    expect(driver.calls.map(({ op, owned }) => ({ op, owned }))).toEqual([
      { op: 'index', owned: true },
      { op: 'index', owned: true },
      { op: 'index', owned: true },
      { op: 'remove', owned: true },
    ]);
  });

  describe('maintenance recovery (AC-16)', () => {
    const task = (options: Parameters<typeof searchWorkRebuild>[0]) => searchWorkRebuild(options).run({ crowi } as never, {} as never);

    it('refuses a repair asserted without isolation, and acknowledges only the ids it synced under isolation', async () => {
      const one = await settledPage('iso-one');
      const two = await settledPage('iso-two');
      const driver = buildDriver();
      driver.fail = true;
      await withDriver(driver, async () => {
        await requestPageSearchSync(crowi, one, driver);
        await requestPageSearchSync(crowi, two, driver);
        driver.fail = false;
        expect(await task({ mode: 'repair' })).toEqual({ refused: 'maintenance-required', failed: 1 });
        expect(await inspectHeldPageSearchWork(crowi)).toHaveLength(2);
        expect(await task({ mode: 'repair', isolation: 'isolated-index', pageIds: [String(one)] })).toMatchObject({ acknowledged: 1, failed: 0 });
      });
      expect((await inspectHeldPageSearchWork(crowi)).map((row) => row.pageId)).toEqual([String(two)]);
    });

    it('a bulk rebuild that succeeded releases no held owner, and a rebuild outside a maintenance stop is refused', async () => {
      const pageId = await settledPage('bulk');
      const driver = buildDriver();
      let rebuilt = 0;
      driver.rebuild = async () => {
        rebuilt += 1;
      };
      driver.fail = true;
      await withDriver(driver, async () => {
        await requestPageSearchSync(crowi, pageId, driver);
        await expect(runSearchRebuild(crowi, { isolation: 'drained' })).rejects.toThrow('maintenance stop');
        await runSearchRebuild(crowi, openSearchMaintenanceContext({ isolation: 'isolated-index' }));
      });
      expect(rebuilt).toBe(1);
      expect((await inspectHeldPageSearchWork(crowi)).map((row) => row.pageId)).toEqual([String(pageId)]);
    });

    it('asks the driver for legacy ACL fields unless the cutover state reads as model', async () => {
      const driver = buildDriver();
      const asked: unknown[] = [];
      driver.rebuild = async (options) => {
        asked.push(options);
      };
      const rebuild = () => runSearchRebuild(crowi, openSearchMaintenanceContext({ isolation: 'isolated-index' }));
      const snapshot = jest.spyOn(cutoverState, 'getCutoverSnapshot');
      try {
        await withDriver(driver, async () => {
          for (const mode of ['model', 'legacy'] as const) {
            snapshot.mockReturnValue({ mode, version: 1, changedAt: null, evidence: null });
            await rebuild();
          }
          snapshot.mockImplementation(() => {
            throw new cutoverState.CutoverError('cutover-not-loaded');
          });
          await rebuild();
        });
      } finally {
        snapshot.mockRestore();
      }
      expect(asked).toEqual([{ legacyAcl: false }, { legacyAcl: true }, { legacyAcl: true }]);
    });
  });
});
