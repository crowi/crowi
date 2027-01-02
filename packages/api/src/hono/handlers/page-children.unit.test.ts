import type { PageCallerAccess } from '@crowi/api-contract';

import type { PageChildDescendantRow } from 'src/repository/page-repository';
import type { PageChildUpdaterRow } from 'src/repository/user-repository';
import type { PageChildrenNode } from 'src/service/page-children';
import { groupChildSegments } from 'src/service/page-children-grouping';

import { handlePageChildren, toPageChildrenResponse } from './page-children';

const credential = { kind: 'web', scopes: new Set<string>() } as const;
const row = (path: string, extra: Partial<PageChildDescendantRow> = {}): PageChildDescendantRow => ({
  id: `id:${path}`,
  path,
  status: 'published',
  contentType: null,
  storedUpdatedAt: undefined,
  storedUpdaterRef: undefined,
  ...extra,
});
const access = { authorityMode: 'model', accountLevel: 'read', effectiveLevel: 'read', operations: {} } as unknown as PageCallerAccess;
const nodeOf = (rows: PageChildDescendantRow[], extra: Partial<PageChildrenNode> = {}): PageChildrenNode => ({
  group: groupChildSegments('/x/', 1, rows)[0],
  updater: null,
  pageAccess: null,
  portalAccess: null,
  ...extra,
});
const one = (rows: PageChildDescendantRow[], extra: Partial<PageChildrenNode> = {}) => toPageChildrenResponse([nodeOf(rows, extra)]).children[0];

describe('toPageChildrenResponse', () => {
  it('carries the node fields, a contentType only with a page of its own, and always every key', () => {
    const page = one([row('/x/a', { contentType: 'artifact' })]);
    expect(page).toEqual({
      segment: 'a',
      path: '/x/a/',
      isPage: true,
      hasPortal: false,
      contentType: 'artifact',
      count: 0,
      lastUpdatedAt: null,
      updater: null,
      pageAccess: null,
      portalAccess: null,
    });
    expect(one([row('/x/a')]).contentType).toBe('markdown');
    const folder = one([row('/x/a/b', { contentType: 'artifact' })]);
    expect('contentType' in folder).toBe(false);
    expect(folder).toMatchObject({ isPage: false, hasPortal: false, count: 1 });
    const both = one([row('/x/a/', {})]);
    expect(both.hasPortal).toBe(true);
  });

  it('writes the representative time as toISOStringOrNull does', () => {
    expect(one([row('/x/a', { storedUpdatedAt: new Date('2026-01-02T03:04:05Z') })]).lastUpdatedAt).toBe('2026-01-02T03:04:05.000Z');
    expect(one([row('/x/a', { storedUpdatedAt: '2026-02-03' })]).lastUpdatedAt).toBe('2026-02-03');
    for (const stored of ['', null, undefined]) expect(one([row('/x/a', { storedUpdatedAt: stored })]).lastUpdatedAt).toBeNull();
    expect(() => one([row('/x/a', { storedUpdatedAt: new Date(Number.NaN) })])).toThrow(RangeError);
  });

  it('answers null time and updater for a node with no representative', () => {
    const bad = new Date(Number.NaN);
    const folder = nodeOf([row('/x/f/', { storedUpdatedAt: bad }), row('/x/f/c', { storedUpdatedAt: bad })]);
    expect(folder.group.representative).toBeNull();
    expect(toPageChildrenResponse([folder]).children[0]).toMatchObject({ lastUpdatedAt: null, updater: null });
  });

  it('shows the updater as the public page user: a deleted user blank, a missing email or createdAt filled in', () => {
    const base: PageChildUpdaterRow = {
      id: 'u1',
      username: 'alice',
      name: 'Alice',
      email: 'alice@example.test',
      image: 'i.png',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      status: 2,
    };
    expect(one([row('/x/a')], { updater: base }).updater).toEqual({
      _id: 'u1',
      id: 'u1',
      username: 'alice',
      name: 'Alice',
      email: 'alice@example.test',
      image: 'i.png',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    expect(one([row('/x/a')], { updater: { ...base, status: 4 } }).updater).toMatchObject({ deleted: true, username: '', name: '', email: '', image: null });
    expect(one([row('/x/a')], { updater: { ...base, email: '-', image: null, createdAt: undefined } }).updater).toMatchObject({
      email: '',
      image: null,
      createdAt: expect.any(String),
    });
    expect(one([row('/x/a')], { updater: { id: 'u2' } }).updater).toMatchObject({ username: '', name: '', email: '' });
  });

  it('keeps the access of the page and portal apart, each an explicit null when absent', () => {
    const node = one([row('/x/a'), row('/x/a/')], { pageAccess: access });
    expect(node.pageAccess).toBe(access);
    expect(node.portalAccess).toBeNull();
    expect(Object.keys(node)).toEqual(expect.arrayContaining(['pageAccess', 'portalAccess']));
  });

  it('writes no id, status or stored value of its rows', () => {
    const node = one([row('/x/a', { storedUpdaterRef: 'u1' })]);
    expect(Object.keys(node).sort()).toEqual(
      ['count', 'contentType', 'hasPortal', 'isPage', 'lastUpdatedAt', 'path', 'pageAccess', 'portalAccess', 'segment', 'updater'].sort(),
    );
  });

  it('answers no nodes as an empty list', () => {
    expect(toPageChildrenResponse([])).toEqual({ children: [] });
  });
});

describe('handlePageChildren', () => {
  const input = { actorId: 'a', path: '/x', depth: 1, credential } as const;

  it('maps what the service returns, an empty result as an empty list', async () => {
    expect(await handlePageChildren(input, async () => [])).toEqual({ children: [] });
    expect((await handlePageChildren(input, async () => [nodeOf([row('/x/a')])])).children.map((c) => c.path)).toEqual(['/x/a/']);
  });

  it('lets a failure of the service or of the mapping through', async () => {
    await expect(handlePageChildren(input, async () => Promise.reject(new Error('service')))).rejects.toThrow('service');
    await expect(handlePageChildren(input, async () => [nodeOf([row('/x/a', { storedUpdatedAt: new Date(Number.NaN) })])])).rejects.toThrow(RangeError);
  });
});
