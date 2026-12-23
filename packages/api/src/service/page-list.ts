import type { ListPagesRequest, PageCallerAccess } from '@crowi/api-contract';

import type { BacklinkRepository } from 'src/repository/backlink-repository';
import type { PageListRowSource, PageRepository, PageViewRow, PortalCandidate, SortedPageListWindow } from 'src/repository/page-repository';
import type { CallerAccessCredential } from 'src/service/page-caller-access';
import { type ListAccessMap, type PageListAccessAuthorizer, type PageListReadAuthorizer, issuePageListScope } from 'src/service/page-list-read-authorizer';
import type { PageListLifecycle, PageListReadScope } from 'src/service/page-list-read-scope';
import { type PageListRelationCounts, type PageListRelationDependencies, readPageRelationCounts } from 'src/service/page-list-relations';
import { computePageViewArtifacts, type PageViewResult } from 'src/service/page-view';
import type { ComputeRevisionRenderArtifacts } from 'src/service/revision-render-artifacts';
import { type Pagination, pagerByFullPage } from 'src/util/pagination';

export type PageListSelection = Readonly<{
  lifecycle: PageListLifecycle;
  isTrashPath: boolean;
}> &
  (
    | Readonly<{ kind: 'creator'; userId: string }>
    | Readonly<{ kind: 'path'; path: string; revisionId: string | null }>
    | Readonly<{ kind: 'root'; revisionId: string | null }>
    | Readonly<{ kind: 'all'; prefix: string | undefined }>
  );
export type PathListSelection = Exclude<PageListSelection, { kind: 'creator' }>;

export type PathListInput = Readonly<{
  actorId: string;
  credential: CallerAccessCredential;
  selection: PathListSelection;
  window: SortedPageListWindow;
}>;

export type PathListRow = Readonly<{
  row: PageListRowSource;
  relations: PageListRelationCounts;
  access: PageCallerAccess | null;
  /** Only on `path_prefix` listings. */
  backlinkCount?: number;
}>;
export type PathListDetail = Extract<PageViewResult, { kind: 'ok' }>;
export type PathListResult = Readonly<{
  rows: readonly PathListRow[];
  total: number;
  pager: Pagination;
  portalPage: PathListDetail | null;
  contentPage: PathListDetail | null;
  portalPathOccupied: boolean;
  appliedPathPrefix?: string;
}>;

export type ListPagesByPath = (input: PathListInput) => Promise<PathListResult>;

/**
 * Which listing a request asks for. A creator wins over a path; a path outside `/` lists that path, `/` lists the whole
 * wiki beside its portal, and anything else (no path, an empty one) lists every readable Page, narrowed by `path_prefix`.
 * `/trash` and its subtree always list deleted Pages too.
 */
export const selectPageListMode = (input: Pick<ListPagesRequest, 'path' | 'user' | 'revision_id' | 'path_prefix' | 'include_deleted'>): PageListSelection => {
  const { path, user, revision_id, path_prefix, include_deleted } = input;
  const isTrashPath = !!path && (path === '/trash' || path.startsWith('/trash/'));
  const lifecycle: PageListLifecycle = include_deleted || isTrashPath ? 'any' : 'live';
  const revisionId = revision_id || null;
  if (user) return { kind: 'creator', userId: user, lifecycle, isTrashPath };
  if (path && path !== '/') return { kind: 'path', path, revisionId, lifecycle, isTrashPath };
  if (path === '/') return { kind: 'root', revisionId, lifecycle, isTrashPath };
  return { kind: 'all', prefix: path_prefix, lifecycle, isTrashPath };
};

export type PathListDependencies = PageListRelationDependencies &
  Readonly<{
    authorizer: PageListReadAuthorizer;
    access: PageListAccessAuthorizer;
    pages: Pick<PageRepository, 'listByPath' | 'listReadable' | 'locatePortal' | 'completePortal' | 'readPortalRow'>;
    computeRenderArtifacts: ComputeRevisionRenderArtifacts;
    backlinks: Pick<BacklinkRepository, 'countReadableByTargets'>;
  }>;

const NO_ACCESS: ListAccessMap = new Map();

/**
 * One listing: the Pages a path (or the root, or the whole wiki) holds that the actor may read, with the portal Page or,
 * failing that, the content Page at the path without its trailing slash. The portal and content Pages are chosen
 * before the list is read so their ids leave both the rows and the count; the actor's access is projected last, on the
 * very rows read, and only the portal is rendered.
 */
