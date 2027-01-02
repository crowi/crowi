'use client';

// What a screen needs to list feeds and report a failed request. The page screen loads this through the
// sidebar, so it must not import the definition builder or the contract's feed schemas (`use-feeds.ts` does).
import type { Feed } from '@crowi/api-contract';
import { useQuery } from '@tanstack/react-query';
import { apiClient } from './api-client';
import type { FeedScope } from './feed-definition';
import { useAuth } from './use-auth';

export const FEED_SIDEBAR_LIMIT = 8;
const FEED_STALE_MS = 30_000;
export const feedKeys = {
  all: ['feeds'] as const,
  schema: (actorId: string, isAdmin: boolean) => ['feeds', 'schema', actorId, isAdmin] as const,
  own: () => ['feeds', 'own'] as const,
  lists: ['feeds', 'list'] as const,
  list: (scope: FeedScope) => [...feedKeys.lists, scope] as const,
  sidebar: (actorId: string) => ['feeds', 'sidebar', actorId] as const,
  // Role names and hidden entries depend on the reader, so what is cached per feed is cached per account.
  detailOf: (id: string) => ['feeds', 'detail', id] as const,
  detail: (id: string, actorId: string) => [...feedKeys.detailOf(id), actorId] as const,
  itemsOf: (id: string) => ['feeds', 'items', id] as const,
  items: (id: string, updatedAt: string, actorId: string, unread: boolean) => [...feedKeys.itemsOf(id), updatedAt, actorId, unread] as const,
};

type FeedApiErrorInit = {
  status: number;
  code?: string;
  fieldErrors?: Record<string, string[]>;
  formErrors?: string[];
  retryAfterSeconds?: number;
  keywordUnavailableCode?: string;
  reason?: string;
  currentFeed?: Feed;
};

/** The message is for logs only; screens choose their own copy by class. */
export class FeedApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly fieldErrors?: Record<string, string[]>;
  readonly formErrors?: string[];
  readonly retryAfterSeconds?: number;
  readonly keywordUnavailableCode?: string;
  /** Why a digest could not be sent (`details.reason`). */
  readonly reason?: string;

  constructor(init: FeedApiErrorInit) {
    super(`Feed request failed (${init.status})`);
    this.name = new.target.name;
    this.status = init.status;
    this.code = init.code;
    this.fieldErrors = init.fieldErrors;
    this.formErrors = init.formErrors;
    this.retryAfterSeconds = init.retryAfterSeconds;
    this.keywordUnavailableCode = init.keywordUnavailableCode;
    this.reason = init.reason;
  }
}
export class FeedValidationError extends FeedApiError {}
export class FeedForbiddenError extends FeedApiError {}
export class FeedNotFoundError extends FeedApiError {}
export class FeedRateLimitError extends FeedApiError {}
/** The feed was saved elsewhere since the copy being saved was read. */
export class FeedVersionConflictError extends FeedApiError {
  readonly currentFeed?: Feed;

  constructor(init: FeedApiErrorInit) {
    super(init);
    this.currentFeed = init.currentFeed;
  }
}
export class FeedUnavailableError extends FeedApiError {
  /** Whether the API itself gave up on the query, which sending the same one again at once does not help; a proxy's 503 has no code. */
  get fromApi(): boolean {
    return this.code === 'SERVICE_UNAVAILABLE';
  }
  get autoRetry(): boolean {
    return !this.fromApi;
  }
}

const ERROR_CLASSES: Record<number, typeof FeedApiError> = {
  400: FeedValidationError,
  403: FeedForbiddenError,
  404: FeedNotFoundError,
  409: FeedVersionConflictError,
  429: FeedRateLimitError,
  503: FeedUnavailableError,
};

export type ErrorResponse = { status: number; headers?: Headers; json: () => Promise<unknown> };

export async function toFeedApiError(response: ErrorResponse): Promise<FeedApiError> {
  const body = (await response.json().catch(() => null)) as {
    error?: {
      code?: string;
      keywordUnavailableCode?: string;
      details?: { fieldErrors?: Record<string, string[]>; formErrors?: string[]; retryAfterSeconds?: number; reason?: string; feed?: Feed };
    };
  } | null;
  const details = body?.error?.details;
  const header = Number(response.headers?.get('Retry-After') ?? Number.NaN);
  const ErrorClass = ERROR_CLASSES[response.status] ?? FeedApiError;
  return new ErrorClass({
    status: response.status,
    code: body?.error?.code,
    keywordUnavailableCode: body?.error?.keywordUnavailableCode,
    fieldErrors: details?.fieldErrors,
    formErrors: details?.formErrors,
    retryAfterSeconds: details?.retryAfterSeconds ?? (Number.isFinite(header) && header > 0 ? header : undefined),
    reason: details?.reason,
    currentFeed: details?.feed,
  });
}

// A broad feed hitting the query timeout is an ordinary outcome its screen shows inline, not a server outage.
export const queryMeta = { handlesInline: (error: unknown) => error instanceof FeedUnavailableError && error.fromApi };

export const freshness = { staleTime: FEED_STALE_MS, refetchOnWindowFocus: true, refetchOnReconnect: true, meta: queryMeta } as const;

/** The first feeds in the order the unread counts use, for the links under the sidebar's feeds entry. */
export function useSidebarFeeds() {
  const actorId = useAuth().user?.id ?? '';
  return useQuery({
    queryKey: feedKeys.sidebar(actorId),
    queryFn: async () => {
      const response = await apiClient.feeds.$get({ query: { scope: 'all', limit: String(FEED_SIDEBAR_LIMIT) } });
      if (!response.ok) throw await toFeedApiError(response);
      return response.json();
    },
    enabled: !!actorId,
    ...freshness,
    // The sidebar is on most screens, so a list it cannot read only leaves its links out.
    meta: { handlesInline: () => true },
  });
}
