'use client';

import { type ListPagesRequest, PageStatusEnum, type PageWithRevision, type TocEntryResponse, unwrapRenderedAst } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { Compass, Folder, HelpCircle, MoreHorizontal, MoveRight, Pencil, Plus } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { CreatePageCtaButton, CreatePageListButton } from '@/components/create-page/create-page-dialog';
import { PageAccessEntry } from '@/components/editor/page-access-entry';
import { CopyPageMarkdownButton } from '@/components/page-view/copy-page-markdown-button';
import { PageReadForbidden } from '@/components/page-view/page-read-forbidden';
import { PageContent } from '@/components/page-view/page-content';
import { PageMovedNotice, PageMoveProgress } from '@/components/page-view/page-move-progress';
import { useTocScrollSpy } from '@/components/page-view/page-toc';
import { PageTocColumns } from '@/components/page-view/page-toc-columns';
import { PortalizeBanner } from '@/components/page-view/portalize-banner';
import { RenameDialog } from '@/components/page-view/lazy-move-dialogs';
import { StaleRevisionBanner } from '@/components/page-view/stale-revision-banner';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { ErrorAlert } from '@/components/ui/error-alert';
import { pageDisplayName, pagePathToHref } from '@/lib/page-path';
import { isStalePageRevision } from '@/lib/page-revision';
import { useAuth } from '@/lib/use-auth';
import { draftEditHref } from '@/lib/use-drafts';
import { usePage } from '@/lib/use-page';
import { usePageList } from '@/lib/use-page-list';
import { useCanEditPageBodyInWeb } from '@/lib/use-page-level-gate';
import type { PageListVariant } from './page-list-item';
import { CommentDraftContext, useHeldThroughMove } from '@/lib/use-hold-through-move';
import { useIsMoveRunningAt } from '@/lib/use-page-access';
import { PageListEmptyCard, PageListSectionHeader, PageRowsCard, PageRowsSkeleton } from './page-list-shared';
import { PageSortMenu } from './page-sort-menu';
import { Pagination } from './pagination';
import { PortalHeader, PortalOverline } from './portal-header';
import { PortalMetaBar } from './portal-meta-bar';

/**
 * A portal document whose body leads with a level-1 heading lets that
 * heading stand as the single page title (the header strip carries no
 * title); otherwise we fall back to rendering the folder name so the
 * portal is never titleless.
 *
 * Checked against the persisted mdast (`renderedAst`) rather than the raw
 * markdown so both ATX (`# x`) and setext (`x\n===`) level-1 headings are
 * recognised — a raw-text regex would miss setext and reintroduce a
 * double title.
 */
function leadsWithH1(renderedAstValue: unknown): boolean {
  // RFC-0023 §14 — every `renderedAst` read goes through the defensive
  // `unwrapRenderedAst` normaliser (in normal operation this is the
  // bare Root, byte-identical to before).
  const renderedAst = unwrapRenderedAst(renderedAstValue);
  if (!renderedAst || typeof renderedAst !== 'object') return false;
  const children = (renderedAst as { children?: unknown }).children;
  if (!Array.isArray(children) || children.length === 0) return false;
  const first = children[0] as { type?: unknown; depth?: unknown } | null;
  return !!first && first.type === 'heading' && first.depth === 1;
}

interface PageListProps {
  initialParams?: Partial<ListPagesRequest>;
  variant?: PageListVariant;
  /**
   * Suppress the "Create Portal" CTA in the fallback header. Used for the
   * `/user/` member directory, where the path is reserved and a portal
   * document must not be created (see `Page.isCreatableName`).
   */
  disableCreatePortal?: boolean;
}

// Default page size for the main directory listing. The 2-line dense
// rows fit ~100 entries in a comfortable scroll, so we ship a roomy
// default and let the API impose its own hard cap.
const DEFAULT_PAGE_LIMIT = 100;

// Stable empty TOC so the scroll-spy effect dep doesn't churn when a
// portal has no headings (or there is no portal at all).
const EMPTY_TOC: TocEntryResponse[] = [];

