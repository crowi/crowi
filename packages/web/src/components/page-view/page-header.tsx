'use client';

import type { PageWithRevision, TocEntryResponse } from '@crowi/api-contract';
import { PageStatusEnum } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { ArrowUp, Edit2, LayoutFreeform } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Breadcrumb } from '@/components/breadcrumb';
import { PageAccessEntry, usePageAccessEntry } from '@/components/editor/page-access-entry';
import { GrantChip } from '@/components/grant-chip';
import { KindTag } from '@/components/kind-tag';
import { PageGrantControl } from '@/components/page-grant-control';
import { SidebarFlyoutTrigger } from '@/components/page-sidebar/sidebar-flyout';
import { Button } from '@/components/ui/button';
import { isLinkOnlyGrant, isPrivateGrant } from '@/lib/page-grant';
import { pageDisplayName } from '@/lib/page-path';
import { useAuth } from '@/lib/use-auth';
import { usePageGrantControl } from '@/lib/use-page-grant-control';
import type { UsePresenceResult } from '@/lib/use-presence';
import { useMeasuredHeight, useStickyHeader } from '@/lib/use-sticky-header';
import { useMediaQuery } from '@/lib/use-media-query';
import { useWideViewport } from '@/lib/use-wide-viewport';
import { cn } from '@/lib/utils';
import { BookmarkButton } from './bookmark-button';
import { CopyPageMarkdownButton } from './copy-page-markdown-button';
import { LikeButton } from './like-button';
import { LinkSharePopover } from './link-share-popover';
import { LivePresenceRow } from './live-presence-row';
import { MetaChipRow } from './meta-chip-row';
import { MobilePresenceCard } from './mobile-presence-card';
import { PageActionsMenu } from './page-actions-menu';
import { PageTocMenu } from './page-toc-menu';
import { focusMainContent, isFocusTarget } from '@/lib/use-route-focus';
import { useReadingWidth } from './reading-width-provider';
import { ReadingWidthToggle } from './reading-width-toggle';
import { WatchButton } from './watch-button';

interface PageHeaderProps {
  page: PageWithRevision;
  onEdit?: () => void;
  showActions?: boolean;
  /**
   * `false` hides the restructured meta-chip row (author / timestamp /
   * like / view / comment / backlink chips). Used by /user/<username>
   * covers where the chips would be noise.
   */
  showMeta?: boolean;
  /**
   * `false` hides the H1 title row (used by /user/<username>: the
   * cover above already names the user, and the page title would
   * just echo the URL basename).
   */
  showTitle?: boolean;
  /**
   * RFC-0005 live presence row above the title. Defaults on for the
   * live page view; callers rendering a stale revision / deleted page
   * / user cover pass `false` — presence is only meaningful for the
   * page someone is actually reading right now.
   */
  showPresence?: boolean;
  /**
   * The result of `usePresence(pageId)`, hoisted to the PageView so a
   * single `/presence` WebSocket is shared across the expanded / compact
   * header rows (feature-live-page-content-sync lift). Optional because
   * the deleted-page and user-cover hosts render PageHeader without
   * presence (they pass `showPresence` false, so the row is never shown);
   * only the live view supplies it. The `LivePresenceRow` gate narrows
   * `undefined` away before rendering.
   */
  presence?: UsePresenceResult;
  /**
   * `false` opts out of the sticky / compact behaviour — the header
   * renders inline in its expanded form and no fixed overlay is
   * mounted. Used by the deleted-page and user-cover hosts where
   * pinning a header makes no sense.
   */
  sticky?: boolean;
  /**
   * The page column also spans the empty TOC rail (an artifact page — see
   * `page-view.tsx`), so the compact bar widens to the same right edge.
   */
  wide?: boolean;
  /**
   * Page TOC + its shared scroll-spy active id. Used to render the
   * collapsed `PageTocMenu` ("目次" popover) in the header when the
   * right-rail TOC is hidden (< 1280px). Omitted by non-page hosts
   * (deleted page / user cover) — the menu then never renders.
   */
  toc?: TocEntryResponse[];
  activeTocId?: string | null;
  /**
   * The page is shown as a read-only view (an old revision, a live-sync snapshot of an earlier version), so the
   * visibility chip stays a plain label.
   */
  grantReadOnly?: boolean;
  /**
   * `isFetching` / `isError` of the `usePage` query the host renders this page from. Without it the header cannot
   * tell a settled page from a refreshing one, so the visibility chip stays a plain label.
   */
  pageQueryStatus?: { isFetching: boolean; isError: boolean };
  /**
   * The page sits in a `PageTocColumns` that opted in to the full-width
   * reading mode: the width toggle is drawn and the TOC / copy affordances
   * follow the applied width. Off for every other host.
   */
  readingWidthEnabled?: boolean;
}