export const createPathListService =
  (deps: PathListDependencies): ListPagesByPath =>
  async ({ actorId, credential, selection, window }) => {
    const issue = (lifecycle: PageListLifecycle, sameRequestAs?: PageListReadScope): Promise<PageListReadScope> =>
      issuePageListScope(deps.authorizer, { actorId, lifecycle, ...(sameRequestAs ? { sameRequestAs } : {}) });
    const listScope = await issue(selection.lifecycle);

    const showsPortal = selection.kind === 'root' || (selection.kind === 'path' && !selection.isTrashPath);
    const portalScope = showsPortal ? await issue('any', listScope) : null;

    // Anything that goes wrong locating or authorizing the portal means no portal here. Reading its row afterwards is
    // outside this guard: a Page the listing found and cannot present is a failed listing, not a missing portal.
    const readPortal = async (scope: PageListReadScope, path: string, revisionId: string | null): Promise<PortalCandidate | null> => {
      try {
        const candidate = await deps.pages.locatePortal(path, revisionId, scope);
        if (candidate === null) return null;
        if (candidate.revisionKind === 'historical' && !(await deps.access.authorizePortalRevision(candidate, scope))) return null;
        return await deps.pages.completePortal(candidate, scope);
      } catch {
        return null;
      }
    };

    let portalRow: PageViewRow | null = null;
    let contentRow: PageViewRow | null = null;
    let portalPathOccupied = false;
    if (portalScope !== null && (selection.kind === 'path' || selection.kind === 'root')) {
      const path = selection.kind === 'root' ? '/' : selection.path;
      const portalCandidate = await readPortal(portalScope, path, selection.revisionId);
      if (portalCandidate !== null) {
        portalRow = await deps.pages.readPortalRow(portalCandidate, portalScope);
      } else if (selection.kind === 'path' && path.endsWith('/')) {
        const strippedPath = path.replace(/\/+$/, '');
        if (strippedPath !== '') {
          const contentCandidate = await readPortal(portalScope, strippedPath, null);
          if (contentCandidate !== null) contentRow = await deps.pages.readPortalRow(contentCandidate, portalScope);
        }
      }
      portalPathOccupied = await deps.access.isOccupiedByReadableStub(path, portalScope);
    }

    const excludeIds = [portalRow?.id, contentRow?.id].filter((id): id is string => id !== undefined);
    const options = { ...window, excludeIds };
    const listed =
      selection.kind === 'path'
        ? await deps.pages.listByPath(selection.path, listScope, options)
        : await deps.pages.listReadable(selection.kind === 'all' ? selection.prefix : undefined, listScope, options);
    const excluded = new Set(excludeIds);
    const rows = listed.rows.filter((row) => !excluded.has(row.id));

    const portalRows = [portalRow, contentRow].filter((row): row is PageViewRow => row !== null);
    // A backlink source may be a deleted Page, so the count reads under an any-lifecycle scope of this same request.
    const countBacklinks = async (): Promise<ReadonlyMap<string, number> | null> => {
      if (selection.kind !== 'all' || selection.prefix === undefined || rows.length === 0) return null;
      const scope = await issue('any', listScope);
      return deps.backlinks.countReadableByTargets(
        rows.map((row) => row.id),
        scope,
      );
    };
    const [relationsOf, accessMaps, backlinkCounts] = await Promise.all([
      readPageRelationCounts(
        deps,
        [...rows, ...portalRows].map((row) => row.id),
        actorId,
      ),
      deps.access.projectCallerAccess(
        [
          { scope: listScope, rows },
          { scope: portalScope ?? listScope, rows: portalRows },
        ],
        credential,
      ),
      countBacklinks(),
    ]);
    const [listAccess = NO_ACCESS, portalAccess = NO_ACCESS] = accessMaps;

    const detailOf = (row: PageViewRow | null, artifacts: PathListDetail['artifacts']): PathListDetail | null =>
      row === null ? null : { kind: 'ok', row, relations: relationsOf(row.id), access: portalAccess.get(row.id) ?? null, artifacts };
    // Only the portal is rendered, after every projection above; the content Page is shown as a stored row.
    const portalArtifacts = portalRow === null ? null : await computePageViewArtifacts(deps.computeRenderArtifacts, portalRow, actorId);
    return {
      rows: rows.map((row) => ({
        row,
        relations: relationsOf(row.id),
        access: listAccess.get(row.id) ?? null,
        ...(backlinkCounts ? { backlinkCount: backlinkCounts.get(row.id) ?? 0 } : {}),
      })),
      total: listed.total,
      pager: pagerByFullPage({ offset: window.offset, limit: window.limit, length: rows.length }),
      portalPage: detailOf(portalRow, portalArtifacts),
      contentPage: detailOf(contentRow, null),
      portalPathOccupied,
      ...(selection.kind === 'all' && selection.prefix !== undefined ? { appliedPathPrefix: selection.prefix } : {}),
    };
  };
