import type { PageAccessMutationResult, RemovePageAccessPolicyRequest, ReplacePageAccessPolicyRequest } from '@crowi/api-contract';
import type { QueryClient } from '@tanstack/react-query';
import { type AdminMutationOutcome, readMutationOutcome } from './use-admin-access';

/**
 * Page access policy writes the client has sent and whose outcome is not final yet. The store belongs to the
 * QueryClient, not to any component: closing the panel, the Sheet or the editor drawer, or a summary that turns
 * 404, never drops a request whose result the server may still hold. A held request is resent only as it was
 * first sent — same actor, Page, key and body — so a resend learns how that request ended and never becomes a
 * different one.
 */

export type PageAccessRequest = { method: 'put'; body: ReplacePageAccessPolicyRequest } | { method: 'delete'; body: RemovePageAccessPolicyRequest };

/** `running`: accepted and still being carried out; its progress is read by operation id. */
export type PageAccessOutcome = AdminMutationOutcome<PageAccessMutationResult> | { kind: 'running'; operationId: string };

/**
 * A write's answer. Only the 202 that says the change is still running is `running`; every other answer reads as an
 * admin write's does, so a 202 for an owed invalidation stays `pending` and is settled by a resend.
 */
export async function readPageAccessOutcome(response: { status: number; json: () => Promise<unknown> }): Promise<PageAccessOutcome> {
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  const running = body as { code?: unknown; operationId?: unknown } | null;
  if (response.status === 202 && running?.code === 'AUTHORIZATION_OPERATION_RUNNING' && typeof running.operationId === 'string') {
    return { kind: 'running', operationId: running.operationId };
  }
  return readMutationOutcome<PageAccessMutationResult>({
    status: response.status,
    json: async () => {
      if (body === null) throw new Error('no body');
      return body;
    },
  });
}

export type HeldPageAccessOperation = Readonly<
  PageAccessRequest & {
    actorId: string;
    pageId: string;
    /** The mode that allowed the send; a resend does not depend on the mode read later. */
    authorityMode: 'model';
    /** The path the Page had when the request was sent: a lookup hint for a not-found view, never the target of a resend. */
    pagePath: string;
    key: string;
    outcome: PageAccessOutcome | null;
    inFlight: boolean;
  }
>;

export interface PageAccessOperationStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): readonly HeldPageAccessOperation[];
  /** Hold a request before it is sent. A key already held is returned as it is. */
  register(entry: Omit<HeldPageAccessOperation, 'outcome' | 'inFlight'>): HeldPageAccessOperation;
  setInFlight(key: string, inFlight: boolean): void;
  /** Record an answer: a final one lets the request go, any other keeps it for a status check. */
  settle(key: string, outcome: PageAccessOutcome): void;
  get(key: string): HeldPageAccessOperation | undefined;
  /** Let a request go whose end was learned from its progress rather than from a resend. */
  release(key: string): void;
  heldFor(actorId: string, pageId: string): HeldPageAccessOperation[];
  /** Requests this actor sent for a Page that had this path when sent; a not-found view uses it to find them. */
  heldAtPath(actorId: string, path: string): HeldPageAccessOperation[];
}

const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === 'object') {
    for (const inner of Object.values(value as Record<string, unknown>)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
};

/**
 * Whether an answer ends what the key can tell. A success does, and so does a refusal — except a busy one (409
 * `AUTHORIZATION_OPERATION_IN_PROGRESS`), which may name another operation and says nothing about this one. A 202,
 * a 5xx or no answer at all leave the request held.
 */
export const isFinalPageAccessOutcome = (outcome: PageAccessOutcome): boolean =>
  outcome.kind === 'succeeded' || (outcome.kind === 'failed' && outcome.status < 500 && outcome.code !== 'AUTHORIZATION_OPERATION_IN_PROGRESS');

function createStore(): PageAccessOperationStore {
  let entries: readonly HeldPageAccessOperation[] = [];
  const listeners = new Set<() => void>();
  const publish = (next: readonly HeldPageAccessOperation[]) => {
    entries = next;
    for (const listener of listeners) listener();
  };
  const update = (key: string, patch: Partial<Pick<HeldPageAccessOperation, 'outcome' | 'inFlight'>>) =>
    publish(entries.map((entry) => (entry.key === key ? (Object.freeze({ ...entry, ...patch }) as HeldPageAccessOperation) : entry)));

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => entries,
    register(entry) {
      const existing = entries.find((candidate) => candidate.key === entry.key);
      if (existing) return existing;
      const held = Object.freeze({ ...entry, body: deepFreeze(structuredClone(entry.body)), outcome: null, inFlight: false }) as HeldPageAccessOperation;
      publish([...entries, held]);
      return held;
    },
    setInFlight: (key, inFlight) => update(key, { inFlight }),
    settle(key, outcome) {
      if (isFinalPageAccessOutcome(outcome)) publish(entries.filter((entry) => entry.key !== key));
      else update(key, { outcome, inFlight: false });
    },
    get: (key) => entries.find((entry) => entry.key === key),
    release: (key) => publish(entries.filter((entry) => entry.key !== key)),
    heldFor: (actorId, pageId) => entries.filter((entry) => entry.actorId === actorId && entry.pageId === pageId),
    heldAtPath: (actorId, path) => entries.filter((entry) => entry.actorId === actorId && entry.pagePath === path),
  };
}

const stores = new WeakMap<QueryClient, PageAccessOperationStore>();

/** The operation a held request's progress can be read for: a running one, or its own resend answered busy. */
export const trackedOperationId = (outcome: PageAccessOutcome | null): string | null =>
  outcome?.kind === 'running' || outcome?.kind === 'in-progress' ? (outcome.operationId ?? null) : null;

/** The store of one QueryClient; it lives exactly as long as that client (a reload keeps only running operation ids, see `page-access-running-operations.ts`). */
export function getPageAccessOperationStore(client: QueryClient): PageAccessOperationStore {
  let store = stores.get(client);
  if (!store) {
    store = createStore();
    stores.set(client, store);
  }
  return store;
}
