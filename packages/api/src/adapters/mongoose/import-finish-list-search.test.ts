import type { SearchDriver, SearchHits, SearchQuery } from '@crowi/plugin-api';
import { Types } from 'mongoose';
import { createImportReadChecks } from 'src/adapters/mongoose/import-finish-checks';
import type { ImportSearchSelection } from 'src/service/import/import-finish-checks';
import type { ImportPlan } from 'src/service/import/plan-types';
import { binding, collectionOf, makeUser, publishPolicy } from 'src/test/authorization-fixtures';
import { asModelAuthority } from 'src/test/reader-fixtures';
import { crowi } from 'src/test/setup';
import mongoSearchPlugin from '../../../../plugin-search-mongo/src';

type Actor = { _id: Types.ObjectId };
type Seeded = { id: string; path: string };

const hex = (actor: Actor) => actor._id.toHexString();

let reader: Actor;
let outsider: Actor;
let suspended: Actor;
let policyId: Types.ObjectId;
let mongoDriver: SearchDriver;

async function seedPage(path: string, policy: Types.ObjectId = policyId): Promise<Seeded> {
  const _id = new Types.ObjectId();
  await collectionOf('pages').insertOne({
    _id,
    path,
    status: 'published',
    grant: 1,
    grantedUsers: [],
    creator: reader._id,
    redirectTo: null,
    effectiveAccessPolicyId: policy,
    accessGeneration: 0,
    accessPolicyTransition: null,
    commentCount: 0,
    extended: '{}',
    contentType: 'markdown',
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  return { id: _id.toHexString(), path };
}

const planOf = (pages: readonly Seeded[], search: string | null = 'mongo'): ImportPlan =>
  ({
    prefix: '/imported',
    pages: pages.map(({ id, path }) => ({ ref: `page/${id}`, pageId: id, path })),
    revisions: [],
    attachments: [],
    people: [],
    target: { search: search === null ? null : { driverName: search } },
  }) as unknown as ImportPlan;

const checksOf = (pages: readonly Seeded[] = [], options: { configured?: string | null; planned?: string | null; stopSignal?: AbortSignal } = {}) =>
  createImportReadChecks({
    crowi,
    plan: planOf(pages, options.planned === undefined ? 'mongo' : options.planned),
    configuredSearchDriver: options.configured === undefined ? 'mongo' : options.configured,
    stopSignal: options.stopSignal,
  });

/** Run `fn` with `driver` registered under `name` as the active search driver, or with none. */
async function withDriver<T>(driver: Partial<SearchDriver> | null, fn: () => Promise<T>, name = 'mongo', plugin = '@crowi/plugin-search-mongo'): Promise<T> {
  const original = crowi.pluginRegistries;
  if (!original) throw new Error('plugins are not booted');
  const registry = {
    list: () => (driver ? [{ driverName: name, plugin }] : []),
    get: (wanted: string) => (driver && wanted === name ? driver : null),
  };
  crowi.pluginRegistries = { ...original, search: registry, active: { ...original.active, search: driver } } as never;
  try {
    return await fn();
  } finally {
    crowi.pluginRegistries = original;
  }
}

const snapshot = async () => ({
  pages: await collectionOf('pages').find({}).sort({ _id: 1 }).toArray(),
  users: await collectionOf('users').find({}).sort({ _id: 1 }).toArray(),
});

beforeAll(async () => {
  reader = await makeUser(crowi);
  outsider = await makeUser(crowi);
  suspended = await makeUser(crowi, { status: crowi.model('User').STATUS_SUSPENDED });
  const driver: SearchDriver[] = [];
  mongoSearchPlugin.registerSearch?.(
    { register: (_name: string, registered: SearchDriver) => driver.push(registered) } as never,
    { model: (name: string) => crowi.model(name as 'Page'), log: { debug: () => undefined } } as never,
  );
  mongoDriver = driver[0];
});

beforeEach(async () => {
  policyId = (await publishPolicy(crowi, [binding('user', reader._id, 'read')]))._id;
});

afterEach(async () => {
  jest.restoreAllMocks();
  await collectionOf('pages').deleteMany({});
});

describe('V5: the page list', () => {
  const list = (pages: readonly Seeded[], actor: Actor, expected: readonly Seeded[]) =>
    asModelAuthority(() => checksOf(pages).verifyList(hex(actor), new Set(expected.map((page) => page.id))));
  const mismatch = (actor: Actor) => ({ kind: 'failed', code: 'list-mismatch', subjectId: hex(actor) });

  it('holds the pages of the prefix, portal and page alike, and leaves siblings out', async () => {
    const pages = [await seedPage('/imported'), await seedPage('/imported/'), await seedPage('/imported/a'), await seedPage('/imported/a/')];
    await seedPage('/imported-old');
    await seedPage('/imported-old/x');
    const before = await snapshot();
    await expect(list(pages, reader, pages)).resolves.toEqual({ kind: 'ok', count: 4 });
    expect(await snapshot()).toEqual(before);
  });

  it('fails for a page that is missing, extra or not at its planned path', async () => {
    const pages = [await seedPage('/imported/a'), await seedPage('/imported/b')];
    await expect(list(pages, reader, pages.slice(0, 1))).resolves.toEqual(mismatch(reader));
    await expect(list(pages, reader, [...pages, { id: new Types.ObjectId().toHexString(), path: '/imported/c' }])).resolves.toEqual(mismatch(reader));
    await expect(list([pages[0], { id: pages[1].id, path: '/imported/moved' }], reader, pages)).resolves.toEqual(mismatch(reader));
    await expect(list(pages.slice(0, 1), reader, pages)).resolves.toEqual(mismatch(reader));
  });

  it('reads past the first hundred', async () => {
    const pages: Seeded[] = [];
    for (let index = 0; index < 103; index++) pages.push(await seedPage(`/imported/p${String(index).padStart(3, '0')}`));
    await expect(list(pages, reader, pages)).resolves.toEqual({ kind: 'ok', count: 103 });
    await expect(list(pages, reader, pages.slice(0, 102))).resolves.toEqual(mismatch(reader));
  });

  it('reads the list of someone who should see nothing, active or not, and reports what leaks to them', async () => {
    const pages = [await seedPage('/imported/a')];
    const scanned = jest.spyOn(crowi.model('Page'), 'findReadableList');
    for (const actor of [outsider, suspended]) {
      scanned.mockClear();
      await expect(list(pages, actor, [])).resolves.toEqual({ kind: 'ok', count: 0 });
      expect(scanned).toHaveBeenCalledTimes(1);
    }
    const leaky = (await publishPolicy(crowi, [binding('user', outsider._id, 'read')]))._id;
    pages.push(await seedPage('/imported/leak', leaky));
    await expect(list(pages, outsider, [])).resolves.toEqual(mismatch(outsider));
  });

  it('fails for a list whose totals and rows do not add up', async () => {
    const pages = [await seedPage('/imported/a'), await seedPage('/imported/b')];
    const Page = crowi.model('Page');
    const found = jest.spyOn(Page, 'findReadableList');
    found.mockResolvedValueOnce({ rawPages: [], total: 2 });
    await expect(list(pages, reader, [])).resolves.toEqual(mismatch(reader));
  });

  it('answers a failed read with a code and throws when stopped', async () => {
    jest.spyOn(crowi.model('Page'), 'findReadableList').mockRejectedValueOnce(new Error('secret'));
    await expect(list([], reader, [])).resolves.toEqual({ kind: 'failed', code: 'check-unavailable', subjectId: hex(reader) });
    const stop = new AbortController();
    stop.abort(new Error('stop requested'));
    await expect(asModelAuthority(() => checksOf([], { stopSignal: stop.signal }).verifyList(hex(reader), new Set()))).rejects.toThrow('stop requested');
  });
});

describe('V6: the search', () => {
  const sampleOf = (page: Seeded, nonReader: Actor | null = outsider, kind: 'active' | 'inactive' = 'active'): ImportSearchSelection => ({
    kind: 'sample',
    sample: {
      pageId: page.id,
      path: page.path,
      readerId: hex(reader),
      nonReader: nonReader ? { kind, id: hex(nonReader) } : { kind: 'absent' },
    },
  });
  const verify = (selection: ImportSearchSelection, driver: Partial<SearchDriver> | null = mongoDriver, options: Parameters<typeof checksOf>[1] = {}) =>
    asModelAuthority(() => withDriver(driver, () => checksOf([], options).verifySearch(selection)));

  /** A driver that answers each query from who is asking. */
  const fake = (answer: (query: SearchQuery) => Partial<SearchHits>, supportsAuthorizationFilter = true) => ({
    supportsAuthorizationFilter,
    query: jest.fn(async (query: SearchQuery) => ({ total: 0, hits: [], ...answer(query) }) as SearchHits),
  });
  const hitOf = (page: Seeded) => ({ id: page.id, path: page.path, score: 1 });
  const onlyReader = (page: Seeded) => (query: SearchQuery) => (query.viewer?.id === hex(reader) ? { total: 1, hits: [hitOf(page)] } : {});
  const searchFailure = (code: string, page: Seeded) => ({ kind: 'failed', code, subjectId: page.id });

  it.each([
    ['active', () => outsider],
    ['inactive', () => suspended],
    ['absent', () => null],
  ] as const)('finds the page for its reader and not for an %s non-reader, without recording the search', async (kind, actor) => {
    const page = await seedPage('/imported/Alpha');
    const before = await snapshot();
    const config = jest.requireActual<typeof import('src/util/admin-config')>('src/util/admin-config').getCrowiConfigNamespace(crowi);
    config['search:recordingEnabled'] = true;
    try {
      const nonReader = actor();
      await expect(verify(sampleOf(page, nonReader, kind === 'absent' ? 'active' : kind))).resolves.toEqual({
        kind: 'ok',
        count: 1,
        sample: { pageId: page.id, readerId: hex(reader), nonReaderId: nonReader ? hex(nonReader) : null, nonReaderKind: kind },
      });
    } finally {
      delete config['search:recordingEnabled'];
    }
    await crowi.drainSideEffects();
    expect(await crowi.model('SearchQueryRecord').countDocuments({})).toBe(0);
    expect(await snapshot()).toEqual(before);
  });

  it('fails when the real driver shows the page to the non-reader', async () => {
    const page = await seedPage('/imported/Alpha');
    await expect(verify(sampleOf(page, reader))).resolves.toEqual(searchFailure('search-mismatch', page));
  });

  it('tries the path, the quoted path and the longest words of its name, and keeps the first that answers', async () => {
    const page = await seedPage('/imported/dir/b-ccc-dddd-ee-ffff');
    const driver = fake((query) => (query.q === 'ccc' ? onlyReader(page)(query) : {}));
    await expect(verify(sampleOf(page), driver)).resolves.toMatchObject({ kind: 'ok' });
    const asked = driver.query.mock.calls.map(([query]) => [query.viewer?.id, query.q]);
    expect(asked).toEqual([
      [hex(reader), page.path],
      [hex(reader), `"${page.path}"`],
      [hex(reader), 'dddd'],
      [hex(reader), 'ffff'],
      [hex(reader), 'ccc'],
      [hex(outsider), 'ccc'],
    ]);
    for (const [query] of driver.query.mock.calls) expect(query).toMatchObject({ pathPrefix: '/imported/dir/', limit: 100, page: 1 });
  });

  it('keeps a portal as its own prefix and never quotes a path that has a quote', async () => {
    const page = await seedPage('/imported/say "hi"/');
    const driver = fake(() => ({}));
    await expect(verify(sampleOf(page), driver)).resolves.toEqual(searchFailure('search-mismatch', page));
    expect(driver.query.mock.calls.map(([query]) => query.q)).toEqual([page.path, 'say', 'hi']);
    expect(driver.query.mock.calls[0][0].pathPrefix).toBe(page.path);
  });

  it('reads every page of results on both sides', async () => {
    const page = await seedPage('/imported/a');
    const others = Array.from({ length: 100 }, () => ({ id: new Types.ObjectId().toHexString(), path: '/imported/other', score: 1 }));
    const driver = fake((query) =>
      query.page === 1 ? { total: 101, hits: others } : { total: 101, hits: [query.viewer?.id === hex(reader) ? hitOf(page) : { ...others[0], id: 'x' }] },
    );
    await expect(verify(sampleOf(page), driver)).resolves.toMatchObject({ kind: 'ok' });
    expect(driver.query.mock.calls.map(([query]) => query.page)).toEqual([1, 2, 1, 2]);

    const leaking = fake((query) => (query.page === 1 ? { total: 101, hits: others } : { total: 101, hits: [hitOf(page)] }));
    await expect(verify(sampleOf(page), leaking)).resolves.toEqual(searchFailure('search-mismatch', page));
  });

  it('fails for a raw hit the hydration would have dropped, and for a reader whose hit does not hydrate', async () => {
    const page = await seedPage('/imported/a');
    const hidden = await seedPage('/imported/b', new Types.ObjectId());
    await expect(verify(sampleOf(hidden), fake(onlyReader(hidden)))).resolves.toEqual(searchFailure('search-mismatch', hidden));
    // The driver ignores authorization: the non-reader cannot hydrate the page, but the hit reached them.
    await expect(
      verify(
        sampleOf(page),
        fake(() => ({ total: 1, hits: [hitOf(page)] })),
      ),
    ).resolves.toEqual(searchFailure('search-mismatch', page));
    await collectionOf('pages').updateOne({ _id: new Types.ObjectId(page.id) }, { $set: { redirectTo: '/imported/b' } });
    await expect(verify(sampleOf(page), fake(onlyReader(page)))).resolves.toEqual(searchFailure('search-mismatch', page));
    await collectionOf('pages').updateOne({ _id: new Types.ObjectId(page.id) }, { $set: { redirectTo: null, status: 'deprecated' } });
    await expect(verify(sampleOf(page), fake(onlyReader(page)))).resolves.toEqual(searchFailure('search-mismatch', page));
  });

  it.each<[string, (query: SearchQuery, hit: ReturnType<typeof hitOf>) => Partial<SearchHits>]>([
    ['a total that is not a number', (_query, hit) => ({ total: Number.NaN, hits: [hit] })],
    ['fewer hits than the total', (query, hit) => ({ total: 2, hits: query.page === 1 ? [hit] : [] })],
    ['more hits than the total', (_query, hit) => ({ total: 0, hits: [hit] })],
    ['a repeated hit', (_query, hit) => ({ total: 2, hits: [hit] })],
    ['a total that changes', (query, hit) => ({ total: query.page === 1 ? 3 : 2, hits: [{ ...hit, id: `${query.page}` }] })],
    ['no end within a hundred pages', (query, hit) => ({ total: 1000, hits: [{ ...hit, id: query.page === 1 ? hit.id : `${query.page}` }] })],
  ])('fails on a result with %s', async (_name, answer) => {
    const page = await seedPage('/imported/a');
    await expect(
      verify(
        sampleOf(page),
        fake((query) => answer(query, hitOf(page))),
      ),
    ).resolves.toEqual(searchFailure('search-mismatch', page));
  });

  it('tells apart a failing driver, an unusable one, a disabled search and a sample there is none of', async () => {
    const page = await seedPage('/imported/a');
    const unavailable = searchFailure('search-unavailable', page);
    const throwing = fake(() => {
      throw new Error('secret');
    });
    await expect(verify(sampleOf(page), throwing)).resolves.toEqual(searchFailure('search-failed', page));

    const unfiltered = fake(onlyReader(page), false);
    await expect(verify(sampleOf(page), unfiltered)).resolves.toEqual(unavailable);
    expect(unfiltered.query).not.toHaveBeenCalled();
    await expect(verify(sampleOf(page), mongoDriver, { configured: 'other' })).resolves.toEqual(unavailable);
    await expect(verify(sampleOf(page), mongoDriver, { configured: 'other', planned: 'other' })).resolves.toEqual(unavailable);

    await expect(verify(sampleOf(page), null)).resolves.toEqual({ kind: 'not-checked', reason: 'search-disabled', count: 0 });
    await expect(verify({ kind: 'no-pages' }, null)).resolves.toEqual({ kind: 'not-checked', reason: 'no-pages', count: 0 });
    await expect(verify({ kind: 'no-reader' }, null)).resolves.toMatchObject({ kind: 'not-checked' });
    await expect(verify({ kind: 'no-reader' })).resolves.toEqual({ kind: 'failed', code: 'search-mismatch', subjectId: null });
  });

  it('fails for a person of the sample who is not there, and throws when stopped', async () => {
    const page = await seedPage('/imported/a');
    await expect(verify(sampleOf(page, { _id: new Types.ObjectId() }))).resolves.toEqual(searchFailure('search-mismatch', page));

    const stop = new AbortController();
    const driver = fake((query) => {
      stop.abort(new Error('stop requested'));
      return onlyReader(page)(query);
    });
    await expect(verify(sampleOf(page), driver, { stopSignal: stop.signal })).rejects.toThrow('stop requested');
    expect(driver.query).toHaveBeenCalledTimes(1);
  });
});

describe('the search rebuild', () => {
  const rebuild = (driver: Partial<SearchDriver> | null, options: Parameters<typeof checksOf>[1] = {}, name = 'mongo', plugin?: string) =>
    withDriver(driver, () => checksOf([], options).rebuildSearch(), name, plugin);
  const persistent = (run: () => Promise<void> = async () => undefined) => ({
    supportsAuthorizationFilter: true,
    rebuild: jest.fn(run),
    isIndexingAvailable: async () => false,
  });
  const unavailable = { kind: 'failed', code: 'search-unavailable' };

  it('has nothing to do without an active driver, and queries the Mongo driver live', async () => {
    await expect(rebuild(null)).resolves.toEqual({ kind: 'ok', search: 'not-applicable' });
    await expect(rebuild(mongoDriver)).resolves.toEqual({ kind: 'ok', search: 'live-query' });
    await expect(rebuild(null, { configured: '', planned: null })).resolves.toEqual({ kind: 'ok', search: 'not-applicable' });
  });

  it('rebuilds a persistent index, ready or not, and reports a failing one without its message', async () => {
    const driver = persistent();
    await expect(rebuild(driver)).resolves.toEqual({ kind: 'ok', search: 'rebuilt' });
    expect(driver.rebuild).toHaveBeenCalledTimes(1);
    const broken = persistent(async () => {
      throw new Error('connect ECONNREFUSED secret');
    });
    await expect(rebuild(broken)).resolves.toEqual({ kind: 'failed', code: 'search-failed' });
    await expect(rebuild(broken)).resolves.toEqual({ kind: 'failed', code: 'search-failed' });
  });

  it('writes nothing when the driver cannot be trusted', async () => {
    const driver = persistent();
    await expect(rebuild(driver, { configured: 'other' })).resolves.toEqual(unavailable);
    await expect(rebuild(driver, { configured: null })).resolves.toEqual(unavailable);
    await expect(rebuild(driver, { configured: 'other', planned: 'other' })).resolves.toEqual(unavailable);
    await expect(rebuild({ ...driver, supportsAuthorizationFilter: false })).resolves.toEqual(unavailable);
    expect(driver.rebuild).not.toHaveBeenCalled();
    await expect(rebuild({ supportsAuthorizationFilter: true }, {}, 'mongo', '@example/search')).resolves.toEqual(unavailable);
  });

  it('writes nothing once stopped', async () => {
    const driver = persistent();
    const stop = new AbortController();
    stop.abort(new Error('stop requested'));
    await expect(rebuild(driver, { stopSignal: stop.signal })).rejects.toThrow('stop requested');
    expect(driver.rebuild).not.toHaveBeenCalled();
  });
});
