'use client';

import type { FeedSummary } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { MoreHorizontal, Pencil, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useRef } from 'react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { formatDistanceToNow } from '@/lib/date-utils';
import { canDeleteFeedAsAdmin, canDeleteFeedAsOwner, canEditFeed, type FeedActor } from '@/lib/feed-permissions';
import { displayUserName } from '@/lib/page-display-user';
import type { FeedDeleteMode } from './feed-delete-dialog';

export interface FeedListItemProps {
  feed: FeedSummary;
  actor: FeedActor | null;
  onDelete: (feed: FeedSummary, mode: FeedDeleteMode, trigger: HTMLElement | null) => void;
}

const badgeClass = 'inline-flex shrink-0 items-center rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground';

export function FeedListItem({ feed, actor, onDelete }: FeedListItemProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const isSelf = actor?.id === feed.owner.id;
  // A deleted owner cannot be the signed-in user, but the edit entry still never appears for one.
  const canEdit = !!actor && !feed.owner.deleted && canEditFeed(actor, feed);
  const canDelete = !!actor && canDeleteFeedAsOwner(actor, feed);
  const canAdminDelete = !!actor && canDeleteFeedAsAdmin(actor, feed);

  return (
    <div className="flex items-start gap-3 px-3 py-2.5 transition-colors hover:bg-accent/50">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <Link
            href={`/_feeds/${feed.id}`}
            className="line-clamp-2 min-w-0 text-[15px] font-semibold leading-snug [overflow-wrap:anywhere] hover:text-primary focus-visible:underline focus-visible:outline-none"
          >
            {feed.name}
          </Link>
          <span className={badgeClass}>{feed.visibility === 'workspace' ? m['feeds.list.badge_shared']() : m['feeds.list.badge_private']()}</span>
          {isSelf && feed.visibility === 'workspace' && <span className={badgeClass}>{m['feeds.list.badge_self']()}</span>}
        </div>
        {feed.description && <p className="mt-0.5 line-clamp-2 text-sm text-muted-foreground [overflow-wrap:anywhere]">{feed.description}</p>}
        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <span className="min-w-0 [overflow-wrap:anywhere]">{displayUserName(feed.owner, feed.owner.username)}</span>
          <span aria-hidden>·</span>
          <time dateTime={feed.updatedAt}>{formatDistanceToNow(feed.updatedAt)}</time>
        </div>
      </div>

      {(canEdit || canDelete || canAdminDelete) && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button ref={triggerRef} variant="ghost" size="icon-sm" className="shrink-0" aria-label={m['feeds.list.menu_aria']({ name: feed.name })}>
              <MoreHorizontal className="h-4 w-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {canEdit && (
              <DropdownMenuItem asChild>
                <Link href={`/_feeds/${feed.id}/edit`}>
                  <Pencil className="mr-2 h-4 w-4" />
                  {m['feeds.list.action_edit']()}
                </Link>
              </DropdownMenuItem>
            )}
            {canDelete && (
              <DropdownMenuItem variant="destructive" onSelect={() => onDelete(feed, 'owner', triggerRef.current)}>
                <Trash2 className="mr-2 h-4 w-4" />
                {m['feeds.list.action_delete']()}
              </DropdownMenuItem>
            )}
            {canAdminDelete && (
              <DropdownMenuItem variant="destructive" onSelect={() => onDelete(feed, 'admin', triggerRef.current)}>
                <Trash2 className="mr-2 h-4 w-4" />
                {m['feeds.list.action_admin_delete']()}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}