function getPageTitle(path: string): string {
  if (path === '/') return 'Home';
  return pageDisplayName(path) || 'Untitled';
}

export function PageHeader({
  page,
  onEdit,
  showActions = false,
  showMeta = true,
  showTitle = true,
  showPresence = false,
  sticky = false,
  wide = false,
  toc = [],
  activeTocId = null,
  presence,
  grantReadOnly = false,
  pageQueryStatus,
  readingWidthEnabled = false,
}: PageHeaderProps) {
  const { isAuthenticated, user } = useAuth();
  const { preference } = useReadingWidth();

  // feature-mobile-presence-card — the header's mobile and desktop
  // presence surfaces are DIFFERENT DOM (not one tree styled two ways),
  // and RFC-0005 round 3 requires the pre-title row to be absent — not
  // merely `display: none` — below 768px. So the split is a real
  // conditional render keyed off a live `md`-breakpoint subscription.
  const isWide = useWideViewport();
  // The right rail (TOC + copy) is back from 1280 whenever the full width is
  // not the applied layout; the header TOC popover then has nothing to add.
  const hasRail = useMediaQuery('(min-width: 1280px)');
  // The full width only applies from 768 up (see `globals.css`).
  const fullApplied = readingWidthEnabled && preference === 'full' && isWide;

  // feature-mobile-presence-card — `true` while the mobile presence
  // card's self-only collapse animation is in flight. Freezes
  // `useStickyHeader`'s compact threshold to the transition-start `H`
  // (below) so the animating slot's own reflow can't flip `compact`
  // mid-animation.
  const [cardTransitioning, setCardTransitioning] = useState(false);

  // ── Sticky-header machinery ───────────────────────────────────────────
  // `H` — the expanded header's flow height — is measured off the
  // expanded layout wrapper below. It is the ONE number that keeps
  // document flow constant across the expanded⇄compact toggle:
  //
  //   • while compact, the visible header is `position: fixed` (out of
  //     flow) and a placeholder of exactly `H` fills its former slot,
  //     so the main content never moves;
  //   • the compact trigger is `scrollY >= H` — and because flow (hence
  //     `scrollY`) is constant across the toggle, the trigger cannot
  //     feed back on itself. No flicker at the boundary.
  //
  // The expanded wrapper stays in normal flow at its natural width in
  // every state, so the ResizeObserver measures the same `H` whether or
  // not the page is compacted — the toggle never disturbs `H`.
  const { ref: measureRef, height: expandedHeight } = useMeasuredHeight();
  const { compact: scrolled } = useStickyHeader(expandedHeight, cardTransitioning);
  const compact = sticky && scrolled;

  // feature-mobile-presence-card — forceClose/focus-handoff contract:
  // when the header compacts, the (still-mounted, now `inert`) expanded
  // subtree's portaled overlays (LinkSharePopover, PageActionsMenu's
  // dotmenu AND its rename/portalize/delete/share Dialogs, MetaChipRow's
  // likers/seen-by Dialogs, LivePresenceRow's desktop popover, expanded
  // PageTocMenu, the mobile card's own viewer Sheet) all force-close, and
  // — if focus was inside
  // that subtree — it moves to the compact bar's scroll-to-top button
  // (the one control guaranteed to exist whenever `compact` is true)
  // BEFORE the placeholder's `inert` strands it. `inert` on an ancestor
  // does not itself relocate focus (only blurs it), so this is required,
  // not cosmetic.
  const scrollTopButtonRef = useRef<HTMLButtonElement>(null);
  const headerRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!compact) return;
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    if (active instanceof HTMLElement && measureRef.current?.contains(active)) {
      scrollTopButtonRef.current?.focus();
    }
    // Both refs are `useRef` objects with a stable identity, so `compact`
    // is the only dependency that can actually re-run this.
  }, [compact, measureRef]);

  // Reverse handoff: a width change re-measures the expanded header and can
  // drop the compact bar in the same breath, deleting the control the reader
  // just used. The ref callback's cleanup runs before the node leaves the
  // DOM, which is the last moment `activeElement` still points inside it.
  const compactHadFocusRef = useRef(false);
  const compactBarRef = useCallback((node: HTMLDivElement | null) => {
    if (node === null) return;
    return () => {
      if (node.contains(document.activeElement)) compactHadFocusRef.current = true;
    };
  }, []);
  // Only an unmount that follows a width change is handed over; un-compacting
  // by scrolling back up (e.g. after the scroll-to-top button) is not.
  const widthChangedRecentlyRef = useRef(false);
  const previousPreferenceRef = useRef(preference);
  useLayoutEffect(() => {
    if (previousPreferenceRef.current === preference) return;
    previousPreferenceRef.current = preference;
    widthChangedRecentlyRef.current = true;
    const timer = window.setTimeout(() => {
      widthChangedRecentlyRef.current = false;
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [preference]);
  useLayoutEffect(() => {
    if (compact || !compactHadFocusRef.current) return;
    compactHadFocusRef.current = false;
    if (!widthChangedRecentlyRef.current) return;
    const toggle = headerRef.current?.querySelector<HTMLElement>('[data-reading-expanded-header] [data-reading-width-toggle]');
    if (isFocusTarget(toggle ?? null)) toggle?.focus({ preventScroll: true });
    else focusMainContent();
  }, [compact]);

  // `presence` is supplied by the PageView (single hoisted `usePresence`
  // call → one shared `/presence` WebSocket for the expanded + compact
  // rows). Hosts that don't show presence (deleted page / user cover)
  // omit it; the `LivePresenceRow` / `MobilePresenceCard` gates below
  // narrow it before use.

  const isLiked = page.isLiked;
  // Separate "link-only" (RESTRICTED — anyone with the URL can view)
  // from "private" (SPECIFIED / OWNER — listed users only) so the
  // header reflects the actual sharing posture instead of collapsing
  // both into one Lock icon.
  const { showLegacyGrant } = usePageAccessEntry();
  const isLinkOnly = showLegacyGrant && isLinkOnlyGrant(page.grant);
  const isPrivate = showLegacyGrant && isPrivateGrant(page.grant);
  // Drafts (creator-only, unpublished) hide the social interactions
  // — like / watch / bookmark / link-share have no audience yet. The
  // dotmenu and edit button stay so the creator can still operate on
  // the draft.
  const isDraft = page.status === PageStatusEnum.DRAFT;
  const isArtifact = page.revision?.contentType === 'artifact';

  // Whether the visibility chip may open a menu. The top page is fixed to public under legacy authority and a
  // deleted / redirect / old-revision view is read-only; everything else is the controller's call.
  const grantOperable =
    isAuthenticated && pageQueryStatus != null && !grantReadOnly && page.status !== PageStatusEnum.DELETED && !page.redirectTo && page.path !== '/';
  const grantControl = usePageGrantControl({
    page,
    actorId: user?.id ?? null,
    authorityMode: showLegacyGrant ? 'legacy' : null,
    enabled: grantOperable,
    isPageRefreshing: pageQueryStatus?.isFetching ?? false,
    isPageError: pageQueryStatus?.isError ?? false,
  });
  // The chip stays mounted (disabled, not swapped for a span) while the page refreshes so a successful save does
  // not unmount the trigger the user just used.
  const renderLegacyGrant = (slot: 'expanded' | 'compact') => {
    if (!showLegacyGrant) return null;
    if (grantOperable) {
      return (
        <PageGrantControl
          controller={grantControl}
          appearance="chip"
          active={slot === 'compact' || !compact}
          forceClose={slot === 'expanded' && compact}
          focusFallbackRef={scrollTopButtonRef}
        />
      );
    }
    return page.grant != null && (isLinkOnly || isPrivate) ? <GrantChip grant={page.grant} /> : null;
  };
  const expandedGrant = renderLegacyGrant('expanded');
  const compactGrant = compact ? renderLegacyGrant('compact') : null;
  const pageTitle = getPageTitle(page.path);

  const editButton = onEdit && (
    <Button variant="ghost" size="sm" onClick={onEdit} className="shrink-0 text-muted-foreground hover:text-foreground">
      <Edit2 className="h-4 w-4 mr-1" />
      {m['page.action_edit']()}
    </Button>
  );

  const editIconButton = onEdit && (
    <Button
      variant="ghost"
      size="icon-sm"
      onClick={onEdit}
      aria-label={m['page.action_edit']()}
      title={m['page.action_edit']()}
      className="shrink-0 text-muted-foreground hover:text-foreground"
    >
      <Edit2 className="h-4 w-4" />
    </Button>
  );

  // Collapsed TOC button shown only below the right-rail breakpoint
  // (< 1280px). `compact` shrinks the trigger to fit the sticky bar's
  // 60px presence row. `PageTocMenu` itself no-ops for a sub-2-entry
  // TOC, but we gate here too so the wrapper span isn't emitted for
  // heading-light pages. `forceCloseMenu` force-closes an EXPANDED-subtree
  // instance when the header compacts (see the forceClose contract note
  // above) — omitted for the compact-bar instance, which remounts fresh
  // every time it appears and so never carries stale open state.
  const renderTocMenu = (compactSize: boolean, forceCloseMenu = false) =>
    toc.length >= 2 && (
      <span data-reading-toc-control="" className={cn(!fullApplied && 'min-[1280px]:hidden')}>
        <PageTocMenu
          // A width change recreates just this popover, closed.
          key={readingWidthEnabled ? preference : undefined}
          toc={toc}
          activeId={activeTocId}
          compact={compactSize}
          forceClose={forceCloseMenu}
          available={!readingWidthEnabled || fullApplied || !hasRail}
        />
      </span>
    );
  // The rail's copy button is gone in the full width; a past revision has no
  // dotmenu (`showActions` false), so the header carries the copy action.
  const showHeaderCopy = fullApplied && !showActions && !isArtifact && (page.revision?.body ?? '').length > 0;
  // One expanded-subtree instance (its own `open` state) — it lands in
  // EITHER the wide presence+TOC row or the narrow TOC-only row, never
  // both: those two are mutually exclusive by `isWide` below, not by CSS.
  const tocMenuExpanded = renderTocMenu(false, compact);
  const tocMenuCompact = renderTocMenu(true);

  // The expanded layout. Rendered inside the measurement wrapper, which
  // is always in normal flow at its natural width — so `H` is stable.
  // While compact this wrapper is visually hidden (but still occupies
  // flow) and the fixed compact bar is shown on top of the placeholder.
  const expandedHeader = (
    <div className="space-y-5" data-testid="page-header-expanded">
      {/* Breadcrumb + action buttons. On mobile they stack vertically —
          side by side they overflow the viewport (the action group is
          `shrink-0`); from `md` up they share one row. */}
      <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between md:gap-4 min-h-9">
        <Breadcrumb path={page.path} />

        {/* Action group. Mobile renders `chip → like → edit → dotmenu`
            here (the title row is intentionally bare); md+ goes back to
            the icon-button toolbar (chip + edit live next to the title
            on md+, watch / bookmark / link surface as own buttons). */}
        <div className="flex items-center gap-2 md:gap-1 shrink-0 self-end md:self-auto">
          {!isWide && expandedGrant}
          {!isDraft && isAuthenticated && <LikeButton pageId={page._id} isLiked={isLiked} />}
          {!isDraft && isAuthenticated && (
            <span className="hidden md:inline-flex">
              <WatchButton pageId={page._id} />
            </span>
          )}
          {!isDraft && (
            <span className="hidden md:inline-flex">
              <BookmarkButton pageId={page._id} />
            </span>
          )}
          {!isDraft && (
            <span className="hidden md:inline-flex">
              <LinkSharePopover page={page} forceClose={compact} />
            </span>
          )}
          <PageAccessEntry kind="page" pageId={page._id} pagePath={page.path} deleted={page.status === PageStatusEnum.DELETED} forceClose={compact} />
          {showHeaderCopy && (
            <span className="hidden md:inline-flex">
              <CopyPageMarkdownButton key={page._id} page={page} />
            </span>
          )}
          {readingWidthEnabled && <ReadingWidthToggle />}
          {editButton && <span className="md:hidden">{editButton}</span>}
          {showActions && (
            <>
              <span className="md:hidden">
                <PageActionsMenu page={page} compact isAuthenticated={isAuthenticated} forceClose={compact} />
              </span>
              <span className="hidden md:inline-flex">
                <PageActionsMenu page={page} isAuthenticated={isAuthenticated} forceClose={compact} />
              </span>
            </>
          )}
        </div>
      </div>

      {/* feature-mobile-presence-card — the pre-title presence/TOC row is
          now DESKTOP-ONLY, and gated in JS (`isWide`) rather than by
          `display`. RFC-0005 round 3 requires it to not be RENDERED below
          768px: the pre-fix code kept the row mounted on every viewport
          whenever `showPresence && isAuthenticated` and hid only its
          `LivePresenceRow` grandchild, so mobile still paid the row's
          reserved height + `space-y-5` rhythm margin with nobody else
          present. `hidden md:flex` would fix the pixels, but the row (and
          a `LivePresenceRow` that mobile never shows) would still mount,
          run effects and hold state — so the gate is a real conditional
          render, with the responsive classes kept as belt-and-braces for
          the single pre-hydration commit where `isWide` is still the SSR
          default. Mobile's live presence lives in `MobilePresenceCard`
          after `MetaChipRow` below; this row keeps ONLY the unchanged
          desktop avatar-strip + TOC pairing. */}
      {isWide
        ? ((showPresence && isAuthenticated) || tocMenuExpanded) && (
            <div className="hidden md:flex items-center gap-2" data-testid="presence-toc-row-desktop">
              <div className="min-w-0 flex-1">
                {showPresence && isAuthenticated && presence && <LivePresenceRow presence={presence} forceClose={compact} />}
              </div>
              {tocMenuExpanded}
            </div>
          )
        : /* Narrow viewports: no presence here at all. When the TOC menu
             is needed at this width it gets a row of its own, in the same
             "before the title" position. */
          tocMenuExpanded && (
            <div className="flex items-center justify-end md:hidden" data-testid="presence-toc-row-mobile">
              {tocMenuExpanded}
            </div>
          )}

      {showTitle ? (
        <div className="space-y-2">
          {isArtifact && (
            <div className="flex">
              <KindTag icon={LayoutFreeform} label={m['page.artifact.kind_label']()} />
            </div>
          )}
          {/* Mobile stacks the chip + edit button onto their own row below
              the title and right-aligns them so the title gets the full
              width to wrap into; from `md` up everything sits on one row. */}
          <div className="flex flex-col gap-2 md:flex-row md:items-center md:gap-3">
            <h1 className="text-3xl md:text-[2.5rem] font-bold tracking-tight leading-[1.15] text-foreground md:flex-1 md:min-w-0">{pageTitle}</h1>
            {/* md+ only — mobile keeps the title row bare (chip + edit
                live next to the breadcrumb on mobile). */}
            <div className="hidden md:flex shrink-0 items-center justify-end gap-3 empty:hidden">
              {isWide && expandedGrant}
              {editButton}
            </div>
          </div>
        </div>
      ) : (
        ((isWide && expandedGrant) || onEdit) && (
          <div className="flex items-center justify-end gap-3">
            {isWide && expandedGrant}
            {editButton}
          </div>
        )
      )}

      {showMeta && <MetaChipRow page={page} forceClose={compact} />}

      {/* feature-mobile-presence-card — mobile-only live presence card,
          the mirror image of the `isWide` gate above: rendered only on
          narrow viewports, so its collapse animation / scroll
          compensation / sticky-threshold freeze never run on desktop
          (where the desktop strip owns presence and the AC requires the
          expanded header to be untouched). DOM order here is what the AC
          pins: title → author/updated → statistics chips → presence card
          → divider (rendered by the card itself, part of its own animated
          slot) → body content (owned by `PageView`, outside this
          component). */}
      {!isWide && showPresence && isAuthenticated && presence && (
        <MobilePresenceCard presence={presence} forceClose={compact} onTransitionStateChange={setCardTransitioning} />
      )}
    </div>
  );

  // Non-sticky hosts (deleted page / user cover): just the inline
  // expanded header, no compaction, no measurement consumers.
  //
  // The inline header sits in its own layer (`relative z-10`) above the
  // page body, which forms a `z-0` isolated stacking context: nothing the
  // body draws can paint over the header's controls. In the sticky form
  // the layer goes on the measured inline header only — on the `<header>`
  // root it would trap the fixed compact bar's `z-30` inside it.
  if (!sticky) {
    return (
      <header data-compact="false" className="relative z-10">
        <div ref={measureRef} data-reading-expanded-header="">
          {expandedHeader}
        </div>
      </header>
    );
  }

  return (
    <header ref={headerRef} data-compact={compact}>
      {/*
        Measurement wrapper. ALWAYS in normal flow at natural width, so
        the ResizeObserver always sees the true expanded height `H`.

        • Expanded: visible — this IS the page header.
        • Compact: kept in flow but `invisible` — it then doubles as the
          placeholder spacer (its height is, by construction, exactly
          `H`), so the main content's flow position is byte-identical
          whether expanded or compact. Compacting shifts NOTHING.

        Because the wrapper is never detached and never resized by the
        toggle, `scrollY` is constant across it — and the `scrollY >= H`
        trigger in `useStickyHeader` therefore cannot oscillate.

        `inert` (feature-mobile-presence-card) removes the whole subtree
        from focus / tab order / hit-testing once compact — it coexists
        with the pre-existing `aria-hidden`, which only covers the
        accessibility tree (a sighted keyboard user could otherwise still
        Tab into an invisible expanded control without `inert`). It does
        NOT by itself close a still-open Portal-rendered overlay owned by
        this subtree (LinkSharePopover / PageActionsMenu / LivePresenceRow
        popover / expanded PageTocMenu / the mobile card's viewer Sheet all
        portal to `document.body`, outside this subtree) — that is what
        each owner's own `forceClose={compact}` prop above handles.
      */}
      <div
        ref={measureRef}
        data-testid="sticky-header-placeholder"
        data-reading-expanded-header=""
        aria-hidden={compact}
        inert={compact}
        className={cn('relative z-10', compact && 'invisible')}
      >
        {expandedHeader}
      </div>

      {/* Compact header — a `position: fixed` bar, out of flow, shown
          only while compact. Showing / hiding it never moves any
          content. It sits below the `(auth)` app header (`z-40`) at
          `z-30`; the app header is not sticky, so by the time we are
          compacted (scrolled past `H`) the viewport top is free.

          compact layout = path-tail title + icon-only like/edit +
          dotmenu (watch / bookmark / link collapsed in) + presence row
          at compact size. */}
      {compact && (
        <div
          ref={compactBarRef}
          data-testid="page-header-compact"
          data-reading-compact-header=""
          className={cn(
            'fixed inset-x-0 top-0 z-30 h-[60px] bg-background shadow-header dark:shadow-none dark:border-b dark:border-border',
            'transition-[opacity,transform] duration-150 ease-out motion-reduce:transition-none',
          )}
        >
          {/* Match the (auth) layout content width / gutters so the
              compact header lines up with the article column. The bar
              is a fixed 60px tall; the title row and the (shrunken)
              presence row are vertically centred inside it. */}
          <div
            // From 1280 the article is part of a centred `content + rail`
            // pair and sits half a rail-plus-gap left of dead-centre until the
            // 1440 left spacer balances it again (see `PageTocColumns`, and
            // the shell tokens in globals.css). This bar is a
            // `fixed inset-x-0` overlay centring its own `max-w-4xl`, so it
            // has to repeat that shift or its title drifts right of the
            // article it labels. The rail column is there for every page in
            // that band — it carries the page actions even where there are
            // too few headings for a TOC — so the shift is unconditional.
            //
            // `wide` spans the article plus that rail from 1280: the pair is
            // dead-centre until 1440, then the left spacer pushes it right by
            // half a rail-plus-gap.
            className={cn(
              'crowi-reading-compact-row mx-auto flex h-full max-w-4xl flex-col justify-center gap-1 px-4',
              wide
                ? 'min-[1280px]:max-w-[calc(var(--shell-pair)+2rem)] min-[1440px]:translate-x-[var(--shell-rail-shift)]'
                : 'min-[1280px]:max-[1439px]:-translate-x-[var(--shell-rail-shift)]',
            )}
          >
            <div className="relative flex items-center gap-2">
              {/* Leading icons, hung out past the content gutter so the
                  title stays aligned with the article column. Positioned
                  rather than pulled by a negative margin so the hang sizes
                  itself: the group is one icon wider under 1440px, where
                  the sidebar control shows because the app header carrying
                  the other copy has scrolled away. Under `lg` the gutter is
                  too narrow to hang anything in without pushing it off the
                  left edge, so the group rejoins the flow and the title
                  gives up the width instead. */}
              <div className="crowi-reading-leading-controls flex shrink-0 items-center lg:absolute lg:top-1/2 lg:right-full lg:mr-2 lg:-translate-y-1/2">
                <SidebarFlyoutTrigger compact className="crowi-reading-sidebar-trigger" />
                <button
                  ref={scrollTopButtonRef}
                  type="button"
                  onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
                  aria-label={m['page.scroll_to_top']()}
                  className="shrink-0 rounded-full p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <ArrowUp className="h-4 w-4" />
                </button>
              </div>
              <h1 className="text-base md:text-lg font-semibold tracking-tight text-foreground flex-1 min-w-0 truncate">{pageTitle}</h1>
              {compactGrant}
              <div className="flex items-center gap-1 shrink-0">
                {!isDraft && isAuthenticated && <LikeButton pageId={page._id} isLiked={isLiked} iconOnly />}
                {editIconButton}
                {readingWidthEnabled && <ReadingWidthToggle compact />}
                {showActions && <PageActionsMenu page={page} compact isAuthenticated={isAuthenticated} />}
              </div>
            </div>
            {((showPresence && isAuthenticated) || tocMenuCompact) && (
              <div className="flex items-center gap-2">
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  {/* One presence surface per viewport, same `isWide` gate
                      as the expanded header: desktop keeps the unchanged
                      compact avatar strip, mobile gets the short `Live · N`
                      / neutral trigger. Never both — the AC forbids
                      double-showing presence in the 60px bar. */}
                  {showPresence &&
                    isAuthenticated &&
                    presence &&
                    (isWide ? <LivePresenceRow presence={presence} size="compact" /> : <MobilePresenceCard presence={presence} variant="compact" />)}
                </div>
                {tocMenuCompact}
              </div>
            )}
          </div>
        </div>
      )}
    </header>
  );
}
