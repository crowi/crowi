'use client';

import type { DraftConflictOwner, DraftSummary, ListDraftsResponse } from '@crowi/api-contract';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiClient } from './api-client';
import { invalidateUserSubpagesQueries, PAGE_LIST_FAMILY_ROOT } from './page-query-keys';

/**
 * RFC-0004 — react-query bindings for the drafts API
 * (`/api/pages/drafts`), consumed by the `/me/creating-pages` view.
 * Drafts are a single flat user-scoped collection, so the key factory
 * has just `all`.
 *
 * RFC-0006 Phase 4 Batch 6 — switched from `apiClient.draft.*` (ts-rest)
 * to `apiClient.pages.drafts.*.$method` (`createClient`). Wire payload is
 * unchanged; the only call-site difference is `response.ok` /
 * `response.json()` instead of ts-rest's `result.status` + `result.body`.
 */
export const draftsKeys = {
  all: ['drafts'] as const,
};

/**
 * Editor route for a draft, by page id. Mirrors the `_edit?page_id=`
 * form `UpdatePageEditor` resolves. Shared by `/me/creating-pages`
 * (the New page form + draft rows) and the `_edit?path=` create flow,
 * which `router.replace`s to this URL once its draft exists.
 */
export function draftEditHref(pageId: string): string {
  return `/_edit?page_id=${encodeURIComponent(pageId)}`;
}

const EMPTY_DRAFTS: ListDraftsResponse = { drafts: [] };

/**
 * List the calling user's own drafts, newest first. A 401 collapses to
 * an empty list rather than throwing — the `(auth)` layout already
 * gates this route, so a 401 here only happens mid token-refresh and
 * should not surface an error card.
 */
export function useDrafts() {
  return useQuery({
    queryKey: draftsKeys.all,
    queryFn: async (): Promise<ListDraftsResponse> => {
      const response = await apiClient.pages.drafts.$get();
      if (response.status === 401) return EMPTY_DRAFTS;
      if (response.ok) {
        return (await response.json()) as ListDraftsResponse;
      }
      throw new Error('Failed to fetch drafts');
    },
    // Drafts only change when the user creates / cancels / publishes
    // one — all of which invalidate this key explicitly. A short stale
    // time keeps "started N ago" labels fresh on revisit without a
    // network round-trip per focus.
    staleTime: 30 * 1000,
    refetchOnWindowFocus: false,
  });
}

/**
 * Thrown by {@link useCreateDraft} when the requested path is already
 * held by another user's draft (HTTP 409). Carries the `owner` identity
 * so the caller can render the contact-the-owner message without
 * re-parsing the wire body.
 */
export class DraftPathConflictError extends Error {
  readonly owner: DraftConflictOwner;
  constructor(message: string, owner: DraftConflictOwner) {
    super(message);
    this.name = 'DraftPathConflictError';
    this.owner = owner;
  }
}

/**
 * The draft creation was accepted but has not published yet (HTTP 202). It is not a success: the page cannot be
 * opened. The author resumes it (`useResumeDraftCreation`) or cancels it (`useCancelDraftCreation`) by `pageId`.
 */
export class DraftCreationPendingError extends Error {
  readonly pageId: string;
  constructor(pageId: string) {
    super('The page is being created. Resume it to finish, or cancel it.');
    this.name = 'DraftCreationPendingError';
    this.pageId = pageId;
  }
}

/**
 * The accepted creation cannot publish as requested (HTTP 409 with a creation code): the place it was accepted
 * under changed, its path is taken, or it was cancelled. `pageId` lets the author cancel it.
 */
export class DraftCreationRefusedError extends Error {
  readonly code: string;
  readonly pageId: string | null;
  constructor(code: string, message: string, pageId: string | null) {
    super(message);
    this.name = 'DraftCreationRefusedError';
    this.code = code;
    this.pageId = pageId;
  }
}

type CreationConflictBody = { error: { code: string; message: string; details?: { pageId?: string } } };
const isCreationConflict = (body: unknown): body is CreationConflictBody =>
  typeof body === 'object' && body !== null && typeof (body as { error?: unknown }).error === 'object' && (body as { error?: unknown }).error !== null;

/**
 * A created page is opened only once the caller can read it now: the page is read through the ordinary authorized
 * GET before the editor is entered, so an id-only receipt never stands in for access.
 */
async function confirmReadable(pageId: string): Promise<void> {
  const response = await apiClient.pages.$get({ query: { page_id: pageId } });
  if (response.status !== 200) throw new Error('The created page cannot be opened');
}

/**
 * Create a new draft page at `path`. On success the caller navigates to
 * `/_edit?page_id=<pageId>`.
 *
 *   - 201 → the draft exists and is readable now (confirmed by a GET).
 *   - 202 → {@link DraftCreationPendingError}: accepted, not published.
 *   - 400 → plain `Error` (uncreatable path, or path held by a
 *     published page).
 *   - 409 → {@link DraftPathConflictError} with the owning user, or
 *     {@link DraftCreationRefusedError} for an accepted creation that cannot publish.
 */
