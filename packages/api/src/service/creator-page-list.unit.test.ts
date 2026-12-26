import type { PageCallerAccess } from '@crowi/api-contract';

import type { PageListRowSource } from 'src/repository/page-repository';
import type { UserProfileRow } from 'src/repository/user-repository';
import type { CallerAccessCredential } from 'src/service/page-caller-access';
import type { ListAccessMap, PageListReadAuthorizer } from 'src/service/page-list-read-authorizer';
import type { PageListReadScope } from 'src/service/page-list-read-scope';
import { PAGE_LIST_USERS as U } from 'src/test/page-list-repository-contract';

import { type CreatorPageListDependencies, type CreatorPageListInput, createCreatorPageListService } from './creator-page-list';

const ACTOR = U.bob;
const TARGET = U.alice;
const credential: CallerAccessCredential = { kind: 'web', scopes: new Set(['pages:read']) };
const row = (id: string): PageListRowSource => ({ id, path: `/p/${id}`, creator: null, lastUpdateUser: null });
const scopeOf = (actorId: string, lifecycle: 'live' | 'any' = 'live'): PageListReadScope => ({ kind: 'legacy', authority: 'legacy', actorId, lifecycle });
const access = (level: string) => ({ authorityMode: 'model', accountLevel: level, effectiveLevel: level, operations: {} }) as unknown as PageCallerAccess;
const input = (extra: Partial<CreatorPageListInput> = {}): CreatorPageListInput => ({
  actorId: ACTOR,
  userId: TARGET,
  lifecycle: 'live',
  window: { limit: 2, offset: 0 },
  credential,
  ...extra,
});

const build = (
  state: { rows?: PageListRowSource[]; total?: number; target?: UserProfileRow | null } = {},
  overrides: Partial<CreatorPageListDependencies> = {},
) => {
  const calls: string[] = [];
  const rows = state.rows ?? [];
  const authorizer = jest.fn<ReturnType<PageListReadAuthorizer>, Parameters<PageListReadAuthorizer>>(
    async ({ actorId, lifecycle }) => (calls.push('authorize'), scopeOf(actorId, lifecycle)),
  );
  const findById = jest.fn(async (id: string) => (calls.push('user'), state.target === undefined ? ({ id, status: 4 } as UserProfileRow) : state.target));
  const listByCreator = jest.fn(
    async (_id: string, _scope: PageListReadScope, _window: { limit: number; offset: number }) => (
      calls.push('list'), { rows, total: state.total ?? rows.length }
    ),
  );
  const projectCallerAccess = jest.fn(async (batches: readonly { scope: PageListReadScope; rows: readonly PageListRowSource[] }[]) => {
    calls.push('project');
    return batches.map(({ rows: batch }): ListAccessMap => new Map(batch.map((entry) => [entry.id, access(`level-${entry.id}`)])));
  });
  const deps: CreatorPageListDependencies = {
    users: { findById },
    authorizer,
    pages: { listByCreator },
    access: { projectCallerAccess },
    likes: {
      countByPageIds: jest.fn(async (ids: readonly string[]) => (calls.push('like-counts'), new Map(ids.map((id) => [id, 2])))),
      findLikedPageIds: jest.fn(async (ids: readonly string[]) => (calls.push('liked'), new Set(ids.slice(0, 1)))),
    },
    seen: { countByPageIds: jest.fn(async (ids: readonly string[]) => (calls.push('seen-counts'), new Map(ids.map((id) => [id, 3])))) },
    ...overrides,
  };
  return { list: createCreatorPageListService(deps), calls, authorizer, findById, listByCreator, projectCallerAccess, deps };
};

