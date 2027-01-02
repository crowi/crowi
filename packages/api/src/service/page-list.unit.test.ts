import type { PageCallerAccess } from '@crowi/api-contract';

import type { BacklinkRepository } from 'src/repository/backlink-repository';
import type { PageViewRow, PortalCandidate } from 'src/repository/page-repository';
import type { CallerAccessCredential } from 'src/service/page-caller-access';
import type { ListAccessBatch, PageListAccessAuthorizer, PageListReadAuthorizer } from 'src/service/page-list-read-authorizer';
import type { PageListLifecycle, PageListReadScope } from 'src/service/page-list-read-scope';
import type { ComputeRevisionRenderArtifacts } from 'src/service/revision-render-artifacts';
import {
  createInMemoryPathListRepository,
  createInMemoryUserPageListRelations,
  describePathListRepositoryContract,
  PAGE_LIST_PAGES,
  PAGE_LIST_PREFIX,
  PAGE_LIST_USERS,
  pageListFixture,
} from 'src/test/page-list-repository-contract';

import { createPathListService, type PathListInput, selectPageListMode } from './page-list';

describePathListRepositoryContract('in-memory', async (fixture) => ({ repository: createInMemoryPathListRepository(fixture), cleanup: async () => {} }));

const U = PAGE_LIST_USERS;
const P = PAGE_LIST_PAGES;
const credential: CallerAccessCredential = { kind: 'oauth', scopes: new Set(['pages:read']) };
const ALICE_HOME = PAGE_LIST_PREFIX;
const WINDOW = { limit: 50, offset: 0, sort: 'path', order: 'asc' } as const;
const access = (level: 'read' | 'edit'): PageCallerAccess => ({
  authorityMode: 'model',
  accountLevel: level,
  effectiveLevel: level,
  operations: {} as PageCallerAccess['operations'],
});

describe('selectPageListMode', () => {
  const base = { path: undefined, user: undefined, revision_id: undefined, path_prefix: undefined, include_deleted: false };
  it.each([
    ['a creator wins over a path', { user: 'u1', path: '/x/' }, { kind: 'creator', userId: 'u1', lifecycle: 'live', isTrashPath: false }],
    [
      'a creator on the trash keeps the any lifecycle',
      { user: 'u1', path: '/trash/x' },
      { kind: 'creator', userId: 'u1', lifecycle: 'any', isTrashPath: true },
    ],
    ['a path outside the root', { path: '/x/', revision_id: 'r1' }, { kind: 'path', path: '/x/', revisionId: 'r1', lifecycle: 'live', isTrashPath: false }],
    [
      'an empty revision id is no revision',
      { path: '/x', revision_id: '' },
      { kind: 'path', path: '/x', revisionId: null, lifecycle: 'live', isTrashPath: false },
    ],
    ['the trash itself', { path: '/trash' }, { kind: 'path', path: '/trash', revisionId: null, lifecycle: 'any', isTrashPath: true }],
    ['the trash subtree', { path: '/trash/a/' }, { kind: 'path', path: '/trash/a/', revisionId: null, lifecycle: 'any', isTrashPath: true }],
    [
      'a name that only starts like the trash',
      { path: '/trashed' },
      { kind: 'path', path: '/trashed', revisionId: null, lifecycle: 'live', isTrashPath: false },
    ],
    [
      'include_deleted on a path',
      { path: '/x/', include_deleted: true },
      { kind: 'path', path: '/x/', revisionId: null, lifecycle: 'any', isTrashPath: false },
    ],
    ['the root', { path: '/' }, { kind: 'root', revisionId: null, lifecycle: 'live', isTrashPath: false }],
    ['the root at a revision', { path: '/', revision_id: 'r2' }, { kind: 'root', revisionId: 'r2', lifecycle: 'live', isTrashPath: false }],
    ['no path', {}, { kind: 'all', prefix: undefined, lifecycle: 'live', isTrashPath: false }],
    ['an empty path is no path', { path: '', include_deleted: true }, { kind: 'all', prefix: undefined, lifecycle: 'any', isTrashPath: false }],
    ['an empty user is no creator', { user: '', path: '/x' }, { kind: 'path', path: '/x', revisionId: null, lifecycle: 'live', isTrashPath: false }],
    ['a literal prefix', { path_prefix: '/team' }, { kind: 'all', prefix: '/team', lifecycle: 'live', isTrashPath: false }],
  ] as const)('%s', (_name, input, expected) => {
    expect(selectPageListMode({ ...base, ...input } as Parameters<typeof selectPageListMode>[0])).toEqual(expected);
  });
});

