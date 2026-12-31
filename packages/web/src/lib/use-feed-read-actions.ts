'use client';

import { FEED_READ_LIMITS, type FeedReadAllChange, type FeedReadAllResponse, type PageUnreadResponse } from '@crowi/api-contract';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { apiClient } from './api-client';
import { toFeedApiError } from './feed-api';
import { useAuth } from './use-auth';
import { invalidateReadState, patchItemsRead } from './use-feed-read';

export const FEED_READ_ALL_MAX_CALLS = 10;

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
