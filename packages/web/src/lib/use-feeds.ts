'use client';

import type {
  CreateFeedRequest,
  Feed,
  FeedDefinition,
  FeedDegraded,
  FeedItemsResponse,
  FeedSchemaResponse,
  PageListRowWithCallerAccess,
  UpdateFeedRequest,
} from '@crowi/api-contract';
import { partialMatchKey, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiClient } from './api-client';
import { type FeedScope, type FeedValidationIssue, parseFeedValidationDetails, serializeFeedDefinition } from './feed-definition';
import { useAuth } from './use-auth';

export const FEED_LIST_PAGE_SIZE = 50;
export const FEED_VIEW_PAGE_SIZE = 20;
export const FEED_PREVIEW_PAGE_SIZE = 4;
export const FEED_OWN_COUNT_LIMIT = 100;
export const FEED_SIDEBAR_LIMIT = 8;

const FEED_STALE_MS = 30_000;
const PREVIEW_AUTO_INTERVAL_MS = 2000;
const DEFAULT_RETRY_AFTER_SECONDS = 60;

// A broad feed hitting the query timeout is an ordinary outcome its screen shows inline, not a server outage.
const queryMeta = { handlesInline: (error: unknown) => error instanceof FeedUnavailableError && error.fromApi };

const freshness = { staleTime: FEED_STALE_MS, refetchOnWindowFocus: true, refetchOnReconnect: true, meta: queryMeta } as const;

export type FeedPreviewState = {
  items: PageListRowWithCallerAccess[];
  nextCursor?: string;
  degraded?: FeedDegraded;
  definitionKey?: string; // serializeFeedDefinition key of the definition that produced these items
  status: 'idle' | 'loading' | 'ready' | 'error';
  error?: FeedApiError;
  failedCursor?: string; // the page the error is about, when it was not the first
  validation?: readonly FeedValidationIssue[]; // issues of a preview 400, localized by FeedBuilder
  rateLimitedUntil?: number;
};

export const feedKeys = {
  all: ['feeds'] as const,
  schema: (actorId: string, isAdmin: boolean) => ['feeds', 'schema', actorId, isAdmin] as const,
  own: () => ['feeds', 'own'] as const,
  list: (scope: FeedScope) => ['feeds', 'list', scope] as const,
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
};

/** The message is for logs only; screens choose their own copy by class. */
export class FeedApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly fieldErrors?: Record<string, string[]>;
  readonly formErrors?: string[];
  readonly retryAfterSeconds?: number;
  readonly keywordUnavailableCode?: string;

  constructor(init: FeedApiErrorInit) {
    super(`Feed request failed (${init.status})`);
    this.name = new.target.name;
    this.status = init.status;
    this.code = init.code;
    this.fieldErrors = init.fieldErrors;
    this.formErrors = init.formErrors;
    this.retryAfterSeconds = init.retryAfterSeconds;
    this.keywordUnavailableCode = init.keywordUnavailableCode;
  }
}
export class FeedValidationError extends FeedApiError {}
export class FeedForbiddenError extends FeedApiError {}
export class FeedNotFoundError extends FeedApiError {}
export class FeedRateLimitError extends FeedApiError {}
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
  429: FeedRateLimitError,
  503: FeedUnavailableError,
};

type ErrorResponse = { status: number; headers?: Headers; json: () => Promise<unknown> };

export async function toFeedApiError(response: ErrorResponse): Promise<FeedApiError> {
  const body = (await response.json().catch(() => null)) as {
    error?: {
      code?: string;
      keywordUnavailableCode?: string;
      details?: { fieldErrors?: Record<string, string[]>; formErrors?: string[]; retryAfterSeconds?: number };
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
  });
}

/** The roles listed depend on who asks and change outside this screen, so it is read again whenever one is opened. */
export function useFeedSchema(options?: { enabled?: boolean }) {
  const { user } = useAuth();
  return useQuery({
    queryKey: feedKeys.schema(user?.id ?? '', user?.admin === true),
    queryFn: async (): Promise<FeedSchemaResponse> => {
      const response = await apiClient.feeds.schema.$get();
      if (!response.ok) throw await toFeedApiError(response);
      return response.json();
    },
    enabled: !!user && (options?.enabled ?? true),
    staleTime: 0,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    meta: queryMeta,
  });
}

export function useOwnFeedCount() {
  return useQuery({
    queryKey: feedKeys.own(),
    queryFn: async () => {
      const response = await apiClient.feeds.$get({ query: { scope: 'mine', limit: String(FEED_OWN_COUNT_LIMIT) } });
      if (!response.ok) throw await toFeedApiError(response);
      const body = await response.json();
      return { count: body.feeds.length, hasMore: body.nextCursor !== undefined };
    },
    ...freshness,
  });
}

