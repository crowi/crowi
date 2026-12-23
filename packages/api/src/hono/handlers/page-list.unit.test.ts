import type { ListPagesRequest, RenderedAstValue } from '@crowi/api-contract';

import type { CreatorPageListResult } from 'src/service/creator-page-list';
import type { ListPagesByPath, PathListDetail, PathListInput, PathListResult } from 'src/service/page-list';
import type { PickRenderedAstShape } from 'src/util/rendered-ast-value';

import {
  handleCreatorPageList,
  handlePageList,
  toCreatorPageListResponse,
  toPageListResponse,
  toPageListRowWithAccess,
  validateListPagesQuery,
} from './page-list';

const query = (rest: Partial<ListPagesRequest> = {}): ListPagesRequest => ({
  limit: 50,
  offset: 0,
  include_deleted: false,
  sort: 'updatedAt',
  order: 'desc',
  ...rest,
});
const invalid = (message: string) => ({ error: { code: 'VALIDATION_ERROR', message } });

describe('validateListPagesQuery', () => {
  it('rejects prefix combinations and ranges in order', () => {
    // Without a prefix nothing is checked: limit=0 and any number stay valid.
    for (const rest of [{}, { limit: 0 }, { limit: 1000, offset: -5 }, { path: '/x', user: 'u', revision_id: 'r', include_deleted: true }]) {
      expect(validateListPagesQuery(query(rest))).toBeNull();
    }
    const prefix = { path_prefix: '/team' };
    expect(validateListPagesQuery(query(prefix))).toBeNull();

    const combined = 'path_prefix cannot be combined with path, user, or revision_id';
    for (const rest of [{ path: '/x' }, { path: '' }, { user: 'u' }, { user: '' }, { revision_id: 'r' }, { revision_id: '' }]) {
      expect(validateListPagesQuery(query({ ...prefix, ...rest }))).toEqual(invalid(combined));
    }
    // The first failing check wins: a combination beats include_deleted, which beats the ranges.
    expect(validateListPagesQuery(query({ ...prefix, path: '/x', include_deleted: true, limit: 0, offset: -1 }))).toEqual(invalid(combined));
    expect(validateListPagesQuery(query({ ...prefix, include_deleted: true, limit: 0, offset: -1 }))).toEqual(
      invalid('path_prefix does not support include_deleted=true'),
    );
    expect(validateListPagesQuery(query({ ...prefix, limit: 0, offset: -1 }))).toEqual(invalid('limit must be an integer between 1 and 100'));
    expect(validateListPagesQuery(query({ ...prefix, limit: 5, offset: -1 }))).toEqual(invalid('offset must be an integer between 0 and 2147483647'));
  });

  it('accepts the ends of both ranges and refuses the values just outside and non-integers', () => {
    const prefix = { path_prefix: '/team' };
    const limit = 'limit must be an integer between 1 and 100';
    const offset = 'offset must be an integer between 0 and 2147483647';
    for (const [rest, expected] of [
      [{ limit: 1 }, null],
      [{ limit: 100 }, null],
      [{ limit: 101 }, invalid(limit)],
      [{ limit: 0 }, invalid(limit)],
      [{ limit: 1.5 }, invalid(limit)],
      [{ limit: Number.NaN }, invalid(limit)],
      [{ limit: Number.POSITIVE_INFINITY }, invalid(limit)],
      [{ offset: 0 }, null],
      [{ offset: 2147483647 }, null],
      [{ offset: 2147483648 }, invalid(offset)],
      [{ offset: -1 }, invalid(offset)],
      [{ offset: 2.5 }, invalid(offset)],
      [{ offset: Number.MAX_SAFE_INTEGER + 2 }, invalid(offset)],
    ] as const) {
      expect(validateListPagesQuery(query({ ...prefix, ...rest }))).toEqual(expected);
    }
  });
});

const at = new Date(Date.UTC(2026, 0, 2, 3, 4, 5));
const envelope: RenderedAstValue = { astVersion: 1, root: { type: 'root', children: [] } };
const pick = jest.fn<ReturnType<PickRenderedAstShape>, Parameters<PickRenderedAstShape>>(() => envelope);
const relations = { likerCount: 2, seenUsersCount: 3, isLiked: true };
const accessValue = { authorityMode: 'model', accountLevel: 'read', effectiveLevel: 'read', operations: {} } as NonNullable<PathListDetail['access']>;

