import type { PageCallerAccess } from '@crowi/api-contract';

import type { PageChildDescendantRow } from 'src/repository/page-repository';
import type { PageChildUpdaterRow } from 'src/repository/user-repository';
import type { CallerAccessCredential } from 'src/service/page-caller-access';
import type { ListAccessBatch, ListAccessMap, PageListReadAuthorizer } from 'src/service/page-list-read-authorizer';
import type { PageListReadScope } from 'src/service/page-list-read-scope';
import {
  createInMemoryChildPageRepository,
  createInMemoryPageChildUpdaterRepository,
  describeChildPageRepositoryContract,
  describePageChildUpdaterRepositoryContract,
} from 'src/test/page-list-repository-contract';

import { createPageChildrenService, type PageChildrenDependencies } from './page-children';
import { childPathPrefix, groupChildSegments, storedUpdatedTime, storedUpdaterId } from './page-children-grouping';

describeChildPageRepositoryContract('fake', async (fixture) => ({ repository: createInMemoryChildPageRepository(fixture), cleanup: async () => undefined }));
describePageChildUpdaterRepositoryContract('fake', async (fixture) => ({
  repository: createInMemoryPageChildUpdaterRepository(fixture),
  cleanup: async () => undefined,
}));

const at = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n));
const row = (path: string, extra: Partial<PageChildDescendantRow> = {}): PageChildDescendantRow => ({
  id: `id:${path}`,
  path,
  status: 'published',
  contentType: null,
  storedUpdatedAt: undefined,
  storedUpdaterRef: undefined,
  ...extra,
});
const group = (prefix: string, depth: 1 | 2, rows: readonly PageChildDescendantRow[]) =>
  groupChildSegments(prefix, depth, rows).map((g) => ({
    path: g.path,
    count: g.count,
    leaf: g.leaf?.path ?? null,
    portal: g.portal?.path ?? null,
    representative: g.representative?.path ?? null,
  }));

describe('childPathPrefix', () => {
  it.each([
    ['/x', '/x/'],
    ['/x/', '/x/'],
    ['', '/'],
    ['/', '/'],
  ])('%j becomes %j', (input, expected) => expect(childPathPrefix(input)).toBe(expected));
});