export function useFeedsInfinite(scope: FeedScope, limit: number = FEED_LIST_PAGE_SIZE, options?: { enabled?: boolean }) {
  return useInfiniteQuery({
    queryKey: feedKeys.list(scope),
    queryFn: async ({ pageParam }) => {
      const response = await apiClient.feeds.$get({ query: { scope, limit: String(limit), ...(pageParam ? { cursor: pageParam } : {}) } });
      if (!response.ok) throw await toFeedApiError(response);
      return response.json();
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    enabled: options?.enabled ?? true,
    ...freshness,
  });
}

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

async function fetchFeed(id: string): Promise<Feed> {
  const response = await apiClient.feeds[':id'].$get({ param: { id } });
  if (!response.ok) throw await toFeedApiError(response);
  return (await response.json()).feed;
}

export function useFeed(id: string | null, options?: { refetchOnMount?: 'always' }) {
  const { user } = useAuth();
  return useQuery({
    queryKey: feedKeys.detail(id ?? '', user?.id ?? ''),
    queryFn: () => fetchFeed(id ?? ''),
    enabled: !!id && !!user,
    ...freshness,
    ...options,
  });
}

export function useFeedItems(
  id: string | null,
  updatedAt: string | null,
  options?: { enabled?: boolean; limit?: number; unread?: boolean; refetchOnMount?: 'always' },
) {
  const limit = options?.limit ?? FEED_VIEW_PAGE_SIZE;
  const unread = options?.unread ?? false;
  const queryClient = useQueryClient();
  const actorId = useAuth().user?.id ?? '';
  return useInfiniteQuery({
    queryKey: feedKeys.items(id ?? '', updatedAt ?? '', actorId, unread),
    queryFn: async ({ pageParam }): Promise<FeedItemsResponse> => {
      const response = await apiClient.feeds[':id'].items.$get({
        param: { id: id ?? '' },
        query: { limit: String(limit), ...(pageParam ? { cursor: pageParam } : {}), ...(unread ? { unread: 'true' as const } : {}) },
      });
      if (!response.ok) throw await toFeedApiError(response);
      const page = await response.json();
      // A cursor is not bound to the conditions, so a later page may follow others than the pages before it.
      // Reading the feed again moves this query to the new `updatedAt`, which starts over from the first page.
      if (pageParam) {
        await queryClient.fetchQuery({ queryKey: feedKeys.detail(id ?? '', actorId), queryFn: () => fetchFeed(id ?? ''), staleTime: 0, meta: queryMeta });
      }
      return page;
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    enabled: !!id && !!updatedAt && !!actorId && (options?.enabled ?? true),
    ...freshness,
    ...(options?.refetchOnMount ? { refetchOnMount: options.refetchOnMount } : {}),
  });
}

function useInvalidateFeeds() {
  const queryClient = useQueryClient();
  return useCallback(() => void queryClient.invalidateQueries({ queryKey: feedKeys.all }), [queryClient]);
}

/** The deleted feed may still be on screen: its own queries are only marked stale, since reading them now would answer 404. */
function useInvalidateDeletedFeed() {
  const queryClient = useQueryClient();
  return useCallback(
    (id: string) => {
      const own = [feedKeys.detailOf(id), feedKeys.itemsOf(id)];
      for (const queryKey of own) void queryClient.invalidateQueries({ queryKey, refetchType: 'none' });
      void queryClient.invalidateQueries({ queryKey: feedKeys.all, predicate: (query) => !own.some((key) => partialMatchKey(query.queryKey, key)) });
    },
    [queryClient],
  );
}

export function useCreateFeed() {
  const invalidate = useInvalidateFeeds();
  return useMutation({
    mutationFn: async (request: CreateFeedRequest) => {
      const response = await apiClient.feeds.$post({ json: request });
      if (!response.ok) throw await toFeedApiError(response);
      return response.json();
    },
    onSuccess: invalidate,
  });
}

export function useUpdateFeed(id: string) {
  const invalidate = useInvalidateFeeds();
  return useMutation({
    mutationFn: async (request: UpdateFeedRequest) => {
      const response = await apiClient.feeds[':id'].$patch({ param: { id }, json: request });
      if (!response.ok) throw await toFeedApiError(response);
      return response.json();
    },
    onSuccess: invalidate,
  });
}

/** A 404 means the feed is already gone, which is what the caller asked for. */
async function deleted(response: ErrorResponse): Promise<{ ok: true }> {
  if ((response.status >= 200 && response.status < 300) || response.status === 404) return { ok: true };
  throw await toFeedApiError(response);
}

export function useDeleteFeed() {
  const invalidate = useInvalidateDeletedFeed();
  return useMutation({
    mutationFn: async (id: string) => deleted(await apiClient.feeds[':id'].$delete({ param: { id } })),
    onSuccess: (_data, id) => invalidate(id),
  });
}

export function useAdminDeleteFeed() {
  const invalidate = useInvalidateDeletedFeed();
  return useMutation({
    mutationFn: async (id: string) => deleted(await apiClient.admin.feeds[':id'].$delete({ param: { id } })),
    onSuccess: (_data, id) => invalidate(id),
  });
}

/** The warnings of every page shown: a later page without one does not clear an earlier one. */
function mergeDegraded(previous: FeedDegraded | undefined, next: FeedDegraded | undefined): FeedDegraded | undefined {
  if (!previous || !next) return previous ?? next;
  return { ...previous, ...next, clauses: [...new Set([...previous.clauses, ...next.clauses])] };
}

const INITIAL_PREVIEW: FeedPreviewState = { items: [], status: 'idle' };

export function useFeedPreview() {
  const [state, setState] = useState<FeedPreviewState>(INITIAL_PREVIEW);
  const latestSeq = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const lastAutoAt = useRef(Number.NEGATIVE_INFINITY);
  const rateLimitedUntil = useRef(0);
  const pendingAuto = useRef<ReturnType<typeof setTimeout> | null>(null);
  const definitionKey = useRef<string | undefined>(undefined);

  const clearPendingAuto = useCallback(() => {
    if (pendingAuto.current !== null) clearTimeout(pendingAuto.current);
    pendingAuto.current = null;
  }, []);

  const request = useCallback(
    async function send(definition: FeedDefinition, cursor?: string, options?: { auto?: boolean }): Promise<void> {
      const auto = options?.auto ?? false;
      const key = serializeFeedDefinition(definition);
      // A cursor is a position, not bound to a definition, so it is only replayed for the one that produced it.
      if (cursor !== undefined && key !== definitionKey.current) return;
      const now = Date.now();
      if (auto) {
        if (now < rateLimitedUntil.current) return;
        const wait = lastAutoAt.current + PREVIEW_AUTO_INTERVAL_MS - now;
        if (wait > 0) {
          clearPendingAuto();
          pendingAuto.current = setTimeout(() => void send(definition, cursor, options), wait);
          return;
        }
      }
      clearPendingAuto();
      if (auto) lastAutoAt.current = now;
      controller.current?.abort();
      const current = new AbortController();
      controller.current = current;
      const seq = ++latestSeq.current;
      const stale = () => seq !== latestSeq.current || current.signal.aborted;
      setState((previous) => ({ ...previous, status: 'loading', error: undefined, failedCursor: undefined, validation: undefined }));

      try {
        const response = await apiClient.feeds.preview.$post(
          { json: { definition, limit: FEED_PREVIEW_PAGE_SIZE, ...(cursor !== undefined ? { cursor } : {}) } },
          { init: { signal: current.signal } },
        );
        if (!response.ok) throw await toFeedApiError(response);
        const body = await response.json();
        if (stale()) return;
        definitionKey.current = key;
        rateLimitedUntil.current = 0;
        setState((previous) => ({
          items: cursor === undefined ? body.items : [...previous.items, ...body.items],
          nextCursor: body.nextCursor,
          degraded: cursor === undefined ? body.degraded : mergeDegraded(previous.degraded, body.degraded),
          definitionKey: key,
          status: 'ready',
        }));
      } catch (thrown) {
        if (stale()) return;
        const error = thrown instanceof FeedApiError ? thrown : new FeedApiError({ status: 0 });
        if (error instanceof FeedRateLimitError) {
          rateLimitedUntil.current = Date.now() + (error.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SECONDS) * 1000;
        }
        setState((previous) => ({
          ...previous,
          status: 'error',
          error,
          failedCursor: cursor,
          validation:
            error instanceof FeedValidationError
              ? parseFeedValidationDetails({ fieldErrors: error.fieldErrors ?? {}, formErrors: error.formErrors ?? [] })
              : undefined,
          rateLimitedUntil: rateLimitedUntil.current > Date.now() ? rateLimitedUntil.current : undefined,
        }));
      }
    },
    [clearPendingAuto],
  );

  const reset = useCallback(() => {
    controller.current?.abort();
    clearPendingAuto();
    latestSeq.current += 1;
    definitionKey.current = undefined;
    setState((previous) => ({ ...INITIAL_PREVIEW, rateLimitedUntil: previous.rateLimitedUntil }));
  }, [clearPendingAuto]);

  useEffect(
    () => () => {
      controller.current?.abort();
      clearPendingAuto();
    },
    [clearPendingAuto],
  );

  return { state, request, reset };
}

export type FeedPreviewProps = {
  state: FeedPreviewState;
  definitionKey: string | null; // the builder's current preview key
  onRequestMore: (cursor: string) => void;
  onRetry: () => void;
};