describe('creator page list service', () => {
  it('issues the scope before it looks the user up, then lists with the same scope object and the canonical id', async () => {
    const t = build({ rows: [row('a')], target: { id: TARGET, status: 4 } });
    const result = await t.list(input());
    expect(t.calls.slice(0, 3)).toEqual(['authorize', 'user', 'list']);
    expect(t.authorizer).toHaveBeenCalledWith({ actorId: ACTOR, lifecycle: 'live' });
    expect(t.listByCreator.mock.calls[0][0]).toBe(TARGET);
    expect(t.listByCreator.mock.calls[0][1]).toBe(await t.authorizer.mock.results[0].value);
    expect(result.kind).toBe('ok');
  });

  it('finds the user whatever their status', async () => {
    for (const status of [1, 2, 3, 4, 5, undefined]) {
      const t = build({ target: { id: TARGET, status } });
      expect((await t.list(input())).kind).toBe('ok');
    }
  });

  it.each([10, 0, -1])('answers a user who does not exist with the same fixed pager for limit %i, without listing, relations or access', async (limit) => {
    const t = build({ target: null });
    const result = await t.list(input({ window: { limit, offset: 5 } }));
    expect(result).toEqual({ kind: 'user-not-found', pager: { prev: null, next: null, offset: 0 } });
    expect(t.calls).toEqual(['authorize', 'user']);
  });

  it('answers a user with no readable Page as an empty page, which is not the unknown-user answer', async () => {
    const t = build({ rows: [], total: 0, target: { id: TARGET, status: 2 } });
    const result = await t.list(input({ window: { limit: 5, offset: 0 } }));
    expect(result).toEqual({ kind: 'ok', rows: [], total: 0, pager: { prev: null, next: null, offset: 0 } });
    expect(t.projectCallerAccess).not.toHaveBeenCalled();
    expect(t.calls).not.toContain('like-counts');
  });

  it('propagates a failed scope, a failed lookup and a failed listing', async () => {
    await expect(build({}, { authorizer: async () => Promise.reject(new Error('no scope')) }).list(input())).rejects.toThrow('no scope');
    await expect(build({}, { users: { findById: async () => Promise.reject(new Error('bad id')) } }).list(input())).rejects.toThrow('bad id');
    await expect(build({}, { pages: { listByCreator: async () => Promise.reject(new Error('list failed')) } }).list(input())).rejects.toThrow('list failed');
  });

  it('rejects a scope issued for another actor or lifecycle before looking the user up or listing', async () => {
    for (const scope of [scopeOf(U.carol), scopeOf(ACTOR, 'any')]) {
      const t = build({}, { authorizer: async () => scope });
      await expect(t.list(input())).rejects.toThrow();
      expect(t.findById).not.toHaveBeenCalled();
      expect(t.listByCreator).not.toHaveBeenCalled();
      expect(t.projectCallerAccess).not.toHaveBeenCalled();
    }
  });

  it('asks for the lifecycle it is given', async () => {
    const t = build({ rows: [row('a')], target: { id: TARGET, status: 2 } });
    await t.list(input({ lifecycle: 'any' }));
    expect(t.authorizer).toHaveBeenCalledWith({ actorId: ACTOR, lifecycle: 'any' });
  });

  it('projects access for the very rows listed, in order, under the scope and the credential given, and starts it with the relation reads', async () => {
    const rows = [row('a'), row('b')];
    const t = build({ rows, total: 9, target: { id: TARGET, status: 2 } });
    const result = await t.list(input());
    if (result.kind !== 'ok') throw new Error('expected ok');
    const [batches, given] = t.projectCallerAccess.mock.calls[0] as unknown as [
      { scope: PageListReadScope; rows: readonly PageListRowSource[] }[],
      CallerAccessCredential,
    ];
    expect(batches).toHaveLength(1);
    expect(batches[0].scope).toBe(await t.authorizer.mock.results[0].value);
    expect(batches[0].rows[0]).toBe(rows[0]);
    expect(batches[0].rows[1]).toBe(rows[1]);
    expect(given).toBe(credential);
    // Both reads start before either result is awaited.
    expect(t.calls.slice(3).sort()).toEqual(['like-counts', 'liked', 'project', 'seen-counts']);
    expect(result.rows.map((entry) => [entry.row, entry.access])).toEqual([
      [rows[0], access('level-a')],
      [rows[1], access('level-b')],
    ]);
    expect(result.rows[0].relations).toEqual({ likerCount: 2, seenUsersCount: 3, isLiked: true });
    expect(result.rows[1].relations).toEqual({ likerCount: 2, seenUsersCount: 3, isLiked: false });
    expect(result.total).toBe(9);
  });

  it('gives a row the projection has no entry for a null access, keeping every row', async () => {
    const rows = [row('a'), row('b')];
    const t = build({ rows, target: { id: TARGET, status: 2 } }, { access: { projectCallerAccess: async () => [new Map([['a', access('x')]])] } });
    const result = await t.list(input());
    if (result.kind !== 'ok') throw new Error('expected ok');
    expect(result.rows.map((entry) => entry.access)).toEqual([access('x'), null]);
  });

  it('lets a failed projection reach the caller', async () => {
    const t = build(
      { rows: [row('a')], target: { id: TARGET, status: 2 } },
      { access: { projectCallerAccess: async () => Promise.reject(new Error('projection broke')) } },
    );
    await expect(t.list(input())).rejects.toThrow('projection broke');
  });

  it.each([
    ['a full page', { limit: 2, offset: 0 }, 2, { prev: null, next: 2, offset: 0 }],
    ['a full last page', { limit: 2, offset: 98 }, 2, { prev: 96, next: null, offset: 98 }],
    ['a partial last page', { limit: 5, offset: 99 }, 1, { prev: 94, next: null, offset: 99 }],
    ['an offset past the end', { limit: 5, offset: 150 }, 0, { prev: 145, next: null, offset: 150 }],
    ['a zero limit, which asks for every row', { limit: 0, offset: 0 }, 100, { prev: null, next: null, offset: 0 }],
  ])('computes the pager of %s by the total', async (_name, window, length, pager) => {
    const rows = Array.from({ length }, (_, i) => row(`r${i}`));
    const t = build({ rows, total: 100, target: { id: TARGET, status: 2 } });
    const result = await t.list(input({ window }));
    if (result.kind !== 'ok') throw new Error('expected ok');
    expect(result.pager).toEqual(pager);
    expect(result.total).toBe(100);
  });

  it('keeps concurrent requests apart: each gets its own scope, rows and credential', async () => {
    const other: CallerAccessCredential = { kind: 'web', scopes: new Set(['pages:write']) };
    const t = build({ rows: [row('a')], target: { id: TARGET, status: 2 } });
    await Promise.all([t.list(input()), t.list(input({ actorId: U.carol, credential: other }))]);
    const batches = t.projectCallerAccess.mock.calls.map(([b, c]) => [(b as { scope: PageListReadScope }[])[0].scope.actorId, c]);
    expect(batches).toContainEqual([ACTOR, credential]);
    expect(batches).toContainEqual([U.carol, other]);
    expect(t.authorizer).toHaveBeenCalledTimes(2);
    expect(t.findById).toHaveBeenCalledTimes(2);
  });
});
