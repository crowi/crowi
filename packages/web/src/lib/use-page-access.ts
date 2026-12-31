'use client';

import type { PageAccessAffectedPages, PageAccessOperationProgress, PageAccessPolicy, PageAccessSummary } from '@crowi/api-contract';
import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { apiClient } from './api-client';
import {
  getPageAccessOperationStore,
  type HeldPageAccessOperation,
  isFinalPageAccessOutcome,
  type PageAccessOutcome,
  type PageAccessRequest,
  readPageAccessOutcome,
  trackedOperationId,
} from './page-access-operation-store';
import {
  forgetRunningPageAccessOperation,
  moveConcernsPath,
  pageAccessChangesOf,
  pageMovesOf,
  type RunningPageAccessOperation,
  readRunningPageAccessOperations,
  rememberRunningPageAccessOperation,
  subscribeRemovedElsewhere,
  subscribeRunningPageAccessOperations,
} from './page-access-running-operations';
import { invalidateUserSubpagesQueries, pageAccessKeys, userPageKeys } from './page-query-keys';
import { newIdempotencyKey } from './use-admin-access';
import { invalidatePageContentQueries } from './use-page-mutations';
import { pageLinkShareKeys } from './use-page-link-share';

/**
 * A Page's access summary and policy, and the two writes that set or remove its own policy.
 *
 * - The panel reads in open cycles: every open fetches the summary and the policy again, side by side; the policy
 *   counts only when the summary says the Page is under model authority. Any reader may read the policy; only a manager's copy carries what an
 *   edit uses. Nothing cached — not a fresh entry, not the banner's summary, not an answer from an earlier open —
 *   stands in for that cycle's own reads.
 * - A write is held by the QueryClient's store (`page-access-operation-store.ts`) from before it is sent until a
 *   final answer arrives, whatever happens to the components that sent it. Only a 200 is a success; a 202, a busy
 *   answer, a 5xx or no answer at all are shown as not finished, and the same key resends the same body.
 * - A 202 that says the change is still running is followed by reading its progress, which also ends it. Its id is
 *   kept in the browser so the progress is shown again after a reload.
 */

export class PageAccessReadError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(status: number, code: string | undefined) {
    super(code ?? `Request failed (${status})`);
    this.name = 'PageAccessReadError';
    this.status = status;
    this.code = code;
  }
}

type WireResponse = { status: number; json: () => Promise<unknown> };

async function readOrThrow<T>(response: WireResponse): Promise<T> {
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (response.status === 200) return body as T;
  const code = (body as { error?: { code?: string } } | null)?.error?.code;
  throw new PageAccessReadError(response.status, code);
}

export const fetchPageAccessSummary = async (pageId: string): Promise<PageAccessSummary> =>
  readOrThrow<PageAccessSummary>(await apiClient.pages[':pageId'].access.summary.$get({ param: { pageId } }));

export const fetchPageAccessPolicy = async (pageId: string): Promise<PageAccessPolicy> =>
  readOrThrow<PageAccessPolicy>(await apiClient.pages[':pageId'].access.policy.$get({ param: { pageId } }));

export const fetchPageAccessAffectedPages = async (pageId: string): Promise<PageAccessAffectedPages> =>
  readOrThrow<PageAccessAffectedPages>(await apiClient.pages[':pageId'].access.affected.$get({ param: { pageId } }));

/** The top page `/` is excluded: it always follows the wiki-wide default and holds no policy of its own. */
export const isPortalPagePath = (path: string): boolean => path.length > 1 && path.endsWith('/');

/** The Pages below a portal that follow its policy, for its manager; every mount reads the region afresh. */
export function usePageAccessAffectedPages(pageId: string) {
  return useQuery({
    queryKey: pageAccessKeys.affected(pageId),
    queryFn: () => fetchPageAccessAffectedPages(pageId),
    retry: false,
    refetchOnMount: 'always',
    // A remount never shows an earlier open's list while the new read is on its way.
    gcTime: 0,
  });
}

/** The summary through the shared query (the share banner). The panel reads through `usePageAccessCycle` instead. */
export function usePageAccessSummary(pageId: string | null, options: { enabled: boolean }) {
  return useQuery({
    queryKey: pageAccessKeys.summary(pageId ?? ''),
    queryFn: () => fetchPageAccessSummary(pageId as string),
    enabled: options.enabled && pageId !== null,
    retry: false,
  });
}

