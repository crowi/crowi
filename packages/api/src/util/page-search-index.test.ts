import type { SearchableDoc, SearchDriver } from '@crowi/plugin-api';
import { Types } from 'mongoose';
import { failQueriesOf } from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import { createPageViaApi, createTestUser } from 'src/test/test-helpers';
import * as loggerModule from './logger';
import { indexPageInSearch, indexPageInSearchById, indexPageInSearchByIdStrict, removePageFromSearch } from './page-search-index';

/**
 * feature-restricted-grant-share-banner Phase 1 — unit tests for
 * `indexPageInSearchById` (fresh-reread reindex-by-id, shared by the claim
 * handler / `setPageGrant` / `deletePage`'s soft-delete branch) and the
 * `wip` / `deprecated` index-side status exclusion added to
 * `indexPageInSearch` (§"index 側の status 境界の整合").
 */

interface MockSearchDriver extends SearchDriver {
  indexed: SearchableDoc[];
  removed: string[];
  indexImpl?: (doc: SearchableDoc) => Promise<void>;
  removeImpl?: (id: string) => Promise<void>;
}

const conflict = () => Object.assign(new Error('@crowi/plugin-search-x: SEARCH_INDEX_ALIAS_CONFLICT'), { code: 'SEARCH_INDEX_ALIAS_CONFLICT' });

const buildMockDriver = (): MockSearchDriver => {
  const driver: MockSearchDriver = {
    indexed: [],
    removed: [],
    async index(doc: SearchableDoc) {
      if (driver.indexImpl) return driver.indexImpl(doc);
      driver.indexed.push(doc);
    },
    async remove(id: string) {
      if (driver.removeImpl) return driver.removeImpl(id);
      driver.removed.push(id);
    },
    async query() {
      return { total: 0, hits: [] };
    },
  };
  return driver;
};

/** Mirrors `search.test.ts`'s local helper — duplicated, not shared. */
const withMockDriver = async (driver: SearchDriver | null, fn: () => Promise<void>) => {
  if (!crowi.pluginRegistries) {
    throw new Error('pluginRegistries not initialized — Crowi.init() must run first');
  }
  const original = crowi.pluginRegistries.active.search;
  crowi.pluginRegistries.active.search = driver;
  try {
    await fn();
  } finally {
    crowi.pluginRegistries.active.search = original;
  }
};

/**
 * A page created through the API, with the search request its own create event made already written: the event's
 * worker writes the Page's current state through whatever driver was active, so a test that swaps in a mock driver
 * waits for it first.
 */
const createSettledPage = async (accessToken: string, path: string, body: string) => {
  const page = await createPageViaApi(accessToken, path, body);
  await crowi.drainSideEffects();
  return page;
};

/** Persist a status (the search work writes a Page's stored state, never an in-memory copy). */
const persistStatus = async (id: string, status: string) => {
  await crowi.model('Page').collection.updateOne({ _id: new Types.ObjectId(id) }, { $set: { status } });
};

