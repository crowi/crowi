'use client';

import type { Feed } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { ArrowLeft, ListFilter } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { PageListEmptyCard, PageRowsCard, PageRowsSkeleton } from '@/components/page-list/page-list-shared';
import { Button } from '@/components/ui/button';
import { ErrorAlert } from '@/components/ui/error-alert';
import { NotFoundCard } from '@/components/ui/not-found-card';
import { formatDistanceToNow } from '@/lib/date-utils';
import { hasKeywordCondition, isRoleConditionsUnavailable, keywordFailureMessage, keywordStateOf } from '@/lib/feed-definition';
import { canDeleteFeedAsAdmin, canDeleteFeedAsOwner, canEditFeed } from '@/lib/feed-permissions';
import { displayUserName } from '@/lib/page-display-user';
import { useAuth } from '@/lib/use-auth';
import { FeedNotFoundError, FeedUnavailableError, FeedValidationError, useFeed, useFeedItems, useFeedSchema } from '@/lib/use-feeds';
import { usePageTitle } from '@/lib/use-page-title';
import { FeedDefinitionPanel } from './feed-definition-panel';
import { FeedDegradedNote } from './feed-degraded-note';
import { FeedDeleteDialog, type FeedDeleteMode } from './feed-delete-dialog';
import { FeedLoadMore } from './feed-load-more';

export interface FeedViewProps {
  id: string;
}

const loadErrorMessage = (error: Error) => {
  if (error instanceof FeedValidationError && isRoleConditionsUnavailable(error.fieldErrors)) return m['feeds.view.degraded_role_legacy']();
  if (!(error instanceof FeedUnavailableError)) return m['feeds.list.error']();
  return keywordFailureMessage(error.keywordUnavailableCode) ?? m['feeds.view.timeout']();
};

function BackLink() {
  return (
    <Link href="/_feeds" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
      <ArrowLeft className="h-4 w-4" aria-hidden />
      {m['feeds.view.back']()}
    </Link>
  );
}

export function FeedView({ id }: FeedViewProps) {
  const { user } = useAuth();
  const detail = useFeed(id);
  const feed = detail.data;
  const items = useFeedItems(id, feed?.updatedAt ?? null);
  // A 404 from either query means the feed is gone, so nothing cached about it may stay on screen or in the tab title.
  const gone = detail.error instanceof FeedNotFoundError || items.error instanceof FeedNotFoundError;
  usePageTitle(gone ? null : (feed?.name ?? null));

  if (gone) {
    return <NotFoundCard title={m['feeds.view.not_found_title']()} body={m['feeds.view.not_found_body']()} actions={<BackLink />} />;
  }

  if (!feed) {
    return (
      <div className="space-y-4">
        <BackLink />
        {detail.error ? <ErrorAlert message={loadErrorMessage(detail.error)} onRetry={() => void detail.refetch()} /> : <PageRowsSkeleton rows={5} />}
      </div>
    );
  }

  // Keyed by the reader as well, so nothing of one account's view carries over to another.
  return <FeedContent key={`${feed.id}:${user?.id ?? ''}`} feed={feed} items={items} />;
}

