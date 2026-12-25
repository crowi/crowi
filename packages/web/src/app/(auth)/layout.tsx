'use client';

import { useEffect, useId, useRef } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { LogOut } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { UserAvatar } from '@/components/user-avatar';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { useAuth } from '@/lib/use-auth';
import { ConnectionBanner } from '@/components/connection-banner';
import { ServerErrorModal } from '@/components/server-error-modal';
import { NotificationBell } from '@/components/notification-bell';
import { CreatePageButton } from '@/components/create-page/create-page-dialog';
import { useNotificationsSocket } from '@/lib/use-notifications-socket';
import { useConnection } from '@/lib/connection-context';
import { isReauthSuppressed, useReauthSuppressed } from '@/lib/session-reauth-context';
import * as m from '@paraglide/messages.js';
import { UserMenuItems } from '@/components/user-menu-items';
import { UserDropdownIdentity } from '@/components/user-dropdown-identity';
import { SiteBrand } from '@/components/site-brand';
import { LocaleSync } from '@/components/locale-sync';
import { ThemeSync } from '@/components/theme-sync';
import { RendererStylesheets } from '@/components/renderer-stylesheets';
import { buildLoginRedirectUrl } from '@/lib/login-redirect';
import { ConfidentialNotice } from '@/components/confidential-notice';
import { SearchFocusProvider } from '@/lib/search-focus-context';
import { GlobalSearchInput } from '@/components/search/global-search-input';
import { MobileSearch } from '@/components/search/mobile-search';
import { PageSidebar } from '@/components/page-sidebar/page-sidebar';
import { SidebarFlyoutProvider, SidebarFlyoutTrigger } from '@/components/page-sidebar/sidebar-flyout';
import { PluginReadinessBanner } from '@/components/admin/plugin-readiness-banner';
import { decodePagePathFromUrl } from '@/lib/page-path';
import { Toaster } from '@/components/ui/sonner';
import { MAX_VISIBLE_TOASTS } from '@/lib/notify';
import { MAIN_FOCUS_FRAME_CLASSNAME, useRouteFocus } from '@/lib/use-route-focus';
import { SkipLink } from '@/components/skip-link';
import { PageContentOverlayProvider } from '@/components/page-view/page-content-boundary';
import { ReadingWidthProvider } from '@/components/page-view/reading-width-provider';