/** The policy through the shared query. The panel reads through `usePageAccessCycle` instead. */
export function usePageAccessPolicy(pageId: string | null, options: { enabled: boolean }) {
  return useQuery({
    queryKey: pageAccessKeys.policy(pageId ?? ''),
    queryFn: () => fetchPageAccessPolicy(pageId as string),
    enabled: options.enabled && pageId !== null,
    retry: false,
  });
}

export type PageAccessCycle =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'error'; error: PageAccessReadError }
  | {
      status: 'ready';
      summary: PageAccessSummary;
      /** Only when the summary says model authority and the policy read succeeded in this cycle. */
      policy: PageAccessPolicy | null;
      /** A failed policy read; a policy refused for legacy authority is no error, the Page reads as legacy. */
      policyError: PageAccessReadError | null;
    };

// Stable identities: a consumer compares cycles by reference to notice a new one.
const IDLE_CYCLE: PageAccessCycle = Object.freeze({ status: 'idle' });
const LOADING_CYCLE: PageAccessCycle = Object.freeze({ status: 'loading' });

const toReadError = (err: unknown): PageAccessReadError => (err instanceof PageAccessReadError ? err : new PageAccessReadError(0, undefined));

/**
 * Q-3: the panel's reads. Each open (and each `reload`) is a new cycle: the summary and the policy are fetched from
 * the network side by side, and the policy counts only under model authority (a policy refused with
 * `POLICY_MODEL_REQUIRED` reads as legacy). Until the cycle's reads settle it is `loading`, so an earlier cycle's
 * bindings are never shown as current; an answer arriving for a cycle that has ended is dropped. `summary` is the
 * cycle's summary as soon as it arrives, before the policy settles. A cycle without a policy removes any cached
 * policy for the Page.
 */
export function usePageAccessCycle(pageId: string | null, open: boolean): { cycle: PageAccessCycle; summary: PageAccessSummary | null; reload: () => void } {
  const client = useQueryClient();
  // Each open (false -> true) starts a new cycle, adjusted during render so the cycle id is known before any effect.
  const [opens, setOpens] = useState({ open, count: open ? 1 : 0 });
  if (opens.open !== open) setOpens({ open, count: open ? opens.count + 1 : opens.count });
  const [generation, setGeneration] = useState(0);
  const cycleId = open && pageId !== null ? `${pageId}|${opens.count}|${generation}` : null;
  const [result, setResult] = useState<{ id: string; cycle: PageAccessCycle } | null>(null);
  const [early, setEarly] = useState<{ id: string; summary: PageAccessSummary } | null>(null);
  const latest = useRef<string | null>(null);

  useEffect(() => {
    latest.current = cycleId;
    if (cycleId === null || pageId === null) return;
    // An answer for a cycle that has ended (close, Page change, reload) is dropped.
    const current = () => latest.current === cycleId;
    const summaryRead = fetchPageAccessSummary(pageId).then((summary) => {
      if (current()) {
        client.setQueryData(pageAccessKeys.summary(pageId), summary);
        setEarly({ id: cycleId, summary });
      }
      return summary;
    });
    const policyRead = fetchPageAccessPolicy(pageId).then(
      (policy) => ({ policy, error: null }),
      (err: unknown) => ({ policy: null, error: toReadError(err) }),
    );
    void (async () => {
      let summary: PageAccessSummary;
      try {
        summary = await summaryRead;
      } catch (err) {
        if (!current()) return;
        client.removeQueries({ queryKey: pageAccessKeys.policy(pageId) });
        setResult({ id: cycleId, cycle: { status: 'error', error: toReadError(err) } });
        return;
      }
      const read = await policyRead;
      if (!current()) return;
      const legacy = summary.authorityMode !== 'model' || read.error?.code === 'POLICY_MODEL_REQUIRED';
      const policy = legacy ? null : read.policy;
      if (policy) client.setQueryData(pageAccessKeys.policy(pageId), policy);
      else client.removeQueries({ queryKey: pageAccessKeys.policy(pageId) });
      setResult({ id: cycleId, cycle: { status: 'ready', summary, policy, policyError: legacy ? null : read.error } });
    })();
  }, [client, cycleId, pageId]);

  const reload = useCallback(() => setGeneration((value) => value + 1), []);
  const cycle: PageAccessCycle = cycleId === null ? IDLE_CYCLE : result?.id === cycleId ? result.cycle : LOADING_CYCLE;
  const summary = cycleId !== null && early?.id === cycleId ? early.summary : null;
  return { cycle, summary, reload };
}

