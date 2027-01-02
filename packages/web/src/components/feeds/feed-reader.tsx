'use client';

import type { Feed, FeedItem, FeedReadAllChange, PageReadResponse } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ArrowRight } from 'lucide-react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { PageRowsSkeleton } from '@/components/page-list/page-list-shared';
import { Button } from '@/components/ui/button';
import { ErrorAlert } from '@/components/ui/error-alert';
import { NotFoundCard } from '@/components/ui/not-found-card';
import { type ChangeContext, decideChangeContext } from '@/lib/feed-change';
import { feedLoadErrorMessage } from '@/lib/feed-errors';
import { canDeleteFeedAsAdmin, canDeleteFeedAsOwner, canEditFeed } from '@/lib/feed-permissions';
import { type FeedReaderFilter, formatUnreadCount, isExactZero, readerHref } from '@/lib/feed-unread';
import { feedCountOf, limitUnreadRows, sumUnreadCounts } from '@/lib/feed-unread-counts';
import { type NotifyHandle, notify } from '@/lib/notify';
import { isObjectId } from '@/lib/object-id';
import { pagePathToHref } from '@/lib/page-path';
import { pageKeys } from '@/lib/page-query-keys';
import { useAuth } from '@/lib/use-auth';
import { canMarkPageRead, useFeedUnreadCounts } from '@/lib/use-feed-read';
import { useMarkFeedAllRead, useMarkPageUnread, useUndoFeedAllRead } from '@/lib/use-feed-read-actions';
import { FeedNotFoundError, useFeed, useFeedItems } from '@/lib/use-feeds';
import { usePage } from '@/lib/use-page';
import { usePageTitle } from '@/lib/use-page-title';
import { cn } from '@/lib/utils';
import { focusNextChange } from './feed-change-view';
import { FeedCover } from './feed-cover';
import { FeedDeleteDialog, type FeedDeleteMode } from './feed-delete-dialog';
import { hasOpenOverlay, type ReaderKeyAction, readerKeyAction } from './feed-reader-keys';
import { FeedReaderList, nextUnreadId, updatedAtOf } from './feed-reader-list';
import { FeedReaderPane } from './feed-reader-pane';
import { FeedReaderRail } from './feed-reader-rail';

export interface FeedReaderProps {
  id: string;
}

/** The reading screen breaks out of the centred column and fills the viewport under the header. */
const FRAME_CLASSNAME = 'mx-[calc(50%-50vw)] -my-8 flex h-[calc(100dvh-3.75rem)] w-screen flex-col overflow-hidden';
const READ_ALL_TOAST_MS = 6000;
const PENDING_CHANGE_CONTEXT: ChangeContext = { baseRevisionId: undefined, lastReadRevisionId: null, readAt: null };

function BackLink() {
  return (
    <Link href="/_feeds" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
      <ArrowLeft className="h-4 w-4" aria-hidden />
      {m['feeds.view.back']()}
    </Link>
  );
}

export function FeedReader({ id }: FeedReaderProps) {
  const { user } = useAuth();
  const detail = useFeed(id);
  const feed = detail.data;
  const [itemsGoneFor, setItemsGoneFor] = useState<string | null>(null);
  // A 404 from the feed or its listing means it is gone, so nothing cached about it may stay on screen or in the tab title.
  const gone = itemsGoneFor === (user?.id ?? '') || detail.error instanceof FeedNotFoundError;
  usePageTitle(gone ? null : (feed?.name ?? null));

  if (gone) {
    return <NotFoundCard title={m['feeds.view.not_found_title']()} body={m['feeds.view.not_found_body']()} actions={<BackLink />} />;
  }

  if (!feed) {
    return (
      <div className="space-y-4">
        <BackLink />
        {detail.error ? <ErrorAlert message={feedLoadErrorMessage(detail.error)} onRetry={() => void detail.refetch()} /> : <PageRowsSkeleton rows={5} />}
      </div>
    );
  }

  // Keyed by the reader as well, so nothing of one account's view carries over to another.
  return (
    <ReaderBody key={`${feed.id}:${user?.id ?? ''}`} feed={feed} onRefetchFeed={() => void detail.refetch()} onGone={() => setItemsGoneFor(user?.id ?? '')} />
  );
}

const dedupeById = (rows: FeedItem[]) => [...new Map([...rows].reverse().map((row) => [row._id, row])).values()].reverse();