const listRow = (id: string, rest: Partial<PathListResult['rows'][number]['row']> = {}): PathListResult['rows'][number]['row'] => ({
  id,
  path: `/x/${id}`,
  creator: null,
  lastUpdateUser: null,
  createdAt: at,
  updatedAt: at,
  ...rest,
});
const detail = (rest: Partial<PathListDetail> = {}, body = '# hi', contentType = 'markdown'): PathListDetail => ({
  kind: 'ok',
  row: {
    id: 'p1',
    path: '/x/',
    revision: {
      id: 'r1',
      path: '/x/',
      body,
      author: null,
      createdAt: at,
      contentType,
      meta: { toc: [{ level: 1, text: 'hi', anchorId: 'hi' }] },
      renderedAst: { type: 'root', stored: true },
      rendererVersion: '1.0.0',
    },
    renderSource: null,
    createdAt: at,
    updatedAt: at,
    creator: null,
    lastUpdateUser: null,
  },
  relations,
  access: accessValue,
  artifacts: null,
  ...rest,
});
const result = (rest: Partial<PathListResult> = {}): PathListResult => ({
  rows: [],
  total: 0,
  pager: { prev: null, next: null, offset: 0 },
  portalPage: null,
  contentPage: null,
  portalPathOccupied: false,
  ...rest,
});

describe('toPageListResponse', () => {
  it('projects lean rows, missing revision/users, full portal and legacy content DTO with access', () => {
    const response = toPageListResponse(
      result({
        rows: [
          { row: listRow('a', { revision: { id: 'ra', path: '/x/a', createdAt: at, author: null, contentType: 'markdown' } }), relations, access: accessValue },
          // A row with no revision, no users and no dates answers the defaults the list always has.
          {
            row: { id: 'b', path: '/x/b', creator: null, lastUpdateUser: null },
            relations: { likerCount: 0, seenUsersCount: 0, isLiked: false },
            access: null,
          },
        ],
        total: 7,
        pager: { prev: null, next: 2, offset: 0 },
        portalPage: detail({ artifacts: { meta: { toc: [] }, renderedAst: { type: 'root', computed: true }, renderedAstArtifactKey: 'key' } }),
        contentPage: detail({ access: null }),
        portalPathOccupied: true,
      }),
      1,
      pick,
    );
    expect(response.total).toBe(7);
    expect(response.pager).toEqual({ prev: null, next: 2, offset: 0 });
    expect(response.portalPathOccupied).toBe(true);
    expect('appliedPathPrefix' in response).toBe(false);

    const [a, b] = response.pages;
    expect(a).toMatchObject({ _id: 'a', path: '/x/a', likerCount: 2, seenUsersCount: 3, isLiked: true, access: accessValue, revision: { _id: 'ra' } });
    expect(Object.keys(a.revision as object)).not.toEqual(expect.arrayContaining(['body', 'meta', 'renderedAst']));
    expect(b).toMatchObject({
      _id: 'b',
      creator: null,
      lastUpdateUser: null,
      access: null,
      commentCount: 0,
      createdAt: new Date(0).toISOString(),
      contentType: 'markdown',
    });
    expect(b.revision).toBeUndefined();

    // The portal is the page detail projection: computed artifacts replace the stored ones and the AST is negotiated.
    expect(response.portalPage).toMatchObject({
      _id: 'p1',
      path: '/x/',
      access: accessValue,
      likerCount: 2,
      revision: { body: '# hi', meta: { toc: [] }, renderedAst: envelope, renderedAstArtifactKey: 'key' },
    });
    expect(pick).toHaveBeenCalledWith(1, { type: 'root', computed: true });

    // The content page keeps its body but carries no meta, AST or key.
    expect(response.contentPage).toMatchObject({ _id: 'p1', path: '/x/', access: null, likerCount: 2, revision: { _id: 'r1', body: '# hi' } });
    expect(Object.keys(response.contentPage?.revision as object)).not.toEqual(expect.arrayContaining(['meta', 'renderedAst', 'renderedAstArtifactKey']));
  });

  it('serves an artifact portal without its Markdown-derived fields and a content page without a revision', () => {
    const response = toPageListResponse(
      result({ portalPage: detail({}, '<p>hi</p>', 'html'), contentPage: { ...detail({ access: null }), row: { ...detail().row, revision: null } } }),
      undefined,
      pick,
    );
    const revision = response.portalPage?.revision as Record<string, unknown>;
    expect(revision.body).toBe('<p>hi</p>');
    expect(revision.meta).toBeUndefined();
    expect(revision.renderedAst).toBeUndefined();
    expect(response.contentPage?.revision).toBeUndefined();
  });

  it('names the applied prefix exactly, also for an empty list, and answers null for no portal or content', () => {
    const response = toPageListResponse(result({ appliedPathPrefix: '/team/あ.' }), undefined, pick);
    expect(response).toEqual({
      pages: [],
      pager: { prev: null, next: null, offset: 0 },
      portalPage: null,
      contentPage: null,
      total: 0,
      portalPathOccupied: false,
      appliedPathPrefix: '/team/あ.',
    });
  });
});

describe('toPageListRowWithAccess', () => {
  it('carries backlinkCount, zero included, only when the service gave one', () => {
    const base = { row: listRow('a'), relations, access: null };
    expect(toPageListRowWithAccess({ ...base, backlinkCount: 0 }).backlinkCount).toBe(0);
    expect(toPageListRowWithAccess({ ...base, backlinkCount: 4 }).backlinkCount).toBe(4);
    expect('backlinkCount' in toPageListRowWithAccess(base)).toBe(false);
  });
});

