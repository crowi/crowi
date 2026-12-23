'use client';

import type { FeedSummary } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { ListFilter } from 'lucide-react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useId, useRef, useState } from 'react';
import { PageListEmptyCard, PageListSectionHeader, PageRowsSkeleton } from '@/components/page-list/page-list-shared';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { ErrorAlert } from '@/components/ui/error-alert';
import type { FeedScope } from '@/lib/feed-definition';
import { useAuth } from '@/lib/use-auth';
import { FEED_LIST_PAGE_SIZE, FeedNotFoundError, useFeedSchema, useFeedsInfinite, useOwnFeedCount } from '@/lib/use-feeds';
import { usePageTitle } from '@/lib/use-page-title';
import { FeedDeleteDialog, type FeedDeleteMode } from './feed-delete-dialog';
import { FeedListItem } from './feed-list-item';
import { FeedLoadMore } from './feed-load-more';
import { buildFeedsUrl, FeedScopeFilter, parseFeedScope } from './feed-scope-filter';

const SECTION_LABELS: Record<FeedScope, () => string> = {
  all: m['feeds.list.section.all'],
  mine: m['feeds.list.section.mine'],
  shared: m['feeds.list.section.shared'],
};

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
  const schema = useFeedSchema();
  const capId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [target, setTarget] = useState<DeleteTarget | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  usePageTitle(m['feeds.title']());

  // A 404 here means the server has no feed routes, which must not read as an empty list.
  const unavailable = list.error instanceof FeedNotFoundError || schema.error instanceof FeedNotFoundError;
  const max = schema.data?.limits.maxFeedsPerOwner;
  const atCap = max !== undefined && !!ownCount.data && (ownCount.data.count >= max || ownCount.data.hasMore);
  const feeds = list.data?.pages.flatMap((page) => page.feeds) ?? [];

  const createButton = (label: string) =>
    atCap ? (
      <Button disabled aria-describedby={capId}>
        {label}
      </Button>
    ) : (
      <Button asChild>
        <Link href="/_feeds/new">{label}</Link>
      </Button>
    );

  const header = (
    <div>
      <h1 ref={headingRef} tabIndex={-1} className="text-2xl font-semibold">
        {m['feeds.title']()}
      </h1>
      <p className="mt-1 text-sm text-muted-foreground">{m['feeds.lead']()}</p>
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
      {header}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <FeedScopeFilter value={scope} onChange={onScopeChange} />
        {createButton(m['feeds.list.create']())}
      </div>
      {atCap && (
        <p id={capId} className="text-sm text-muted-foreground">
          {m['feeds.list.cap']({ max })}
        </p>
      )}

      <PageListSectionHeader icon={ListFilter} label={SECTION_LABELS[scope]()} />

      {list.isLoading && <PageRowsSkeleton rows={5} />}

      {list.error && !list.data && <ErrorAlert message={m['feeds.list.error']()} onRetry={() => void list.refetch()} />}

      {list.data && (
        <>
          {feeds.length > 0 ? (
            <Card className="gap-0 divide-y overflow-hidden py-0">
              {feeds.map((feed) => (
                <FeedListItem
                  key={feed.id}
                  feed={feed}
                  actor={user}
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