// Routes whose nested layout escapes the centred column to fill the
// viewport (`w-screen`); the fixed left rail would overlap them, so the
// sidebar is suppressed there.
const FULL_BLEED_PREFIXES = ['/_edit', '/_history'];
// A feed's reading screen (not the builder) fills the viewport too, header row included.
const FEED_READER_ROUTE = /^\/_feeds\/(?!new$)[^/]+$/;

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const { user, isLoading, isAuthenticated, logout } = useAuth();
  const { state: connectionState } = useConnection();

  // The page sidebar lives at the (auth) shell level so its shared nav
  // links show on every page, not just wiki pages — it only collapses
  // its hierarchy tree on non-wiki routes (see PageSidebar). Full-bleed
  // routes (editor / history) opt out entirely.
  const sidebarPath = pathname === '/' ? '/' : decodePagePathFromUrl(pathname);
  const isFeedReader = FEED_READER_ROUTE.test(pathname);
  const showSidebar = !isFeedReader && !FULL_BLEED_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
  // While an inline-reauth-capable editor is mounted (or its modal is
  // open), both redirect routes below are suppressed so a session expiry
  // doesn't navigate away and throw the Y.Doc buffer out. The signal is
  // module-level because `SessionReauthProvider` is a *descendant* of
  // this layout, so a React Context can't flow upward — see
  // `session-reauth-context.tsx`. Outside the editor it is always
  // `false` and redirects run as before.
  const reauthSuppressed = useReauthSuppressed();

  // Realtime notification invalidation. The hook is idle until auth
  // resolves (`enabled: isAuthenticated`) so the unauthed login screen
  // does not blast `/notifications/token` at the server. Mounted once
  // here so the entire (auth) shell — including NotificationBell —
  // shares one WebSocket per tab, not one per render scope.
  useNotificationsSocket({ enabled: isAuthenticated });

  // The `<main>` landmark is addressed by this layout's own ref and a
  // generated id, never a fixed document id a page body could reuse.
  const mainRef = useRef<HTMLElement>(null);
  const mainId = useId();

  // Moves focus to the `<main>` landmark on every client-side route change
  // (skips the first mount) — see use-route-focus.ts.
  useRouteFocus(mainRef);

  useEffect(() => {
    // 接続エラー中、またはエディタの再認証中はリダイレクトしない
    if (!isLoading && !isAuthenticated && connectionState === 'connected' && !reauthSuppressed) {
      router.push(buildLoginRedirectUrl(window.location.pathname + window.location.search));
    }
  }, [isLoading, isAuthenticated, connectionState, router, reauthSuppressed]);

  // セッション期限切れイベントのリスナー
  useEffect(() => {
    const handleSessionExpired = () => {
      // エディタ(再認証 provider 配下)では、このイベントはインラインモーダル
      // が処理するのでリダイレクトしない。このリスナーは ancestor として先に
      // 登録され provider のハンドラより先に走るため、React state ではなく
      // ハンドラ実行時点のモジュールフラグ(provider マウント有無)を直接読む。
      if (isReauthSuppressed()) return;
      router.push(buildLoginRedirectUrl(window.location.pathname + window.location.search));
    };

    window.addEventListener('auth:session-expired', handleSessionExpired);
    return () => window.removeEventListener('auth:session-expired', handleSessionExpired);
  }, [router]);

  // 認証チェック中、または接続正常時の未認証の場合はローディング画面を表示
  // 接続エラー時は下のレイアウト(エラーバナー/モーダル付き)を表示。
  // ただしエディタ再認証中は children(= Y.Doc を持つエディタ)を unmount
  // させないため、このローディング画面に切り替えない。
  if (!isAuthenticated && (isLoading || connectionState === 'connected') && !reauthSuppressed) {
    // Intentionally locale-agnostic: this Client Component is SSR-rendered
    // before hydration and Paraglide's getLocale() is bound to a different
    // runtime instance there than in Server Components, so any localised
    // string here would mismatch and trip hydration. The full layout below
    // (which renders after hydration) uses the proper m['*']() lookups.
    return (
      <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-[var(--crowi-header)] via-[oklch(0.35_0.03_192)] to-[oklch(0.4_0.04_170)]">
        <div className="text-white text-lg">Loading...</div>
      </div>
    );
  }

  // `overflow-x-clip`: the page view escapes the centred column with a
  // `w-screen` group (see PageView). `100vw` is wider than the content
  // box by the scrollbar width, so without clipping the right edge a
  // few px of horizontal scroll would appear. `clip` (not `hidden`)
  // avoids creating a scroll container, so `position: sticky` (TOC
  // rail) and `position: fixed` (compact header) stay viewport-relative.
  return (
    <ReadingWidthProvider>
      {/* The reading screen has no left rail, but keeps the drawer: below the rail breakpoint it is the header's way to the sidebar. */}
      <SidebarFlyoutProvider path={sidebarPath} enabled={showSidebar || isFeedReader} mainRef={mainRef}>
        {/* One registry for the whole shell: page bodies register their
            enlarged-content dialogs here, and every application dialog,
            sheet and confirmation closes them on open. */}
        <PageContentOverlayProvider>
          <div className="crowi-reading-shell group/shell min-h-screen bg-background overflow-x-clip">
            <LocaleSync />
            <ThemeSync />
            <RendererStylesheets />
            {/* 接続エラーバナー */}
            <ConnectionBanner />

            {/* サーバーエラーモーダル */}
            <ServerErrorModal />

            <SkipLink targetId={mainId} targetRef={mainRef} />

            <SearchFocusProvider>
              <header className="crowi-top-border bg-background text-foreground shadow-header dark:shadow-none dark:border-b dark:border-border relative z-40">
                {/* The header spans the same text column as the page below it.
              From 1280 up to the 1440 rail breakpoint, a page in the
              `PageTocColumns` shell is an article + gap + rail pair (the shell
              tokens in globals.css, plus this row's own gutters), so the header
              widens to that pair there; every other route keeps the centred
              `max-w-4xl`. The shell is chosen deep in the page tree, so
              `:has()` reads it rather than lifting state up to this layout —
              the width is right on the first paint of each navigation, with no
              effect to wait for. From 1440 a wide shell (an artifact page, whose
              column also covers the rail) keeps the same pair width but only
              extends to the right, so the header shifts by half the extra width
              to keep its left edge on the article's. `left`, not a transform,
              so nothing inside gains a new containing block. */}
                <div
                  className={cn(
                    'crowi-reading-app-row max-w-4xl mx-auto px-4 py-3 flex items-center gap-1 min-[360px]:gap-4 min-[1280px]:max-[1440px]:group-has-[[data-toc-columns]]/shell:max-w-[calc(var(--shell-pair)+2rem)] min-[1440px]:group-has-[[data-toc-columns=wide]]/shell:relative min-[1440px]:group-has-[[data-toc-columns=wide]]/shell:left-[var(--shell-rail-shift)] min-[1440px]:group-has-[[data-toc-columns=wide]]/shell:max-w-[calc(var(--shell-pair)+2rem)]',
                    isFeedReader && 'max-w-none',
                  )}
                >
                  {/* `relative` so the sidebar control can hang off the left of
              this cluster on viewports with a gutter to spare — see
              `SidebarFlyout`. */}
                  <div className="relative flex items-center gap-1 min-w-0 md:shrink-0">
                    {/* Below 1440px the left rail has no room beside the centred
                column and hides; this brings the same navigation back as a
                panel over the content. Leads the cluster so it lines up with
                the panel it opens, which slides in from the same edge.
                Renders nothing on routes the provider disables. */}
                    <SidebarFlyoutTrigger
                      // Once the header's centred column has a gutter wide enough
                      // to hold it (36px button + gap needs ~44px, which
                      // `max-w-4xl`'s gutter reaches at about 950px), the button
                      // leaves the flow and hangs off the left of the cluster, so
                      // the logo stays exactly where it sits on a viewport with no
                      // sidebar control at all. Narrower than that there is
                      // nowhere to hang it without pushing it off-screen, so it
                      // goes back in the flow and the logo shifts instead — better
                      // a logo that moves than a control that cannot be reached.
                      className="crowi-reading-sidebar-trigger shrink-0 min-[960px]:absolute min-[960px]:top-1/2 min-[960px]:right-full min-[960px]:mr-1 min-[960px]:-translate-y-1/2"
                    />
                    <SiteBrand />
                    {/* Mobile (< md) search trigger next to the logo — the desktop
                search input below is hidden on narrow viewports. */}
                    <MobileSearch />
                  </div>
                  <GlobalSearchInput />
                  <div className="flex shrink-0 items-center gap-0 min-[360px]:gap-2 ml-auto">
                    {/* 機密注意書き — app:confidential 設定時に常時表示。スクショ/
                印刷で機密文書と分かるよう右クラスタ先頭に控えめに出す。 */}
                    <ConfidentialNotice />
                    <CreatePageButton />
                    <NotificationBell />
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="hover:bg-muted flex items-center gap-2 px-1.5"
                          aria-label={m['header.user_menu_aria']({ name: user?.name || user?.username || '' })}
                        >
                          {user && <UserAvatar user={user} size="sm" />}
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="w-64">
                        {user && <UserDropdownIdentity user={user} />}
                        <DropdownMenuSeparator />
                        {user && <UserMenuItems username={user.username} isAdmin={user.admin === true} />}
                        <DropdownMenuItem onClick={logout} className="text-destructive">
                          <LogOut className="h-4 w-4 mr-2" />
                          {m['header.user_dropdown_logout']()}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                </div>
              </header>
            </SearchFocusProvider>

            {/* プラグイン設定準備状況バナー — 管理者が active driver の必須設定 (S3
          bucket / 検索 driver の url 等) を未設定のまま使っている場合だけ、
          ヘッダー直下・本文より上に表示する (feature-plugin-config-readiness)。 */}
            <PluginReadinessBanner isAdmin={user?.admin === true} containerClassName="max-w-4xl mx-auto" />

            {/* 機密注意書き(モバイル) — 右クラスタに余地がない < sm では、ヘッダー
          直下の細い行で全文を表示し、どのビューポートでも機密マーカーが
          スクショ/印刷に残るようにする。 */}
            <ConfidentialNotice placement="bar" />

            {/*
        Page-grant accent strip — a thin horizontal bar directly
        under the header that picks up `--page-grant-accent`
        (transparent for PUBLIC, dark gray for OWNER/SPECIFIED, dark
        purple for RESTRICTED). Peripheral signal of the page's
        privacy level without tinting any surface that has content
        on it. Non-sticky on purpose: the sticky compact page header
        carries its own lock-icon affordance once you scroll.
      */}
            <div aria-hidden className="h-1 transition-colors" style={{ backgroundColor: 'var(--page-grant-accent)' }} />

            {/* The landmark spans the viewport so its focus frame traces the region the page actually takes up: the page view,
          the editor and history widen out of the centred column, and the TOC rail pulls the article off centre. The frame
          is inset (the shell clips anything past the viewport edge) and faint — it only answers "where did focus go" after
          a navigation, so it must not compete with the content for readers who never asked. */}
            <main ref={mainRef} id={mainId} tabIndex={-1} className={MAIN_FOCUS_FRAME_CLASSNAME}>
              <div className="crowi-reading-main max-w-4xl mx-auto px-4 py-8">{children}</div>
            </main>

            {showSidebar && <PageSidebar path={sidebarPath} />}

            {/* RFC-0003 Phase 7 — single toaster instance for collab connection
          status notifications (offline / reconnected / auth-failed).
          Mounted at the (auth) shell level so a child-page rerender
          inside /_edit doesn't unmount the toast container and drop
          in-flight notifications.

          RFC-0004 Phase 1 — also the host for the shared `notify`
          utility (lib/notify.ts). `visibleToasts` caps the stack at 5
          so older toasts fade first when newer ones arrive. */}
            <Toaster visibleToasts={MAX_VISIBLE_TOASTS} />
          </div>
        </PageContentOverlayProvider>
      </SidebarFlyoutProvider>
    </ReadingWidthProvider>
  );
}
