'use client';

import { useEffect, useRef, useState } from 'react';
import { LoadMoreButton } from '@/components/page-list/page-list-shared';

export interface FeedLoadMoreProps {
  hasNextPage: boolean;
  isLoading: boolean;
  onLoadMore: () => void;
  /** Rows shown so far, announced when the last page arrives. */
  count: number;
  endMessage: string;
  loadedMessage: (count: number) => string;
  /** `false` leaves the announcement to the caller's own status region. */
  announce?: boolean;
  label?: string;
  loadingLabel?: string;
}

/**
 * The pager under a feed list. Focus stays on the button while there is more to read, and moves to the end marker
 * once the last page the reader asked for removes it, unless the reader has moved elsewhere meanwhile.
 */
export function FeedLoadMore({
  hasNextPage,
  isLoading,
  onLoadMore,
  count,
  endMessage,
  loadedMessage,
  announce = true,
  label,
  loadingLabel,
}: FeedLoadMoreProps) {
  const [requested, setRequested] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLParagraphElement>(null);
  const reachedEnd = requested && !hasNextPage;

  useEffect(() => {
    if (!reachedEnd) return;
    // Removing or disabling the button leaves the focus on the body.
    const active = document.activeElement;
    if (active === document.body || rootRef.current?.contains(active)) endRef.current?.focus();
  }, [reachedEnd]);

  // A button that is disabled while loading drops focus to the body in browsers; give it back.
  useEffect(() => {
    if (!requested || isLoading || !hasNextPage) return;
    if (document.activeElement === document.body) buttonRef.current?.querySelector('button')?.focus();
  }, [requested, isLoading, hasNextPage]);

  return (
    <div ref={rootRef} className="space-y-2">
      {hasNextPage && (
        <div ref={buttonRef}>
          <LoadMoreButton
            onClick={() => {
              setRequested(true);
              onLoadMore();
            }}
            isLoading={isLoading}
            label={label}
            loadingLabel={loadingLabel}
          />
        </div>
      )}
      {reachedEnd && (
        <p ref={endRef} tabIndex={-1} className="text-center text-sm text-muted-foreground">
          {endMessage}
        </p>
      )}
      {announce && (
        <div role="status" aria-live="polite" className="sr-only">
          {reachedEnd ? loadedMessage(count) : ''}
        </div>
      )}
    </div>
  );
}
