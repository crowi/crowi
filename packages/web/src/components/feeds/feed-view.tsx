'use client';

import type { Feed, FeedDegraded, FeedResponseDefinition } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { ArrowLeft, ListFilter } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { PageListEmptyCard, PageRowsCard, PageRowsSkeleton } from '@/components/page-list/page-list-shared';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { ErrorAlert } from '@/components/ui/error-alert';
import { NotFoundCard } from '@/components/ui/not-found-card';
import { formatDistanceToNow } from '@/lib/date-utils';
import { canDeleteFeedAsAdmin, canDeleteFeedAsOwner, canEditFeed } from '@/lib/feed-permissions';
import { displayUserName } from '@/lib/page-display-user';
import { useAuth } from '@/lib/use-auth';
import { FeedNotFoundError, FeedUnavailableError, useFeed, useFeedItems } from '@/lib/use-feeds';
import { usePageTitle } from '@/lib/use-page-title';
import { FeedDefinitionPanel } from './feed-definition-panel';
import { FeedDeleteDialog, type FeedDeleteMode } from './feed-delete-dialog';
import { FeedLoadMore } from './feed-load-more';

export interface FeedViewProps {
  id: string;
}

const loadErrorMessage = (error: Error) => (error instanceof FeedUnavailableError ? m['feeds.view.timeout']() : m['feeds.list.error']());

function BackLink() {
  return (
    <Link href="/_feeds" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
      <ArrowLeft className="h-4 w-4" aria-hidden />
      {m['feeds.view.back']()}
    </Link>
  );
}

/** The server names the clauses it could not evaluate; each becomes one of this wiki's own sentences. */
function degradedMessages(definition: FeedResponseDefinition, clauses: readonly string[]): string[] {
  const messages = clauses.map((path) => {
    const [section, index, ...rest] = path.split('.');
    if (rest.includes('roles')) return m['feeds.view.degraded_role']();
    const clause = section === 'match' || section === 'exclude' ? definition[section]?.[Number(index)] : undefined;
    return clause?.field === 'text' ? m['feeds.view.degraded_keyword']() : m['feeds.view.degraded_generic']();
  });
  return [...new Set(messages)];
}

function DegradedNote({ definition, degraded }: { definition: FeedResponseDefinition; degraded: (FeedDegraded | undefined)[] }) {
  const clauses = degraded.flatMap((entry) => entry?.clauses ?? []);
  if (clauses.length === 0) return null;
  return (
    <Alert role="note">
      <AlertDescription>
        <p>{m['feeds.view.degraded']()}</p>
        {degradedMessages(definition, clauses).map((message) => (
          <p key={message}>{message}</p>
        ))}
      </AlertDescription>
    </Alert>
  );
}

export function FeedView({ id }: FeedViewProps) {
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

  return <FeedContent key={feed.id} feed={feed} items={items} />;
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

      <DegradedNote definition={feed.definition} degraded={[feed.degraded, items.data?.pages[0]?.degraded]} />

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
