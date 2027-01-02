import type { PageListRowSource, PageRepository } from 'src/repository/page-repository';
import type { PageListReadAuthorizer } from 'src/service/page-list-read-authorizer';
import type { PageListReadScope } from 'src/service/page-list-read-scope';
import { enrichPageListRows, readPageRelationCounts } from 'src/service/page-list-relations';
import {
  createInMemoryPageRepository,
  createInMemoryUserPageListRelations,
  describePageRepositoryContract,
  describeUserPageListRelationsContract,
  PAGE_LIST_PAGES,
  PAGE_LIST_PREFIX,
  PAGE_LIST_USERS,
  type PageListFixture,
  pageListFixture,
} from 'src/test/page-list-repository-contract';
import { createUserPageListServices, type UserPageListDependencies } from './user-page-list';

const harness = async (fixture: PageListFixture) => ({ repository: createInMemoryPageRepository(fixture), cleanup: async () => {} });
describePageRepositoryContract('in-memory', harness);
describeUserPageListRelationsContract('in-memory', async (fixture) => ({ repository: createInMemoryUserPageListRelations(fixture), cleanup: async () => {} }));

const U = PAGE_LIST_USERS;
const P = PAGE_LIST_PAGES;

const legacyScope = (actorId: string): PageListReadScope => ({ kind: 'legacy', authority: 'legacy', actorId, lifecycle: 'live' });

const servicesOver = (overrides: Partial<UserPageListDependencies> = {}) => {
  const fixture = pageListFixture();
  const calls: string[] = [];
  const relations = createInMemoryUserPageListRelations(fixture);
  const pages = createInMemoryPageRepository(fixture);
  const authorizer: PageListReadAuthorizer = jest.fn(async ({ actorId }) => {
    calls.push('authorize');
    return legacyScope(actorId);
  });
  const deps: UserPageListDependencies = {
    users: { findByUsername: async (username) => (calls.push('user'), relations.users.findByUsername(username)) },
    authorizer,
    pages: {
      listByCreator: async (...args) => (calls.push('creator'), pages.listByCreator(...args)),
      listSubpagesByUserNamespace: async (...args) => (calls.push('subpages'), pages.listSubpagesByUserNamespace(...args)),
    },
    likes: {
      countByPageIds: async (ids) => (calls.push('like-counts'), relations.likes.countByPageIds(ids)),
      findLikedPageIds: async (ids, actor) => (calls.push('liked'), relations.likes.findLikedPageIds(ids, actor)),
    },
    seen: { countByPageIds: async (ids) => (calls.push('seen-counts'), relations.seen.countByPageIds(ids)) },
    ...overrides,
  };
  return { services: createUserPageListServices(deps), calls, authorizer };
};