export function useCreateDraft() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { path: string; initialBody?: string }): Promise<{ pageId: string }> => {
      const response = await apiClient.pages.drafts.$post({ json: input });
      if (response.status === 201) {
        const body = (await response.json()) as { pageId: string };
        await confirmReadable(body.pageId);
        return body;
      }
      if (response.status === 202) {
        const body = (await response.json()) as { pageId: string };
        throw new DraftCreationPendingError(body.pageId);
      }
      if (response.status === 409) {
        const body = (await response.json()) as unknown;
        if (isCreationConflict(body)) throw new DraftCreationRefusedError(body.error.code, body.error.message, body.error.details?.pageId ?? null);
        const conflict = body as { message: string; owner: DraftConflictOwner };
        throw new DraftPathConflictError(conflict.message, conflict.owner);
      }
      if (response.status === 400) {
        const body = (await response.json()) as { message?: string };
        throw new Error(body.message ?? 'Failed to create draft');
      }
      throw new Error('Failed to create draft');
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: draftsKeys.all });
      // A draft is visible to its author in the parent's child listing
      // (the listing includes the author's own drafts), so the sidebar tree
      // (`pageChildrenKeys`) and any page list (`pageListKeys`) must
      // refresh too — both live under `PAGE_LIST_FAMILY_ROOT`. Without
      // this, returning to an already-cached parent omits the just-created
      // page until its 60s staleTime lapses.
      queryClient.invalidateQueries({ queryKey: PAGE_LIST_FAMILY_ROOT });
      // A draft under /user/<username>/ is visible to its own author
      // (`visiblePageStatusOr`'s draft clause) in the Subpages tab — same
      // "same browsing context, immediate reflection" rationale as above.
      // Broad (any username) predicate, matching `isPagesQuery`/
      // `isBookmarksQuery`'s existing invalidation shape — a query key
      // can't express "any username in the middle of the array".
      invalidateUserSubpagesQueries(queryClient);
    },
  });
}

/**
 * Cancel (delete) a draft. Only the author may cancel; the server
 * collapses "no such draft" and "not yours" into one 404.
 */
export function useCancelDraft() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (pageId: string): Promise<void> => {
      const response = await apiClient.pages.drafts[':id'].$delete({ param: { id: pageId } });
      if (!response.ok) {
        throw new Error('Failed to cancel draft');
      }
    },
    // Optimistically drop the row so the list updates instantly, then
    // invalidate to reconcile with the server.
    onMutate: async (pageId: string) => {
      await queryClient.cancelQueries({ queryKey: draftsKeys.all });
      const previous = queryClient.getQueryData<ListDraftsResponse>(draftsKeys.all);
      if (previous) {
        queryClient.setQueryData<ListDraftsResponse>(draftsKeys.all, {
          drafts: previous.drafts.filter((d: DraftSummary) => d.pageId !== pageId),
        });
      }
      return { previous };
    },
    onError: (_err, _pageId, context) => {
      if (context?.previous) {
        queryClient.setQueryData(draftsKeys.all, context.previous);
      }
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: draftsKeys.all });
      // A cancelled draft must drop out of /user/<username>/ subpages too.
      invalidateUserSubpagesQueries(queryClient);
    },
  });
}

/**
 * Resume the caller's own accepted draft creation by id. No body is sent: the staged content and path are the ones
 * accepted. A published receipt is the evidence it exists; the page is opened only after it is read.
 */
export function useResumeDraftCreation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (pageId: string): Promise<{ pageId: string }> => {
      const response = await apiClient.pages[':pageId'].creation.resume.$post({ param: { pageId } });
      if (response.status === 200) {
        await confirmReadable(pageId);
        return { pageId };
      }
      if (response.status === 202) throw new DraftCreationPendingError(pageId);
      if (response.status === 409) {
        const body = (await response.json()) as CreationConflictBody;
        throw new DraftCreationRefusedError(body.error.code, body.error.message, pageId);
      }
      throw new Error('Failed to resume the page creation');
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: draftsKeys.all });
      queryClient.invalidateQueries({ queryKey: PAGE_LIST_FAMILY_ROOT });
    },
  });
}

/** Cancel the caller's own accepted creation that has not published. */
export function useCancelDraftCreation() {
  return useMutation({
    mutationFn: async (pageId: string): Promise<void> => {
      const response = await apiClient.pages[':pageId'].creation.$delete({ param: { pageId } });
      if (response.status === 200) return;
      if (response.status === 409) {
        const body = (await response.json()) as CreationConflictBody;
        throw new DraftCreationRefusedError(body.error.code, body.error.message, pageId);
      }
      throw new Error('Failed to cancel the page creation');
    },
  });
}
