'use client';

import type { Feed, FeedItem, FeedUnreadCountsResponse } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { Bell, CheckCheck, ChevronDown, Info, LayoutTemplate, ListFilter, MoreHorizontal, Pencil, RefreshCw, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { type ReactNode, type Ref, useState } from 'react';
import { PageRowsSkeleton } from '@/components/page-list/page-list-shared';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { ErrorAlert } from '@/components/ui/error-alert';
import { formatDistanceToNow } from '@/lib/date-utils';
import { formatDayHeading } from '@/lib/day-heading';
import { hasKeywordCondition, keywordStateOf } from '@/lib/feed-definition';
import { feedLoadErrorMessage } from '@/lib/feed-errors';
import { type FeedReaderFilter, feedEntryHref } from '@/lib/feed-unread';
import { feedCountOf } from '@/lib/feed-unread-counts';
import { displayUserName, resolveDisplayUser } from '@/lib/page-display-user';
import { pageDisplayName, pageTitleContext } from '@/lib/page-path';
import { FEED_LIST_PAGE_SIZE, useFeedSchema, useFeedsInfinite } from '@/lib/use-feeds';
import { cn } from '@/lib/utils';
import type { FeedDeleteMode } from './feed-delete-dialog';
import { FeedLoadMore } from './feed-load-more';
import { UnreadCountBadge } from './unread-count-badge';

export interface FeedDayGroup {
  key: string;
  label: string;
  items: FeedItem[];
}

export const updatedAtOf = (item: Pick<FeedItem, 'updatedAt' | 'createdAt'>) => item.updatedAt ?? item.createdAt;

/** Rows under a heading per local day, keeping their order. */
export function groupItemsByDay(items: FeedItem[]): FeedDayGroup[] {
  const groups: FeedDayGroup[] = [];
  for (const item of items) {
    const date = new Date(updatedAtOf(item));
    const key = `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
    const last = groups[groups.length - 1];
    if (last?.key === key) last.items.push(item);
    else groups.push({ key, label: formatDayHeading(updatedAtOf(item)), items: [item] });
  }
  return groups;
}

/** The first unread row after the open one, else the first before it; `null` when nothing else is unread. */
export function nextUnreadId(rows: FeedItem[], currentId: string | null): string | null {
  const at = rows.findIndex((row) => row._id === currentId);
  const ordered = at < 0 ? rows : [...rows.slice(at + 1), ...rows.slice(0, at)];
  return ordered.find((row) => row.read?.unread === true)?._id ?? null;
}

export interface FeedReaderListProps {
  feed: Feed;
  filter: FeedReaderFilter;
  onFilter: (filter: FeedReaderFilter) => void;
  /** The unread count as shown, or `null` while unknown. */
  unreadText: string | null;
  counts: FeedUnreadCountsResponse | undefined;
  rows: FeedItem[];
  openPageId: string | null;
  isUpdated: (row: FeedItem) => boolean;
  isLoading: boolean;
  isLoaded: boolean;
  error: Error | null;
  isFetching: boolean;
  isFetchingMore: boolean;
  hasMore: boolean;
  /** The unread rows stop here though the server has older candidates. */
  cutOff: boolean;
  /** Whether no page matches the feed at all; `undefined` while that is not known. */
  noPages: boolean | undefined;
  onRetry: () => void;
  onRefetch: () => void;
  onLoadMore: () => void;
  onOpen: (pageId: string) => void;
  onRefresh: () => void;
  onMarkAll: () => void;
  markAllDisabled: boolean;
  /** Set when a "mark all read" left pages behind that can be carried on from where it stopped. */
  onContinue?: () => void;
  continueDisabled: boolean;
  onOverview: () => void;
  canEdit: boolean;
  canDelete: boolean;
  canAdminDelete: boolean;
  onDelete: (mode: FeedDeleteMode, trigger: HTMLElement | null) => void;
  headingRef: Ref<HTMLHeadingElement>;
  className?: string;
}

const squareButton = 'size-9 min-[46rem]:size-8';
const segmentClass =
  'rounded px-[11px] py-1 font-medium whitespace-nowrap tabular-nums text-muted-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm';
const menuItemClass = 'gap-2 px-2.5 py-2';

function FeedSwitcher({ feed, counts, headingRef }: Pick<FeedReaderListProps, 'feed' | 'counts' | 'headingRef'>) {
  const [open, setOpen] = useState(false);
  const list = useFeedsInfinite('all', FEED_LIST_PAGE_SIZE, { enabled: open });
  const feeds = list.data?.pages.flatMap((page) => page.feeds) ?? [];

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <h2 ref={headingRef} tabIndex={-1} className="-ml-1.5 mr-auto min-w-0 text-base font-semibold">
        <DropdownMenuTrigger
          className="flex max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded px-1.5 py-1 hover:bg-muted"
          aria-label={m['feeds.reader.switch_feed']({ name: feed.name })}
          title={feed.name}
        >
          <span className="truncate">{feed.name}</span>
          <ChevronDown className="size-4 shrink-0" aria-hidden />
        </DropdownMenuTrigger>
      </h2>
      <DropdownMenuContent
        align="start"
        className="w-[calc(100vw-20px)] rounded-lg p-[5px] min-[46rem]:w-[calc(17rem-20px)] min-[64.0625rem]:w-[calc(21rem-20px)]"
      >
        {feeds.map((entry) => {
          const count = feedCountOf(counts, entry.id);
          return (
            <DropdownMenuItem key={entry.id} asChild className={cn(menuItemClass, entry.id === feed.id && 'bg-accent font-semibold')}>
              <Link href={feedEntryHref(entry.id, count ?? undefined)} aria-current={entry.id === feed.id ? 'true' : undefined}>
                <span className="min-w-0 [overflow-wrap:anywhere]">{entry.name}</span>
                <UnreadCountBadge value={count} hideZero className="ml-auto shrink-0 text-xs" />
              </Link>
            </DropdownMenuItem>
          );
        })}
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild className={menuItemClass}>
          <Link href="/_feeds">{m['feeds.reader.feed_list']()}</Link>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function FeedActions({
  feed,
  canEdit,
  canDelete,
  canAdminDelete,
  onDelete,
  onOverview,
}: Pick<FeedReaderListProps, 'feed' | 'canEdit' | 'canDelete' | 'canAdminDelete' | 'onDelete' | 'onOverview'>) {
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button ref={setTrigger} variant="ghost" size="icon-sm" className={cn('shrink-0', squareButton)} aria-label={m['feeds.reader.actions']()}>
          <MoreHorizontal className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56 rounded-lg p-[5px]">
        <DropdownMenuItem className={menuItemClass} onSelect={onOverview}>
          <Info />
          {m['feeds.reader.overview']()}
        </DropdownMenuItem>
        <DropdownMenuItem asChild className={menuItemClass}>
          <Link href={`/_feeds/${feed.id}/notify`}>
            <Bell />
            {m['feeds.notify.title']()}
          </Link>
        </DropdownMenuItem>
        {canEdit && (
          <DropdownMenuItem asChild className={menuItemClass}>
            <Link href={`/_feeds/${feed.id}/edit`}>
              <Pencil />
              {m['feeds.view.edit']()}
            </Link>
          </DropdownMenuItem>
        )}
        {canDelete && (
          <DropdownMenuItem className={menuItemClass} variant="destructive" onSelect={() => onDelete('owner', trigger)}>
            <Trash2 />
            {m['feeds.view.delete']()}
          </DropdownMenuItem>
        )}
        {canAdminDelete && (
          <DropdownMenuItem className={menuItemClass} variant="destructive" onSelect={() => onDelete('admin', trigger)}>
            <Trash2 />
            {m['feeds.view.admin_delete']()}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** How far search lags behind a keyword feed, with a way to read the list again. Only such a feed reads the schema. */
function KeywordLag({ feed, isFetching, onRefetch }: Pick<FeedReaderListProps, 'feed' | 'isFetching' | 'onRefetch'>) {
  const keyword = hasKeywordCondition(feed.definition);
  const schema = useFeedSchema({ enabled: keyword });
  const lagMs = keyword && schema.data ? keywordStateOf(schema.data.conditions).lagMs : 0;
  if (lagMs <= 0) return null;

  return (
    <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2">
      <p className="min-w-0 text-xs text-muted-foreground">{m['feeds.view.keyword_lag']({ seconds: Math.ceil(lagMs / 1000) })}</p>
      <Button type="button" variant="outline" size="sm" disabled={isFetching} onClick={onRefetch}>
        {m['feeds.view.keyword_refresh']()}
      </Button>
    </div>
  );
}

function Row({ item, selected, updated, onOpen }: { item: FeedItem; selected: boolean; updated: boolean; onOpen: (pageId: string) => void }) {
  const unread = item.read?.unread === true;
  const user = resolveDisplayUser(item);
  const context = pageTitleContext(item.path);

  // An artifact has no body to quote, so its line says what it is instead.
  const excerpt = item.excerpt || (item.contentType === 'artifact' ? m['feeds.reader.artifact_excerpt']() : undefined);
  return (
    <li className={cn('[&+li]:border-t', selected && 'bg-accent text-accent-foreground')}>
      <button
        type="button"
        data-page-id={item._id}
        aria-current={selected ? 'true' : undefined}
        onClick={() => onOpen(item._id)}
        className="flex w-full cursor-pointer items-start gap-2 py-2.5 pr-3.5 pl-2.5 text-left hover:bg-accent/50 focus-visible:-outline-offset-3"
      >
        <span data-unread-dot={unread || undefined} className={cn('mt-[7px] size-2 shrink-0 rounded-full', unread && 'bg-primary')} aria-hidden />
        <span className="block min-w-0 flex-1">
          <span className="flex items-start gap-1.5">
            <span
              className={cn(
                'line-clamp-2 min-w-0 text-sm leading-normal [overflow-wrap:anywhere]',
                unread ? 'font-semibold' : 'font-normal text-muted-foreground',
                selected && 'text-inherit',
              )}
            >
              {unread && <span className="sr-only">{m['feeds.unread.label']()} </span>}
              {pageDisplayName(item.path)}
            </span>
            {item.contentType === 'artifact' && <LayoutTemplate className="mt-1 size-3.5 shrink-0 text-muted-foreground" data-artifact-icon aria-hidden />}
          </span>
          {context && (
            <span className="mt-0.5 block truncate text-xs leading-normal text-muted-foreground" title={context}>
              {context}
            </span>
          )}
          <span className="mt-0.5 flex min-w-0 items-center gap-2 text-xs leading-normal text-muted-foreground">
            {user && <span className="min-w-0 truncate">{displayUserName(user, user.username)}</span>}
            <time className="shrink-0 whitespace-nowrap" dateTime={updatedAtOf(item)}>
              {formatDistanceToNow(updatedAtOf(item))}
            </time>
            {updated && (
              <span className="shrink-0 rounded-full bg-muted px-2 py-px font-medium whitespace-nowrap text-amber-700 dark:text-amber-400">
                {m['feeds.reader.updated_badge']()}
              </span>
            )}
          </span>
          {excerpt && <span className="mt-0.5 block truncate text-xs leading-normal text-muted-foreground">{excerpt}</span>}
        </span>
      </button>
    </li>
  );
}

function Empty({ icon: Icon, title, children }: { icon: typeof CheckCheck; title: string; children?: ReactNode }) {
  return (
    <div className="grid justify-items-center gap-2.5 px-5 py-11 text-center text-muted-foreground">
      <Icon className="size-7 text-primary" aria-hidden />
      <p className="text-[15px] font-semibold text-foreground">{title}</p>
      {children}
    </div>
  );
}

/** The list on the left of the reading screen. */
export function FeedReaderList(props: FeedReaderListProps) {
  const { feed, filter, rows, hasMore, noPages, isLoaded, error, cutOff } = props;
  const roleCondition = feed.definition.match.concat(feed.definition.exclude ?? []).some((clause) => clause.field === 'author' && clause.roles);
  const empty = isLoaded && rows.length === 0;

  return (
    <section aria-label={m['feeds.reader.list_label']()} className={cn('min-h-0 min-w-0 flex-col min-[46rem]:border-r', props.className)}>
      <div className="shrink-0 border-b pt-2.5 pr-2.5 pb-2 pl-4">
        <div className="flex items-center gap-1">
          <FeedSwitcher feed={feed} counts={props.counts} headingRef={props.headingRef} />
          <FeedActions {...props} />
        </div>
        <div className="mt-1.5 flex items-center gap-1">
          <div role="group" aria-label={m['feeds.reader.filter_label']()} className="inline-flex gap-0.5 rounded-md bg-muted p-[3px] text-sm leading-normal">
            <button type="button" className={segmentClass} aria-pressed={filter === 'unread'} onClick={() => props.onFilter('unread')}>
              {m['feeds.reader.filter_unread']()}
              {props.unreadText !== null && ` ${props.unreadText}`}
            </button>
            <button type="button" className={segmentClass} aria-pressed={filter === 'all'} onClick={() => props.onFilter('all')}>
              {m['feeds.reader.filter_all']()}
            </button>
          </div>
          <span className="ml-auto" />
          <Button
            variant="ghost"
            size="icon-sm"
            className={squareButton}
            aria-label={m['feeds.reader.refresh']()}
            title={m['feeds.reader.refresh']()}
            onClick={props.onRefresh}
          >
            <RefreshCw className="size-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            className={squareButton}
            aria-label={m['feeds.reader.mark_all']()}
            title={m['feeds.reader.mark_all']()}
            disabled={props.markAllDisabled}
            onClick={props.onMarkAll}
          >
            <CheckCheck className="size-4" />
          </Button>
        </div>
      </div>

      {props.onContinue && (
        <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2">
          <p className="min-w-0 text-xs text-muted-foreground">{m['feeds.reader.mark_all_read_rest']()}</p>
          <Button type="button" variant="outline" size="sm" disabled={props.continueDisabled} onClick={props.onContinue}>
            {m['feeds.reader.mark_all_read_continue']()}
          </Button>
        </div>
      )}
      {roleCondition && <p className="border-b px-4 py-2 text-xs text-muted-foreground">{m['feeds.view.role_refresh']()}</p>}
      <KeywordLag feed={feed} isFetching={props.isFetching} onRefetch={props.onRefetch} />

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-5">
        {props.isLoading && <PageRowsSkeleton rows={5} />}
        {error && !isLoaded && (
          <div className="p-3">
            <ErrorAlert message={feedLoadErrorMessage(error)} onRetry={props.onRetry} />
          </div>
        )}

        {groupItemsByDay(rows).map((group) => (
          <div key={group.key}>
            <h3 className="sticky top-0 z-[2] bg-background px-4 pt-2.5 pb-[5px] text-xs leading-normal font-semibold text-muted-foreground">{group.label}</h3>
            <ul>
              {group.items.map((item) => (
                <Row key={item._id} item={item} selected={item._id === props.openPageId} updated={props.isUpdated(item)} onOpen={props.onOpen} />
              ))}
            </ul>
          </div>
        ))}

        {empty && hasMore && <p className="px-5 py-6 text-center text-sm text-muted-foreground">{m['feeds.reader.empty_more']()}</p>}
        {empty && !hasMore && noPages === true && (
          <Empty icon={ListFilter} title={m['feeds.reader.empty_none']()}>
            <p className="text-sm">{m['feeds.reader.empty_none_body']()}</p>
          </Empty>
        )}
        {empty && !hasMore && noPages === false && (
          <Empty icon={CheckCheck} title={m['feeds.reader.empty_unread_all_read']()}>
            <Button type="button" variant="outline" size="sm" onClick={() => props.onFilter('all')}>
              {m['feeds.reader.show_read']()}
            </Button>
          </Empty>
        )}

        {cutOff && rows.length > 0 && (
          <div className="grid justify-items-center gap-2 px-4 py-3 text-center text-xs text-muted-foreground">
            <p>{m['feeds.reader.unread_window_end']()}</p>
            <Button type="button" variant="outline" size="sm" onClick={() => props.onFilter('all')}>
              {m['feeds.reader.show_all']()}
            </Button>
          </div>
        )}

        {isLoaded && !cutOff && (
          <div className="px-3 pt-3">
            <FeedLoadMore
              key={feed.updatedAt}
              hasNextPage={hasMore}
              isLoading={props.isFetchingMore}
              onLoadMore={props.onLoadMore}
              count={rows.length}
              endMessage={m['feeds.view.end']()}
              loadedMessage={(count) => m['feeds.view.loaded']({ count })}
              announce={false}
            />
          </div>
        )}
        {error && isLoaded && (
          <div className="px-3 pt-3">
            <ErrorAlert message={feedLoadErrorMessage(error)} onRetry={props.onRetry} />
          </div>
        )}
      </div>
    </section>
  );
}
