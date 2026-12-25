'use client';

import * as m from '@paraglide/messages.js';
import { ListFilter } from 'lucide-react';
import { useEffect, useState } from 'react';
import { PageRowsSkeleton } from '@/components/page-list/page-list-shared';
import { ErrorAlert } from '@/components/ui/error-alert';
import { isRoleConditionsUnavailable, keywordFailureMessage, keywordUnavailableReason } from '@/lib/feed-definition';
import {
  FEED_PREVIEW_PAGE_SIZE,
  type FeedPreviewProps,
  type FeedPreviewState,
  FeedRateLimitError,
  FeedUnavailableError,
  FeedValidationError,
} from '@/lib/use-feeds';
import { cn } from '@/lib/utils';
import { FeedDegradedNote } from './feed-degraded-note';
import { FeedLoadMore } from './feed-load-more';
import { FeedPreviewCount } from './feed-preview-count';
import { FeedPreviewRows } from './feed-preview-rows';

export type { FeedPreviewProps };

const SKELETON_DELAY_MS = 300;

function useSlowLoading(loading: boolean): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!loading) return;
    const timer = setTimeout(() => setSlow(true), SKELETON_DELAY_MS);
    return () => {
      clearTimeout(timer);
      setSlow(false);
    };
  }, [loading]);
  return loading && slow;
}

/** Seconds a reader still has to wait, or `null` when no preview limit applies. */
function limitedSeconds(state: FeedPreviewState): number | null {
  if (state.error instanceof FeedRateLimitError && state.error.retryAfterSeconds !== undefined) return state.error.retryAfterSeconds;
  const remaining = state.rateLimitedUntil === undefined ? 0 : state.rateLimitedUntil - Date.now();
  return remaining > 0 ? Math.ceil(remaining / 1000) : null;
}

function statusText(state: FeedPreviewState): string {
  if (state.status === 'loading') return m['feeds.builder.preview_loading']();
  if (state.error instanceof FeedValidationError) {
    const keyword = keywordUnavailableReason(state.error.keywordUnavailableCode);
    if (keyword) return keyword;
    return isRoleConditionsUnavailable(state.error.fieldErrors) ? m['feeds.view.degraded_role_legacy']() : m['feeds.validation.preview_query']();
  }
  if (state.status === 'ready' && state.items.length > 0) {
    return m['feeds.builder.preview_showing']({ count: Math.min(state.items.length, FEED_PREVIEW_PAGE_SIZE) });
  }
  return '';
}

export function FeedPreview({ state, definitionKey, onRequestMore, onRetry }: FeedPreviewProps) {
  const { items, nextCursor, status, error } = state;
  const showSkeleton = useSlowLoading(status === 'loading' && items.length === 0);
  const seconds = limitedSeconds(state);
  const current = definitionKey !== null && state.definitionKey === definitionKey;
  const failed = status === 'error' && !(error instanceof FeedRateLimitError) && !(error instanceof FeedValidationError);
  const empty = status === 'ready' && items.length === 0;
  const shown = items.slice(0, FEED_PREVIEW_PAGE_SIZE);

  return (
    <section className="min-w-0 space-y-2.5" aria-labelledby="feed-preview-heading">
      <h2 id="feed-preview-heading" className="text-[17px] font-semibold">
        {m['feeds.builder.preview_heading']()}
      </h2>

      <p role="status" aria-live="polite" className={cn('text-sm text-muted-foreground', status !== 'error' && 'sr-only')}>
        {statusText(state)}
      </p>

      {seconds !== null && (
        <p role="status" className="text-sm">
          {m['feeds.builder.preview_limited']({ seconds })}
        </p>
      )}

      {failed && (
        <ErrorAlert
          message={
            error instanceof FeedUnavailableError
              ? (keywordFailureMessage(error.keywordUnavailableCode) ?? m['feeds.builder.preview_timeout']())
              : m['feeds.builder.preview_error']()
          }
          onRetry={onRetry}
        />
      )}

      {/* The key is the definition that produced the shown rows. */}
      {state.definitionKey && <FeedDegradedNote definition={JSON.parse(state.definitionKey)} clauses={state.degraded?.clauses ?? []} />}

      {showSkeleton && <PageRowsSkeleton rows={FEED_PREVIEW_PAGE_SIZE} />}

      {shown.length > 0 && (
        <>
          <FeedPreviewRows pages={shown} />
          <FeedPreviewCount count={state.count} shown={shown.length} />
        </>
      )}

      {empty && (
        <div className="flex flex-col items-center gap-2.5 rounded-lg border bg-card px-5 py-11 text-center">
          <ListFilter className="size-7 text-(--crowi-primary)" aria-hidden />
          <p className="text-[15px] font-semibold">{nextCursor ? m['feeds.builder.preview_empty_page_more']() : m['feeds.builder.preview_empty']()}</p>
        </div>
      )}

      {/* Enough rows to fill the list need no further page; a search that stopped early still offers the rest. */}
      {current && items.length < FEED_PREVIEW_PAGE_SIZE && nextCursor !== undefined && (
        <FeedLoadMore
          key={state.definitionKey}
          hasNextPage
          isLoading={status === 'loading'}
          onLoadMore={() => onRequestMore(nextCursor)}
          count={items.length}
          endMessage={m['feeds.builder.preview_end']()}
          loadedMessage={(count) => m['feeds.builder.preview_loaded']({ count })}
          announce={false}
          label={m['feeds.builder.preview_more']()}
          loadingLabel={m['feeds.builder.preview_loading']()}
        />
      )}
    </section>
  );
}