function FeedContent({ feed, items }: { feed: Feed; items: ReturnType<typeof useFeedItems> }) {
  const router = useRouter();
  const { user } = useAuth();
  const [deleteMode, setDeleteMode] = useState<FeedDeleteMode>('owner');
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);

  const canEdit = !!user && !feed.owner.deleted && canEditFeed(user, feed);
  const canDelete = !!user && canDeleteFeedAsOwner(user, feed);
  const canAdminDelete = !!user && canDeleteFeedAsAdmin(user, feed);
  const rows = items.data?.pages.flatMap((page) => page.items) ?? [];
  // Only a keyword feed depends on how far search lags behind, so only it reads the schema.
  const keyword = hasKeywordCondition(feed.definition);
  const schema = useFeedSchema({ enabled: keyword });
  const lagMs = keyword && schema.data ? keywordStateOf(schema.data.conditions).lagMs : 0;

  const openDelete = (mode: FeedDeleteMode, opener: HTMLButtonElement) => {
    setTrigger(opener);
    setDeleteMode(mode);
    setDeleteOpen(true);
  };

  return (
    <div className="min-w-0 space-y-4">
      <BackLink />

      <div className="space-y-2">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <h1 className="min-w-0 text-2xl font-semibold [overflow-wrap:anywhere]">{feed.name}</h1>
          <div className="flex flex-wrap gap-2">
            {canEdit && (
              <Button asChild variant="outline" size="sm">
                <Link href={`/_feeds/${feed.id}/edit`}>{m['feeds.view.edit']()}</Link>
              </Button>
            )}
            {canDelete && (
              <Button variant="outline" size="sm" onClick={(event) => openDelete('owner', event.currentTarget)}>
                {m['feeds.view.delete']()}
              </Button>
            )}
            {canAdminDelete && (
              <Button variant="outline" size="sm" onClick={(event) => openDelete('admin', event.currentTarget)}>
                {m['feeds.view.admin_delete']()}
              </Button>
            )}
          </div>
        </div>
        {feed.description && <p className="whitespace-pre-line text-sm text-muted-foreground [overflow-wrap:anywhere]">{feed.description}</p>}
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <span className="min-w-0 [overflow-wrap:anywhere]">{displayUserName(feed.owner, feed.owner.username)}</span>
          <span aria-hidden>·</span>
          <span className="rounded-full bg-muted px-2 py-0.5 font-medium">
            {feed.visibility === 'workspace' ? m['feeds.list.badge_shared']() : m['feeds.list.badge_private']()}
          </span>
          <span aria-hidden>·</span>
          <time dateTime={feed.updatedAt}>{formatDistanceToNow(feed.updatedAt)}</time>
        </div>
      </div>

      <FeedDefinitionPanel definition={feed.definition} visibility={feed.visibility} />

      {feed.definition.match.concat(feed.definition.exclude ?? []).some((clause) => clause.field === 'author' && clause.roles) && (
        <p className="text-xs text-muted-foreground">{m['feeds.view.role_refresh']()}</p>
      )}

      <FeedDegradedNote
        definition={feed.definition}
        clauses={[feed.degraded, ...(items.data?.pages ?? []).map((page) => page.degraded)].flatMap((entry) => entry?.clauses ?? [])}
        roleConditionsUnavailable={feed.degraded?.roleConditionsUnavailable}
      />

      {lagMs > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <p className="min-w-0 text-xs text-muted-foreground">{m['feeds.view.keyword_lag']({ seconds: Math.ceil(lagMs / 1000) })}</p>
          <Button type="button" variant="outline" size="sm" disabled={items.isFetching} onClick={() => void items.refetch()}>
            {m['feeds.view.keyword_refresh']()}
          </Button>
        </div>
      )}

      {items.isLoading && <PageRowsSkeleton rows={5} />}

      {items.error && !items.data && <ErrorAlert message={loadErrorMessage(items.error)} onRetry={() => void items.refetch()} />}

      {items.data && (
        <>
          {rows.length > 0 ? (
            <PageRowsCard pages={rows} />
          ) : (
            <PageListEmptyCard icon={ListFilter} message={items.hasNextPage ? m['feeds.view.empty_page_more']() : m['feeds.view.empty']()} />
          )}

          {items.error && (
            <ErrorAlert message={loadErrorMessage(items.error)} onRetry={() => void (items.isFetchNextPageError ? items.fetchNextPage() : items.refetch())} />
          )}

          <FeedLoadMore
            key={feed.updatedAt}
            hasNextPage={items.hasNextPage}
            isLoading={items.isFetchingNextPage}
            onLoadMore={() => void items.fetchNextPage()}
            count={rows.length}
            endMessage={m['feeds.view.end']()}
            loadedMessage={(count) => m['feeds.view.loaded']({ count })}
          />
        </>
      )}

      <FeedDeleteDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        feed={feed}
        mode={deleteMode}
        onDeleted={() => router.push('/_feeds')}
        returnFocusTo={trigger}
      />
    </div>
  );
}