describe('user page list service', () => {
  it('looks the user up, then resolves one scope, then lists, then enriches, in that order', async () => {
    const { services, calls } = servicesOver();
    const result = await services.listUserPages({ actorId: U.bob, username: 'plc-alice', limit: 50, offset: 0 });
    expect(result.kind).toBe('ok');
    expect(calls.slice(0, 3)).toEqual(['user', 'authorize', 'creator']);
    expect([...calls.slice(3)].sort()).toEqual(['like-counts', 'liked', 'seen-counts']);
  });

  it('adds the relation counts and the actor own like to each listed row', async () => {
    const { services } = servicesOver();
    const result = await services.listUserPages({ actorId: U.bob, username: 'plc-alice', limit: 50, offset: 0 });
    if (result.kind !== 'ok') throw new Error('expected ok');
    const byId = new Map(result.rows.map((row) => [row.id, row]));
    expect(byId.get(P.a)).toMatchObject({ likerCount: 2, seenUsersCount: 3, isLiked: true });
    expect(byId.get(P.b)).toMatchObject({ likerCount: 1, seenUsersCount: 1, isLiked: false });
    expect(byId.get(P.note)).toMatchObject({ likerCount: 0, seenUsersCount: 0, isLiked: false });
  });

  it('lists the pages under the home of the resolved user for the subpages service', async () => {
    const { services, calls } = servicesOver();
    const result = await services.listUserSubpages({ actorId: U.bob, username: 'plc-alice', limit: 30, offset: 0 });
    if (result.kind !== 'ok') throw new Error('expected ok');
    expect(result.rows.map((row) => row.id)).toEqual([P.a, P.b, P.deep, P.shared]);
    expect(result.total).toBe(4);
    expect(calls).toContain('subpages');
    expect(calls).not.toContain('creator');
  });

  it('builds the subpages prefix from the resolved username, never from the route parameter', async () => {
    const listSubpagesByUserNamespace = jest.fn<
      ReturnType<PageRepository['listSubpagesByUserNamespace']>,
      Parameters<PageRepository['listSubpagesByUserNamespace']>
    >(async () => ({ rows: [], total: 0 }));
    const { services } = servicesOver({
      users: { findByUsername: async () => ({ id: U.alice, username: 'Resolved', status: 2 }) },
      pages: { listByCreator: async () => ({ rows: [], total: 0 }), listSubpagesByUserNamespace },
    });
    await services.listUserSubpages({ actorId: U.bob, username: 'route-param', limit: 30, offset: 0 });
    expect(listSubpagesByUserNamespace.mock.calls[0]?.[0]).toBe('/user/Resolved/');
  });

  it.each([
    ['active', 2, true],
    ['suspended', 3, true],
    ['registered', 1, false],
    ['deleted', 4, false],
    ['invited', 5, false],
    ['without a status', undefined, false],
  ])('treats a %s user as %s', async (_name, status, listed) => {
    const { services, calls } = servicesOver({ users: { findByUsername: async () => ({ id: U.alice, username: 'plc-alice', status }) } });
    const result = await services.listUserPages({ actorId: U.bob, username: 'plc-alice', limit: 50, offset: 0 });
    expect(result.kind).toBe(listed ? 'ok' : 'user-not-found');
    if (!listed) expect(calls).not.toContain('authorize');
  });

  it('answers user-not-found for an unknown username without authorizing or listing', async () => {
    const { services, calls, authorizer } = servicesOver();
    for (const list of [services.listUserPages, services.listUserSubpages]) {
      expect(await list({ actorId: U.bob, username: 'plc-nobody', limit: 50, offset: 0 })).toEqual({ kind: 'user-not-found' });
    }
    expect(authorizer).not.toHaveBeenCalled();
    expect(calls).toEqual(['user', 'user']);
  });

  it('asks the authorizer for the live scope of the acting user and passes the issued scope on untouched', async () => {
    const issued = legacyScope(U.bob);
    const listByCreator = jest.fn<ReturnType<PageRepository['listByCreator']>, Parameters<PageRepository['listByCreator']>>(async () => ({
      rows: [],
      total: 0,
    }));
    const authorizer = jest.fn<ReturnType<PageListReadAuthorizer>, Parameters<PageListReadAuthorizer>>(async () => issued);
    const { services } = servicesOver({ authorizer, pages: { listByCreator, listSubpagesByUserNamespace: async () => ({ rows: [], total: 0 }) } });
    await services.listUserPages({ actorId: U.bob, username: 'plc-alice', limit: 7, offset: 3 });
    expect(authorizer).toHaveBeenCalledTimes(1);
    expect(authorizer).toHaveBeenCalledWith({ actorId: U.bob, lifecycle: 'live' });
    expect(listByCreator).toHaveBeenCalledWith(U.alice, issued, { limit: 7, offset: 3 });
    expect(listByCreator.mock.calls[0]?.[1]).toBe(issued);
  });

  it('rejects a scope issued for another actor or lifecycle, before listing', async () => {
    for (const scope of [legacyScope(U.carol), { ...legacyScope(U.bob), lifecycle: 'any' } as PageListReadScope]) {
      const listByCreator = jest.fn(async () => ({ rows: [], total: 0 }));
      const { services } = servicesOver({ authorizer: async () => scope, pages: { listByCreator, listSubpagesByUserNamespace: listByCreator } });
      await expect(services.listUserPages({ actorId: U.bob, username: 'plc-alice', limit: 50, offset: 0 })).rejects.toThrow();
      expect(listByCreator).not.toHaveBeenCalled();
    }
  });

  it('lists nothing, and still answers ok, under a denied scope', async () => {
    const { services } = servicesOver({ authorizer: async ({ actorId }) => ({ kind: 'denied', authority: 'model', actorId, lifecycle: 'live' }) });
    expect(await services.listUserSubpages({ actorId: U.bob, username: 'plc-alice', limit: 30, offset: 0 })).toEqual({
      kind: 'ok',
      rows: [],
      total: 0,
      pager: { prev: null, next: null, offset: 0 },
    });
  });

  it.each([
    ['a failing lookup', { users: { findByUsername: async () => Promise.reject(new Error('lookup')) } }],
    ['an unresolvable authorization', { authorizer: async () => Promise.reject(new Error('authz')) }],
    [
      'a failing list',
      { pages: { listByCreator: async () => Promise.reject(new Error('list')), listSubpagesByUserNamespace: async () => Promise.reject(new Error('list')) } },
    ],
    [
      'a failing count of likes',
      { likes: { countByPageIds: async () => Promise.reject(new Error('likes')), findLikedPageIds: async () => new Set<string>() } },
    ],
    ['a failing count of views', { seen: { countByPageIds: async () => Promise.reject(new Error('seen')) } }],
  ] as const)('propagates %s', async (_name, override) => {
    const { services } = servicesOver(override as Partial<UserPageListDependencies>);
    await expect(services.listUserPages({ actorId: U.bob, username: 'plc-alice', limit: 50, offset: 0 })).rejects.toThrow();
  });

  it('computes the pager from the window and the total, including a full last page', async () => {
    const rows = (n: number): PageListRowSource[] =>
      Array.from({ length: n }, (_, i) => ({ id: `r${i}`, path: `/p${i}`, creator: null, lastUpdateUser: null }));
    const pagerOf = async (total: number, limit: number, offset: number) => {
      const { services } = servicesOver({
        pages: { listByCreator: async () => ({ rows: rows(0), total }), listSubpagesByUserNamespace: async () => ({ rows: rows(0), total }) },
      });
      const result = await services.listUserPages({ actorId: U.bob, username: 'plc-alice', limit, offset });
      if (result.kind !== 'ok') throw new Error('expected ok');
      return result.pager;
    };
    expect(await pagerOf(100, 30, 0)).toEqual({ prev: null, next: 30, offset: 0 });
    expect(await pagerOf(100, 30, 30)).toEqual({ prev: 0, next: 60, offset: 30 });
    expect(await pagerOf(100, 30, 10)).toEqual({ prev: 0, next: 40, offset: 10 });
    expect(await pagerOf(60, 30, 30)).toEqual({ prev: 0, next: null, offset: 30 });
    expect(await pagerOf(0, 30, 0)).toEqual({ prev: null, next: null, offset: 0 });
  });

  it('keeps the prefix a listed row belongs under for the home of the user', () => {
    expect(PAGE_LIST_PREFIX).toBe('/user/plc-alice/');
  });
});

