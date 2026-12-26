'use client';

import type { FeedLatestPage, FeedSummary } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { Bell, ChevronRight, Hash, Lock, MoreHorizontal, Pencil, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useId, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { formatDistanceToNow } from '@/lib/date-utils';
import { VISIBILITY_LABELS } from '@/lib/feed-labels';
import { slackSummaryText } from '@/lib/feed-notify';
import { canDeleteFeedAsAdmin, canDeleteFeedAsOwner, canEditFeed, type FeedActor } from '@/lib/feed-permissions';
import { type FeedCount, feedEntryHref } from '@/lib/feed-unread';
import { displayUserName } from '@/lib/page-display-user';
import { pageTitleContext } from '@/lib/page-path';
import type { FeedDeleteMode } from './feed-delete-dialog';
import { UnreadCountBadge } from './unread-count-badge';

export interface FeedListItemProps {
  feed: FeedSummary;
  actor: FeedActor | null;
  /** `null` while the count is unknown. */
  count: FeedCount | null;
  /** `null` when no page matches, `undefined` when that is unknown. */
  latest: FeedLatestPage | null | undefined;
  onDelete: (feed: FeedSummary, mode: FeedDeleteMode, trigger: HTMLElement | null) => void;
}

const badgeClass = 'inline-flex shrink-0 items-center rounded-full bg-muted px-2 py-px text-xs font-medium text-muted-foreground';

function latestText(latest: FeedLatestPage | null): string {
  if (!latest) return m['feeds.list.latest_none']();
  const context = pageTitleContext(latest.path);
  const title = context ? `${latest.title} ${context}` : latest.title;
  const time = formatDistanceToNow(latest.updatedAt);
  return latest.updatedBy
    ? m['feeds.list.latest']({ title, user: displayUserName(latest.updatedBy, latest.updatedBy.username), time })
    : m['feeds.list.latest_no_user']({ title, time });
}

export function FeedListItem({ feed, actor, count, latest, onDelete }: FeedListItemProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const id = useId();
  const nameId = `${id}name`;
  const detailIds = [`${id}count`, `${id}badge`, `${id}latest`, `${id}meta`].join(' ');
  const isSelf = actor?.id === feed.owner.id;
  // A deleted owner cannot be the signed-in user, but the edit entry still never appears for one.
  const canEdit = !!actor && !feed.owner.deleted && canEditFeed(actor, feed);
  const canDelete = !!actor && canDeleteFeedAsOwner(actor, feed);
  const canAdminDelete = !!actor && canDeleteFeedAsAdmin(actor, feed);

  return (
    <div className="relative transition-colors hover:bg-accent/50">
      <Link
        href={feedEntryHref(feed.id, count ?? undefined)}
        aria-labelledby={nameId}
        aria-describedby={detailIds}
        className="flex items-center gap-3.5 px-3.5 py-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
      >
        <span id={`${id}count`} className="w-11 shrink-0 text-center text-xl leading-tight">
          <UnreadCountBadge value={count} labelClassName="block text-[11px] font-medium text-muted-foreground" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-1.5">
            <span id={nameId} className="min-w-0 text-[15px] font-semibold [overflow-wrap:anywhere]">
              {feed.name}
            </span>
            <span id={`${id}badge`} className={badgeClass}>
              {VISIBILITY_LABELS[feed.visibility]()}
            </span>
          </span>
          {latest !== undefined && (
            <span id={`${id}latest`} className="block truncate text-sm leading-normal text-muted-foreground" title={latest?.title}>
              {latestText(latest)}
            </span>
          )}
          <span id={`${id}meta`} className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs leading-normal text-muted-foreground">
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {isSelf ? m['feeds.list.created_by_self']() : m['feeds.list.created_by']({ name: displayUserName(feed.owner, feed.owner.username) })}
            </span>
            {feed.slack ? (
              <span className="inline-flex min-w-0 items-center gap-1">
                {feed.slack.channelPrivate ? <Lock className="size-3.5 shrink-0" aria-hidden /> : <Hash className="size-3.5 shrink-0" aria-hidden />}
                <span className="min-w-0 [overflow-wrap:anywhere]">{slackSummaryText(feed.slack)}</span>
              </span>
            ) : (
              <span>{m['feeds.notify.list_none']()}</span>
            )}
          </span>
        </span>
        {/* Room for the menu button, which sits over the link rather than inside it. */}
        <span className="size-8 shrink-0" />
        <ChevronRight className="size-4 shrink-0" aria-hidden />
      </Link>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            ref={triggerRef}
            variant="ghost"
            size="icon-sm"
            className="absolute top-1/2 right-11 -translate-y-1/2"
            aria-label={m['feeds.list.menu_aria']({ name: feed.name })}
          >
            <MoreHorizontal className="h-4 w-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem asChild>
            <Link href={`/_feeds/${feed.id}/notify`}>
              <Bell className="mr-2 h-4 w-4" />
              {m['feeds.notify.title']()}
            </Link>
          </DropdownMenuItem>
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
    </div>
  );
}
