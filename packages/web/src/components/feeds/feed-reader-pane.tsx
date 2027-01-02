'use client';

import type { FeedItem, PageReadResponse, PageWithRevision } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ArrowRight, CheckCheck, ChevronDown, ChevronUp, ExternalLink, MessageSquare, Undo2 } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { type ReactNode, type RefObject, useEffect, useId, useMemo, useState } from 'react';
import { ArtifactView } from '@/components/page-view/artifact-view';
import { LikeButton } from '@/components/page-view/like-button';
import { PageBody, type PageBodyRenderStatus } from '@/components/page-view/page-body';
import { Button } from '@/components/ui/button';
import { ErrorAlert } from '@/components/ui/error-alert';
import { UserAvatar } from '@/components/user-avatar';
import { formatDistanceToNow } from '@/lib/date-utils';
import type { ChangeContext } from '@/lib/feed-change';
import type { FeedCount } from '@/lib/feed-unread';
import { displayUserName, resolveDisplayUser } from '@/lib/page-display-user';
import { pageDisplayName, pageDisplayParent, pagePathToHref, pageTitleContext } from '@/lib/page-path';
import { pageKeys } from '@/lib/page-query-keys';
import { SCROLL_TARGETS } from '@/lib/scroll-to-section';
import { canMarkPageRead, useBodyShown, useMarkPageReadOnView } from '@/lib/use-feed-read';
import type { usePage } from '@/lib/use-page';
import { usePageChanges } from '@/lib/use-page-change';
import { ChangeUnavailableNote, FeedChangeView } from './feed-change-view';

export interface FeedReaderPaneProps {
  /** The open page, or `null` to show the cover. */
  pageId: string | null;
  page: ReturnType<typeof usePage>;
  cover: ReactNode;
  paneRef: RefObject<HTMLDivElement | null>;
  /** The "updated since you read it" mark of the open page. */
  updated: boolean;
  /** What the shown revision is compared with, once it is known. */
  changeContext?: ChangeContext;
  onReadResult: (pageId: string, revisionId: string, result: PageReadResponse | null) => void;
  onClose: () => void;
  onPrevious: () => void;
  onNext: () => void;
  hasPrevious: boolean;
  hasNext: boolean;
  onMarkUnread: () => void;
  markUnreadDisabled: boolean;
  onNextUnread: () => void;
  /** The row the next-unread card names, if any is loaded. */
  nextRow: FeedItem | undefined;
  /** Every unread page is loaded and none is left after the open one. */
  allRead: boolean;
  count: FeedCount | null;
  countText: string | null;
  className?: string;
}

const barButton = 'h-9 min-[46rem]:h-8';
const iconOnly = 'w-10 px-0 min-[64.0625rem]:w-auto min-[64.0625rem]:px-3';
const barLabel = 'hidden min-[64.0625rem]:inline';

function Notice({ title, body, onNextUnread, onClose }: { title: string; body: string } & Pick<FeedReaderPaneProps, 'onNextUnread' | 'onClose'>) {
  return (
    <div className="mx-auto grid max-w-[44rem] justify-items-start gap-3 px-5 py-14">
      <h1 className="text-lg font-semibold [overflow-wrap:anywhere]">{title}</h1>
      <p className="text-sm text-muted-foreground">{body}</p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" onClick={onNextUnread}>
          {m['feeds.reader.next_unread']()}
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={onClose}>
          {m['feeds.reader.to_list']()}
        </Button>
      </div>
    </div>
  );
}

type ArticleProps = Pick<
  FeedReaderPaneProps,
  'paneRef' | 'updated' | 'changeContext' | 'onReadResult' | 'onNextUnread' | 'nextRow' | 'allRead' | 'count' | 'countText'
> & {
  page: PageWithRevision;
  /** The revision mismatches already answered with a re-read, so each one reads the page again only once. */
  staleChanges: Set<string>;
};