describe('indexPageInSearchById', () => {
  const PATH_PREFIX = '/hono-page-search-index-test/';
  let accessToken: string;
  let userId: string;

  beforeAll(async () => {
    const seeded = await createTestUser({
      name: 'Page Search Index Tester',
      username: 'pageSearchIndexTester',
      email: 'page-search-index-tester@example.com',
    });
    accessToken = seeded.accessToken;
    userId = seeded.user._id.toString();
  });

  afterEach(async () => {
    const Page = crowi.model('Page');
    await Page.deleteMany({ path: { $regex: `^${PATH_PREFIX}` } });
  });

  it('no-ops when no search driver is registered', async () => {
    const page = await createSettledPage(accessToken, `${PATH_PREFIX}no-driver`, '# body');
    await withMockDriver(null, async () => {
      await expect(indexPageInSearchById(crowi, page._id)).resolves.toBeUndefined();
    });
  });

  it('indexes the FRESH DB state (grantedUsers as of the read, not a stale in-memory snapshot)', async () => {
    const page = await createSettledPage(accessToken, `${PATH_PREFIX}fresh`, '# body');
    const driver = buildMockDriver();

    await withMockDriver(driver, async () => {
      await indexPageInSearchById(crowi, page._id);
    });

    expect(driver.indexed).toHaveLength(1);
    expect(driver.indexed[0]?.id).toBe(page._id);
    // `Page.createPage` always seeds `grantedUsers: [creator]` regardless
    // of grant (models/page.ts) — this asserts the reindex reflects the
    // FRESH DB array, not an assumption about its (non-empty) contents.
    expect(driver.indexed[0]?.meta?.granted_users).toEqual([userId]);
  });

  it('removes from the index when the fresh read finds no document', async () => {
    const driver = buildMockDriver();
    await withMockDriver(driver, async () => {
      await indexPageInSearchById(crowi, '0123456789abcdef01234567');
    });
    expect(driver.removed).toEqual(['0123456789abcdef01234567']);
  });

  it('swallows a refetch error instead of rejecting (no unhandledRejection risk)', async () => {
    const page = await createSettledPage(accessToken, `${PATH_PREFIX}refetch-throws`, '# body');
    const Page = crowi.model('Page');
    const spy = jest.spyOn(Page, 'findById').mockImplementationOnce(() => {
      throw new Error('mongo blip');
    });
    const driver = buildMockDriver();

    try {
      await withMockDriver(driver, async () => {
        await expect(indexPageInSearchById(crowi, page._id)).resolves.toBeUndefined();
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('swallows a searcher.remove error in the "document already gone" branch (outside indexPageInSearch\'s own try/catch)', async () => {
    const driver = buildMockDriver();
    driver.removeImpl = async () => {
      throw new Error('search cluster down');
    };

    await withMockDriver(driver, async () => {
      await expect(indexPageInSearchById(crowi, '0123456789abcdef01234567')).resolves.toBeUndefined();
    });
  });

  it('swallows a searcher.index error (delegated to indexPageInSearch, which already swallows internally)', async () => {
    const page = await createSettledPage(accessToken, `${PATH_PREFIX}index-throws`, '# body');
    const driver = buildMockDriver();
    driver.indexImpl = async () => {
      throw new Error('search cluster down');
    };

    await withMockDriver(driver, async () => {
      await expect(indexPageInSearchById(crowi, page._id)).resolves.toBeUndefined();
    });
  });
});

describe('indexPageInSearch — index-side status exclusion (feature-restricted-grant-share-banner §"index 側の status 境界の整合")', () => {
  const PATH_PREFIX = '/hono-page-search-index-status-test/';
  let accessToken: string;

  beforeAll(async () => {
    ({ accessToken } = await createTestUser({
      name: 'Page Search Index Status Tester',
      username: 'pageSearchIndexStatusTester',
      email: 'page-search-index-status-tester@example.com',
    }));
  });

  afterEach(async () => {
    const Page = crowi.model('Page');
    await Page.deleteMany({ path: { $regex: `^${PATH_PREFIX}` } });
  });

  it.each(['wip', 'deprecated'] as const)('removes (does not index) a %s page', async (status) => {
    const page = await createSettledPage(accessToken, `${PATH_PREFIX}${status}`, '# body');
    const Page = crowi.model('Page');
    await persistStatus(page._id, status);
    const doc = await Page.findById(page._id).populate('revision').populate('creator');

    const driver = buildMockDriver();
    await withMockDriver(driver, async () => {
      await indexPageInSearch(crowi, doc);
    });

    expect(driver.indexed).toHaveLength(0);
    expect(driver.removed).toContain(page._id);
  });

  it('drops a page mid-transition from the index and puts it back once it settles (RFC-0021 AC-15)', async () => {
    // A page between the entering and leaving CAS of a path move would
    // otherwise be indexed under a path it may not keep. Because the exclusion
    // drives a `remove` rather than a skip, entering drops it and settling
    // re-indexes it — no separate bookkeeping.
    const page = await createSettledPage(accessToken, `${PATH_PREFIX}renaming`, '# body');
    const Page = crowi.model('Page');
    const doc = await Page.findById(page._id).populate('revision').populate('creator');

    const driver = buildMockDriver();
    await withMockDriver(driver, async () => {
      await persistStatus(page._id, 'renaming');
      await indexPageInSearch(crowi, doc);
      expect(driver.indexed).toHaveLength(0);
      expect(driver.removed).toContain(page._id);

      await persistStatus(page._id, 'published');
      await indexPageInSearch(crowi, doc);
    });

    expect(driver.indexed).toHaveLength(1);
    expect(driver.indexed[0]?.id).toBe(page._id);
  });

  // feature-page-relations-collections AC-9 — like_count is sourced from
  // the Like relation collection (a single count fetch), never
  // `doc.liker` (removed).
  it('AC-9: projects like_count from a single Like.countByPageId fetch', async () => {
    const page = await createSettledPage(accessToken, `${PATH_PREFIX}like-count`, '# liked');
    const Like = crowi.model('Like');
    const Page = crowi.model('Page');
    await Like.add(new Types.ObjectId(page._id), new Types.ObjectId());
    await Like.add(new Types.ObjectId(page._id), new Types.ObjectId());

    const countSpy = jest.spyOn(Like, 'countByPageId');
    const doc = await Page.findById(page._id).populate('revision').populate('creator');
    const driver = buildMockDriver();

    try {
      await withMockDriver(driver, async () => {
        await indexPageInSearch(crowi, doc);
      });
      expect(countSpy).toHaveBeenCalledTimes(1);
    } finally {
      countSpy.mockRestore();
      await Like.removeByPageId(new Types.ObjectId(page._id));
    }

    expect(driver.indexed).toHaveLength(1);
    expect(driver.indexed[0]?.meta?.like_count).toBe(2);
  });

  it('re-indexes a page once its status returns to published', async () => {
    const page = await createSettledPage(accessToken, `${PATH_PREFIX}republish`, '# body');
    const Page = crowi.model('Page');
    const doc = await Page.findById(page._id).populate('revision').populate('creator');

    const driver = buildMockDriver();
    await withMockDriver(driver, async () => {
      await persistStatus(page._id, 'wip');
      await indexPageInSearch(crowi, doc);
      expect(driver.indexed).toHaveLength(0);

      await persistStatus(page._id, 'published');
      await indexPageInSearch(crowi, doc);
    });

    expect(driver.indexed).toHaveLength(1);
    expect(driver.indexed[0]?.id).toBe(page._id);
  });
});

describe('indexPageInSearch — RFC-0020 artifact body exclusion (AC-CH-7)', () => {
  const PATH_PREFIX = '/hono-page-search-index-artifact-test/';
  let accessToken: string;
  let userId: string;

  beforeAll(async () => {
    const seeded = await createTestUser({
      name: 'Page Search Index Artifact Tester',
      username: 'pageSearchIndexArtifactTester',
      email: 'page-search-index-artifact-tester@example.com',
    });
    accessToken = seeded.accessToken;
    userId = seeded.user._id.toString();
  });

  afterEach(async () => {
    const Page = crowi.model('Page');
    await Page.deleteMany({ path: { $regex: `^${PATH_PREFIX}` } });
  });

  /**
   * Written directly through the models (not `createPageViaApi` /
   * `Page.createPage`) so this test never depends on artifact delivery
   * being configured or on the `create` page-event firing a real index
   * call ahead of the `withMockDriver` wrapping below — this test is
   * only about `indexPageInSearch`'s own body-emptying decision.
   */
  const createArtifactPage = async (path: string, body: string) => {
    const Page = crowi.model('Page');
    const Revision = crowi.model('Revision');
    const page = await Page.create({ path, creator: userId, lastUpdateUser: userId, contentType: 'artifact' });
    const revision = await Revision.create({ path, page: page._id, body, author: userId, contentType: 'artifact' });
    page.revision = revision._id;
    await page.save();
    return page;
  };

  it('indexes an artifact page with an empty body, keeping path and meta', async () => {
    const path = `${PATH_PREFIX}artifact`;
    const page = await createArtifactPage(path, '<!doctype html><html><body>hi</body></html>');
    const Page = crowi.model('Page');
    const doc = await Page.findById(page._id).populate('revision').populate('creator');

    const driver = buildMockDriver();
    await withMockDriver(driver, async () => {
      await indexPageInSearch(crowi, doc);
    });

    expect(driver.indexed).toHaveLength(1);
    expect(driver.indexed[0]?.body).toBe('');
    expect(driver.indexed[0]?.path).toBe(path);
    expect(driver.indexed[0]?.meta?.granted_users).toEqual([]);
  });

  it('keeps indexing the body for a Markdown page (regression)', async () => {
    const page = await createSettledPage(accessToken, `${PATH_PREFIX}markdown`, '# hello world');
    const Page = crowi.model('Page');
    const doc = await Page.findById(page._id).populate('revision').populate('creator');

    const driver = buildMockDriver();
    await withMockDriver(driver, async () => {
      await indexPageInSearch(crowi, doc);
    });

    expect(driver.indexed).toHaveLength(1);
    expect(driver.indexed[0]?.body).toBe('# hello world');
  });
});

describe('RFC-0026 search index contract (D-2 / S-1 / S-2 / N-1 / I-1)', () => {
  const PATH_PREFIX = '/hono-page-search-index-contract-test/';
  let creatorId: Types.ObjectId;

  beforeAll(async () => {
    const seeded = await createTestUser({
      name: 'Page Search Index Contract Tester',
      username: 'pageSearchIndexContractTester',
      email: 'page-search-index-contract-tester@example.com',
    });
    creatorId = seeded.user._id;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await crowi.model('Page').deleteMany({ path: { $regex: `^${PATH_PREFIX}` } });
    await crowi.model('Revision').deleteMany({ path: { $regex: `^${PATH_PREFIX}` } });
  });

  /**
   * A Page row written with the driver. `body: 'no-pointer'` leaves the revision pointer null, `body: 'dangling'`
   * points it at a Revision that does not exist, anything else (null included) is the Revision's body.
   */
  const seed = async (slug: string, fields: Record<string, unknown> = {}, body: string | null = '# body') => {
    const Page = crowi.model('Page');
    const Revision = crowi.model('Revision');
    const _id = new Types.ObjectId();
    const path = `${PATH_PREFIX}${slug}`;
    let revision: Types.ObjectId | null = null;
    if (body === 'dangling') revision = new Types.ObjectId();
    else if (body !== 'no-pointer') {
      revision = new Types.ObjectId();
      await Revision.collection.insertOne({ _id: revision, path, page: _id, body, author: creatorId, createdAt: new Date() });
    }
    await Page.collection.insertOne({
      _id,
      path,
      status: 'published',
      grant: 1,
      grantedUsers: [creatorId],
      creator: creatorId,
      lastUpdateUser: creatorId,
      redirectTo: null,
      revision,
      createdAt: new Date(),
      updatedAt: new Date(),
      ...fields,
    });
    return _id.toString();
  };
  const loaded = (id: string) => crowi.model('Page').findById(id).populate('revision').populate('creator');

  it('D-2 の ObjectId 参照、policyなし、generation nullish/0/32bit超を event / strict で検証。I-1 の pointer 変更後の refetch snapshot と marker 付き文書の3キー（claim key を含む）', async () => {
    const policy = new Types.ObjectId();
    const withPolicy = await seed('d2-policy', { effectiveAccessPolicyId: policy, accessGeneration: 2 ** 40 });
    const noPolicy = await seed('d2-no-policy', { accessGeneration: 7 });
    const nullGeneration = await seed('d2-null-generation', { effectiveAccessPolicyId: policy, accessGeneration: null });
    const zeroGeneration = await seed('d2-zero-generation', { effectiveAccessPolicyId: policy, accessGeneration: 0 });
    const marked = await seed('d2-marked', {
      effectiveAccessPolicyId: policy,
      accessGeneration: 3,
      accessPolicyTransition: { operationId: new Types.ObjectId() },
    });

    const keysOf = (doc: SearchableDoc | undefined) => ({
      effective_policy_id: doc?.meta?.effective_policy_id,
      access_generation: doc?.meta?.access_generation,
      access_claim_key: doc?.meta?.access_claim_key,
    });
    const expected = (id: string, generation: number) => ({
      effective_policy_id: policy.toString(),
      access_generation: generation,
      access_claim_key: `${id}:${policy}`,
    });

    for (const mode of ['event', 'strict'] as const) {
      const driver = buildMockDriver();
      await withMockDriver(driver, async () => {
        for (const id of [withPolicy, noPolicy, nullGeneration, zeroGeneration, marked]) {
          if (mode === 'event') await indexPageInSearch(crowi, await loaded(id));
          else expect(await indexPageInSearchByIdStrict(crowi, id)).toEqual({ ok: true });
        }
      });
      const byId = new Map(driver.indexed.map((doc) => [doc.id, doc]));
      expect({ mode, keys: keysOf(byId.get(withPolicy)) }).toEqual({ mode, keys: expected(withPolicy, 2 ** 40) });
      expect({ mode, keys: keysOf(byId.get(noPolicy)) }).toEqual({
        mode,
        keys: { effective_policy_id: undefined, access_generation: undefined, access_claim_key: undefined },
      });
      expect(byId.get(noPolicy)?.meta && 'effective_policy_id' in (byId.get(noPolicy)?.meta ?? {})).toBe(false);
      expect({ mode, keys: keysOf(byId.get(nullGeneration)) }).toEqual({ mode, keys: expected(nullGeneration, 0) });
      expect({ mode, keys: keysOf(byId.get(zeroGeneration)) }).toEqual({ mode, keys: expected(zeroGeneration, 0) });
      // A marked page is indexed normally, with its current keys.
      expect({ mode, keys: keysOf(byId.get(marked)) }).toEqual({ mode, keys: expected(marked, 3) });
    }

    // After a pointer write (which fires no event) strict reads the new snapshot, never the earlier in-memory one.
    const moved = new Types.ObjectId();
    const stale = await loaded(withPolicy);
    await crowi
      .model('Page')
      .collection.updateOne({ _id: new Types.ObjectId(withPolicy) }, { $set: { effectiveAccessPolicyId: moved, accessGeneration: 2 ** 40 + 1 } });
    const driver = buildMockDriver();
    await withMockDriver(driver, async () => {
      expect(await indexPageInSearchByIdStrict(crowi, withPolicy)).toEqual({ ok: true });
    });
    expect(keysOf(driver.indexed[0])).toEqual({
      effective_policy_id: moved.toString(),
      access_generation: 2 ** 40 + 1,
      access_claim_key: `${withPolicy}:${moved}`,
    });
    expect(stale?.effectiveAccessPolicyId?.toString()).toBe(policy.toString());
  });

  it('S-1 / S-2 の event 対象集合: creator 欠損、Page 消失、null pointer、参照先 Revision 不在、body null/空/有、artifact、status、redirect、access marker 有無。索引済み→body空で index 再送なし・remove 完了、取得 reject と absent の区別', async () => {
    const targets = {
      withBody: await seed('s1-body'),
      creatorless: await seed('s1-creatorless', { creator: null }),
      legacyStatus: await seed('s1-legacy-status', { status: null }),
      artifact: await seed('s1-artifact', { contentType: 'artifact' }, '<html></html>'),
      marked: await seed('s1-marked', { accessPolicyTransition: { operationId: new Types.ObjectId() } }),
    };
    const nonTargets = {
      nullPointer: await seed('s1-null-pointer', {}, 'no-pointer'),
      danglingRevision: await seed('s1-dangling', {}, 'dangling'),
      nullBody: await seed('s1-null-body', {}, null),
      emptyBody: await seed('s1-empty-body', {}, ''),
      draft: await seed('s1-draft', { status: 'draft' }),
      trashed: await seed('s1-trashed', { status: 'deleted' }),
      wip: await seed('s1-wip', { status: 'wip' }),
      transitional: await seed('s1-renaming', { status: 'renaming' }),
      redirect: await seed('s1-redirect', { redirectTo: '/elsewhere' }),
      emptyRedirect: await seed('s1-empty-redirect', { redirectTo: '' }),
    };
    const driver = buildMockDriver();
    await withMockDriver(driver, async () => {
      for (const id of [...Object.values(targets), ...Object.values(nonTargets)]) await indexPageInSearch(crowi, await loaded(id));
      // A Page that is gone.
      await indexPageInSearchById(crowi, new Types.ObjectId().toString());
    });
    expect(driver.indexed.map((doc) => doc.id).sort()).toEqual(Object.values(targets).sort());
    expect(driver.removed).toEqual(expect.arrayContaining(Object.values(nonTargets)));
    const creatorless = driver.indexed.find((doc) => doc.id === targets.creatorless);
    expect(creatorless?.meta?.username).toBeUndefined();
    expect(driver.indexed.find((doc) => doc.id === targets.artifact)?.body).toBe('');

    // An indexed page whose body becomes empty: removed, never re-sent.
    const edited = buildMockDriver();
    await withMockDriver(edited, async () => {
      await indexPageInSearch(crowi, await loaded(targets.withBody));
      const page = await crowi.model('Page').findById(targets.withBody);
      await crowi.model('Revision').collection.updateOne({ _id: page?.revision }, { $set: { body: '' } });
      await indexPageInSearch(crowi, await loaded(targets.withBody));
    });
    expect(edited.indexed).toHaveLength(1);
    expect(edited.removed).toEqual([targets.withBody]);

    // A failed read is not "absent": nothing is removed.
    const failing = buildMockDriver();
    const failure = failQueriesOf('Page');
    try {
      await withMockDriver(failing, async () => {
        await expect(indexPageInSearchById(crowi, targets.withBody)).resolves.toBeUndefined();
      });
    } finally {
      failure.restore();
    }
    expect(failing.removed).toEqual([]);
    expect(failing.indexed).toEqual([]);
  });

  it('I-1 / S-1 の全 matrix: 対象の index 完了、status・redirect・Page 消失・null pointer・dangling revision・body null/空の remove 完了を待つ結果、Page/Revision/metadata取得reject・mapping/射影/index/remove失敗の固定 reason、absentをfetch failedにしない', async () => {
    const target = await seed('i1-target');
    const nonTargets = [
      await seed('i1-draft', { status: 'draft' }),
      await seed('i1-trashed', { status: 'deleted' }),
      await seed('i1-renaming', { status: 'renaming' }),
      await seed('i1-redirect', { redirectTo: '/elsewhere' }),
      await seed('i1-null-pointer', {}, 'no-pointer'),
      await seed('i1-dangling', {}, 'dangling'),
      await seed('i1-null-body', {}, null),
      await seed('i1-empty-body', {}, ''),
      new Types.ObjectId().toString(),
    ];

    // Completed writes are awaited before the result.
    const driver = buildMockDriver();
    let signalReached: (release: () => void) => void = () => {};
    const reached = new Promise<() => void>((resolve) => {
      signalReached = resolve;
    });
    driver.indexImpl = (doc) =>
      new Promise<void>((resolve) => {
        signalReached(() => {
          driver.indexed.push(doc);
          resolve();
        });
      });
    await withMockDriver(driver, async () => {
      const pending = indexPageInSearchByIdStrict(crowi, target);
      const release = await reached;
      expect(driver.indexed).toEqual([]);
      release();
      expect(await pending).toEqual({ ok: true });
      expect(driver.indexed.map((doc) => doc.id)).toEqual([target]);
      delete driver.indexImpl;
      for (const id of nonTargets) expect({ id, result: await indexPageInSearchByIdStrict(crowi, id) }).toEqual({ id, result: { ok: true } });
    });
    expect(driver.removed).toEqual(nonTargets);

    // Each case gets its own Page: a driver write that rejected keeps its Page's work owned until a maintenance repair
    // (I-3), so a later case on the same Page would report that held owner instead of its own failure.
    let caseNumber = 0;
    const reasonOf = async (setup: (d: MockSearchDriver) => { restore?: () => void } | undefined, given?: string) => {
      const id = given ?? (await seed(`i1-case-${caseNumber++}`));
      const d = buildMockDriver();
      const handle = setup(d);
      try {
        let result: unknown;
        await withMockDriver(d, async () => {
          result = await indexPageInSearchByIdStrict(crowi, id);
        });
        return result;
      } finally {
        handle?.restore?.();
      }
    };
    expect(await reasonOf(() => failQueriesOf('Page'))).toEqual({ ok: false, reason: 'SEARCH_INDEX_FETCH_FAILED' });
    expect(await reasonOf(() => failQueriesOf('Revision'))).toEqual({ ok: false, reason: 'SEARCH_INDEX_FETCH_FAILED' });
    expect(
      await reasonOf(() => {
        const spy = jest.spyOn(crowi.model('Like'), 'countByPageId').mockRejectedValue(new Error('like count down'));
        return { restore: () => spy.mockRestore() };
      }),
    ).toEqual({ ok: false, reason: 'SEARCH_INDEX_FETCH_FAILED' });
    expect(
      await reasonOf((d) => {
        d.indexImpl = async () => {
          throw Object.assign(new Error('mapping'), { code: 'SEARCH_INDEX_MAP_FAILED' });
        };
        return undefined;
      }),
    ).toEqual({ ok: false, reason: 'SEARCH_INDEX_MAP_FAILED' });
    const unprojectable = await seed('i1-unprojectable', { grantedUsers: [null] });
    expect(await reasonOf(() => undefined, unprojectable)).toEqual({ ok: false, reason: 'SEARCH_INDEX_MAP_FAILED' });
    expect(
      await reasonOf((d) => {
        d.indexImpl = async () => {
          throw new Error('es rejected http://user:secret@search:9200');
        };
        return undefined;
      }),
    ).toEqual({ ok: false, reason: 'SEARCH_INDEX_WRITE_FAILED' });
    expect(
      await reasonOf(
        (d) => {
          d.removeImpl = async () => {
            throw new Error('es down');
          };
          return undefined;
        },
        await seed('i1-remove-failure', { status: 'draft' }),
      ),
    ).toEqual({ ok: false, reason: 'SEARCH_INDEX_REMOVE_FAILED' });
  });

  it('N-1 / I-1 alias-name-conflict: 準備確認の固定エラーで event は失敗を吸収し strict は ok:false / reason:SEARCH_INDEX_ALIAS_CONFLICT、Page取得・射影・index/remove未呼出。driver書き込み時に同じエラーが出てもstrictのreasonを保持', async () => {
    const warnings: unknown[] = [];
    const realCreateLogger = loggerModule.createLogger;
    jest.spyOn(loggerModule, 'createLogger').mockImplementation((namespace: string) => ({
      ...realCreateLogger(namespace),
      warn: (message: string, data?: Record<string, unknown>) => {
        warnings.push({ message, data });
      },
    }));
    const target = await seed('n1-conflict');
    const trashed = await seed('n1-conflict-trashed', { status: 'deleted' });
    const findById = jest.spyOn(crowi.model('Page'), 'findById');

    const driver = buildMockDriver();
    driver.isIndexingAvailable = async () => {
      throw conflict();
    };
    await withMockDriver(driver, async () => {
      await expect(indexPageInSearch(crowi, { _id: target, path: '/x', status: 'published' })).resolves.toBeUndefined();
      await expect(indexPageInSearchById(crowi, target)).resolves.toBeUndefined();
      await expect(removePageFromSearch(crowi, { _id: target, path: '/x' })).resolves.toBeUndefined();
      expect(await indexPageInSearchByIdStrict(crowi, target)).toEqual({ ok: false, reason: 'SEARCH_INDEX_ALIAS_CONFLICT' });
    });
    expect(findById).not.toHaveBeenCalled();
    expect(driver.indexed).toEqual([]);
    expect(driver.removed).toEqual([]);
    expect(warnings.length).toBeGreaterThan(0);
    for (const warning of warnings) {
      expect(warning).toEqual({ message: expect.any(String), data: { code: 'SEARCH_INDEX_ALIAS_CONFLICT', module: 'crowi:util:page-search-index' } });
    }

    // The same code raised by the write or the removal keeps the strict reason.
    const writing = buildMockDriver();
    writing.isIndexingAvailable = async () => true;
    writing.indexImpl = async () => {
      throw conflict();
    };
    writing.removeImpl = async () => {
      throw conflict();
    };
    await withMockDriver(writing, async () => {
      expect(await indexPageInSearchByIdStrict(crowi, target)).toEqual({ ok: false, reason: 'SEARCH_INDEX_ALIAS_CONFLICT' });
      expect(await indexPageInSearchByIdStrict(crowi, trashed)).toEqual({ ok: false, reason: 'SEARCH_INDEX_ALIAS_CONFLICT' });
    });
  });

  it('N-1 / I-1 の searcher不在、登録driverのclient未設定、alias名が空いている状態を event / strict で検証し、Page取得・射影・index/remove未呼出とstrictの成功を確認。isIndexingAvailable省略時は通常経路、確認rejectは取得失敗', async () => {
    const target = await seed('n1-not-ready');
    const findById = jest.spyOn(crowi.model('Page'), 'findById');

    await withMockDriver(null, async () => {
      await expect(indexPageInSearch(crowi, { _id: target, path: '/x', status: 'published' })).resolves.toBeUndefined();
      expect(await indexPageInSearchByIdStrict(crowi, target)).toEqual({ ok: true });
    });

    // Both "client not configured" and "alias name free" answer false from the driver's readiness check.
    for (const state of ['client-unset', 'alias-free']) {
      const driver = buildMockDriver();
      driver.isIndexingAvailable = async () => false;
      await withMockDriver(driver, async () => {
        await indexPageInSearch(crowi, { _id: target, path: '/x', status: 'published' });
        await indexPageInSearchById(crowi, target);
        await removePageFromSearch(crowi, { _id: target, path: '/x' });
        expect({ state, result: await indexPageInSearchByIdStrict(crowi, target) }).toEqual({ state, result: { ok: true } });
      });
      expect({ state, indexed: driver.indexed, removed: driver.removed }).toEqual({ state, indexed: [], removed: [] });
    }
    expect(findById).not.toHaveBeenCalled();

    // A driver without the readiness check takes the normal path.
    const plain = buildMockDriver();
    await withMockDriver(plain, async () => {
      expect(await indexPageInSearchByIdStrict(crowi, target)).toEqual({ ok: true });
    });
    expect(plain.indexed.map((doc) => doc.id)).toEqual([target]);

    // A failing readiness check is a fetch failure, not "not ready".
    const failing = buildMockDriver();
    failing.isIndexingAvailable = async () => {
      throw new Error('connect ECONNREFUSED');
    };
    await withMockDriver(failing, async () => {
      expect(await indexPageInSearchByIdStrict(crowi, target)).toEqual({ ok: false, reason: 'SEARCH_INDEX_FETCH_FAILED' });
      await expect(indexPageInSearchById(crowi, target)).resolves.toBeUndefined();
    });
    expect(failing.indexed).toEqual([]);
  });
});