function getPortalTitle(path: string): string {
  if (path === '/') return m['page_list.title_all']();
  return pageDisplayName(path) || m['page_list.title_default']();
}

/**
 * The pager carries `prev/next/offset` but no total. When the first page
 * is the only page (`offset === 0 && next === null`), `data.pages.length`
 * IS the total — show it as "N 件のページ". Otherwise we only know there's
 * more, so flip to "N 件以上のページ" to avoid misreading the slice count
 * as a directory size.
 */
function formatPageCount(count: number, pager: { offset: number; next: number | null }): string {
  const knownTotal = pager.offset === 0 && pager.next === null;
  return knownTotal ? m['page_list.page_count']({ count }) : m['page_list.page_count_more']({ count });
}

export function PageList(props: PageListProps) {
  const { user } = useAuth();
  const [unsent, setUnsent] = useState(false);
  return (
    <CommentDraftContext.Provider value={setUnsent}>
      {/* Outside the list's own loading and error states, so a move's end is heard across them. */}
      <PageMoveProgress path={props.initialParams?.path} actorId={user?.id ?? null} />
      <PageListBody {...props} unsent={unsent} />
    </CommentDraftContext.Provider>
  );
}

function PageListBody({ initialParams = {}, variant = 'default', disableCreatePortal = false, unsent }: PageListProps & { unsent: boolean }) {
  const router = useRouter();
  const { user } = useAuth();
  const [params, setParams] = useState<ListPagesRequest>({
    limit: DEFAULT_PAGE_LIMIT,
    offset: 0,
    include_deleted: false,
    sort: 'updatedAt',
    order: 'desc',
    ...initialParams,
  });
  const portalPath = params.path;
  const isTrash = variant === 'trash';

  // The list-header "create page" button is hidden where it is redundant
  // or meaningless: trash, the member directory (`disableCreatePortal`),
  // the root all-pages list (same as the header button), and *another*
  // user's `/user/<name>/` namespace (you only create under your own).
  const segments = portalPath?.split('/').filter(Boolean) ?? [];
  const isOtherUserNamespace = segments[0] === 'user' && !!segments[1] && segments[1] !== user?.username;
  const mayCreateHere = !isTrash && !disableCreatePortal && !!portalPath && portalPath !== '/' && !isOtherUserNamespace;

  const read = usePageList(params);
  const { isLoading } = read;
  // The portal carries its own comment box, so it is kept on screen as a Page is.
  const hold = useHeldThroughMove(user?.id ?? null, portalPath, !read.error && read.data?.portalPage ? read.data : null, unsent);
  const data = hold.held ?? read.data;
  const error = hold.held ? null : read.error;
  // While a move is changing this folder, nothing here offers to create.
  const moveRunningHere = useIsMoveRunningAt(user?.id ?? null, portalPath);
  const showCreateButton = mayCreateHere && !moveRunningHere;

  // A portal opened at a past revision carries that old version in `revision`,
  // so whether the Markdown editor may be offered is judged from the portal's
  // CURRENT revision, fetched only for that view (empty params keep the query
  // disabled). Called before the early returns to keep the hook order stable.
  const listedPortalPage = isTrash ? undefined : (data?.portalPage as PageWithRevision | undefined);
  const isViewingPastPortalRevision = isStalePageRevision(listedPortalPage);
  const currentPortalQuery = usePage({ page_id: isViewingPastPortalRevision && listedPortalPage ? listedPortalPage._id : undefined });
  // Whether the portal body may be edited, or the viewer's own draft portal continued. A draft is never the rendered
  // portal; an own draft portal carries its current revision, so its kind is known without another fetch.
  const listedPortalIsDraft = listedPortalPage?.status === PageStatusEnum.DRAFT;
  const canEditPortalBody = useCanEditPageBodyInWeb(
    listedPortalIsDraft ? null : (listedPortalPage?._id ?? null),
    listedPortalIsDraft ? undefined : isViewingPastPortalRevision ? currentPortalQuery.page : listedPortalPage,
  );
  const canContinueDraftPortal = useCanEditPageBodyInWeb(
    listedPortalIsDraft ? (listedPortalPage?._id ?? null) : null,
    listedPortalIsDraft ? listedPortalPage : undefined,
  );

  // The listing hides a portal the caller may not read, the same as an absent one; only the page read tells the
  // two apart (403 vs 404). Asked only once the listing shows no Page of its own at the path.
  const probesPortalRead = !isTrash && !disableCreatePortal && !!portalPath && portalPath !== '/' && !!data && !data.portalPage && !data.contentPage;
  const portalRead = usePage({ path: probesPortalRead ? portalPath : undefined });

  // Scroll-spy for the portal body's TOC rail. Computed before the early
  // returns so the hook order stays stable; the source is the raw portal
  // document (independent of the draft/render gating below), and it no-ops
  // when there is no portal / no headings.
  const portalToc = (isTrash ? undefined : (data?.portalPage as PageWithRevision | undefined))?.revision?.meta?.toc ?? EMPTY_TOC;
  const activeTocId = useTocScrollSpy(portalToc);

  const handlePageChange = (offset: number) => {
    setParams((prev) => ({ ...prev, offset }));
    // Scroll to top when page changes
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  // Changing the sort resets to the first page — the offset into the old
  // ordering is meaningless under the new one.
  const handleSortChange = (next: { sort: ListPagesRequest['sort']; order: ListPagesRequest['order'] }) => {
    setParams((prev) => ({ ...prev, ...next, offset: 0 }));
  };

  if (isLoading || portalRead.isLoading) {
    return (
      <div role="status" aria-live="polite" aria-label={m['page_list.loading']()} className="space-y-6">
        <Card className="gap-0 overflow-hidden py-0" aria-hidden>
          <div className="space-y-3 p-6">
            <div className="h-3 w-20 animate-pulse rounded bg-muted" />
            <div className="h-8 w-2/3 animate-pulse rounded bg-muted" />
            <div className="h-4 w-full animate-pulse rounded bg-muted" />
          </div>
        </Card>
        <PageRowsSkeleton />
      </div>
    );
  }

  if (error) {
    return <ErrorAlert message={m['page_list.failed_to_load']()} />;
  }

  // A Page stands at this path but the caller may not read it: no folder view, no child rows, nothing to create.
  if (portalRead.notGranted) {
    return <PageReadForbidden />;
  }

  // Whether the listed path is free to create a portal at (or portalize into). A redirect stub the caller may
  // follow is never handed back as `portalPage`, so only the listing's own answer can say the path is taken;
  // until a listing answer says it is free, nothing offers to create there.
  const portalPathFree = data?.portalPathOccupied === false;

  // Resolve the portal document to actually render. A draft portal is
  // never rendered as the portal card (it has no committed revision —
  // it showed a perpetual "Rendering…"); trash subtrees never render a
  // portal either (the server forces portalPage=null, but suppress here
  // too so the legacy isTrashPage UI is preserved).
  const rawPortalPage = isTrash ? undefined : (data?.portalPage as PageWithRevision | undefined);
  const isDraftPortal = rawPortalPage?.status === PageStatusEnum.DRAFT;
  const portalPage = rawPortalPage && !isDraftPortal ? rawPortalPage : undefined;

  // A draft portal the *current user* started: surface a "portal in
  // progress" header with a "continue editing" CTA into its draft editor.
  // Drafts created by someone else (only visible to admins, RFC-0004)
  // fall through to the normal "Create Portal" CTA — they aren't the
  // viewer's to continue.
  const portalCreatorId = typeof rawPortalPage?.creator === 'string' ? rawPortalPage.creator : rawPortalPage?.creator?._id;
  const ownDraftPortalId = isDraftPortal && user && portalCreatorId === user.id ? rawPortalPage?._id : undefined;

  // §4 — a portal path (`/foo/`) with no portal document of its own, but a
  // content page at the stripped path (`/foo`): the server surfaces it as
  // `contentPage` so we can offer "portalize this page" instead of "Create
  // Portal". Mutually exclusive with `portalPage` (the server only sets one).
  const contentPage = !portalPage ? ((data?.contentPage as PageWithRevision | undefined) ?? undefined) : undefined;

  // When `?revision_id=` opened the portal document at a past revision, the
  // server rewinds `portalPage.revision` to that version and keeps the latest
  // in `latestRevision`. Mirror the normal-page stale judgement
  // (page-view.tsx) so the portal gets the same "this version" warning banner
  // + one-click "revert to this version" button.
  const isStalePortalRevision = isStalePageRevision(portalPage);

  // The content page at the stripped path (`/foo`) is not under `/foo/`, but
  // it is the page the folder is named after: left out, it is missing from
  // the very list people open to find it. It is pinned to the top of the
  // first page of results — where the sidebar lists it under `foo/` too.
  //
  // `hasRows` implies `data` is present (the rows came from it), so the
  // rows section below can read `data.pager` without a guard.
  const pinnedContentPage = contentPage && data?.pager.offset === 0 ? [contentPage] : [];
  const pages = [...pinnedContentPage, ...(data?.pages ?? [])];
  const hasRows = !!data && pages.length > 0;

  const body = (
    <div className="space-y-6">
      {hold.ended && portalPath && <PageMovedNotice move={hold.ended} path={portalPath} />}
      {/* --- Header block --- */}
      {portalPage ? (
        // Portal document — its own body + page-level actions (rename /
        // delete / like / bookmark / watch / access) come from PortalHeader,
        // so the portal can be operated exactly like a normal page.
        <div>
          {isStalePortalRevision && portalPage.revision?._id && (
            <div className="mb-6">
              <StaleRevisionBanner
                pagePath={portalPage.path}
                pageId={portalPage._id}
                revisionId={portalPage.revision._id}
                dateKnown={portalPage.revision.dateKnown}
              />
            </div>
          )}
          <PortalHeader page={portalPage} onEdit={canEditPortalBody ? () => router.push(`/_edit?page_id=${encodeURIComponent(portalPage._id)}`) : undefined} />
          <div className="mt-6">
            {/* The portal body's own leading heading is the page title.
                Only when it has none do we name the folder ourselves so
                the portal is never titleless. */}
            {!leadsWithH1(portalPage.revision?.renderedAst) && (
              <h1 className="mb-4 text-3xl font-bold leading-tight tracking-tight">{getPortalTitle(portalPage.path)}</h1>
            )}
            <PageContent page={portalPage} />
          </div>
        </div>
      ) : contentPage && portalPath ? (
        // §4 — content lives at the stripped path: no "Create Portal"
        // (that would create a second doc at `/foo/`), no folder rename
        // (ambiguous while a content page sits here). Instead, a portalize
        // banner sits in the portal-body slot offering to move `/foo` →
        // `/foo/`. RFC-0020 — suppressed for an artifact content page: what
        // an artifact body means at the portal position is undefined, same
        // as the menu's own Portalize item.
        <div>
          <PortalFallbackHeader path={portalPath} showCreatePortal={false} />
          {contentPage.contentType !== 'artifact' && portalPathFree && (
            <div className="mt-6">
              <PortalizeBanner
                page={contentPage}
                title={m['page_list.portalize_banner_title']()}
                description={<ContentPageSentence path={contentPage.path} />}
              />
            </div>
          )}
        </div>
      ) : (
        portalPath && (
          <PortalFallbackHeader
            path={portalPath}
            showCreatePortal={portalPathFree && !moveRunningHere && !isTrash && !ownDraftPortalId && !disableCreatePortal}
            draftPortalId={disableCreatePortal ? undefined : ownDraftPortalId}
            canContinueDraft={canContinueDraftPortal}
            // A portal-less folder can still be renamed (moving its whole
            // subtree). Same gating as the create-page button: own, non-root,
            // non-trash, non-reserved namespace.
            // Not gated on a running move: the rename dialog that follows it lives in this menu.
            renamable={mayCreateHere}
            // A policy anchors on a Page, so a folder with no page of its own has nothing to set access on.
            explainAccess={!isTrash && portalPath !== '/'}
          />
        )
      )}

      {/* --- Portal meta (comments / backlinks / attachments) --- */}
      {/* A compact chip row ABOVE the list (the list can be long, so these
          page-level affordances would be lost below it). Portal-only — the
          comments/backlinks/attachments belong to the portal document. */}
      {portalPage && <PortalMetaBar page={portalPage} />}

      {/* --- Children block (always rendered) --- */}
      {hasRows ? (
        <section className="space-y-2">
          <PageListSectionHeader
            label={formatPageCount(pages.length, data.pager)}
            labelAction={showCreateButton && portalPath && <CreatePageListButton path={portalPath} />}
            action={!isTrash && <PageSortMenu sort={params.sort} order={params.order} onChange={handleSortChange} />}
          />
          <PageRowsCard pages={pages} variant={variant} />
          <Pagination pager={data.pager} limit={params.limit} onPageChange={handlePageChange} />
        </section>
      ) : (
        // No child pages. Surface "no pages" + a "create page" CTA so an
        // empty list / portal still offers a way to add the first page
        // under it. The CTA follows the same gating as the list-header
        // button (trash / root / member dir / other-user namespace hide it),
        // and a failed fetch (`!data`) shows the empty card without a CTA.
        <PageListEmptyCard
          message={moveRunningHere ? m['page.move_running_title']() : isTrash ? m['page_list.empty_trash']() : m['page_list.empty_default']()}
          action={data && showCreateButton && portalPath ? <CreatePageCtaButton path={portalPath} /> : undefined}
        />
      )}
    </div>
  );

  // A portal renders a body with headings, so it gets the same full-width
  // 3-column shell + right-rail TOC as a normal page. Every other listing
  // (plain folder / trash / root / member dir) has no body, so it stays in
  // the centered column.
  if (portalPage) {
    return (
      <PageTocColumns toc={portalToc} activeTocId={activeTocId} railActions={<CopyPageMarkdownButton key={portalPage._id} page={portalPage} />}>
        {body}
      </PageTocColumns>
    );
  }
  return body;
}

/**
 * §4 portalize-banner body: the localised "a page exists at {path}" sentence
 * with the path rendered as a link to that content page, so the user can jump
 * straight to it (it is otherwise unreachable from the `/foo/` listing). The
 * sentence is split around `{path}` so the link sits inside the localised
 * string regardless of word order.
 */
function ContentPageSentence({ path }: { path: string }) {
  const sentence = m['page_list.portalize_banner_body']({ path });
  const [before, after = ''] = sentence.split(path);
  return (
    <>
      {before}
      <Link href={pagePathToHref(path)} className="font-medium text-foreground underline underline-offset-2 hover:opacity-80">
        {path}
      </Link>
      {after}
    </>
  );
}

/**
 * Header shown when listing children of a path that has no (renderable)
 * portal document of its own (e.g. `/foo/` exists implicitly because
 * `/foo/bar` does). Mirrors the breadcrumb + title block PageHeader
 * provides for a real page.
 *
 * Right-side action depends on state:
 *   - `draftPortalId` set → the current user already has a draft portal
 *     in progress here; show a "portal in progress" caption + a
 *     "Continue editing" CTA into its draft editor.
 *   - else `showCreatePortal` → a "Create Portal" action + a "What is
 *     Portal?" help dialog (the legacy `page_list.html` side button).
 *     Suppressed for the trash variant.
 */
function PortalFallbackHeader({
  path,
  showCreatePortal = false,
  draftPortalId,
  canContinueDraft = true,
  renamable = false,
  explainAccess = false,
}: {
  path: string;
  showCreatePortal?: boolean;
  draftPortalId?: string;
  /** False when the draft's body is an artifact: the notice stays, the editor entry point goes. */
  canContinueDraft?: boolean;
  renamable?: boolean;
  explainAccess?: boolean;
}) {
  const router = useRouter();
  const title = getPortalTitle(path);
  // Trailing slash + folder icon mark this view as "the children of a
  // folder", separating it visually from a real page view (which has
  // neither). The breadcrumb above already encodes the full path, so
  // we drop the redundant `<p>{path}</p>` row that used to sit here.
  const isRoot = path === '/';
  return (
    <div className="border-b pb-4">
      {/* No portal document here yet — the "Create Portal" CTA + folder
          title already say "this is a folder without a portal", so the
          PORTAL chip (reserved for an actual portal document) is omitted. */}
      <PortalOverline path={path} />
      <div className="mt-3 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 max-w-full">
          <h1 className="text-2xl sm:text-3xl font-bold flex items-start gap-2">
            <Folder className="mt-0.5 h-6 w-6 sm:mt-1 sm:h-7 sm:w-7 text-muted-foreground shrink-0" aria-hidden="true" />
            <span className="min-w-0 wrap-anywhere">
              {title}
              {!isRoot && '/'}
            </span>
          </h1>
          {draftPortalId && <p className="mt-1 text-sm text-muted-foreground">{m['page_list.portal_draft_notice']()}</p>}
        </div>
        {draftPortalId ? (
          canContinueDraft && (
            <Button size="sm" className="ml-auto shrink-0" onClick={() => router.push(draftEditHref(draftPortalId))}>
              <Pencil className="mr-1 h-4 w-4" />
              {m['page_list.continue_portal_draft']()}
            </Button>
          )
        ) : (
          // Layout: [?] [Create Portal] [⋮]. The help icon sits left of the
          // CTA it explains; the overflow menu (rename) takes the conventional
          // far-right slot.
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {showCreatePortal && <PortalHelpButton />}
            {showCreatePortal && <CreatePortalButton path={path} />}
            {explainAccess && <PageAccessEntry kind="folder" createPortal={showCreatePortal && <CreatePortalButton path={path} />} />}
            {renamable && <FolderActionsMenu path={path} />}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * "Create Portal" button, shown when the current folder path has no portal
 * document yet. Routes to the standard create flow at the portal path (the
 * path already ends with `/`, which is exactly what makes the resulting page a
 * portal — see `Page.isPortalPath`).
 */
function CreatePortalButton({ path }: { path: string }) {
  const router = useRouter();
  // The portal page lives at the trailing-slash path itself. `normalizePath`
  // on the API side preserves the trailing slash, so `/_edit?path=/foo/`
  // creates the portal for `/foo/`.
  const portalPath = path.endsWith('/') ? path : `${path}/`;
  return (
    <Button size="sm" onClick={() => router.push(`/_edit?path=${encodeURIComponent(portalPath)}`)}>
      <Plus className="mr-1 h-4 w-4" />
      {m['page_list.create_portal']()}
    </Button>
  );
}

/** "What is Portal?" help dialog (the legacy `page_list.html` side button). */
function PortalHelpButton() {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={m['page_list.what_is_portal']()} title={m['page_list.what_is_portal']()}>
          <HelpCircle className="h-4 w-4 text-muted-foreground" />
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Compass className="h-5 w-5 text-primary" />
            {m['page_list.portal_help_title']()}
          </DialogTitle>
          <DialogDescription>{m['page_list.portal_help_intro']()}</DialogDescription>
        </DialogHeader>
        <ul className="list-disc space-y-2 pl-5 text-sm text-muted-foreground">
          <li>{m['page_list.portal_help_point_path']()}</li>
          <li>{m['page_list.portal_help_point_usage']()}</li>
          <li>{m['page_list.portal_help_point_optional']()}</li>
        </ul>
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline">{m['page_list.portal_help_close']()}</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Overflow menu for a portal-less folder. Currently just "Rename" — opens the
 * shared RenameDialog in folder mode (a path-based subtree move, since the
 * folder has no page document of its own).
 */
function FolderActionsMenu({ path }: { path: string }) {
  const [isRenameOpen, setIsRenameOpen] = useState(false);
  const folderPath = path.endsWith('/') ? path : `${path}/`;
  return (
    <>
      <DropdownMenu onOpenChange={(open) => open && RenameDialog.preload()}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" aria-label={m['page.action_more']()} className="text-muted-foreground hover:text-foreground">
            <MoreHorizontal className="h-4 w-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => setIsRenameOpen(true)}>
            <MoveRight className="mr-2 h-4 w-4" />
            {m['page.action_rename']()}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <RenameDialog folderPath={folderPath} open={isRenameOpen} onOpenChange={setIsRenameOpen} />
    </>
  );
}