function Article({ page, paneRef, updated, changeContext, onReadResult, onNextUnread, nextRow, allRead, count, countText, staleChanges }: ArticleProps) {
  const headingId = useId();
  const pathname = usePathname();
  const revision = page.revision;
  const revisionId = revision?._id;
  const isArtifact = revision?.contentType === 'artifact';
  const href = pagePathToHref(page.path);
  const user = resolveDisplayUser(page);
  const linkContext = useMemo(() => ({ path: page.path, hasQuery: false }), [page.path]);
  const { shown, onRenderStatus } = useBodyShown(revisionId, isArtifact);
  const queryClient = useQueryClient();
  const [barShown, setBarShown] = useState(false);

  const changes = usePageChanges({
    pageId: page._id,
    baseRevisionId: changeContext?.baseRevisionId,
    displayedRevisionId: revisionId,
    enabled: revision?.contentType === 'markdown',
  });
  const answered = changes.data;
  // An answer about another revision is never drawn over this body; the page is read again instead.
  const staleRevisionId = answered && answered.current_revision_id !== revisionId ? answered.current_revision_id : null;
  const change = answered && !staleRevisionId && answered.mode === 'changes' && answered.changed_blocks >= 1 ? answered : null;
  const unavailable = changes.isError || (!staleRevisionId && answered?.mode === 'full' && answered.reason !== null && answered.reason !== 'no_change');
  // The time is only the one of the revision the changes are counted from.
  const readAt = changeContext && changeContext.lastReadRevisionId === changeContext.baseRevisionId ? changeContext.readAt : null;

  useEffect(() => {
    if (!staleRevisionId) return;
    const key = `${page._id}:${revisionId}:${staleRevisionId}`;
    if (staleChanges.has(key)) return;
    staleChanges.add(key);
    void queryClient.invalidateQueries({ queryKey: pageKeys.detail({ page_id: page._id }) });
  }, [staleRevisionId, page._id, revisionId, staleChanges, queryClient]);

  useMarkPageReadOnView({
    pageId: page._id,
    revisionId,
    enabled: shown && canMarkPageRead(page),
    onMarked: (result) => revisionId && onReadResult(page._id, revisionId, result),
    onNotMarked: (result) => revisionId && onReadResult(page._id, revisionId, result),
  });

  const nextContext = nextRow && pageTitleContext(nextRow.path);
  const bodyProps = {
    page,
    linkContext,
    sectionLinkPath: href,
    targetHash: '',
    sanitizationKey: JSON.stringify([pathname, page._id, '']),
    hashScrollContainer: paneRef,
    onRenderStatus,
  };

  return (
    <article
      aria-labelledby={headingId}
      className="mx-auto max-w-[54rem] px-5 pt-[18px] pb-7 min-[46rem]:px-[22px] min-[46rem]:pt-7 min-[46rem]:pb-14 min-[64.0625rem]:px-8"
    >
      <p className="font-mono text-xs leading-normal text-muted-foreground [overflow-wrap:anywhere]">{pageDisplayParent(page.path)}</p>
      <h1 id={headingId} className="mt-1 text-[22px] leading-[1.35] font-semibold [overflow-wrap:anywhere] min-[46rem]:text-[26px]">
        {pageDisplayName(page.path)}
      </h1>
      <div className="mt-3.5 mb-[26px]">
        <div className="flex items-center gap-2.5 text-[13px]">
          {user && <UserAvatar user={user} />}
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {user && <span className="block font-semibold">{displayUserName(user, user.username)}</span>}
            <span className="text-muted-foreground">{m['feeds.reader.updated_ago']({ time: formatDistanceToNow(page.updatedAt ?? page.createdAt) })}</span>
          </span>
        </div>
        {updated && !barShown && (
          <span className="mt-2 inline-block rounded-full bg-muted px-2 py-px text-xs font-medium text-amber-700 dark:text-amber-400">
            {m['feeds.reader.updated_badge']()}
          </span>
        )}
      </div>

      {isArtifact ? (
        <ArtifactView page={page} />
      ) : change ? (
        <FeedChangeView key={revisionId} {...bodyProps} change={change} readAt={readAt} paneRef={paneRef} onBarChange={setBarShown} />
      ) : (
        <>
          {unavailable && <ChangeUnavailableNote />}
          <PageBody {...bodyProps} />
        </>
      )}

      <div className="mt-8 flex flex-wrap gap-1.5">
        <LikeButton pageId={page._id} isLiked={page.isLiked} count={page.likerCount} />
        <Button asChild variant="outline" size="sm">
          <a
            href={`${href}#${SCROLL_TARGETS.COMMENTS}`}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={m['feeds.reader.comments_aria']({ count: page.commentCount })}
          >
            <MessageSquare className="size-4" />
            {page.commentCount}
          </a>
        </Button>
      </div>

      {nextRow && (
        <button
          type="button"
          onClick={onNextUnread}
          className="mt-6 hidden w-full cursor-pointer items-center gap-3.5 rounded-lg border px-[18px] py-3.5 text-left text-sm leading-normal hover:bg-accent min-[46rem]:flex"
        >
          <span className="grid min-w-0 flex-1">
            <span className="text-xs text-muted-foreground">
              {count && countText !== null && count.count > 0 ? m['feeds.reader.next_unread_remaining']({ count: countText }) : m['feeds.reader.next_unread']()}
            </span>
            <span className="font-semibold [overflow-wrap:anywhere]">{pageDisplayName(nextRow.path)}</span>
            {nextContext && (
              <span className="truncate text-xs text-muted-foreground" title={nextContext}>
                {nextContext}
              </span>
            )}
          </span>
          <ArrowRight className="size-4 shrink-0" aria-hidden />
        </button>
      )}
      {!nextRow && allRead && (
        <div className="mt-6 flex w-full flex-wrap items-center gap-3.5 rounded-lg border px-[18px] py-3.5 text-sm leading-normal text-primary">
          <CheckCheck className="size-4 shrink-0" aria-hidden />
          <p className="mr-auto font-semibold text-foreground">{m['feeds.reader.empty_unread_all_read']()}</p>
          <Button asChild variant="outline" size="sm" className="text-foreground">
            <Link href="/_feeds">{m['feeds.reader.to_feed_list']()}</Link>
          </Button>
        </div>
      )}
    </article>
  );
}

