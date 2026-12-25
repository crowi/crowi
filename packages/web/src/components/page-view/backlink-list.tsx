'use client';

import { useId, useMemo, useState } from 'react';
import Link from 'next/link';
import { keepPreviousData } from '@tanstack/react-query';
import { Link2, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { UserAvatar } from '@/components/user-avatar';
import { BACKLINKS_FETCH_LIMIT, useBacklinks } from '@/lib/use-backlinks';
import { pagePathToHref } from '@/lib/page-path';
import { SCROLL_TARGETS, scrollTargetRef } from '@/lib/scroll-to-section';
import * as m from '@paraglide/messages.js';

const INITIAL_VISIBLE = 5;
const PAGE_SIZE = 5;

interface BacklinkListProps {
  pageId: string;
}

/**
 * Aux panel rendered inside the page Card. Mirrors the legacy React
 * Backlink.js (git ce868a2e) behaviour:
 * - Show the first `INITIAL_VISIBLE` records.
 * - Hide the panel entirely when there are zero backlinks.
 * - "Read More" shows `PAGE_SIZE` more.
 *
 * It reads the `BACKLINKS_FETCH_LIMIT` fetch the header count already made,
 * so the page view issues one backlinks request and "Read More" opens without
 * one until that fetch is exhausted. Past it, the fetch limit follows the
 * shown count and re-fetches at the new key (offset stays at 0 — simpler than
 * maintaining an accumulator).
 *
 * Errors are silently treated as empty (the hook returns an empty payload
 * on non-200), so a failing API call never prevents the page from rendering.
 */
export function BacklinkList({ pageId }: BacklinkListProps) {
  const [visible, setVisible] = useState(INITIAL_VISIBLE);
  // Reached by the backlink shortcut through the registered ref; the DOM
  // id only ties the heading to its section label.
  const headingId = useId();
  const headingRef = useMemo(() => scrollTargetRef(SCROLL_TARGETS.BACKLINKS), []);
  // Past the fetch limit the key changes; keeping the previous rows on screen
  // during that re-fetch stops the panel from vanishing and the page jumping.
  // Only for the same page: when this component stays mounted while `pageId`
  // changes, the old page's backlinks must not show as the new page's.
  const { data, isLoading, isFetching } = useBacklinks(pageId, {
    limit: Math.max(visible, BACKLINKS_FETCH_LIMIT),
    placeholderData: (previousData, previousQuery) => (previousQuery?.queryKey[1] === pageId ? keepPreviousData(previousData) : undefined),
  });

  const fetched = data?.backlinks ?? [];
  const backlinks = fetched.slice(0, visible);
  const hasNext = fetched.length > visible || (data?.hasNext ?? false);

  // Initial load (no data yet) shows nothing — same end state as 0 backlinks.
  // We don't render a spinner here to keep the panel fully invisible until we
  // know the page actually has incoming links.
  if (isLoading) return null;
  if (fetched.length === 0) return null;

  return (
    <section className="mt-6 pt-6 border-t" aria-labelledby={headingId}>
      <h3 id={headingId} ref={headingRef} className="flex items-center gap-2 text-sm font-semibold text-muted-foreground mb-3 scroll-mt-4 outline-none">
        <Link2 className="h-4 w-4" aria-hidden="true" />
        {m['page.backlinks_heading']()}
      </h3>
      <ul className="space-y-2">
        {backlinks.map((b) => {
          const author = b.fromRevision.author;
          return (
            <li key={b._id} className="flex items-center gap-3 text-sm">
              {author ? (
                <UserAvatar user={author} size="sm" />
              ) : (
                // Keep the row layout stable when the author is missing
                // (e.g. populated user was deleted). Empty placeholder ring.
                <div className="h-6 w-6 rounded-full bg-muted" aria-hidden="true" />
              )}
              <Link href={pagePathToHref(b.fromPage.path)} className="text-foreground hover:text-primary transition-colors truncate" title={b.fromPage.path}>
                {b.fromPage.path}
              </Link>
            </li>
          );
        })}
      </ul>
      {hasNext && (
        <div className="mt-3">
          <Button variant="ghost" size="sm" disabled={isFetching} onClick={() => setVisible((current) => current + PAGE_SIZE)}>
            {isFetching ? (
              <>
                <Loader2 className="h-4 w-4 mr-1 animate-spin" />
                {m['common.loading']()}
              </>
            ) : (
              m['page.backlinks_read_more']()
            )}
          </Button>
        </div>
      )}
    </section>
  );
}
