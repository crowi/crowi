'use client';

import type { PageWithRevision } from '@crowi/api-contract';
import { safeDecodeFragment } from '@crowi/api-contract/html-sanitizer';
import { usePathname, useSearchParams } from 'next/navigation';
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { PageBody, type PageBodyRenderStatus } from '@/components/page-view/page-body';

interface PageContentProps {
  page: PageWithRevision;
  /** Opens the editor; passed only where the viewer may edit the body. */
  onEdit?: () => void;
  /** Reports how far the body got. */
  onRenderStatus?: (status: PageBodyRenderStatus) => void;
}

// Subscribe to URL hash changes via `useSyncExternalStore`. Both
// browser-initiated (back/forward, TOC clicks, anchor copy) and our
// own `clearTarget` (which fires a synthetic event after replaceState)
// route through the `hashchange` listener — keeps the URL the single
// source of truth and dodges React 19's `set-state-in-effect` rule
// that flagged the Phase 2 useState + useEffect bridge.
const HASH_CHANGE_EVENT = 'hashchange';
const subscribeHash = (cb: () => void) => {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener(HASH_CHANGE_EVENT, cb);
  return () => window.removeEventListener(HASH_CHANGE_EVENT, cb);
};
// SSR snapshot is empty string; client snapshot reads the live hash.
// Both must be stable string values (not new objects) so React's
// shallow compare doesn't loop.
const getHashSnapshot = () => (typeof window === 'undefined' ? '' : safeDecodeFragment(window.location.hash.slice(1)));
const getHashServerSnapshot = () => '';

/** The page body on the page screen: it follows the URL's hash, query and revision. */
export function PageContent({ page, onEdit, onRenderStatus }: PageContentProps) {
  // One policy fetch per displayed view: a path / page / explicit-revision
  // change opens a new view, while a refetched body or a new current revision
  // of the same page does not.
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const explicitRevisionId = searchParams?.get('revision_id') ?? '';
  const hasQuery = (searchParams?.toString() ?? '') !== '';
  const linkContext = useMemo(() => ({ path: page.path, hasQuery }), [page.path, hasQuery]);

  // URL hash is the single source of truth; `useSyncExternalStore`
  // re-renders on every `hashchange` (TOC click, anchor copy, browser
  // back/forward, or our synthetic dispatch from `clearTarget`).
  const targetHash = useSyncExternalStore(subscribeHash, getHashSnapshot, getHashServerSnapshot);

  // Strip the hash without scrolling. `replaceState` skips the native
  // `hashchange` event, so we dispatch one ourselves to nudge
  // useSyncExternalStore subscribers.
  const clearTarget = useCallback(() => {
    if (typeof window === 'undefined') return;
    history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    window.dispatchEvent(new HashChangeEvent(HASH_CHANGE_EVENT));
  }, []);

  return (
    <PageBody
      page={page}
      onEdit={onEdit}
      linkContext={linkContext}
      targetHash={targetHash}
      onClearTarget={clearTarget}
      sanitizationKey={JSON.stringify([pathname, page._id, explicitRevisionId])}
      onRenderStatus={onRenderStatus}
    />
  );
}
