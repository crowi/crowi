'use client';

import {
  FEED_READ_LIMITS,
  type FeedItem,
  type FeedItemReadState,
  type FeedItemsResponse,
  type FeedReadAllChange,
  type FeedReadAllResponse,
  type FeedUnreadCountsResponse,
  type PageReadResponse,
  PageStatusEnum,
  type PageUnreadResponse,
  type PageWithRevision,
} from '@crowi/api-contract';
import { type InfiniteData, type Query, type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { PageBodyRenderStatus } from '@/components/page-view/page-body';
import { apiClient } from './api-client';
import { takeLinkShareLanding } from './link-share-landing';
import { pageKeys } from './page-query-keys';
import { useAuth } from './use-auth';
import { toFeedApiError } from './use-feeds';

export const FEED_READ_ALL_MAX_CALLS = 10;

const COUNTS_STALE_MS = 60_000;

export const feedReadKeys = {
  unreadCounts: (actorId: string) => ['feeds', 'unread-counts', actorId] as const,
};

/** Whether the page on screen is a live page a read can be recorded for. */
export function canMarkPageRead(
  page: Pick<PageWithRevision, 'status' | 'redirectTo'>,
  context: { isViewingPastRevision?: boolean; isDisplayingOld?: boolean } = {},
): boolean {
  if (context.isViewingPastRevision || context.isDisplayingOld || page.redirectTo) return false;
  const { DELETED, DRAFT, WIP, DEPRECATED } = PageStatusEnum;
  return ![DELETED, DRAFT, WIP, DEPRECATED].some((status) => status === page.status);
}

/** Every cached items list of `actorId`: read state is shared by the feeds, so one feed is never patched alone. */
const itemsOfActor = (actorId: string) => ({
  predicate: ({ queryKey }: Query) => queryKey[0] === 'feeds' && queryKey[1] === 'items' && queryKey[4] === actorId,
});

function patchItemsRead(client: QueryClient, actorId: string, pageId: string, read: FeedItemReadState) {
  client.setQueriesData<InfiniteData<FeedItemsResponse>>(itemsOfActor(actorId), (data) => {
    if (!data) return data;
    return {
      ...data,
      pages: data.pages.map((page) => ({ ...page, items: page.items.map((item: FeedItem) => (item._id === pageId ? { ...item, read } : item)) })),
    };
  });
}

function invalidateReadState(client: QueryClient, actorId: string) {
  void client.invalidateQueries(itemsOfActor(actorId));
  void client.invalidateQueries({ queryKey: feedReadKeys.unreadCounts(actorId) });
}

/** `live` re-reads on every mount, focus and reconnect, for the screen that shows the unread pages themselves. */
export function useFeedUnreadCounts(options?: { live?: boolean }) {
  const actorId = useAuth().user?.id ?? '';
  const again = options?.live ? ('always' as const) : true;
  return useQuery({
    queryKey: feedReadKeys.unreadCounts(actorId),
    queryFn: async (): Promise<FeedUnreadCountsResponse> => {
      const response = await apiClient.feeds['unread-counts'].$get();
      if (!response.ok) throw await toFeedApiError(response);
      return response.json();
    },
    enabled: !!actorId,
    staleTime: COUNTS_STALE_MS,
    refetchOnMount: again,
    refetchOnWindowFocus: again,
    refetchOnReconnect: again,
    // A count that cannot be read only leaves the badge out.
    meta: { handlesInline: () => true },
  });
}

export function useMarkPageRead() {
  const client = useQueryClient();
  const actorId = useAuth().user?.id ?? '';
  return useMutation({
    mutationFn: async ({ pageId, revisionId }: { pageId: string; revisionId: string }): Promise<PageReadResponse> => {
      const response = await apiClient.pages.read.$post({ json: { page_id: pageId, revision_id: revisionId } });
      if (!response.ok) throw await toFeedApiError(response);
      return response.json();
    },
    onSuccess: (result, { pageId }) => {
      if (result.marked) {
        patchItemsRead(client, actorId, pageId, { unread: false, lastReadRevisionId: result.revisionId, readAt: result.readAt });
        invalidateReadState(client, actorId);
        return;
      }
      // The page moved on between showing it and recording it.
      void client.invalidateQueries(itemsOfActor(actorId));
      void client.invalidateQueries({
        predicate: ({ queryKey, state }) => queryKey[0] === pageKeys.all[0] && (state.data as { page?: { _id?: string } } | undefined)?.page?._id === pageId,
      });
    },
  });
}

export function useMarkPageUnread() {
  const client = useQueryClient();
  const actorId = useAuth().user?.id ?? '';
  return useMutation({
    mutationFn: async (pageId: string): Promise<PageUnreadResponse> => {
      const response = await apiClient.pages.unread.$post({ json: { page_id: pageId } });
      if (!response.ok) throw await toFeedApiError(response);
      return response.json();
    },
    onSuccess: (_result, pageId) => {
      patchItemsRead(client, actorId, pageId, { unread: true, lastReadRevisionId: null, readAt: null });
      invalidateReadState(client, actorId);
    },
  });
}

/**
 * Whether the body of `revisionId` is on screen, from what `PageBody` reports through `onRenderStatus`; an artifact has
 * no report, so having the revision is enough. The report is held with its revision, so a newer body is not taken as
 * shown before it is.
 */
export function useBodyShown(revisionId: string | undefined, isArtifact: boolean) {
  const [reported, setReported] = useState<{ revisionId: string | undefined; status: PageBodyRenderStatus }>();
  const onRenderStatus = useCallback(
    (status: PageBodyRenderStatus) =>
      setReported((previous) => (previous?.revisionId === revisionId && previous?.status === status ? previous : { revisionId, status })),
    [revisionId],
  );
  const rendered = reported?.revisionId === revisionId && (reported?.status === 'rendered' || reported?.status === 'empty');
  return { shown: !!revisionId && (isArtifact || rendered), onRenderStatus };
}

export interface MarkPageReadOnViewOptions {
  pageId: string | undefined;
  revisionId: string | undefined;
  /** The body is on screen and the page is one `canMarkPageRead` accepts. */
  enabled: boolean;
  onMarked?: (result: PageReadResponse) => void;
  onNotMarked?: (result: PageReadResponse | null) => void;
}

/** Records the read of what is on screen, once per page and revision. A failure is silent. */
export function useMarkPageReadOnView({ pageId, revisionId, enabled, onMarked, onNotMarked }: MarkPageReadOnViewOptions) {
  const { mutate } = useMarkPageRead();
  const firedForRef = useRef<string | null>(null);
  const landingRef = useRef<{ pageId: string; fromShare: boolean } | null>(null);

  // Taken whether or not this view will record anything, so the mark never outlives the landing.
  useEffect(() => {
    if (!pageId || landingRef.current?.pageId === pageId) return;
    landingRef.current = { pageId, fromShare: takeLinkShareLanding(pageId) };
  }, [pageId]);

  useEffect(() => {
    if (!enabled || !pageId || !revisionId) return;
    const key = `${pageId}:${revisionId}`;
    if (firedForRef.current === key) return;
    firedForRef.current = key;
    const landing = landingRef.current;
    if (landing?.fromShare) {
      landing.fromShare = false;
      return;
    }
    mutate(
      { pageId, revisionId },
      {
        onSuccess: (result) => (result.marked ? onMarked?.(result) : onNotMarked?.(result)),
        onError: () => onNotMarked?.(null),
      },
    );
  }, [pageId, revisionId, enabled, mutate, onMarked, onNotMarked]);
}

export interface FeedReadAllResult {
  changes: FeedReadAllChange[];
  /** Unread pages may remain. */
  remaining: boolean;
  /** Where a later run can carry on, when there is such a place. */
  resumeCursor?: string;
  failed: boolean;
}

/**
 * One "mark all read": calls read-all from `cursor` until the scan ends, gives up after `FEED_READ_ALL_MAX_CALLS` or a
 * cursor that does not move, and stops asking once `shouldContinue` says so.
 */
export async function runFeedReadAll({
  post,
  cursor,
  shouldContinue,
}: {
  post: (cursor: string | undefined) => Promise<FeedReadAllResponse>;
  cursor?: string;
  shouldContinue: () => boolean;
}): Promise<FeedReadAllResult> {
  const changes: FeedReadAllChange[] = [];
  let next = cursor;
  for (let call = 0; call < FEED_READ_ALL_MAX_CALLS; call++) {
    if (call > 0 && !shouldContinue()) break;
    let response: FeedReadAllResponse;
    try {
      response = await post(next);
    } catch {
      return { changes, remaining: true, failed: true };
    }
    changes.push(...response.changes);
    if (!response.nextCursor) return { changes, remaining: response.truncated, resumeCursor: response.truncated ? next : undefined, failed: false };
    if (response.nextCursor === next) break;
    next = response.nextCursor;
  }
  return { changes, remaining: true, resumeCursor: next, failed: false };
}

export function useMarkFeedAllRead(feedId: string) {
  const client = useQueryClient();
  const actorId = useAuth().user?.id ?? '';
  return useMutation({
    mutationFn: ({ cursor, shouldContinue }: { cursor?: string; shouldContinue: () => boolean }) =>
      runFeedReadAll({
        cursor,
        shouldContinue,
        post: async (from) => {
          const response = await apiClient.feeds[':id']['read-all'].$post({ param: { id: feedId }, json: from ? { cursor: from } : {} });
          if (!response.ok) throw await toFeedApiError(response);
          return response.json();
        },
      }),
    onSettled: () => invalidateReadState(client, actorId),
  });
}

/** The first change of a page holds the state from before the operation. */
function firstPerPage(changes: FeedReadAllChange[]): FeedReadAllChange[] {
  const byPage = new Map<string, FeedReadAllChange>();
  for (const change of changes) if (!byPage.has(change.pageId)) byPage.set(change.pageId, change);
  return [...byPage.values()];
}

export function useUndoFeedAllRead(feedId: string) {
  const client = useQueryClient();
  const actorId = useAuth().user?.id ?? '';
  return useMutation({
    /** Resolves with the changes that could not be sent; empty when everything was restored. */
    mutationFn: async (changes: FeedReadAllChange[]): Promise<{ unsent: FeedReadAllChange[] }> => {
      let unsent = firstPerPage(changes);
      while (unsent.length > 0) {
        try {
          const response = await apiClient.feeds[':id']['read-all'].undo.$post({
            param: { id: feedId },
            json: { changes: unsent.slice(0, FEED_READ_LIMITS.maxCount) },
          });
          if (!response.ok) break;
        } catch {
          break;
        }
        unsent = unsent.slice(FEED_READ_LIMITS.maxCount);
      }
      return { unsent };
    },
    onSettled: () => invalidateReadState(client, actorId),
  });
}
