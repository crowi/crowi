'use client';

import { m } from '@paraglide/messages.js';
import { Bell, Home, ListFilter, type LucideIcon, Shield, User, Users } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { MouseEventHandler, ReactNode } from 'react';
import { UnreadCountBadge } from '@/components/feeds/unread-count-badge';
import { PendingApprovalBadge } from '@/components/pending-approval-badge';
import { ReloadHint } from '@/components/reload-hint';
import { feedEntryHref } from '@/lib/feed-unread';
import { useAdminPendingUsersCount } from '@/lib/use-admin-users';
import { useAuth } from '@/lib/use-auth';
import { useFeedUnreadCounts } from '@/lib/use-feed-read';
import { useSidebarFeeds } from '@/lib/use-feeds';
import { useReloadOnCurrentRoute } from '@/lib/use-reload-on-current-route';
import { cn } from '@/lib/utils';

function NavLink({
  href,
  icon: Icon,
  label,
  active,
  onClick,
  title,
  className,
  children,
}: {
  href: string;
  icon?: LucideIcon;
  label: string;
  title?: string;
  className?: string;
  active: boolean;
  onClick?: MouseEventHandler<HTMLAnchorElement>;
  children?: ReactNode;
}) {
  return (
    <Link
      href={href}
      onClick={onClick}
      title={title}
      aria-current={active ? 'page' : undefined}
      className={cn(
        'group flex items-center gap-2 rounded-md px-2 py-1.5 text-sm transition-colors',
        active ? 'bg-muted font-medium text-foreground' : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
        className,
      )}
    >
      {Icon && <Icon className="h-4 w-4 shrink-0" aria-hidden />}
      <span className="truncate">{label}</span>
      {children}
    </Link>
  );
}

/**
 * A link per feed under the feeds entry, with its unread count. A feed the counts left out, and one with nothing
 * unread, show no number.
 */
function FeedNavLinks({ feeds, currentId }: { feeds: { id: string; name: string }[]; currentId: string | undefined }) {
  const counts = useFeedUnreadCounts();

  return feeds.map((feed) => {
    const entry = counts.data?.counts.find((candidate) => candidate.feedId === feed.id);
    return (
      <NavLink key={feed.id} href={feedEntryHref(feed.id, entry)} label={feed.name} title={feed.name} active={feed.id === currentId} className="pl-8">
        <UnreadCountBadge value={entry ?? null} hideZero className="ml-auto shrink-0 text-xs" />
      </NavLink>
    );
  });
}

/**
 * Shared top section of the page sidebar: top / my page / members /
 * notifications / feeds, plus an admin shortcut for administrators. Mirrors the
 * destinations also reachable from the header user dropdown.
 */
export function SidebarNavLinks() {
  const pathname = usePathname();
  const { user } = useAuth();
  const username = user?.username;
  const isAdmin = user?.admin === true;
  const { data: pendingApprovals } = useAdminPendingUsersCount({ enabled: isAdmin });
  const top = useReloadOnCurrentRoute('/');
  const feeds = useSidebarFeeds().data?.feeds ?? [];
  const currentFeed = feeds.find((feed) => pathname === `/_feeds/${feed.id}` || pathname?.startsWith(`/_feeds/${feed.id}/`));

  return (
    <nav className="space-y-0.5" aria-label="Primary">
      <NavLink href="/" icon={Home} label={m['sidebar.nav_top']()} active={top.isCurrent} onClick={top.onClick}>
        {top.isCurrent && <ReloadHint className="ml-auto" />}
      </NavLink>
      {username && <NavLink href={`/user/${username}`} icon={User} label={m['sidebar.nav_my_page']()} active={pathname === `/user/${username}`} />}
      {/* Link to the hierarchical member directory `/user/` (the preview +
          "show all" into the full `/_user` roster), not the special `/_user`
          route directly, so the path matches the rest of the wiki scheme. */}
      <NavLink href="/user/" icon={Users} label={m['sidebar.nav_users']()} active={pathname === '/user/' || pathname === '/user'} />
      <NavLink href="/_notifications" icon={Bell} label={m['sidebar.nav_notifications']()} active={pathname === '/_notifications'} />
      <NavLink href="/_feeds" icon={ListFilter} label={m['feeds.nav']()} active={!currentFeed && (pathname?.startsWith('/_feeds') ?? false)} />
      <FeedNavLinks feeds={feeds} currentId={currentFeed?.id} />
      {isAdmin && (
        <>
          <div className="my-1.5 border-t border-border/60" aria-hidden />
          <NavLink href="/admin" icon={Shield} label={m['sidebar.nav_admin']()} active={pathname?.startsWith('/admin') ?? false}>
            <PendingApprovalBadge count={pendingApprovals?.count ?? 0} />
          </NavLink>
        </>
      )}
    </nav>
  );
}