const byNewest = (a: FeedItem, b: FeedItem) => updatedAtOf(b).localeCompare(updatedAtOf(a)) || b._id.localeCompare(a._id);

const asRead = (row: FeedItem): FeedItem => ({
  ...row,
  read: { unread: false, lastReadRevisionId: row.read?.lastReadRevisionId ?? null, readAt: row.read?.readAt ?? null },
});

const asUnread = (row: FeedItem): FeedItem => ({ ...row, read: { unread: true, lastReadRevisionId: null, readAt: null } });

/** Rows kept on the unread list after they were read, discarded when `scope` changes. */
interface Kept {
  scope: string;
  rows: Map<string, FeedItem>;
  /** The open page already taken into `rows`. */
  taken: string | null;
}

function ReaderBody({ feed, onRefetchFeed, onGone }: { feed: Feed; onRefetchFeed: () => void; onGone: () => void }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();
  const { user } = useAuth();

  const rawPage = searchParams.get('page');
  const openPageId = rawPage && isObjectId(rawPage) ? rawPage : null;
  const filter: FeedReaderFilter = searchParams.get('filter') === 'all' ? 'all' : 'unread';
  const scope = `${filter}|${feed.updatedAt}`;

  const items = useFeedItems(feed.id, feed.updatedAt, { unread: filter === 'unread', refetchOnMount: 'always' });
  const counts = useFeedUnreadCounts({ live: true });
  const page = usePage({ page_id: openPageId ?? undefined });
  const count = feedCountOf(counts.data, feed.id);
  const countText = count ? (formatUnreadCount(count.count, count.truncated) ?? m['feeds.unread.partial']()) : null;
  const total = counts.data ? sumUnreadCounts(counts.data) : null;

  const [kept, setKept] = useState<Kept>({ scope, rows: new Map(), taken: null });
  const [showCover, setShowCover] = useState(false);
  const [status, setStatus] = useState<{ pageId: string | null; text: string }>({ pageId: null, text: '' });
  const [opened, setOpened] = useState<Record<string, { updated: boolean }>>({});
  /** By `pageId:revisionId`, so a newer revision of a page is compared with its own base. */
  const [changeContextByRevision, setChangeContextByRevision] = useState<Record<string, ChangeContext>>({});
  const [resume, setResume] = useState<{ scope: string; cursor: string } | null>(null);
  const [deletion, setDeletion] = useState<{ mode: FeedDeleteMode; trigger: HTMLElement | null }>({ mode: 'owner', trigger: null });
  const [deleteOpen, setDeleteOpen] = useState(false);

  const rootRef = useRef<HTMLDivElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const aliveRef = useRef(true);
  const openPageIdRef = useRef(openPageId);
  const filterRef = useRef(filter);
  const updatedAtRef = useRef(feed.updatedAt);
  const undoToastsRef = useRef<NotifyHandle[]>([]);

  const serverRows = dedupeById(items.data?.pages.flatMap((entry) => entry.items) ?? []);
  const limited =
    filter === 'unread' ? limitUnreadRows(serverRows, count, !!items.hasNextPage) : { rows: serverRows, hasNextPage: !!items.hasNextPage, cutOff: false };
  const rows = !items.data ? [] : filter === 'unread' ? dedupeById([...limited.rows, ...kept.rows.values()]).sort(byNewest) : limited.rows;
  const hasMore = limited.hasNextPage;
  const openIndex = rows.findIndex((row) => row._id === openPageId);
  const openRow = openPageId ? (rows[openIndex] ?? serverRows.find((row) => row._id === openPageId)) : undefined;

  // Adjusted while rendering, so a row never leaves the list between being read and being kept.
  if (kept.scope !== scope) {
    setKept({ scope, rows: new Map(), taken: null });
  } else if (filter === 'unread' && kept.taken !== openPageId) {
    if (!openPageId) setKept({ ...kept, taken: null });
    else if (openRow) setKept({ ...kept, rows: new Map(kept.rows).set(openPageId, asRead(openRow)), taken: openPageId });
  }
  if (resume && resume.scope !== scope) setResume(null);

  const shownRevisionId = page.page?._id === openPageId ? page.page?.revision?._id : undefined;
  const changeKey = openPageId && shownRevisionId ? `${openPageId}:${shownRevisionId}` : null;
  // The row's read state from before this view is recorded; recording it rewrites the row to the shown revision.
  const rowRead = openRow?.read;
  if (changeKey && rowRead?.lastReadRevisionId && rowRead.lastReadRevisionId !== shownRevisionId) {
    const context = changeContextByRevision[changeKey] ?? PENDING_CHANGE_CONTEXT;
    const settled = !!context.baseRevisionId && context.lastReadRevisionId === context.baseRevisionId;
    if (!settled && (context.lastReadRevisionId !== rowRead.lastReadRevisionId || context.readAt !== rowRead.readAt)) {
      setChangeContextByRevision({
        ...changeContextByRevision,
        [changeKey]: { ...context, lastReadRevisionId: rowRead.lastReadRevisionId, readAt: rowRead.readAt },
      });
    }
  }

  // The unread listing alone cannot tell a feed with no page from one that has been read through.
  const probe = useFeedItems(feed.id, feed.updatedAt, { enabled: filter === 'unread' && !!items.data && rows.length === 0 && !hasMore });
  let noPages: boolean | undefined;
  if (rows.length > 0) noPages = false;
  else if (items.data && !hasMore) {
    if (filter === 'all') noPages = true;
    else if (probe.data) noPages = probe.data.pages[0]?.items.length === 0 && !probe.data.pages[0]?.nextCursor;
    else if (probe.isError) noPages = false;
  }

  if (!openPageId && status.pageId) setStatus({ ...status, pageId: null });
  if (openPageId && openIndex >= 0 && status.pageId !== openPageId) {
    const unreadRows = rows.filter((row) => row.read?.unread === true).length;
    setStatus({
      pageId: openPageId,
      text: m['feeds.reader.position']({ total: rows.length, index: openIndex + 1, unread: countText ?? unreadRows }),
    });
  }
  const announce = (text: string) => setStatus((previous) => ({ ...previous, text }));

  const itemsMissing = items.error instanceof FeedNotFoundError;
  useEffect(() => {
    if (itemsMissing) onGone();
  }, [itemsMissing, onGone]);

  useEffect(() => {
    openPageIdRef.current = openPageId;
    filterRef.current = filter;
    updatedAtRef.current = feed.updatedAt;
  });

  useEffect(() => {
    aliveRef.current = true;
    // The array is only ever appended to, so the cleanup sees every toast shown meanwhile.
    const toasts = undoToastsRef.current;
    return () => {
      aliveRef.current = false;
      // An undo left on screen would rewrite read state after the reader moved on.
      for (const toast of toasts) toast.dismiss();
    };
  }, []);

  // The list refetches on a new definition; a stale count of zero must not hide what it now holds.
  const countedRef = useRef(feed.updatedAt);
  const refetchCounts = counts.refetch;
  useEffect(() => {
    if (countedRef.current === feed.updatedAt) return;
    countedRef.current = feed.updatedAt;
    void refetchCounts();
  }, [feed.updatedAt, refetchCounts]);

  const refetchPage = page.refetch;
  useEffect(() => {
    if (!openPageId) return;
    const onFocus = () => void refetchPage();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [openPageId, refetchPage]);

  // A list newer than the body on screen means the body has to be read again.
  const listedRevision = serverRows.find((row) => row._id === openPageId)?.revision;
  const listedRevisionId = typeof listedRevision === 'object' ? listedRevision._id : undefined;
  useEffect(() => {
    if (!openPageId || !listedRevisionId || !shownRevisionId || listedRevisionId === shownRevisionId) return;
    void queryClient.invalidateQueries({ queryKey: pageKeys.detail({ page_id: openPageId }) });
  }, [openPageId, listedRevisionId, shownRevisionId, queryClient]);

  const previousPageRef = useRef<string | null>(null);
  useEffect(() => {
    const previous = previousPageRef.current;
    previousPageRef.current = openPageId;
    if (previous === openPageId) return;
    const rowOf = (pageId: string) => rootRef.current?.querySelector<HTMLElement>(`[data-page-id="${pageId}"]`);
    if (openPageId) {
      if (paneRef.current) paneRef.current.scrollTop = 0;
      paneRef.current?.focus({ preventScroll: true });
      rowOf(openPageId)?.scrollIntoView?.({ block: 'nearest' });
    } else if (previous) {
      (rowOf(previous) ?? headingRef.current)?.focus();
    }
  }, [openPageId]);

  const go = (pageId: string | null, nextFilter: FeedReaderFilter = filter) => {
    const href = readerHref(feed.id, { page: pageId, filter: nextFilter });
    // Only opening from the list adds a history entry, so Back on a narrow screen returns to the list once.
    if (pageId && !openPageId) router.push(href, { scroll: false });
    else router.replace(href, { scroll: false });
  };
  const openPage = (pageId: string) => {
    setShowCover(false);
    if (pageId === openPageId) paneRef.current?.focus({ preventScroll: true });
    else go(pageId);
  };
  const closePage = () => go(null);
  const changeFilter = (next: FeedReaderFilter) => {
    setShowCover(false);
    go(null, next);
  };
  const showOverview = () => {
    setShowCover(true);
    if (openPageId) closePage();
  };

  const fetchMore = () => {
    if (items.isFetchingNextPage) return;
    announce(m['feeds.reader.loading_more']());
    void items.fetchNextPage();
  };
  const openNextUnread = () => {
    // Until the list is read, whether anything is unread is not known.
    if (!items.data) return;
    const next = nextUnreadId(rows, openPageId);
    if (next) openPage(next);
    else if (hasMore) fetchMore();
    else {
      announce(m['feeds.reader.no_more_unread']());
      notify.info(m['feeds.reader.no_more_unread']());
    }
  };
  const step = (delta: 1 | -1) => {
    const target = openIndex < 0 ? (delta > 0 ? rows[0] : undefined) : rows[openIndex + delta];
    if (target) openPage(target._id);
    else if (delta > 0 && hasMore) fetchMore();
  };

  const unreadMutation = useMarkPageUnread();
  const markAll = useMarkFeedAllRead(feed.id);
  const undo = useUndoFeedAllRead(feed.id);
  const busy = markAll.isPending || undo.isPending;

  const markUnread = () => {
    // The same pages the button is shown for.
    const readable = page.page?._id === openPageId && canMarkPageRead(page.page);
    if (!openPageId || !readable || busy || unreadMutation.isPending) return;
    const pageId = openPageId;
    setResume(null);
    unreadMutation.mutate(pageId, {
      onSuccess: () => {
        setKept((previous) => {
          const row = previous.rows.get(pageId) ?? openRow;
          return filter === 'unread' && row ? { ...previous, rows: new Map(previous.rows).set(pageId, asUnread(row)) } : previous;
        });
        setOpened((previous) => ({ ...previous, [pageId]: { updated: false } }));
        announce(m['feeds.reader.marked_unread']());
        notify.info(m['feeds.reader.marked_unread']());
        paneRef.current?.focus({ preventScroll: true });
      },
      onError: () => notify.error(m['feeds.reader.mark_unread_failed']()),
    });
  };

  const discardKept = () => setKept((previous) => ({ ...previous, rows: new Map(), taken: openPageIdRef.current }));

  const runUndo = (changes: FeedReadAllChange[]) => {
    if (undo.isPending) return;
    setResume(null);
    undo.mutate(changes, {
      onSuccess: ({ unsent }) => {
        discardKept();
        if (unsent.length === 0) {
          announce(m['feeds.reader.undone']());
          notify.info(m['feeds.reader.undone']());
          return;
        }
        undoToastsRef.current.push(
          notify.error(m['feeds.reader.undo_failed'](), { action: { label: m['feeds.reader.undo'](), onClick: () => runUndoRef.current(unsent) } }),
        );
      },
    });
  };
  const runUndoRef = useRef(runUndo);
  useEffect(() => {
    runUndoRef.current = runUndo;
  });

  const runMarkAll = (cursor?: string) => {
    setResume(null);
    const startedAt = feed.updatedAt;
    const startedScope = scope;
    announce(m['feeds.reader.mark_all_running']());
    markAll.mutate(
      { cursor, shouldContinue: () => aliveRef.current && updatedAtRef.current === startedAt },
      {
        onSuccess: ({ changes, remaining, resumeCursor, failed }) => {
          if (changes.length > 0) {
            discardKept();
            if (openPageIdRef.current) router.replace(readerHref(feed.id, { filter: filterRef.current }), { scroll: false });
          }
          if (remaining && !failed && resumeCursor && updatedAtRef.current === startedAt) setResume({ scope: startedScope, cursor: resumeCursor });
          const action = changes.length > 0 ? { label: m['feeds.reader.undo'](), onClick: () => runUndoRef.current(changes) } : undefined;
          const count = changes.length;
          const show = (level: 'info' | 'error', message: string) => {
            announce(message);
            const handle = notify[level](message, { action, durationMs: level === 'info' ? READ_ALL_TOAST_MS : undefined });
            if (action) undoToastsRef.current.push(handle);
          };
          if (failed) show('error', m['feeds.reader.mark_all_read_failed']({ count }));
          else if (remaining) show('info', m['feeds.reader.mark_all_read_partial']({ count }));
          else if (count > 0) show('info', m['feeds.reader.mark_all_read_done']({ count }));
          else announce('');
        },
      },
    );
  };

  const onReadResult = (pageId: string, revisionId: string, result: PageReadResponse | null) => {
    const marked = result?.marked === true;
    if (marked) {
      const previousRevisionId = result.previousRevisionId;
      setOpened((previous) => ({ ...previous, [pageId]: { updated: previousRevisionId !== null && previousRevisionId !== revisionId } }));
      setChangeContextByRevision((previous) => {
        const key = `${pageId}:${revisionId}`;
        const context = previous[key] ?? PENDING_CHANGE_CONTEXT;
        // Opening the same revision again is answered with that revision itself, so the first answer stays.
        if (context.baseRevisionId !== undefined) return previous;
        return { ...previous, [key]: { ...context, baseRevisionId: decideChangeContext(previousRevisionId, revisionId) } };
      });
    }
    setStatus((previous) => ({
      ...previous,
      text: `${previous.text} ${marked ? m['feeds.reader.marked_read']() : m['feeds.reader.not_marked_read']()}`.trim(),
    }));
  };

  const rowUpdated = (row: FeedItem) => row.read?.unread === true && row.read.lastReadRevisionId !== null;
  // Before this view is recorded the row says whether the page changed; afterwards the read response does.
  const isUpdated = (row: FeedItem) => (row._id === openPageId ? (opened[row._id]?.updated ?? rowUpdated(row)) : rowUpdated(row));
  const openUpdated = !!openPageId && (opened[openPageId]?.updated ?? (!!openRow && rowUpdated(openRow)));

  const openInNewTab = () => {
    const path = (page.page?._id === openPageId ? page.page?.path : undefined) ?? openRow?.path;
    if (path) window.open(pagePathToHref(path), '_blank', 'noopener');
  };

  const runKey = (action: ReaderKeyAction) => {
    switch (action) {
      case 'close':
        closePage();
        return;
      case 'next':
        openNextUnread();
        return;
      case 'down':
        step(1);
        return;
      case 'up':
        step(-1);
        return;
      case 'scroll': {
        const pane = paneRef.current;
        if (!pane || pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 4) {
          openNextUnread();
          return;
        }
        const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        pane.scrollBy({ top: pane.clientHeight * 0.85, behavior: reduced ? 'auto' : 'smooth' });
        return;
      }
      case 'unread':
        markUnread();
        return;
      case 'openTab':
        openInNewTab();
        return;
      case 'nextChange':
        focusNextChange(paneRef.current);
    }
  };

  const handleKey = (event: KeyboardEvent) => {
    const target = event.target instanceof Element ? event.target : null;
    const active = document.activeElement;
    const root = rootRef.current;
    const action = readerKeyAction(event.key, {
      editable: !!target?.closest('input, select, textarea, [contenteditable="true"]'),
      composing: event.isComposing || event.keyCode === 229,
      modifier: event.metaKey || event.ctrlKey || event.altKey,
      overlayOpen: hasOpenOverlay(),
      focusInReader: !!root && (!active || active === document.body || root.contains(active) || (active.tagName === 'MAIN' && active.contains(root))),
      pageOpen: !!openPageId,
      shift: event.shiftKey,
      repeat: event.repeat,
      onControl: !!target?.closest('button, a, [role="button"], audio, video'),
    });
    if (!action) return;
    event.preventDefault();
    runKey(action);
  };
  const handleKeyRef = useRef(handleKey);
  useEffect(() => {
    handleKeyRef.current = handleKey;
  });
  // Captured on the window, ahead of an overlay that closes itself on the same Escape.
  useEffect(() => {
    const listener = (event: KeyboardEvent) => handleKeyRef.current(event);
    window.addEventListener('keydown', listener, true);
    return () => window.removeEventListener('keydown', listener, true);
  }, []);

  const canEdit = !!user && !feed.owner.deleted && canEditFeed(user, feed);
  const canDelete = !!user && canDeleteFeedAsOwner(user, feed);
  const canAdminDelete = !!user && canDeleteFeedAsAdmin(user, feed);
  const openDelete = (mode: FeedDeleteMode, trigger: HTMLElement | null) => {
    setDeletion({ mode, trigger });
    setDeleteOpen(true);
  };

  const nextUnread = nextUnreadId(rows, openPageId);
  const nextRow = rows.find((row) => row._id === nextUnread);
  const exactZero = isExactZero(count);
  const hasPane = !!openPageId || showCover;

  return (
    <div ref={rootRef} data-feed-reader className={FRAME_CLASSNAME}>
      <div
        className={cn(
          'grid min-h-0 flex-1 grid-cols-1 grid-rows-[minmax(0,1fr)_auto]',
          'min-[46rem]:grid-cols-[52px_17rem_minmax(0,1fr)] min-[46rem]:grid-rows-[minmax(0,1fr)] min-[64.0625rem]:grid-cols-[52px_21rem_minmax(0,1fr)]',
        )}
      >
        <FeedReaderRail username={user?.username} total={total} className="hidden min-[46rem]:flex" />
        <FeedReaderList
          className={hasPane ? 'hidden min-[46rem]:flex' : 'flex'}
          feed={feed}
          filter={filter}
          onFilter={changeFilter}
          unreadText={countText}
          counts={counts.data}
          rows={rows}
          openPageId={openPageId}
          isUpdated={isUpdated}
          isLoading={items.isLoading}
          isLoaded={!!items.data}
          error={items.error}
          isFetching={items.isFetching}
          isFetchingMore={items.isFetchingNextPage}
          hasMore={hasMore}
          cutOff={limited.cutOff}
          noPages={noPages}
          onRetry={() => void (items.isFetchNextPageError ? items.fetchNextPage() : items.refetch())}
          onRefetch={() => void items.refetch()}
          onLoadMore={fetchMore}
          onOpen={openPage}
          onRefresh={() => {
            onRefetchFeed();
            void items.refetch();
            void counts.refetch();
            if (openPageId) void page.refetch();
          }}
          onMarkAll={() => runMarkAll()}
          markAllDisabled={busy || exactZero}
          onContinue={resume ? () => runMarkAll(resume.cursor) : undefined}
          continueDisabled={busy}
          onOverview={showOverview}
          canEdit={canEdit}
          canDelete={canDelete}
          canAdminDelete={canAdminDelete}
          onDelete={openDelete}
          headingRef={headingRef}
        />
        <FeedReaderPane
          className={hasPane ? 'block' : 'hidden min-[46rem]:block'}
          pageId={openPageId}
          page={page}
          paneRef={paneRef}
          updated={openUpdated}
          changeContext={changeKey ? changeContextByRevision[changeKey] : undefined}
          onReadResult={onReadResult}
          onClose={closePage}
          onPrevious={() => step(-1)}
          onNext={() => step(1)}
          hasPrevious={openIndex > 0}
          hasNext={openIndex >= 0 && (openIndex < rows.length - 1 || hasMore)}
          onMarkUnread={markUnread}
          markUnreadDisabled={busy || unreadMutation.isPending}
          onNextUnread={openNextUnread}
          nextRow={nextRow}
          allRead={!!items.data && !nextRow && !hasMore}
          count={count}
          countText={countText}
          cover={
            <FeedCover
              feed={feed}
              clauses={[feed.degraded, ...(items.data?.pages ?? []).map((entry) => entry.degraded)].flatMap((entry) => entry?.clauses ?? [])}
              count={count}
              countText={countText}
              noPages={noPages}
              canEdit={canEdit}
              canDelete={canDelete}
              canAdminDelete={canAdminDelete}
              onDelete={openDelete}
              onNextUnread={openNextUnread}
              onBack={() => setShowCover(false)}
            />
          }
        />
        {!exactZero && (
          <div data-thumb-bar className="border-t px-4 py-2 min-[46rem]:hidden">
            <Button type="button" className="h-11 w-full" onClick={openNextUnread}>
              {!openPageId && count && count.count > 0 ? m['feeds.reader.read_unread']({ count: countText ?? '' }) : m['feeds.reader.next_unread']()}
              <ArrowRight className="size-4" />
            </Button>
          </div>
        )}
      </div>

      <div role="status" aria-live="polite" className="sr-only">
        {status.text}
      </div>

      <FeedDeleteDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        feed={feed}
        mode={deletion.mode}
        onDeleted={() => router.push('/_feeds')}
        returnFocusTo={deletion.trigger}
      />
    </div>
  );
}