const legacyScope = (actorId: string, lifecycle: PageListLifecycle): PageListReadScope => ({ kind: 'legacy', authority: 'legacy', actorId, lifecycle });

type World = {
  /** Portals (and content pages) by path; a value of `Error` makes that step fail. */
  portals?: Record<string, { id: string; locate?: 'ok' | Error; authorize?: boolean | Error; complete?: 'ok' | null | Error; read?: 'ok' | Error }>;
  occupied?: boolean;
  access?: (batches: readonly ListAccessBatch[]) => readonly Map<string, PageCallerAccess | null>[];
};

const build = (world: World = {}) => {
  const fixture = pageListFixture();
  const calls: string[] = [];
  const records = createInMemoryPathListRepository(fixture);
  const relations = createInMemoryUserPageListRelations(fixture);
  const issued: Array<{ lifecycle: PageListLifecycle; sameRequestAs: PageListReadScope | undefined; scope: PageListReadScope }> = [];
  const authorizer: PageListReadAuthorizer = jest.fn(async ({ actorId, lifecycle, sameRequestAs }) => {
    calls.push(`authorize:${lifecycle}`);
    const scope = legacyScope(actorId, lifecycle);
    issued.push({ lifecycle, sameRequestAs, scope });
    return scope;
  });
  const candidates = new Map<PortalCandidate, string>();
  const spec = (path: string) => world.portals?.[path];
  const viewRow = (id: string, path: string): PageViewRow => ({
    id,
    path,
    revision: { id: `rev-${id}`, path, body: '# body', author: null, createdAt: null, contentType: 'markdown' },
    renderSource: { body: '# body', meta: undefined, renderedAst: undefined, rendererVersion: undefined, contentType: 'markdown' },
    createdAt: null,
    updatedAt: null,
    creator: null,
    lastUpdateUser: null,
  });
  const fail = <T>(value: T | Error): T => {
    if (value instanceof Error) throw value;
    return value;
  };
  const pages = {
    ...records,
    listByPath: jest.fn(async (...args: Parameters<typeof records.listByPath>) => (calls.push('list'), records.listByPath(...args))),
    listReadable: jest.fn(async (...args: Parameters<typeof records.listReadable>) => (calls.push('list'), records.listReadable(...args))),
    locatePortal: jest.fn(async (path: string, revisionId: string | null, _scope: PageListReadScope) => {
      calls.push(`locate:${path}${revisionId ? `@${revisionId}` : ''}`);
      const entry = spec(path);
      if (!entry) return null;
      fail(entry.locate ?? 'ok');
      const candidate: PortalCandidate = { id: entry.id, revisionKind: revisionId ? 'historical' : 'canonical' };
      candidates.set(candidate, path);
      return candidate;
    }),
    completePortal: jest.fn(async (candidate: PortalCandidate, _scope: PageListReadScope) => {
      const path = candidates.get(candidate) as string;
      calls.push(`complete:${path}`);
      const entry = spec(path);
      const result = entry && 'complete' in entry ? fail(entry.complete as 'ok' | null | Error) : 'ok';
      return result === null ? null : candidate;
    }),
    readPortalRow: jest.fn(async (candidate: PortalCandidate, _scope: PageListReadScope) => {
      const path = candidates.get(candidate) as string;
      calls.push(`read:${path}`);
      fail(spec(path)?.read ?? 'ok');
      return viewRow(candidate.id, path);
    }),
  };
  const accessPort: PageListAccessAuthorizer = {
    authorizePortalRevision: jest.fn(async (candidate) => {
      const path = candidates.get(candidate) as string;
      calls.push(`authorize-revision:${path}`);
      return fail(spec(path)?.authorize ?? true);
    }),
    isOccupiedByReadableStub: jest.fn(async (path) => (calls.push(`occupied:${path}`), world.occupied ?? false)),
    projectCallerAccess: jest.fn(async (batches) => {
      calls.push('project');
      return world.access ? world.access(batches) : batches.map(() => new Map());
    }),
  };
  const countByPageIds = jest.fn(relations.likes.countByPageIds);
  const findLikedPageIds = jest.fn(relations.likes.findLikedPageIds);
  const seenCounts = jest.fn(relations.seen.countByPageIds);
  const computeRenderArtifacts = jest.fn<ReturnType<ComputeRevisionRenderArtifacts>, Parameters<ComputeRevisionRenderArtifacts>>(async () => ({
    meta: { toc: [] },
    renderedAst: { type: 'root', children: [] },
    renderedAstArtifactKey: 'key',
  }));
  const countReadableByTargets = jest.fn<ReturnType<BacklinkRepository['countReadableByTargets']>, Parameters<BacklinkRepository['countReadableByTargets']>>(
    async () => new Map([[P.dotted, 3]]),
  );
  const list = createPathListService({
    authorizer,
    access: accessPort,
    pages,
    likes: { countByPageIds, findLikedPageIds },
    seen: { countByPageIds: seenCounts },
    computeRenderArtifacts,
    backlinks: { countReadableByTargets },
  });
  const run = (selection: PathListInput['selection'], window: PathListInput['window'] = WINDOW) => list({ actorId: U.bob, credential, selection, window });
  return { run, calls, issued, pages, accessPort, countReadableByTargets, countByPageIds, findLikedPageIds, seenCounts, computeRenderArtifacts, authorizer };
};

