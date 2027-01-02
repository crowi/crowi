'use client';

import * as m from '@paraglide/messages.js';
import { Bell, Home, ListFilter, type LucideIcon, User, Users } from 'lucide-react';
import Link from 'next/link';
import { type FeedCount, formatUnreadCount, isExactZero } from '@/lib/feed-unread';
import { cn } from '@/lib/utils';

export interface FeedReaderRailProps {
  username: string | undefined;
  /** The total over every feed; `null` while unknown. */
  total: FeedCount | null;
  className?: string;
}

function RailLink({ href, icon: Icon, label, current, pip }: { href: string; icon: LucideIcon; label: string; current?: boolean; pip?: boolean }) {
  return (
    <Link
      href={href}
      aria-label={label}
      title={label}
      aria-current={current ? 'page' : undefined}
      className={cn(
        'relative grid size-9 place-items-center rounded-md',
        current ? 'bg-accent text-accent-foreground' : 'text-muted-foreground hover:bg-muted hover:text-foreground',
      )}
    >
      <Icon className="size-4" aria-hidden />
      {pip && <span data-pip className="absolute top-1.5 right-1.5 size-2 rounded-full bg-primary ring-2 ring-accent" aria-hidden />}
    </Link>
  );
}

function feedsLabel(total: FeedCount | null): string {
  if (!total || isExactZero(total)) return m['feeds.nav']();
  const count = formatUnreadCount(total.count, total.truncated);
  return count === null ? `${m['feeds.nav']()} ${m['feeds.unread.partial']()}` : m['feeds.unread.rail_label']({ count });
}

/** The narrow menu beside the list, with the same destinations as the sidebar's top links. */
export function FeedReaderRail({ username, total, className }: FeedReaderRailProps) {
  return (
    <nav aria-label="Primary" className={cn('flex-col gap-1 border-r px-2 py-2.5', className)}>
      <RailLink href="/" icon={Home} label={m['sidebar.nav_top']()} />
      {username && <RailLink href={`/user/${username}`} icon={User} label={m['sidebar.nav_my_page']()} />}
      <RailLink href="/user/" icon={Users} label={m['sidebar.nav_users']()} />
      <RailLink href="/_notifications" icon={Bell} label={m['sidebar.nav_notifications']()} />
      <RailLink href="/_feeds" icon={ListFilter} label={feedsLabel(total)} current pip={!!total && total.count > 0} />
    </nav>
  );
}
