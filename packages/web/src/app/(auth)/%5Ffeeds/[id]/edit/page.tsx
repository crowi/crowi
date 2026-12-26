'use client';

import * as m from '@paraglide/messages.js';
import { use } from 'react';
import { FeedBuilder } from '@/components/feeds/feed-builder';
import { ErrorAlert } from '@/components/ui/error-alert';
import { NotFoundCard } from '@/components/ui/not-found-card';
import { canEditFeed } from '@/lib/feed-permissions';
import { useAuth } from '@/lib/use-auth';
import { FeedNotFoundError, useFeed } from '@/lib/use-feeds';

interface EditFeedPageProps {
  params: Promise<{ id: string }>;
}

export default function EditFeedPage({ params }: EditFeedPageProps) {
  const { id } = use(params);
  // The builder copies the feed once, so a cached copy must be read again before it is handed over.
  const { data: feed, error, refetch, isFetchedAfterMount } = useFeed(id, { refetchOnMount: 'always' });
  const { user } = useAuth();

  if (error instanceof FeedNotFoundError) {
    return <NotFoundCard title={m['feeds.view.not_found_title']()} body={m['feeds.view.not_found_body']()} />;
  }
  if (!feed && error) return <ErrorAlert message={m['feeds.list.error']()} onRetry={() => void refetch()} />;
  if (!feed || !user || !isFetchedAfterMount) {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {m['feeds.builder.loading']()}
      </p>
    );
  }
  if (!canEditFeed(user, feed)) return <ErrorAlert message={m['feeds.builder.forbidden']()} />;
  return <FeedBuilder key={feed.id} mode="edit" feed={feed} />;
}