// ---------------------------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------------------------

async function sendHeld(entry: HeldPageAccessOperation): Promise<WireResponse> {
  // A long change answers before it has finished, and its progress is read separately.
  const header = { 'idempotency-key': entry.key, prefer: 'respond-async' };
  const route = apiClient.pages[':pageId'].access.policy;
  if (entry.method === 'put') return route.$put({ param: { pageId: entry.pageId }, header, json: entry.body });
  return route.$delete({ param: { pageId: entry.pageId }, header, json: entry.body });
}

/** Q-1: a policy change re-points descendants, so every page-content family and every user's page lists are re-read. */
export function invalidateAfterPageAccessChange(client: QueryClient): void {
  // An install or an inherit re-keys the Pages that move, so a share key or a claimant list read earlier names nothing
  // any more. `resetQueries` sends the value back to its initial state (an invalidation would keep it as `data` while
  // it is read again, and after a failed read), so no earlier key can be copied from a screen that is still mounted.
  void client.resetQueries({ queryKey: pageLinkShareKeys.all });
  invalidatePageContentQueries(client);
  void client.invalidateQueries({ predicate: (query) => userPageKeys.isPagesQuery(query.queryKey) });
  invalidateUserSubpagesQueries(client);
}

/**
 * Send (or resend) one held request under its own key and record the answer in the store. Runs to completion
 * whether or not the component that started it is still mounted, so a late success still lets the request go and
 * still re-reads what it changed.
 */
export async function sendHeldPageAccessOperation(client: QueryClient, key: string): Promise<PageAccessOutcome | null> {
  const store = getPageAccessOperationStore(client);
  const entry = store.get(key);
  if (!entry || entry.inFlight) return null;
  const running = entry.outcome?.kind === 'running' ? entry.outcome.operationId : null;
  store.setInFlight(key, true);
  let outcome: PageAccessOutcome;
  try {
    outcome = await readPageAccessOutcome(await sendHeld(entry));
  } catch {
    outcome = { kind: 'unknown' };
  }
  // A resend starts the progress read over: the change may have moved since an earlier read answered.
  const tracked = trackedOperationId(outcome);
  if (tracked) client.removeQueries({ queryKey: pageAccessKeys.operation(tracked) });
  if (outcome.kind === 'running') {
    const { actorId, pageId, pagePath } = entry;
    rememberRunningPageAccessOperation({ actorId, pageId, pagePath, operationId: outcome.operationId });
  } else if (running && isFinalPageAccessOutcome(outcome)) {
    forgetRunningPageAccessOperation(running);
  }
  store.settle(key, outcome);
  if (outcome.kind === 'succeeded') invalidateAfterPageAccessChange(client);
  return outcome;
}

export type PageAccessRunResult = { kind: 'sent'; key: string; outcome: PageAccessOutcome } | { kind: 'blocked' };

/**
 * Q-4: the store's adapter for one actor and Page. `run` holds a new request under a new key before sending it,
 * and refuses while any request for the same actor and Page is still held; `recheck` resends a held request as it
 * was. `held` lists the requests of this actor and Page only.
 */
export function usePageAccessOperationRunner(input: { actorId: string | null; pageId: string | null; pagePath: string }) {
  const client = useQueryClient();
  const store = getPageAccessOperationStore(client);
  const entries = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const { actorId, pageId, pagePath } = input;
  const held = actorId && pageId ? entries.filter((entry) => entry.actorId === actorId && entry.pageId === pageId) : [];

  const run = useCallback(
    async (request: PageAccessRequest): Promise<PageAccessRunResult> => {
      if (!actorId || !pageId || store.heldFor(actorId, pageId).length > 0) return { kind: 'blocked' };
      const entry = store.register({ ...request, actorId, pageId, pagePath, authorityMode: 'model', key: newIdempotencyKey() });
      const outcome = await sendHeldPageAccessOperation(client, entry.key);
      return outcome ? { kind: 'sent', key: entry.key, outcome } : { kind: 'blocked' };
    },
    [actorId, client, pageId, pagePath, store],
  );

  const recheck = useCallback(
    async (key: string): Promise<{ entry: HeldPageAccessOperation; outcome: PageAccessOutcome } | null> => {
      const entry = store.get(key);
      if (!entry || entry.actorId !== actorId) return null;
      const outcome = await sendHeldPageAccessOperation(client, key);
      return outcome ? { entry, outcome } : null;
    },
    [actorId, client, store],
  );

  return { held, run, recheck, isHolding: held.length > 0 };
}