describe('handlePageList', () => {
  const input: PathListInput = {
    actorId: 'e'.repeat(24),
    credential: { kind: 'web', scopes: new Set(['pages:read']) },
    selection: { kind: 'all', prefix: undefined, lifecycle: 'live', isTrashPath: false },
    window: { limit: 5, offset: 0, sort: 'path', order: 'asc' },
  };

  it('passes the input to the service unchanged and projects what it returns', async () => {
    const list = jest.fn<ReturnType<ListPagesByPath>, Parameters<ListPagesByPath>>(async () => result({ total: 3 }));
    expect((await handlePageList(input, list, undefined, pick)).total).toBe(3);
    expect(list).toHaveBeenCalledWith(input);
  });

  it('lets a service failure and a projection failure reach the route instead of answering a partial list', async () => {
    await expect(handlePageList(input, async () => Promise.reject(new Error('service down')), undefined, pick)).rejects.toThrow('service down');
    const boom = jest.fn(() => {
      throw new Error('pick failed');
    });
    await expect(
      handlePageList(input, async () => result({ portalPage: detail({ artifacts: { meta: {}, renderedAst: {}, renderedAstArtifactKey: 'k' } }) }), 1, boom),
    ).rejects.toThrow('pick failed');
  });
});

describe('handleCreatorPageList', () => {
  const creatorInput = {
    actorId: 'a'.repeat(24),
    userId: 'b'.repeat(24),
    lifecycle: 'live',
    window: { limit: 5, offset: 0 },
    credential: { kind: 'web', scopes: new Set(['pages:read']) },
  } as const;
  const author = {
    id: 'c'.repeat(24),
    username: 'alice',
    name: 'Alice',
    email: 'alice@example.test',
    image: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    status: 2,
  };
  const row = {
    id: 'd'.repeat(24),
    path: '/user/alice/a',
    creator: author,
    lastUpdateUser: null,
    commentCount: 0,
    createdAt: new Date('2026-01-02T00:00:00Z'),
  };
  const relations = { likerCount: 1, seenUsersCount: 2, isLiked: false };

  it('answers an unknown user with exactly the empty page, no contentPage key, and the pager the service gave', () => {
    const pager = { prev: null, next: null, offset: 0 };
    expect(toCreatorPageListResponse({ kind: 'user-not-found', pager })).toEqual({
      kind: 'user-not-found',
      body: { pages: [], pager, portalPage: null, total: 0, portalPathOccupied: false },
    });
    expect(Object.keys(toCreatorPageListResponse({ kind: 'user-not-found', pager }).body).sort()).toEqual([
      'pager',
      'pages',
      'portalPage',
      'portalPathOccupied',
      'total',
    ]);
  });

  it('answers a user with nothing to list as an ok empty page that carries contentPage: null, which is not the unknown-user body', () => {
    const empty = toCreatorPageListResponse({ kind: 'ok', rows: [], total: 0, pager: { prev: null, next: null, offset: 0 } });
    expect(empty.kind).toBe('ok');
    expect(empty.body).toEqual({
      pages: [],
      pager: { prev: null, next: null, offset: 0 },
      portalPage: null,
      contentPage: null,
      total: 0,
      portalPathOccupied: false,
    });
  });

  it('projects every row with its access, a value or null, and its relations, and adds no applied prefix', () => {
    const access = { authorityMode: 'model', accountLevel: 'read', effectiveLevel: 'read', operations: {} };
    const result = toCreatorPageListResponse({
      kind: 'ok',
      rows: [
        { row, relations, access: access as never },
        { row: { ...row, id: 'e'.repeat(24) }, relations, access: null },
      ],
      total: 7,
      pager: { prev: null, next: 2, offset: 0 },
    });
    expect(result.body.pages).toHaveLength(2);
    expect(result.body.pages[0].access).toEqual(access);
    expect(Object.hasOwn(result.body.pages[1], 'access')).toBe(true);
    expect(result.body.pages[1].access).toBeNull();
    expect(result.body).toMatchObject({ total: 7, pager: { prev: null, next: 2, offset: 0 }, portalPage: null, contentPage: null, portalPathOccupied: false });
    expect(Object.hasOwn(result.body, 'appliedPathPrefix')).toBe(false);
  });

  it('passes the input to the service unchanged and lets a failure reach the route', async () => {
    const list = jest.fn(async (): Promise<CreatorPageListResult> => ({ kind: 'ok', rows: [], total: 0, pager: { prev: null, next: null, offset: 0 } }));
    expect((await handleCreatorPageList(creatorInput, list)).kind).toBe('ok');
    expect(list).toHaveBeenCalledWith(creatorInput);
    await expect(handleCreatorPageList(creatorInput, async () => Promise.reject(new Error('service down')))).rejects.toThrow('service down');
  });
});