const pathSelection = (path: string, extra: Partial<{ revisionId: string | null; lifecycle: PageListLifecycle; isTrashPath: boolean }> = {}) =>
  ({ kind: 'path', path, revisionId: null, lifecycle: 'live', isTrashPath: false, ...extra }) as const;

describe('path list service', () => {
  it('resolves the portal before the list and the count, and takes the portal out of both', async () => {
    const { run, calls, issued } = build({ portals: { [ALICE_HOME]: { id: P.self } } });
    const result = await run(pathSelection(ALICE_HOME));
    expect(calls).toEqual([
      `authorize:live`,
      'authorize:any',
      `locate:${ALICE_HOME}`,
      `complete:${ALICE_HOME}`,
      `read:${ALICE_HOME}`,
      `occupied:${ALICE_HOME}`,
      'list',
      'project',
    ]);
    expect(result.portalPage?.row.id).toBe(P.self);
    expect(result.contentPage).toBeNull();
    expect(result.rows.map((row) => row.row.id)).toEqual([P.a, P.b, P.deep, P.shared]);
    expect(result.total).toBe(4);
    // The portal scope is derived from the very scope object the listing was issued.
    expect(issued[1].sameRequestAs).toBe(issued[0].scope);
    expect(issued[0].sameRequestAs).toBeUndefined();
  });

  it('uses the content Page at the stripped path only when there is no portal, and the two are exclusive', async () => {
    const stripped = ALICE_HOME.replace(/\/$/, '');
    const { run, calls } = build({ portals: { [stripped]: { id: P.a } } });
    const result = await run(pathSelection(ALICE_HOME));
    expect(calls.filter((call) => call.startsWith('locate'))).toEqual([`locate:${ALICE_HOME}`, `locate:${stripped}`]);
    expect(result.portalPage).toBeNull();
    expect(result.contentPage?.row.id).toBe(P.a);
    expect(result.contentPage?.artifacts).toBeNull();
    expect(result.rows.map((row) => row.row.id)).not.toContain(P.a);
    expect(result.total).toBe(4);

    const both = build({ portals: { [ALICE_HOME]: { id: P.self }, [stripped]: { id: P.a } } });
    const withPortal = await both.run(pathSelection(ALICE_HOME));
    expect(withPortal.contentPage).toBeNull();
    expect(both.calls.filter((call) => call.startsWith('locate'))).toEqual([`locate:${ALICE_HOME}`]);
  });

  it('strips every trailing slash and has no content Page for a path of slashes or without one', async () => {
    const { run, calls } = build();
    await run(pathSelection('/a//'));
    expect(calls.filter((call) => call.startsWith('locate'))).toEqual(['locate:/a//', 'locate:/a']);
    const none = build();
    await none.run(pathSelection('/user/plc-alice'));
    expect(none.calls.filter((call) => call.startsWith('locate'))).toEqual(['locate:/user/plc-alice']);
  });

  it('shows the root portal but no content Page, and skips the portal for the trash and for a whole-wiki list', async () => {
    const root = build({ portals: { '/': { id: P.a } } });
    const rootResult = await root.run({ kind: 'root', revisionId: null, lifecycle: 'live', isTrashPath: false });
    expect(rootResult.portalPage?.row.id).toBe(P.a);
    expect(rootResult.rows.map((row) => row.row.id)).not.toContain(P.a);
    expect(root.pages.listReadable).toHaveBeenCalledWith(undefined, expect.anything(), expect.objectContaining({ excludeIds: [P.a] }));

    const rootNone = build();
    await rootNone.run({ kind: 'root', revisionId: null, lifecycle: 'live', isTrashPath: false });
    expect(rootNone.calls.filter((call) => call.startsWith('locate'))).toEqual(['locate:/']);

    for (const selection of [
      pathSelection('/trash/x/', { lifecycle: 'any', isTrashPath: true }),
      { kind: 'all', prefix: undefined, lifecycle: 'live', isTrashPath: false } as const,
    ]) {
      const skipped = build({ portals: { '/trash/x/': { id: P.a } } });
      const result = await skipped.run(selection);
      expect(skipped.pages.locatePortal).not.toHaveBeenCalled();
      expect(skipped.accessPort.isOccupiedByReadableStub).not.toHaveBeenCalled();
      expect(skipped.calls.filter((call) => call.startsWith('authorize:'))).toEqual([`authorize:${selection.lifecycle}`]);
      expect(result.portalPage).toBeNull();
      expect(result.portalPathOccupied).toBe(false);
    }
  });

  it('authorizes a historical portal revision after locating it and before completing it, and refuses without reading', async () => {
    const granted = build({ portals: { [ALICE_HOME]: { id: P.self } } });
    const shown = await granted.run(pathSelection(ALICE_HOME, { revisionId: 'r1' }));
    expect(granted.calls.filter((call) => /locate|authorize-revision|complete|read:/.test(call))).toEqual([
      `locate:${ALICE_HOME}@r1`,
      `authorize-revision:${ALICE_HOME}`,
      `complete:${ALICE_HOME}`,
      `read:${ALICE_HOME}`,
    ]);
    expect(shown.portalPage?.row.id).toBe(P.self);

    const refused = build({ portals: { [ALICE_HOME]: { id: P.self, authorize: false } } });
    const none = await refused.run(pathSelection(ALICE_HOME, { revisionId: 'r1' }));
    expect(refused.pages.completePortal).not.toHaveBeenCalled();
    expect(refused.pages.readPortalRow).not.toHaveBeenCalled();
    expect(none.portalPage).toBeNull();
    // The Page the refused revision belongs to is a normal row of the listing again.
    expect(none.rows.map((row) => row.row.id)).toContain(P.self);
  });

  it('answers an empty portal for a canonical read without asking for a revision authorization', async () => {
    const { run, accessPort } = build({ portals: { [ALICE_HOME]: { id: P.self } } });
    await run(pathSelection(ALICE_HOME));
    expect(accessPort.authorizePortalRevision).not.toHaveBeenCalled();
  });

  it('distinguishes portal locate/authorize/complete failure from final row read failure', async () => {
    for (const portal of [
      { id: P.self, locate: new Error('locate failed') },
      { id: P.self, authorize: new Error('authorize failed') },
      { id: P.self, complete: new Error('complete failed') },
      { id: P.self, complete: null },
    ] as const) {
      const { run, pages } = build({ portals: { [ALICE_HOME]: portal } });
      const result = await run(pathSelection(ALICE_HOME, { revisionId: 'r1' }));
      expect(result.portalPage).toBeNull();
      expect(pages.readPortalRow).not.toHaveBeenCalled();
      expect(pages.listByPath).toHaveBeenCalledTimes(1);
    }

    // A failing row read of a portal, or of the content Page, fails the whole listing: no fallback, no list, no count.
    const stripped = ALICE_HOME.replace(/\/$/, '');
    for (const world of [
      { portals: { [ALICE_HOME]: { id: P.self, read: new Error('row failed') } } },
      { portals: { [stripped]: { id: P.a, read: new Error('row failed') } } },
    ]) {
      const { run, pages } = build(world);
      await expect(run(pathSelection(ALICE_HOME))).rejects.toThrow('row failed');
      expect(pages.listByPath).not.toHaveBeenCalled();
    }
  });

  it('fails when the scope could not be derived, and when a scope is issued for another actor or lifecycle', async () => {
    const { run, authorizer } = build();
    (authorizer as jest.Mock).mockImplementationOnce(async ({ actorId }) => legacyScope(actorId, 'live')).mockRejectedValueOnce(new Error('no snapshot'));
    await expect(run(pathSelection(ALICE_HOME))).rejects.toThrow('no snapshot');

    const wrongActor = build();
    (wrongActor.authorizer as jest.Mock).mockResolvedValueOnce(legacyScope(U.alice, 'live'));
    await expect(wrongActor.run(pathSelection(ALICE_HOME))).rejects.toThrow('another actor or lifecycle');
    const wrongLifecycle = build();
    (wrongLifecycle.authorizer as jest.Mock).mockResolvedValueOnce(legacyScope(U.bob, 'any'));
    await expect(wrongLifecycle.run(pathSelection(ALICE_HOME))).rejects.toThrow('another actor or lifecycle');
  });

  it('reports the occupied stub flag from the access port, only where a portal is shown', async () => {
    const { run } = build({ occupied: true });
    expect((await run(pathSelection(ALICE_HOME))).portalPathOccupied).toBe(true);
    expect((await build({ occupied: true }).run({ kind: 'all', prefix: undefined, lifecycle: 'live', isTrashPath: false })).portalPathOccupied).toBe(false);
  });

  it('reads relations for every response row, portal and content with one readPageRelationCounts call and maps original identity / empty set no relations reads', async () => {
    const stripped = ALICE_HOME.replace(/\/$/, '');
    const { run, countByPageIds, findLikedPageIds, seenCounts } = build({ portals: { [stripped]: { id: P.a } } });
    const result = await run(pathSelection(ALICE_HOME));
    expect(countByPageIds).toHaveBeenCalledTimes(1);
    expect(seenCounts).toHaveBeenCalledTimes(1);
    expect(findLikedPageIds).toHaveBeenCalledTimes(1);
    // Rows first, then the portal, then the content Page.
    expect(countByPageIds.mock.calls[0][0]).toEqual([...result.rows.map((row) => row.row.id), P.a]);
    expect(result.contentPage?.relations).toEqual({ likerCount: 2, seenUsersCount: 3, isLiked: true });
    expect(result.rows.find((row) => row.row.id === P.b)?.relations).toEqual({ likerCount: 1, seenUsersCount: 1, isLiked: false });

    const empty = build();
    const none = await empty.run({ kind: 'all', prefix: '/nothing-here', lifecycle: 'live', isTrashPath: false });
    expect(none.rows).toEqual([]);
    expect(empty.countByPageIds).not.toHaveBeenCalled();
    expect(empty.seenCounts).not.toHaveBeenCalled();
    expect(empty.findLikedPageIds).not.toHaveBeenCalled();
  });

  it('passes original scopes/rows and credential to one access batch call, null leaves rows/total intact', async () => {
    const seen: Array<{ batches: readonly ListAccessBatch[] }> = [];
    const { run, accessPort, issued } = build({
      portals: { [ALICE_HOME]: { id: P.self } },
      access: (batches) => {
        seen.push({ batches });
        return [new Map([[P.a, access('edit')]]), new Map([[P.self, access('read')]])];
      },
    });
    const result = await run(pathSelection(ALICE_HOME));
    expect(accessPort.projectCallerAccess).toHaveBeenCalledTimes(1);
    const [batches, passedCredential] = (accessPort.projectCallerAccess as jest.Mock).mock.calls[0] as [readonly ListAccessBatch[], CallerAccessCredential];
    expect(passedCredential).toBe(credential);
    expect(batches).toHaveLength(2);
    expect(batches[0].scope).toBe(issued[0].scope);
    expect(batches[1].scope).toBe(issued[1].scope);
    // The very objects the repository returned, not copies.
    expect(batches[0].rows).toEqual(result.rows.map((row) => row.row));
    batches[0].rows.forEach((row, i) => expect(row).toBe(result.rows[i].row));
    expect(batches[1].rows[0]).toBe(result.portalPage?.row);
    expect(result.rows.find((row) => row.row.id === P.a)?.access).toEqual(access('edit'));
    expect(result.rows.find((row) => row.row.id === P.b)?.access).toBeNull();
    expect(result.portalPage?.access).toEqual(access('read'));

    const nulls = build({ access: (batches) => batches.map((batch) => new Map(batch.rows.map((row) => [row.id, null]))) });
    const unknown = await nulls.run(pathSelection(ALICE_HOME));
    expect(unknown.rows.map((row) => row.access)).toEqual([null, null, null, null, null]);
    expect(unknown.total).toBe(5);
    expect(unknown.rows).toHaveLength(5);
  });

  it('invokes render port once only for a populated Markdown portal including legacy body', async () => {
    const { run, computeRenderArtifacts } = build({ portals: { [ALICE_HOME]: { id: P.self } } });
    const result = await run(pathSelection(ALICE_HOME));
    expect(computeRenderArtifacts).toHaveBeenCalledTimes(1);
    expect(computeRenderArtifacts).toHaveBeenCalledWith(expect.objectContaining({ actor: { kind: 'user', userId: U.bob }, pageId: P.self, body: '# body' }));
    expect(result.portalPage?.artifacts).toEqual({ meta: { toc: [] }, renderedAst: { type: 'root', children: [] }, renderedAstArtifactKey: 'key' });

    const stripped = ALICE_HOME.replace(/\/$/, '');
    const content = build({ portals: { [stripped]: { id: P.a } } });
    await content.run(pathSelection(ALICE_HOME));
    expect(content.computeRenderArtifacts).not.toHaveBeenCalled();
    const list = build();
    await list.run({ kind: 'all', prefix: undefined, lifecycle: 'live', isTrashPath: false });
    expect(list.computeRenderArtifacts).not.toHaveBeenCalled();
  });

  it('computes the pager from the total left after the exclusion, and names an applied prefix exactly', async () => {
    const { run } = build({ portals: { [ALICE_HOME]: { id: P.self } } });
    const full = await run(pathSelection(ALICE_HOME), { limit: 2, offset: 0, sort: 'path', order: 'asc' });
    expect(full.pager).toEqual({ prev: null, next: 2, offset: 0 });
    const last = await run(pathSelection(ALICE_HOME), { limit: 2, offset: 2, sort: 'path', order: 'asc' });
    expect(last.pager).toEqual({ prev: 0, next: null, offset: 2 });
    const past = await run(pathSelection(ALICE_HOME), { limit: 2, offset: 10, sort: 'path', order: 'asc' });
    expect(past.pager).toEqual({ prev: 8, next: null, offset: 10 });

    const prefixed = await build().run({ kind: 'all', prefix: '/user/plc-a.c', lifecycle: 'live', isTrashPath: false });
    expect(prefixed.appliedPathPrefix).toBe('/user/plc-a.c');
    expect(prefixed.rows.map((row) => row.row.id)).toEqual([P.dotted]);
    const empty = await build().run({ kind: 'all', prefix: '/nothing', lifecycle: 'live', isTrashPath: false });
    expect(empty).toMatchObject({ rows: [], total: 0, appliedPathPrefix: '/nothing' });
    expect('appliedPathPrefix' in (await build().run(pathSelection(ALICE_HOME)))).toBe(false);
  });

  it('counts backlinks once for the listed ids, under an any scope of the same request, only for a prefix listing', async () => {
    const prefixed = build();
    const result = await prefixed.run({ kind: 'all', prefix: '/user/', lifecycle: 'live', isTrashPath: false });
    const ids = result.rows.map((row) => row.row.id);
    expect(prefixed.countReadableByTargets).toHaveBeenCalledTimes(1);
    expect(prefixed.countReadableByTargets.mock.calls[0][0]).toEqual(ids);
    expect(prefixed.countReadableByTargets.mock.calls[0][1]).toBe(prefixed.issued[1].scope);
    expect(prefixed.issued[1]).toMatchObject({ lifecycle: 'any', sameRequestAs: prefixed.issued[0].scope });
    expect(result.rows.map((row) => row.backlinkCount)).toEqual(ids.map((id) => (id === P.dotted ? 3 : 0)));

    for (const selection of [pathSelection(ALICE_HOME), { kind: 'all', prefix: undefined, lifecycle: 'live', isTrashPath: false } as const]) {
      const other = build();
      const listed = await other.run(selection);
      expect(listed.rows.length).toBeGreaterThan(0);
      expect(other.countReadableByTargets).not.toHaveBeenCalled();
      expect(listed.rows.some((row) => 'backlinkCount' in row)).toBe(false);
    }

    const empty = build();
    await empty.run({ kind: 'all', prefix: '/nothing', lifecycle: 'live', isTrashPath: false });
    expect(empty.countReadableByTargets).not.toHaveBeenCalled();
  });
});
