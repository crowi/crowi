'use client';

import { FEED_LIMITS, type FeedSummary } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { ListFilter, Plus } from 'lucide-react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useId, useRef, useState } from 'react';
import { PageListEmptyCard, PageRowsSkeleton } from '@/components/page-list/page-list-shared';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ErrorAlert } from '@/components/ui/error-alert';
import type { FeedScope } from '@/lib/feed-definition';
import { feedCountOf } from '@/lib/feed-unread-counts';
import { useAuth } from '@/lib/use-auth';
import { useFeedUnreadCounts } from '@/lib/use-feed-read';
import { FEED_LIST_PAGE_SIZE, FeedNotFoundError, useFeedsInfinite, useOwnFeedCount } from '@/lib/use-feeds';
import { usePageTitle } from '@/lib/use-page-title';
import { FeedDeleteDialog, type FeedDeleteMode } from './feed-delete-dialog';
import { FeedListItem } from './feed-list-item';
import { FeedLoadMore } from './feed-load-more';
import { buildFeedsUrl, FeedScopeFilter, parseFeedScope } from './feed-scope-filter';

const EMPTY_MESSAGES: Record<FeedScope, () => string> = {
  all: m['feeds.list.empty_all'],
  mine: m['feeds.list.empty_mine'],
  shared: m['feeds.list.empty_shared'],
};

export interface FeedListProps {
  scope: FeedScope;
  onScopeChange: (scope: FeedScope) => void;
}

type DeleteTarget = { feed: FeedSummary; mode: FeedDeleteMode; trigger: HTMLElement | null };

/** The `/_feeds` screen with its `?scope=` in the URL. */
export function FeedListPage() {
  const router = useRouter();
  const scope = parseFeedScope(useSearchParams().get('scope'));
  return <FeedList scope={scope} onScopeChange={(next) => router.replace(buildFeedsUrl(next))} />;
}

export function FeedList({ scope, onScopeChange }: FeedListProps) {
  const { user } = useAuth();
  const list = useFeedsInfinite(scope, FEED_LIST_PAGE_SIZE);
  const ownCount = useOwnFeedCount();
  // The rows are drawn without waiting for these; until they arrive no count and no newest page is shown.
  const counts = useFeedUnreadCounts();
  const capId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [target, setTarget] = useState<DeleteTarget | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  usePageTitle(m['feeds.title']());

  // A 404 here means the server has no feed routes, which must not read as an empty list.
  const unavailable = list.error instanceof FeedNotFoundError;
  const max = FEED_LIMITS.maxFeedsPerOwner;
  const atCap = !!ownCount.data && (ownCount.data.count >= max || ownCount.data.hasMore);
  const feeds = list.data?.pages.flatMap((page) => page.feeds) ?? [];

  const createButton = (label: string, icon?: React.ReactNode) =>
    atCap ? (
      <Button disabled aria-describedby={capId}>
        {icon}
        {label}
      </Button>
    ) : (
      <Button asChild>
        <Link href="/_feeds/new">
          {icon}
          {label}
        </Link>
      </Button>
    );

  const header = (
    <div className="min-w-0">
      <h1 ref={headingRef} tabIndex={-1} className="text-2xl leading-[1.3] font-semibold">
        {m['feeds.title']()}
      </h1>
      <p className="text-sm text-muted-foreground">{m['feeds.lead']()}</p>
    </div>
  );

  if (unavailable) {
    return (
      <div className="space-y-4">
        {header}
        <ErrorAlert message={m['feeds.list.unavailable']()} />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
        {header}
        {createButton(m['feeds.list.create'](), <Plus className="size-4" aria-hidden />)}
      </div>
      <FeedScopeFilter value={scope} onChange={onScopeChange} />
      {atCap && (
        <p id={capId} className="text-sm text-muted-foreground">
          {m['feeds.list.cap']({ max })}
        </p>
      )}

      {list.isLoading && <PageRowsSkeleton rows={5} />}

      {list.error && !list.data && <ErrorAlert message={m['feeds.list.error']()} onRetry={() => void list.refetch()} />}

      {list.data && (
        <>
          {feeds.length > 0 ? (
            <Card className="gap-0 divide-y overflow-hidden rounded-[8px] py-0 shadow-none">
              {feeds.map((feed) => (
                <FeedListItem
                  key={feed.id}
                  feed={feed}
                  actor={user}
                  count={feedCountOf(counts.data, feed.id)}
                  latest={counts.data?.counts.find((entry) => entry.feedId === feed.id)?.latest}
                  onDelete={(deleting, mode, trigger) => {
                    setTarget({ feed: deleting, mode, trigger });
                    setDialogOpen(true);
                  }}
                />
              ))}
            </Card>
          ) : (
            !list.hasNextPage && (
              <PageListEmptyCard
                icon={ListFilter}
                message={EMPTY_MESSAGES[scope]()}
                action={scope === 'all' ? createButton(m['feeds.list.create_first']()) : undefined}
              />
            )
          )}

          {list.error && (
            <ErrorAlert message={m['feeds.list.error']()} onRetry={() => void (list.isFetchNextPageError ? list.fetchNextPage() : list.refetch())} />
          )}

          <FeedLoadMore
            key={scope}
            hasNextPage={list.hasNextPage}
            isLoading={list.isFetchingNextPage}
            onLoadMore={() => void list.fetchNextPage()}
            count={feeds.length}
            endMessage={m['feeds.list.end']()}
            loadedMessage={(count) => m['feeds.list.loaded']({ count })}
          />
        </>
      )}

      {target && (
        <FeedDeleteDialog
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          feed={target.feed}
          mode={target.mode}
          returnFocusTo={target.trigger}
          focusAfterDelete={() => headingRef.current}
        />
      )}
    </div>
  );
}