// ---------------------------------------------------------------------------------------------
// Progress
// ---------------------------------------------------------------------------------------------

export const PAGE_ACCESS_PROGRESS_POLL_MS = 2000;

export const isEndedPageAccessProgress = (progress: PageAccessOperationProgress): boolean =>
  progress.state === 'applied' || progress.state === 'applied-then-superseded' || progress.state === 'failed';

/**
 * Where one of the reader's own policy changes stands, read every two seconds while the tab is visible until it has
 * ended. `null` data means the server does not know it as the reader's (404). A failed read keeps the last answer and
 * is tried again; it is never an outcome of the change.
 */
export function usePageAccessOperationProgress(operationId: string | null) {
  return useQuery({
    queryKey: pageAccessKeys.operation(operationId ?? ''),
    enabled: operationId !== null,
    queryFn: async (): Promise<PageAccessOperationProgress | null> => {
      const response: WireResponse = await apiClient.pages['access-operations'][':operationId'].$get({ param: { operationId: operationId as string } });
      return response.status === 404 ? null : readOrThrow<PageAccessOperationProgress>(response);
    },
    retry: false,
    staleTime: 0,
    refetchInterval: (query) => {
      const data = query.state.data;
      return data === null || (data && isEndedPageAccessProgress(data)) ? false : PAGE_ACCESS_PROGRESS_POLL_MS;
    },
  });
}

const NO_RECORDS: readonly RunningPageAccessOperation[] = [];

function useEndedElsewhere(
  select: (entries: readonly RunningPageAccessOperation[]) => readonly RunningPageAccessOperation[],
  onEnded: (ended: readonly RunningPageAccessOperation[]) => void,
): void {
  const latest = useRef(onEnded);
  useEffect(() => {
    latest.current = onEnded;
  });
  useEffect(
    () =>
      subscribeRemovedElsewhere((removed) => {
        const ended = select(removed);
        if (ended.length > 0) latest.current(ended);
      }),
    [select],
  );
}

/** Call `onEnded` with the policy changes another tab saw end. */
export function useChangesEndedElsewhere(onEnded: (ended: readonly RunningPageAccessOperation[]) => void): void {
  useEndedElsewhere(pageAccessChangesOf, onEnded);
}

/** Call `onEnded` with the moves another tab saw end. */
export function useMovesEndedElsewhere(onEnded: (ended: readonly RunningPageAccessOperation[]) => void): void {
  useEndedElsewhere(pageMovesOf, onEnded);
}

function useOwnRunningRecords(actorId: string | null): readonly RunningPageAccessOperation[] {
  const all = useSyncExternalStore(subscribeRunningPageAccessOperations, readRunningPageAccessOperations, () => NO_RECORDS);
  return actorId ? all.filter((record) => record.actorId === actorId) : NO_RECORDS;
}

/** The actor's running policy changes this browser remembers, from before a reload as well. */
export function useRunningPageAccessOperations(actorId: string | null): readonly RunningPageAccessOperation[] {
  return pageAccessChangesOf(useOwnRunningRecords(actorId));
}

/**
 * Whether a move this browser is waiting for is changing what stands at `path`. One that waits for a repair is not:
 * it can stay so for long, and the paths it names (a Page under one of them may never have existed) stay usable.
 */
export function useIsMoveRunningAt(actorId: string | null, path: string | undefined): boolean {
  const moves = useRunningPageMoves(actorId);
  const move = path === undefined ? undefined : moves.find((candidate) => moveConcernsPath(candidate, path));
  const { data: progress } = usePageAccessOperationProgress(move?.operationId ?? null);
  return move !== undefined && progress?.state !== 'needs-recovery';
}

/** The actor's running moves this browser remembers, from before a reload as well. */
export function useRunningPageMoves(actorId: string | null): readonly RunningPageAccessOperation[] {
  return pageMovesOf(useOwnRunningRecords(actorId));
}