/** The bar and body of the open page. */
function OpenPage(props: FeedReaderPaneProps & { pageId: string; staleChanges: Set<string> }) {
  const { page, pageId, onNextUnread, onClose } = props;
  const data = page.page?._id === pageId ? page.page : null;
  const href = data ? pagePathToHref(data.path) : null;
  const gone = page.notFound || page.notGranted;
  const readable = !!data && canMarkPageRead(data);

  return (
    <>
      {/* The opaque bar covers the pane's focus outline, so it draws those edges itself. */}
      <div
        data-reader-topbar
        className="sticky top-0 z-[3] flex items-center gap-1 border-b bg-background px-2 py-1.5 group-focus-visible/pane:shadow-[inset_0_2px_0_var(--ring),inset_2px_0_0_var(--ring),inset_-2px_0_0_var(--ring)] min-[46rem]:px-4 min-[46rem]:py-2"
      >
        <Button type="button" variant="ghost" size="sm" className={`${barButton} min-[46rem]:hidden`} onClick={onClose}>
          <ArrowLeft className="size-4" />
          {m['feeds.reader.back_to_list']()}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="hidden size-8 min-[46rem]:inline-flex"
          aria-label={m['feeds.reader.previous_page']()}
          title={m['feeds.reader.previous_page']()}
          disabled={!props.hasPrevious}
          onClick={props.onPrevious}
        >
          <ChevronUp className="size-4" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="hidden size-8 min-[46rem]:inline-flex"
          aria-label={m['feeds.reader.next_page']()}
          title={m['feeds.reader.next_page']()}
          disabled={!props.hasNext}
          onClick={props.onNext}
        >
          <ChevronDown className="size-4" />
        </Button>
        <span className="ml-auto" />
        {readable && (
          <>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={`${barButton} ${iconOnly}`}
              aria-label={m['feeds.reader.mark_unread']()}
              title={`${m['feeds.reader.mark_unread']()} (m)`}
              disabled={props.markUnreadDisabled}
              onClick={props.onMarkUnread}
            >
              <Undo2 className="size-4" />
              <span className={barLabel}>{m['feeds.reader.mark_unread']()}</span>
            </Button>
            <Button asChild variant="ghost" size="sm" className={`${barButton} ${iconOnly}`}>
              <a
                href={href ?? undefined}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={m['feeds.reader.open_page']()}
                title={`${m['feeds.reader.open_page']()} (v)`}
              >
                <ExternalLink className="size-4" />
                <span className={barLabel}>{m['feeds.reader.open_page']()}</span>
              </a>
            </Button>
          </>
        )}
        {props.nextRow && (
          <Button type="button" size="sm" className="hidden h-8 min-[46rem]:inline-flex" onClick={onNextUnread}>
            {m['feeds.reader.next_unread']()}
            <kbd className="rounded border border-current px-[5px] font-mono text-xs opacity-75">n</kbd>
          </Button>
        )}
      </div>

      {gone ? (
        <Notice title={m['feeds.reader.page_gone_title']()} body={m['feeds.reader.page_gone_body']()} onNextUnread={onNextUnread} onClose={onClose} />
      ) : data && !readable ? (
        <Notice
          title={m['feeds.reader.page_not_readable_title']()}
          body={m['feeds.reader.page_not_readable_body']()}
          onNextUnread={onNextUnread}
          onClose={onClose}
        />
      ) : data ? (
        <Article key={data._id} {...props} page={data} />
      ) : page.isError ? (
        <div className="p-4">
          <ErrorAlert message={m['feeds.reader.page_error']()} onRetry={() => void page.refetch()} />
        </div>
      ) : (
        <p className="p-10 text-center text-sm text-muted-foreground">{m['feeds.reader.page_loading']()}</p>
      )}
    </>
  );
}

/** The right pane of the reading screen, scrolled on its own. */
export function FeedReaderPane(props: FeedReaderPaneProps) {
  const { paneRef, className, pageId, cover } = props;
  const [staleChanges] = useState(() => new Set<string>());
  return (
    <div
      ref={paneRef}
      role="region"
      aria-label={m['feeds.reader.pane_label']()}
      tabIndex={0}
      className={`group/pane min-h-0 min-w-0 overflow-y-auto overscroll-contain focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring ${className ?? ''}`}
    >
      {pageId ? <OpenPage {...props} pageId={pageId} staleChanges={staleChanges} /> : cover}
    </div>
  );
}