describe('groupChildSegments', () => {
  const rows = [
    row('/x/'),
    row('/x/a', { contentType: 'artifact', storedUpdatedAt: at(1) }),
    row('/x/a/', { storedUpdatedAt: at(3) }),
    row('/x/a/b', { storedUpdatedAt: at(5) }),
    row('/x/a/c/deep', { storedUpdatedAt: at(4) }),
    row('/x/ghost/', { status: 'draft' }),
    row('/x/a//bad'),
    row('/x/A/leaf', { storedUpdatedAt: at(2) }),
  ];

  it('depth 1: counts every descendant, keeps own leaf and portal apart, drops parent, draft-portal-only and malformed rows', () => {
    expect(group('/x/', 1, rows)).toEqual([
      { path: '/x/a/', count: 2, leaf: '/x/a', portal: '/x/a/', representative: '/x/a' },
      { path: '/x/A/', count: 1, leaf: null, portal: null, representative: '/x/A/leaf' },
    ]);
  });

  it('depth 2: adds the second level straight after its parent, each with its own count', () => {
    expect(group('/x/', 2, rows).map((g) => [g.path, g.count])).toEqual([
      ['/x/a/', 2],
      ['/x/a/b/', 0],
      ['/x/a/c/', 1],
      ['/x/A/', 1],
      ['/x/A/leaf/', 0],
    ]);
  });

  it('orders siblings by localeCompare, flattened depth first', () => {
    const names = ['b', 'a', 'C', 'ä'];
    const sorted = [...names].sort((x, y) => x.localeCompare(y));
    expect(
      groupChildSegments(
        '/x/',
        1,
        names.map((n) => row(`/x/${n}`)),
      ).map((g) => g.segment),
    ).toEqual(sorted);
  });

  it('the representative of a node without a leaf is the latest portal or descendant, a later row winning a tie, even two missing times', () => {
    expect(group('/x/', 1, [row('/x/b/', { storedUpdatedAt: at(1) }), row('/x/b/c', { storedUpdatedAt: at(1) })]).map((g) => g.representative)).toEqual([
      '/x/b/c',
    ]);
    expect(group('/x/', 1, [row('/x/b/'), row('/x/b/c')]).map((g) => g.representative)).toEqual(['/x/b/c']);
    expect(group('/x/', 1, [row('/x/b/', { storedUpdatedAt: at(9) }), row('/x/b/c', { storedUpdatedAt: at(1) })]).map((g) => g.representative)).toEqual([
      '/x/b/',
    ]);
  });

  it('a leaf is its own representative however new a descendant is, and takes no part in the comparison', () => {
    expect(
      group('/x/', 1, [row('/x/a', { storedUpdatedAt: at(1) }), row('/x/a/b', { storedUpdatedAt: at(9) })]).map((g) => [g.leaf, g.representative]),
    ).toEqual([['/x/a', '/x/a']]);
  });

  it('a draft portal alone makes no node, but with a readable deeper page it is a candidate representative and no marker', () => {
    expect(group('/x/', 1, [row('/x/d/', { status: 'draft', storedUpdatedAt: at(1) })])).toEqual([]);
    expect(group('/x/', 1, [row('/x/d/', { status: 'draft', storedUpdatedAt: at(9) }), row('/x/d/p', { storedUpdatedAt: at(1) })])).toEqual([
      { path: '/x/d/', count: 1, leaf: null, portal: null, representative: '/x/d/' },
    ]);
  });

  it('a legacy portal without a status is a published portal', () => {
    expect(group('/x/', 1, [row('/x/p/', { status: null })])).toEqual([{ path: '/x/p/', count: 0, leaf: null, portal: '/x/p/', representative: '/x/p/' }]);
  });

  it('a node whose only candidates all have an invalid date has no representative; a valid date among them wins', () => {
    const bad = new Date(Number.NaN);
    expect(group('/x/', 1, [row('/x/f/', { storedUpdatedAt: bad }), row('/x/f/c', { storedUpdatedAt: bad })]).map((g) => g.representative)).toEqual([null]);
    expect(group('/x/', 1, [row('/x/f/', { storedUpdatedAt: bad }), row('/x/f/c', { storedUpdatedAt: at(1) })]).map((g) => g.representative)).toEqual([
      '/x/f/c',
    ]);
    expect(group('/x/', 1, [row('/x/f/c', { storedUpdatedAt: at(1) }), row('/x/f/', { storedUpdatedAt: bad })]).map((g) => g.representative)).toEqual([
      '/x/f/c',
    ]);
  });

  it('a stored string time among the portal and descendants throws as before; a leaf string time does not', () => {
    expect(() => group('/x/', 1, [row('/x/f/', { storedUpdatedAt: '2026-01-01' }), row('/x/f/c', { storedUpdatedAt: at(1) })])).toThrow(TypeError);
    expect(group('/x/', 1, [row('/x/f', { storedUpdatedAt: '2026-01-01' })]).map((g) => g.representative)).toEqual(['/x/f']);
  });

  it('keeps the row objects it was given', () => {
    const leaf = row('/x/a');
    const portal = row('/x/a/');
    const [node] = groupChildSegments('/x/', 1, [leaf, portal]);
    expect(node.leaf).toBe(leaf);
    expect(node.portal).toBe(portal);
  });

  it('reads the root prefix', () => {
    expect(group('/', 1, [row('/'), row('/a'), row('/a/b')]).map((g) => [g.path, g.count])).toEqual([['/a/', 1]]);
  });
});