describe('enrichPageListRows', () => {
  const row = (id: string): PageListRowSource => ({ id, path: `/${id}`, creator: null, lastUpdateUser: null });

  it('reads once per kind for the distinct ids and keeps the input order and duplicate rows', async () => {
    const relations = createInMemoryUserPageListRelations(pageListFixture());
    const likes = { countByPageIds: jest.fn(relations.likes.countByPageIds), findLikedPageIds: jest.fn(relations.likes.findLikedPageIds) };
    const seen = { countByPageIds: jest.fn(relations.seen.countByPageIds) };
    const rows = [row(P.b), row(P.a), row(P.b)];
    const enriched = await enrichPageListRows({ likes, seen }, rows, U.bob);
    expect(enriched.map((entry) => entry.id)).toEqual([P.b, P.a, P.b]);
    expect(enriched.map((entry) => entry.likerCount)).toEqual([1, 2, 1]);
    expect(enriched.map((entry) => entry.isLiked)).toEqual([false, true, false]);
    expect(likes.countByPageIds).toHaveBeenCalledTimes(1);
    expect(likes.countByPageIds).toHaveBeenCalledWith([P.b, P.a]);
    expect(likes.findLikedPageIds).toHaveBeenCalledWith([P.b, P.a], U.bob);
    expect(seen.countByPageIds).toHaveBeenCalledTimes(1);
  });

  it('makes no read at all for no rows', async () => {
    const likes = { countByPageIds: jest.fn(), findLikedPageIds: jest.fn() };
    const seen = { countByPageIds: jest.fn() };
    expect(await enrichPageListRows({ likes, seen }, [], U.bob)).toEqual([]);
    expect(likes.countByPageIds).not.toHaveBeenCalled();
    expect(seen.countByPageIds).not.toHaveBeenCalled();
  });
});

