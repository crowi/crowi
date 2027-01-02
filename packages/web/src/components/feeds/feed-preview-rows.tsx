'use client';

import type { PageListRow } from '@crowi/api-contract';
import Link from 'next/link';
import { UserAvatar } from '@/components/user-avatar';
import { formatDistanceToNow } from '@/lib/date-utils';
import { resolveDisplayUser } from '@/lib/page-display-user';
import { pageDisplayName, pagePathToHref } from '@/lib/page-path';

/** The pages a definition matches, one line each: who last touched it, its title, and when. */
export function FeedPreviewRows({ pages }: { pages: PageListRow[] }) {
  return (
    <ul className="divide-y rounded-lg border bg-card">
      {pages.map((page) => {
        const user = resolveDisplayUser(page);
        return (
          <li key={page._id} className="flex min-w-0 items-center gap-2.5 px-3.5 py-2 text-sm">
            {user ? <UserAvatar user={user} size="sm" className="shrink-0" /> : <span className="size-6 shrink-0 rounded-full bg-muted" aria-hidden />}
            <Link href={pagePathToHref(page.path)} title={page.path} className="min-w-0 truncate hover:underline">
              {pageDisplayName(page.path) || page.path}
            </Link>
            <span className="ml-auto shrink-0 text-xs whitespace-nowrap text-muted-foreground">{formatDistanceToNow(page.updatedAt || page.createdAt)}</span>
          </li>
        );
      })}
    </ul>
  );
}