describe('stored value readers', () => {
  it('storedUpdatedTime reads a date as the model did', () => {
    expect(storedUpdatedTime(undefined)).toBe(-Infinity);
    expect(storedUpdatedTime(null)).toBe(-Infinity);
    expect(storedUpdatedTime(at(1))).toBe(at(1).getTime());
    expect(storedUpdatedTime(new Date(Number.NaN))).toBeNaN();
    expect(() => storedUpdatedTime('2026-01-01')).toThrow(TypeError);
  });

  it('storedUpdaterId is none for a falsy value, the string itself, or the stringified value', () => {
    for (const falsy of [undefined, null, '', 0]) expect(storedUpdaterId(falsy)).toBeNull();
    expect(storedUpdaterId('ABCDEF')).toBe('ABCDEF');
    expect(storedUpdaterId({ toString: () => 'abc' })).toBe('abc');
    expect(storedUpdaterId(123)).toBe('123');
  });
});

const ACTOR = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const credential: CallerAccessCredential = { kind: 'web', scopes: new Set(['pages:read']) };
const scopeOf = (actorId: string, lifecycle: 'live' | 'any' = 'live'): PageListReadScope => ({ kind: 'legacy', authority: 'legacy', actorId, lifecycle });
const user = (id: string): PageChildUpdaterRow => ({ id, username: `u-${id}`, name: `n-${id}`, email: `${id}@x.test`, createdAt: at(1), status: 2 });
const access = (level: string) => ({ authorityMode: 'model', accountLevel: level, effectiveLevel: level, operations: {} }) as unknown as PageCallerAccess;
const U1 = '111111111111111111111111';
const U2 = '222222222222222222222222';

const build = (
  state: {
    rows?: PageChildDescendantRow[];
    updaters?: PageChildUpdaterRow[];
    authorizer?: PageListReadAuthorizer;
    project?: (batches: readonly ListAccessBatch[]) => Promise<readonly ListAccessMap[]>;
  } = {},
) => {
  const authorizer =
    state.authorizer ??
    jest.fn<ReturnType<PageListReadAuthorizer>, Parameters<PageListReadAuthorizer>>(async ({ actorId, lifecycle }) => scopeOf(actorId, lifecycle));
  const listChildDescendants = jest.fn(async (_prefix: string, _scope: PageListReadScope) => state.rows ?? []);
  const findPageChildUpdatersByIds = jest.fn(async (ids: readonly string[]) => (state.updaters ?? []).filter((u) => ids.includes(u.id)));
  const projectCallerAccess = jest.fn(
    state.project ??
      (async (batches: readonly ListAccessBatch[]) => batches.map(({ rows }): ListAccessMap => new Map(rows.map((r) => [r.id, access(`level-${r.id}`)])))),
  );
  const deps: PageChildrenDependencies = {
    authorizer,
    pages: { listChildDescendants },
    users: { findPageChildUpdatersByIds },
    access: { projectCallerAccess },
  };
  return { list: createPageChildrenService(deps), authorizer, listChildDescendants, findPageChildUpdatersByIds, projectCallerAccess };
};
const input = (path = '/x', depth: 1 | 2 = 1) => ({ actorId: ACTOR, path, depth, credential });

