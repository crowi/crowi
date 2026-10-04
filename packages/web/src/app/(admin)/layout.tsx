'use client';

import { useEffect, useId, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { LogOut } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { UserAvatar } from '@/components/user-avatar';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { useAuth } from '@/lib/use-auth';
import { UserDropdownIdentity } from '@/components/user-dropdown-identity';
import { SiteBrand } from '@/components/site-brand';
import { LocaleSync } from '@/components/locale-sync';
import { ThemeSync } from '@/components/theme-sync';
import { ConnectionBanner } from '@/components/connection-banner';
import { ServerErrorModal } from '@/components/server-error-modal';
import { NotificationBell } from '@/components/notification-bell';
import { CreatePageButton } from '@/components/create-page/create-page-dialog';
import { useConnection } from '@/lib/connection-context';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { AccessDeniedCard } from '@/components/ui/access-denied-card';
import { AdminSidebar } from '@/components/admin/admin-sidebar';
import { AdminBreadcrumb } from '@/components/admin/admin-breadcrumb';
import { PluginReadinessBanner } from '@/components/admin/plugin-readiness-banner';
import { buildLoginRedirectUrl } from '@/lib/login-redirect';
import { m } from '@paraglide/messages.js';
import { UserMenuItems } from '@/components/user-menu-items';
import { Toaster } from '@/components/ui/sonner';
import { MAX_VISIBLE_TOASTS } from '@/lib/notify';
import { useRouteFocus } from '@/lib/use-route-focus';
import { SkipLink } from '@/components/skip-link';

export default function AdminLayout({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const { user, isLoading, isAuthenticated, logout } = useAuth();
  const { state: connectionState } = useConnection();

  // The `<main>` landmark is addressed by this layout's own ref and a
  // generated id, never a fixed document id.
  const mainRef = useRef<HTMLElement>(null);
  const mainId = useId();

  // Moves focus to the `<main>` landmark on every client-side route change
  // (skips the first mount) — see use-route-focus.ts.
  useRouteFocus(mainRef);

  useEffect(() => {
    // 接続エラー中はリダイレクトしない
    if (!isLoading && !isAuthenticated && connectionState === 'connected') {
      router.push(buildLoginRedirectUrl(window.location.pathname + window.location.search));
    }
  }, [isLoading, isAuthenticated, connectionState, router]);

  // セッション期限切れイベントのリスナー
  useEffect(() => {
    const handleSessionExpired = () => {
      router.push(buildLoginRedirectUrl(window.location.pathname + window.location.search));
    };

    window.addEventListener('auth:session-expired', handleSessionExpired);
    return () => window.removeEventListener('auth:session-expired', handleSessionExpired);
  }, [router]);

  // 認証チェック中、または接続正常時の未認証の場合はローディング画面を表示
  if (!isAuthenticated && (isLoading || connectionState === 'connected')) {
    // Intentionally locale-agnostic: this Client Component is SSR-rendered
    // before hydration and Paraglide's getLocale() is bound to a different
    // runtime instance there than in Server Components, so any localised
    // string here would mismatch and trip hydration.
    return (
      <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-[var(--crowi-header)] via-[oklch(0.35_0.03_192)] to-[oklch(0.4_0.04_170)]">
        <div className="text-white text-lg">Loading...</div>
      </div>
    );
  }

  // user 取得中 (isAuthenticated ではあるが user がまだ null) のローディング
  if (!user) {
    return (
      <div className="min-h-screen bg-background">
        <ConnectionBanner />
        <ServerErrorModal />
        <main className="max-w-6xl mx-auto px-4 py-8">
          <LoadingSpinner />
        </main>
      </div>
    );
  }

  // admin チェック: 認証済だが admin ではない場合は AccessDeniedCard を表示
  if (!user.admin) {
    return (
      <div className="min-h-screen bg-background">
        <ConnectionBanner />
        <ServerErrorModal />
        <main className="max-w-2xl mx-auto px-4 py-8">
          <AccessDeniedCard
            title={m['admin.access_denied_title']()}
            description={m['admin.access_denied_description']()}
            body={m['admin.access_denied_body']()}
            onGoBack={() => router.back()}
          />
        </main>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-background">
      <LocaleSync />
      <ThemeSync />
      <ConnectionBanner />
      <ServerErrorModal />
      <Toaster visibleToasts={MAX_VISIBLE_TOASTS} />

      <SkipLink targetId={mainId} targetRef={mainRef} />

      <header className="crowi-top-border bg-background text-foreground shadow-header dark:shadow-none dark:border-b dark:border-border relative z-40">
        <div className="max-w-7xl mx-auto px-4 py-3 flex items-center justify-between">
          <div className="flex items-center gap-3 min-w-0">
            <SiteBrand />
            <span className="hidden sm:inline rounded bg-primary/10 text-primary px-2 py-0.5 text-xs font-semibold uppercase tracking-wide shrink-0">
              Admin
            </span>
          </div>
          <div className="flex items-center gap-2">
            <CreatePageButton />
            <NotificationBell />
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  className="hover:bg-muted flex items-center gap-2 px-1.5"
                  aria-label={m['header.user_menu_aria']({ name: user.name || user.username })}
                >
                  <UserAvatar user={user} size="sm" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-64">
                <UserDropdownIdentity user={user} />
                <DropdownMenuSeparator />
                <UserMenuItems username={user.username} />
                <DropdownMenuItem onClick={logout} className="text-destructive">
                  <LogOut className="h-4 w-4 mr-2" />
                  {m['header.user_dropdown_logout']()}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      </header>

      {/* プラグイン設定準備状況バナー — feature-plugin-config-readiness。
          ここに到達した時点で admin 判定 (user.admin) は既に通過済み。 */}
      <PluginReadinessBanner isAdmin={user.admin === true} containerClassName="max-w-7xl mx-auto" />

      <div className="max-w-7xl mx-auto px-4 py-8 grid grid-cols-1 gap-8 lg:grid-cols-[16rem_1fr]">
        <aside className="lg:sticky lg:top-8 lg:self-start">
          <AdminSidebar />
        </aside>
        <main ref={mainRef} id={mainId} tabIndex={-1} className="focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2">
          <AdminBreadcrumb />
          {children}
        </main>
      </div>
    </div>
  );
}