describe('readPageRelationCounts', () => {
  const fakes = () => {
    const likes = {
      countByPageIds: jest.fn(async (_ids: readonly string[]): Promise<ReadonlyMap<string, number>> => new Map([[P.a, 2]])),
      findLikedPageIds: jest.fn(async (_ids: readonly string[], _actor: string): Promise<ReadonlySet<string>> => new Set([P.a])),
    };
    const seen = { countByPageIds: jest.fn(async (_ids: readonly string[]): Promise<ReadonlyMap<string, number>> => new Map([[P.a, 7]])) };
    return { likes, seen };
  };

  it('reads each kind once for the distinct ids and answers per id, with 0, 0, false for an id nothing names', async () => {
    const deps = fakes();
    const relationsOf = await readPageRelationCounts(deps, [P.a, P.b, P.a], U.bob);
    expect(deps.likes.countByPageIds).toHaveBeenCalledTimes(1);
    expect(deps.likes.countByPageIds).toHaveBeenCalledWith([P.a, P.b]);
    expect(deps.seen.countByPageIds).toHaveBeenCalledWith([P.a, P.b]);
    expect(deps.likes.findLikedPageIds).toHaveBeenCalledWith([P.a, P.b], U.bob);
    expect(relationsOf(P.a)).toEqual({ likerCount: 2, seenUsersCount: 7, isLiked: true });
    expect(relationsOf(P.b)).toEqual({ likerCount: 0, seenUsersCount: 0, isLiked: false });
  });

  it('skips the own-like read and likes nothing without an actor', async () => {
    const deps = fakes();
    const relationsOf = await readPageRelationCounts(deps, [P.a], null);
    expect(deps.likes.findLikedPageIds).not.toHaveBeenCalled();
    expect(deps.likes.countByPageIds).toHaveBeenCalledTimes(1);
    expect(deps.seen.countByPageIds).toHaveBeenCalledTimes(1);
    expect(relationsOf(P.a).isLiked).toBe(false);
  });

  it('reads nothing for no pages', async () => {
    const deps = fakes();
    const relationsOf = await readPageRelationCounts(deps, [], U.bob);
    expect(deps.likes.countByPageIds).not.toHaveBeenCalled();
    expect(deps.likes.findLikedPageIds).not.toHaveBeenCalled();
    expect(deps.seen.countByPageIds).not.toHaveBeenCalled();
    expect(relationsOf(P.a)).toEqual({ likerCount: 0, seenUsersCount: 0, isLiked: false });
  });

  it('starts all three reads before any of them has settled', async () => {
    const never = new Promise<never>(() => {});
    const deps = {
      likes: { countByPageIds: jest.fn(() => never), findLikedPageIds: jest.fn(() => never) },
      seen: { countByPageIds: jest.fn(() => never) },
    };
    void readPageRelationCounts(deps, [P.a], U.bob);
    expect([deps.likes.countByPageIds, deps.likes.findLikedPageIds, deps.seen.countByPageIds].map((fn) => fn.mock.calls.length)).toEqual([1, 1, 1]);
  });
});