describe('createPageChildrenService', () => {
  it('issues one live scope for the actor, scans with the slash-terminated prefix under that very scope, and returns nothing for an empty scan without further reads', async () => {
    const { list, authorizer, listChildDescendants, findPageChildUpdatersByIds, projectCallerAccess } = build();
    expect(await list(input('/x'))).toEqual([]);
    expect(authorizer).toHaveBeenCalledTimes(1);
    expect(authorizer).toHaveBeenCalledWith({ actorId: ACTOR, lifecycle: 'live' });
    const [prefix, scope] = listChildDescendants.mock.calls[0];
    expect(prefix).toBe('/x/');
    expect(scope).toBe(await (authorizer as jest.Mock).mock.results[0].value);
    expect(findPageChildUpdatersByIds).not.toHaveBeenCalled();
    expect(projectCallerAccess).not.toHaveBeenCalled();
  });

  it('reads nothing when the authorizer refuses, or issues a scope for another actor or lifecycle', async () => {
    const reject = build({ authorizer: async () => Promise.reject(new Error('unresolved')) });
    await expect(reject.list(input())).rejects.toThrow('unresolved');
    for (const issued of [scopeOf('bbbbbbbbbbbbbbbbbbbbbbbb'), scopeOf(ACTOR, 'any')]) {
      const wrong = build({ authorizer: async () => issued });
      await expect(wrong.list(input())).rejects.toThrow();
      expect(wrong.listChildDescendants).not.toHaveBeenCalled();
      expect(wrong.findPageChildUpdatersByIds).not.toHaveBeenCalled();
      expect(wrong.projectCallerAccess).not.toHaveBeenCalled();
    }
  });

  it('a denied scope is an ordinary empty tree', async () => {
    const { list, listChildDescendants } = build({ authorizer: async ({ actorId }) => ({ kind: 'denied', authority: 'model', actorId, lifecycle: 'live' }) });
    expect(await list(input())).toEqual([]);
    expect(listChildDescendants).toHaveBeenCalledTimes(1);
  });

  it('looks the editors up once, for the distinct ids of the output nodes representatives only, in node order', async () => {
    const rows = [
      row('/x/a', { storedUpdaterRef: U2 }),
      row('/x/a/under', { storedUpdaterRef: 'throws-if-read', storedUpdatedAt: at(1) }),
      row('/x/b/c', { storedUpdaterRef: U1, storedUpdatedAt: at(1) }),
      row('/x/c', { storedUpdaterRef: U1 }),
      row('/x/d', { storedUpdaterRef: '' }),
      row('/x/e', {}),
      row('/x/hidden//x', { storedUpdaterRef: { toString: () => Promise.reject(new Error('read')) } }),
    ];
    const { list, findPageChildUpdatersByIds } = build({ rows, updaters: [user(U1), user(U2)] });
    const nodes = await list(input());
    expect(findPageChildUpdatersByIds).toHaveBeenCalledTimes(1);
    expect(findPageChildUpdatersByIds).toHaveBeenCalledWith([U2, U1]);
    expect(nodes.map((n) => [n.group.path, n.updater?.id ?? null])).toEqual([
      ['/x/a/', U2],
      ['/x/b/', U1],
      ['/x/c/', U1],
      ['/x/d/', null],
      ['/x/e/', null],
    ]);
  });

  it('does not read a stored editor of a row that is not a representative, even one that cannot be stringified', async () => {
    const poison = {
      toString: () => {
        throw new Error('must not be read');
      },
    };
    const rows = [row('/x/a', { storedUpdaterRef: U1 }), row('/x/a/p', { storedUpdaterRef: poison, storedUpdatedAt: at(9) })];
    const { list } = build({ rows, updaters: [user(U1)] });
    expect((await list(input())).map((n) => n.updater?.id)).toEqual([U1]);
  });

  it('answers no lookup when no representative has an editor, and keeps the nodes with updater null; an id that differs in case does not match', async () => {
    const rows = [row('/x/a', { storedUpdatedAt: at(2) }), row('/x/b', { storedUpdaterRef: '' })];
    const none = build({ rows });
    expect((await none.list(input())).map((n) => n.updater)).toEqual([null, null]);
    expect(none.findPageChildUpdatersByIds).not.toHaveBeenCalled();

    const upper = build({ rows: [row('/x/a', { storedUpdaterRef: 'ABCDEFABCDEFABCDEFABCDEF' })], updaters: [user('abcdefabcdefabcdefabcdef')] });
    expect((await upper.list(input())).map((n) => n.updater)).toEqual([null]);
  });

  it('a node with no representative stays, with no editor lookup for it', async () => {
    const bad = new Date(Number.NaN);
    const { list, findPageChildUpdatersByIds } = build({
      rows: [row('/x/f/', { storedUpdatedAt: bad, storedUpdaterRef: U1 }), row('/x/f/c', { storedUpdatedAt: bad, storedUpdaterRef: U1 })],
      updaters: [user(U1)],
    });
    const nodes = await list(input());
    expect(nodes.map((n) => [n.group.path, n.group.representative, n.updater])).toEqual([['/x/f/', null, null]]);
    expect(findPageChildUpdatersByIds).not.toHaveBeenCalled();
  });

  it('projects the access once, for the leaf and portal rows of the output nodes only, under the same scope and credential', async () => {
    const leaf = row('/x/a');
    const portal = row('/x/a/');
    const nested = row('/x/dir/nested');
    const draftPortal = row('/x/ghost/', { status: 'draft' });
    const ownDraft = row('/x/mine', { status: 'draft' });
    const { list, authorizer, projectCallerAccess } = build({ rows: [leaf, portal, nested, draftPortal, ownDraft] });
    const nodes = await list(input('/x', 2));
    expect(projectCallerAccess).toHaveBeenCalledTimes(1);
    const [batches, passed] = projectCallerAccess.mock.calls[0];
    expect(batches).toHaveLength(1);
    expect(batches[0].kind).toBe('children');
    expect(batches[0].scope).toBe(await (authorizer as jest.Mock).mock.results[0].value);
    expect([...batches[0].rows]).toEqual([leaf, portal, nested, ownDraft]);
    expect(passed).toBe(credential);
    const byPath = new Map(nodes.map((n) => [n.group.path, n]));
    expect(byPath.get('/x/a/')).toMatchObject({ pageAccess: access('level-id:/x/a'), portalAccess: access('level-id:/x/a/') });
    expect(byPath.get('/x/dir/')).toMatchObject({ pageAccess: null, portalAccess: null });
    expect(byPath.get('/x/dir/nested/')).toMatchObject({ pageAccess: access('level-id:/x/dir/nested'), portalAccess: null });
    expect(byPath.get('/x/mine/')).toMatchObject({ pageAccess: access('level-id:/x/mine') });
    expect(byPath.has('/x/ghost/')).toBe(false);
  });

  it('skips the access projection when no node has a page or portal', async () => {
    const { list, projectCallerAccess } = build({ rows: [row('/x/dir/only')] });
    expect(await list(input())).toHaveLength(1);
    expect(projectCallerAccess).not.toHaveBeenCalled();
  });

  it('nulls every access and keeps the nodes when the projection rejects or leaves ids out', async () => {
    const rows = [row('/x/a'), row('/x/a/'), row('/x/b')];
    const rejected = build({ rows, project: async () => Promise.reject(new Error('boom')) });
    expect((await rejected.list(input())).map((n) => [n.pageAccess, n.portalAccess])).toEqual([
      [null, null],
      [null, null],
    ]);
    const partial = build({ rows, project: async () => [new Map([['id:/x/a', access('r')]])] });
    expect((await partial.list(input())).map((n) => [n.pageAccess === null, n.portalAccess === null])).toEqual([
      [false, true],
      [true, true],
    ]);
    const empty = build({ rows, project: async () => [] });
    expect((await empty.list(input())).map((n) => [n.pageAccess, n.portalAccess])).toEqual([
      [null, null],
      [null, null],
    ]);
  });

  it('propagates a failure of the scan or of the editor lookup', async () => {
    const scan = build();
    scan.listChildDescendants.mockRejectedValueOnce(new Error('scan'));
    await expect(scan.list(input())).rejects.toThrow('scan');
    const lookup = build({ rows: [row('/x/a', { storedUpdaterRef: U1 })] });
    lookup.findPageChildUpdatersByIds.mockRejectedValueOnce(new Error('lookup'));
    await expect(lookup.list(input())).rejects.toThrow('lookup');
  });
});
