'use client';

import {
  ArtifactWriteRejectionSchema,
  type GetPageRequest,
  type HierarchyExecuteFields,
  type MovePagePreviewRequest,
  type MovePreview,
  type MoveStrategy,
  type PageIdPreviewRequest,
  type PageWithRevision,
  type RenamePageRequest,
  type RenameSubtreeRequest,
  type SetPageGrantRequest,
  type UpdatePageRequest,
} from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { type QueryClient, useMutation, useQueryClient } from '@tanstack/react-query';
import { useMemo, useRef } from 'react';
import { apiClient } from './api-client';
import { errorMessage } from './error-message';
import { invalidateUserSubpagesQueries, PAGE_LIST_FAMILY_ROOT, pageAccessKeys, pageHistoryKeys, pageKeys, userPageKeys } from './page-query-keys';
import { pageWriteErrorMessage } from './page-write-error';
import { draftsKeys } from './use-drafts';
import type { PageState } from './use-page';

/**
 * Invalidate every query family that reflects a page's content after a
 * body-changing save:
 *   - `pageKeys.all`          — the single-page detail (both `page_id`- and
 *                               `path`-keyed `usePage` queries) → the normal
 *                               page view
 *   - `PAGE_LIST_FAMILY_ROOT` — the list / portal family (`usePageList` →
 *                               `pageListKeys`) AND the sidebar tree
 *                               (`usePageChildrenLevels` → `pageChildrenKeys`)
 *   - `pageHistoryKeys.all`   — the merged timeline, which shows those revisions
 *                               alongside metadata events
 *   - `draftsKeys.all`        — the "creating pages" list (a first save publishes a draft)
 *   - `pageAccessKeys.all`    — the access summary / policy, which an access change moves for descendants too
 *
 * Both save paths route through here — the realtime `crowi:save` flow
 * (which bypasses react-query entirely; see `handleAfterSave`) and the HTTP
 * `useUpdatePage` fallback — so the invalidation set can never drift between
 * them again. The portal-staleness bug came from exactly that drift: the
 * page *detail* view (`pageKeys.all`) was invalidated but the *portal* view,
 * driven by the list family (`PAGE_LIST_FAMILY_ROOT`), was not — so a portal
 * kept serving its pre-edit revision after a save. All of these keys now
 * have exactly one owner (`page-query-keys.ts`), so a future rename of a
 * root string can't drift the two apart again.
 */
export function invalidatePageContentQueries(queryClient: QueryClient): void {
  queryClient.invalidateQueries({ queryKey: pageKeys.all });
  queryClient.invalidateQueries({ queryKey: PAGE_LIST_FAMILY_ROOT });
  queryClient.invalidateQueries({ queryKey: pageHistoryKeys.all });
  queryClient.invalidateQueries({ queryKey: draftsKeys.all });
  queryClient.invalidateQueries({ queryKey: pageAccessKeys.all });
}

/**
 * `invalidatePageContentQueries` for an editor about to open the page view at
 * `path`. Invalidating keeps the old answer on screen until the refetch lands,
 * so for a page saved for the first time the lookup that found nothing there
 * is dropped first; the view then loads instead of reporting a missing page.
 */
export function refreshPageQueriesAfterSave(queryClient: QueryClient, path: string): void {
  const queryKey = pageKeys.detail({ path });
  if (queryClient.getQueryData<PageDetailData>(queryKey)?.notFound) {
    queryClient.resetQueries({ queryKey, exact: true });
  }
  invalidatePageContentQueries(queryClient);
}

/**
 * RFC-0006 Phase 4 Batch 4 — switched from `apiClient.page.*` (ts-rest)
 * to `apiClient.pages.*.$method` (`createClient`). The legacy
 * `unwrapResult` helper is replaced with explicit `response.ok` /
 * `response.status` checks because hc returns a plain `Response`-shaped
 * object rather than ts-rest's `{ status, body }` discriminated union.
 *
 * Error messages mirror the legacy `unwrapResult` behaviour: a
 * resource-specific m['errors.*']() string for actionable cases and
 * a fallback for everything else. `PageRevisionConflictError` is still
 * thrown explicitly on 409 so callers can match on it.
 */

interface DeletePageRequest extends HierarchyExecuteFields {
  page_id: string;
  revision_id?: string;
  completely?: boolean;
}

interface RevertDeletedPageRequest extends HierarchyExecuteFields {
  page_id: string;
}

// ---------------------------------------------------------------------------------------------
// RFC-0026 path operations: an accepted-but-unfinished answer, the confirmations a review asks for, and the key of
// an attempt that did not settle.
// ---------------------------------------------------------------------------------------------

/**
 * 202: the operation was accepted and has not finished. Not a success: nothing navigates, notifies or drops a row.
 * Sending the same request again continues it (the hook resends with the same key).
 */
export class HierarchyPendingError extends Error {
  readonly code = 'HIERARCHY_PENDING' as const;
  readonly operationId: string;

  constructor(operationId: string) {
    super(m['page.hierarchy.pending']());
    this.name = 'HierarchyPendingError';
    this.operationId = operationId;
  }
}

/**
 * A move got no answer that settles it (the connection dropped, the wait timed out, or a 5xx): it may still be running
 * or be over. Never to be reported as a failure.
 */
export class MoveUnconfirmedError extends Error {
  constructor() {
    super(m['page.rename.unconfirmed']());
    this.name = 'MoveUnconfirmedError';
  }
}

/**
 * Send one move and read its answer's body with it, so that a body cut off on the way keeps the attempt's key as a
 * missing answer does.
 */
async function sendMove<R extends ResponseLike>(attempts: ReturnType<typeof useAttemptKeys>, body: Record<string, unknown>, send: (key: string) => Promise<R>) {
  try {
    const response = await sendAttempt(attempts, body, async (key) => {
      const answer = await send(key);
      if (!answer.ok || answer.status === 202) return answer;
      const read = await answer.json();
      return { status: answer.status, ok: true, json: async () => read };
    });
    if (response.status >= 500) throw new MoveUnconfirmedError();
    return response;
  } catch (err) {
    if (err instanceof HierarchyPendingError || err instanceof MoveUnconfirmedError) throw err;
    throw new MoveUnconfirmedError();
  }
}

/** The 409s that mean "review again": the review is stale, or a choice / confirmation it asked for is missing. */
export const HIERARCHY_REVIEW_CODES = [
  'PREVIEW_STALE',
  'HIERARCHY_CONFIRMATION_REQUIRED',
  'POLICY_CHOICE_REQUIRED',
  'DESTRUCTIVE_CONFIRMATION_REQUIRED',
] as const;
export type HierarchyReviewCode = (typeof HIERARCHY_REVIEW_CODES)[number];

export class HierarchyReviewRequiredError extends Error {
  readonly code: HierarchyReviewCode;

  constructor(code: HierarchyReviewCode) {
    super(errorMessage(code));
    this.name = 'HierarchyReviewRequiredError';
    this.code = code;
  }
}

const isReviewCode = (code: unknown): code is HierarchyReviewCode => (HIERARCHY_REVIEW_CODES as readonly unknown[]).includes(code);

/** A new Idempotency-Key: 32 URL-safe characters. */
export const newIdempotencyKey = (): string => crypto.randomUUID().replaceAll('-', '');

const stableJson = (value: Record<string, unknown>): string =>
  JSON.stringify(
    Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, value[key] ?? null]),
    ),
  );

/**
 * E-4: the key of the attempt a hook is sending. The same body sent again while its last answer was a 202, or never
 * came back, reuses that key, so the server continues the same operation; a different body (a changed confirmation
 * included) is a new attempt with a new key; a settled answer forgets the key. Memory only: nothing survives a reload.
 */
function useAttemptKeys() {
  const last = useRef<{ body: string; key: string } | null>(null);
  return useMemo(
    () => ({
      keyFor(body: Record<string, unknown>): string {
        const canonical = stableJson(body);
        if (last.current?.body === canonical) return last.current.key;
        const key = newIdempotencyKey();
        last.current = { body: canonical, key };
        return key;
      },
      settle(): void {
        last.current = null;
      },
    }),
    [],
  );
}

type ResponseLike = { status: number; ok: boolean; json(): Promise<unknown> };

/**
 * Send one attempt and sort its answer. A 202 throws `HierarchyPendingError` and keeps the key; a transport failure
 * or a 5xx keeps it too (the answer is unknown); anything else settles it. Returns the response of a settled answer.
 */
async function sendAttempt<R extends ResponseLike>(
  attempts: ReturnType<typeof useAttemptKeys>,
  body: Record<string, unknown>,
  send: (key: string) => Promise<R>,
): Promise<R> {
  const response = await send(attempts.keyFor(body));
  if (response.status === 202) {
    const pending = (await response.json().catch(() => null)) as { operationId?: unknown } | null;
    throw new HierarchyPendingError(typeof pending?.operationId === 'string' ? pending.operationId : '');
  }
  if (response.status < 500) attempts.settle();
  return response;
}

const errorCodeOf = (body: unknown): string | undefined => (body as { error?: { code?: unknown } } | null)?.error?.code as string | undefined;

/** The 409 / 403 answers every path operation shares, from the body already read, after the route's own were handled. */
function throwHierarchyConflictOf(status: number, body: unknown, fallback: () => string): never {
  const code = errorCodeOf(body);
  if (isReviewCode(code)) throw new HierarchyReviewRequiredError(code);
  if (status === 403) throw new Error(errorMessage('PAGE_NOT_GRANTED'));
  throw new Error(code ? errorMessage(code) : fallback());
}

async function throwHierarchyConflict(response: ResponseLike, fallback: () => string): Promise<never> {
  return throwHierarchyConflictOf(response.status, await response.json().catch(() => null), fallback);
}

/**
 * The execute fields a model-authority review asks for: its token, the strategy chosen, the scope confirmation and —
 * only when the caller acknowledged it — the destructive confirmation. A legacy review asks for none.
 */
export function confirmationFieldsOf(preview: MovePreview, choice: { strategy?: MoveStrategy | null; destructiveAcknowledged?: boolean } = {}) {
  if (preview.mode === 'legacy') return {};
  const destructive = preview.confirmation.destructive;
  return {
    previewToken: preview.previewToken ?? undefined,
    scopeConfirmationDigest: preview.confirmation.scopeEffect?.digest,
    ...(choice.strategy ? { strategy: choice.strategy } : {}),
    ...(destructive && choice.destructiveAcknowledged
      ? { confirmDestructive: true, confirmationDigest: destructive.digest, confirmationReason: destructive.reason }
      : {}),
  };
}

/** Whether a review needs the user's attention before executing: a model review that changes something or asks for a choice. */
export const reviewNeedsConfirmation = (preview: MovePreview): boolean =>
  preview.mode === 'model' &&
  (preview.allowedStrategies.length > 0 ||
    preview.confirmation.scopeEffect !== undefined ||
    preview.confirmation.destructive !== undefined ||
    preview.effects.some((effect) => effect.visiblePageCount > 0));

async function readPreview(response: ResponseLike, fallback: () => string): Promise<MovePreview> {
  if (response.ok) return (await response.json()) as MovePreview;
  if (response.status === 404) throw new Error(m['errors.page_not_found']());
  if (response.status === 400) {
    const body = await response.json().catch(() => null);
    throwIfRenameTreeConflict(body);
    const code = (body as { error?: { code?: string; message?: string } } | null)?.error;
    throw new Error(code?.code ? errorMessage(code.code, code.message) : fallback());
  }
  return throwHierarchyConflict(response, fallback);
}

/** M-1: what a move (by page id or by folder path) would do. Writes nothing. */
export function useMovePreview() {
  return useMutation({
    mutationFn: async (data: MovePagePreviewRequest): Promise<MovePreview> =>
      readPreview(await apiClient.pages['move-preview'].$post({ json: data }), () => m['errors.rename_failed']()),
  });
}

/** M-1: what moving a page to the trash would do. Writes nothing. */
export function useTrashPreview() {
  return useMutation({
    mutationFn: async (data: PageIdPreviewRequest): Promise<MovePreview> =>
      readPreview(await apiClient.pages['trash-preview'].$post({ json: data }), () => m['errors.delete_failed']()),
  });
}

/** M-1: what restoring a trashed page would do. Writes nothing. */
export function useRestorePreview() {
  return useMutation({
    mutationFn: async (data: PageIdPreviewRequest): Promise<MovePreview> =>
      readPreview(await apiClient.pages['restore-preview'].$post({ json: data }), () => m['errors.revert_failed']()),
  });
}

interface RevertToRevisionRequest {
  page_id: string;
  revision_id: string;
}

/**
 * Error thrown when a page update fails because the revision_id is stale
 * (someone else updated the page in the meantime).
 */
export class PageRevisionConflictError extends Error {
  readonly code = 'PAGE_REVISION_ERROR' as const;

  constructor(message: string) {
    super(message);
    this.name = 'PageRevisionConflictError';
  }
}

/**
 * Conflict descriptor returned by a subtree rename (renameTree) when one or
 * more destination paths collide / are not a creatable name.
 */
export interface RenameTreeConflict {
  path: string;
  reasons: string[];
}

/**
 * Error thrown when a subtree rename (include_descendants:true) is refused
 * up-front because of destination collisions, or fails midway (partial). The
 * `conflicts` array carries the offending paths so the dialog can list them.
 */
export class RenameTreeConflictError extends Error {
  readonly code = 'PAGE_RENAME_TREE_FAILED' as const;
  readonly conflicts: RenameTreeConflict[];
  readonly partial: boolean;

  constructor(message: string, conflicts: RenameTreeConflict[], partial: boolean) {
    super(message);
    this.name = 'RenameTreeConflictError';
    this.conflicts = conflicts;
    this.partial = partial;
  }
}

/**
 * Result of a rename mutation: the moved (root) page plus how many pages were
 * moved (1 for a single rename, root + descendants for a subtree).
 */
export interface RenamePageResult {
  page: PageWithRevision;
  renamedCount: number;
}

/**
 * Inspect a parsed 400 body from a rename endpoint and, if it is the structured
 * PAGE_RENAME_TREE_FAILED variant (the one carrying `conflicts`), throw a
 * RenameTreeConflictError. Discriminates on the presence of `conflicts` — the
 * generic page-error variant's `code` is a plain string and cannot narrow as a
 * literal. Returns (without throwing) for any other body so the caller can fall
 * back to a generic error.
 */
function throwIfRenameTreeConflict(body: unknown): void {
  if (body && typeof body === 'object' && 'error' in body) {
    const error = (body as { error: unknown }).error;
    if (error && typeof error === 'object' && 'conflicts' in error) {
      const treeError = error as { message: string; conflicts: RenameTreeConflict[]; partial?: boolean };
      throw new RenameTreeConflictError(treeError.message, treeError.conflicts, Boolean(treeError.partial));
    }
  }
}

export function useUpdatePage() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (data: UpdatePageRequest): Promise<PageWithRevision> => {
      // RFC-0020 — this mutation carries the Markdown editor's text, so it
      // says so explicitly. Without the declaration the server would inherit
      // the page's current kind, and a stale editor tab opened before the page
      // became an artifact could silently overwrite the artifact body; with
      // it, the server refuses a Markdown body for an artifact page.
      const response = await apiClient.pages.$put({ json: data, header: { 'x-crowi-page-content-type': 'markdown' } });
      if (response.ok) {
        const body = await response.json();
        return body.page as PageWithRevision;
      }
      if (response.status === 409) {
        throw new PageRevisionConflictError(m['errors.revision_conflict_edit']());
      }
      if (response.status === 404) {
        // 404 covers both "page not found" and grant-denied (existence-leak
        // guard in the handler collapses both to 404).
        throw new Error(m['errors.page_not_found']());
      }
      throw new Error(m['errors.update_failed']());
    },
    onSuccess: () => {
      // Refresh the page detail AND the list/portal family — editing a
      // portal returns to its `usePageList` view, which would otherwise
      // keep serving the pre-edit revision. Also covers page history
      // (new revision) + drafts (a first save publishes a draft). A body
      // save never changes visibility (that is `useSetPageGrant`), so the
      // /user/<username>/ subpages listing is left alone.
      invalidatePageContentQueries(queryClient);
    },
  });
}

/** Shared by the mutation and by controllers that watch for an in-flight grant write. */
export const PAGE_GRANT_MUTATION_KEY = ['page-grant'] as const;

type PageDetailData = Pick<PageState, 'page' | 'notFound' | 'notGranted'>;

/**
 * Reflect a successful grant write into the current detail entries of the
 * same page (response-driven, not optimistic), then re-read everything that
 * lists or summarizes the page. Revision-pinned entries are a different view
 * of the page and keep their data; only the grant fields are replaced so the
 * body / revision / status of the cached entry are never overwritten.
 */
async function syncPageGrantQueries(queryClient: QueryClient, pageId: string, updated: PageWithRevision): Promise<void> {
  const targets = queryClient
    .getQueriesData<PageDetailData>({ queryKey: pageKeys.all })
    .filter(([key, data]) => {
      const params = key[1] as GetPageRequest | undefined;
      return params?.revision_id == null && data?.page?._id === pageId;
    })
    .map(([key]) => key);

  for (const queryKey of targets) {
    await queryClient.cancelQueries({ queryKey, exact: true });
    queryClient.setQueryData<PageDetailData>(queryKey, (old) => {
      if (old?.page == null || old.page._id !== pageId) return old;
      return { ...old, page: { ...old.page, grant: updated.grant, grantedUsers: updated.grantedUsers } };
    });
  }

  queryClient.invalidateQueries({ queryKey: pageKeys.all });
  queryClient.invalidateQueries({ queryKey: PAGE_LIST_FAMILY_ROOT });
  queryClient.invalidateQueries({ queryKey: pageHistoryKeys.all });
  invalidateUserSubpagesQueries(queryClient);
  queryClient.invalidateQueries({ predicate: (query) => userPageKeys.isPagesQuery(query.queryKey) || userPageKeys.isBookmarksQuery(query.queryKey) });
}

/**
 * Update only a page's grant (visibility) through the dedicated endpoint.
 * It never pushes a body revision; a real change on a history-tracked page is
 * recorded server-side as a `visibility_changed` meta event.
 *
 * A failure only surfaces one of two fixed messages and triggers no
 * invalidation / refetch / retry, so the caller's screen and unsent work stay
 * as they are. Only success updates the caches (see `syncPageGrantQueries`).
 */
export function useSetPageGrant() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: PAGE_GRANT_MUTATION_KEY,
    retry: false,
    mutationFn: async (data: SetPageGrantRequest): Promise<PageWithRevision> => {
      let response: Awaited<ReturnType<typeof apiClient.pages.grant.$put>>;
      try {
        response = await apiClient.pages.grant.$put({ json: data });
      } catch {
        throw new Error(m['edit.grant_update_failed']());
      }
      if (response.ok) {
        const body = await response.json();
        return body.page as PageWithRevision;
      }
      if (response.status === 404) {
        throw new Error(m['errors.page_not_found']());
      }
      throw new Error(m['edit.grant_update_failed']());
    },
    onSuccess: (updated, variables) => syncPageGrantQueries(queryClient, variables.page_id, updated),
  });
}

/**
 * Soft-delete (or fully delete with completely=true) a page.
 * On success the returned page reflects the post-delete state:
 *  - soft delete: path is /trash/<original>, status === 'deleted'
 *  - completely=true: the page is gone from the DB; the body still echoes the
 *    original page object for client-side feedback, but a refetch will 404.
 */
/** A delete request. The hook owns its Idempotency-Key (see `useAttemptKeys`); a hard delete sends one too. */
export type DeletePageVariables = DeletePageRequest;

export function useDeletePage() {
  const queryClient = useQueryClient();
  const attempts = useAttemptKeys();

  return useMutation({
    mutationFn: async (data: DeletePageVariables): Promise<PageWithRevision> => {
      const response = await sendAttempt(attempts, { ...data }, (key) => apiClient.pages.$delete({ json: data, header: { 'idempotency-key': key } }));
      if (response.ok) {
        const body = await response.json();
        return (body as { page: PageWithRevision }).page;
      }
      if (response.status === 404) {
        // 404 covers grant-denied as well (existence-leak guard).
        throw new Error(m['errors.page_not_found']());
      }
      if (response.status === 409 || response.status === 403) {
        // Only the stale-revision 409 is an edit conflict. See `useRenamePage`.
        const body = await response.json().catch(() => null);
        if (response.status === 409 && errorCodeOf(body) === 'PAGE_REVISION_ERROR') throw new PageRevisionConflictError(m['errors.revision_conflict_edit']());
        return throwHierarchyConflictOf(response.status, body, () => m['errors.delete_failed']());
      }
      throw new Error(m['errors.delete_failed']());
    },
    onSuccess: () => {
      // Invalidate page queries so the trashed view (or 404) is reflected.
      queryClient.invalidateQueries({ queryKey: pageKeys.all });
      // The /trash listing must drop the just-(soft|hard)-deleted row.
      queryClient.invalidateQueries({ queryKey: PAGE_LIST_FAMILY_ROOT });
      // /user/:username/pages may surface deleted pages — refresh only the
      // user/<username>/pages keys, not every cache under `['user']`.
      queryClient.invalidateQueries({
        predicate: (query) => userPageKeys.isPagesQuery(query.queryKey),
      });
      // A deleted page must also drop out of /user/<username>/ subpages.
      invalidateUserSubpagesQueries(queryClient);
      queryClient.invalidateQueries({ queryKey: pageHistoryKeys.all });
    },
  });
}

/**
 * Revert a soft-deleted page (the one currently sitting under /trash/...).
 * The page document's path/status are restored and the redirect stub at the
 * original path is removed.
 */
/** A restore request. The hook owns its Idempotency-Key (see `useAttemptKeys`). */
export type RevertDeletedPageVariables = RevertDeletedPageRequest;

export function useRevertDeletedPage() {
  const queryClient = useQueryClient();
  const attempts = useAttemptKeys();

  return useMutation({
    mutationFn: async (data: RevertDeletedPageVariables): Promise<PageWithRevision> => {
      const response = await sendAttempt(attempts, { ...data }, (key) => apiClient.pages.revert.$post({ json: data, header: { 'idempotency-key': key } }));
      if (response.ok) {
        const body = await response.json();
        return (body as { page: PageWithRevision }).page;
      }
      if (response.status === 404) {
        // 404 covers grant-denied as well (existence-leak guard).
        throw new Error(m['errors.page_not_found']());
      }
      if (response.status === 409 || response.status === 403) {
        // Restore has no revision check, so no 409 here is an edit conflict.
        return throwHierarchyConflict(response, () => m['errors.revert_failed']());
      }
      throw new Error(m['errors.revert_failed']());
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: pageKeys.all });
      // The /trash listing must drop the just-restored row.
      queryClient.invalidateQueries({ queryKey: PAGE_LIST_FAMILY_ROOT });
      queryClient.invalidateQueries({
        predicate: (query) => userPageKeys.isPagesQuery(query.queryKey),
      });
      // A restored page reappears in /user/<username>/ subpages.
      invalidateUserSubpagesQueries(queryClient);
      queryClient.invalidateQueries({ queryKey: pageHistoryKeys.all });
    },
  });
}

/**
 * Revert a page's body to one of its PAST revisions. Non-destructive: the
 * old body is stacked as a NEW revision on top of the current latest, so the
 * whole history is preserved. The revert always lands on top of the
 * server-side latest (no optimistic lock / 409), so a stale `revision_id`
 * the caller is *viewing* can still be reverted to. Returns the page with
 * the new revision as its latest.
 */
export function useRevertToRevision() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (data: RevertToRevisionRequest): Promise<PageWithRevision> => {
      const response = await apiClient.pages['revert-to-revision'].$post({ json: data });
      if (response.ok) {
        const body = await response.json();
        return body.page as PageWithRevision;
      }
      if (response.status === 404) {
        // 404 covers grant-denied as well (existence-leak guard).
        throw new Error(m['errors.page_not_found']());
      }
      if (response.status === 403) {
        const reason = pageWriteErrorMessage(403, await response.json().catch(() => undefined));
        if (reason !== undefined) throw new Error(reason);
      }
      if (response.status === 400) {
        // A stored artifact revision can carry a link the save-time check now refuses. Show the fixed reason together
        // with the recovery path (fix the body through MCP / CLI), not the generic failure.
        const rejection = ArtifactWriteRejectionSchema.safeParse(await response.json().catch(() => undefined));
        if (rejection.success) {
          throw new Error(`${errorMessage('ARTIFACT_WRITE_REJECTED')}\n${rejection.data.error.message}`);
        }
      }
      throw new Error(m['errors.revert_failed']());
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: pageKeys.all });
      // The revert can be triggered from a portal listing, so refresh the
      // page lists too: the portal document now sits at a new latest revision.
      queryClient.invalidateQueries({ queryKey: PAGE_LIST_FAMILY_ROOT });
      // A new revision was stacked — refresh the merged history so it shows
      // immediately rather than serving the pre-revert timeline from cache.
      queryClient.invalidateQueries({ queryKey: pageHistoryKeys.all });
    },
  });
}

/**
 * A rename request. The hook owns its Idempotency-Key: the same request sent again after an answer that did not settle
 * it (a 202, or none at all) continues the same operation; a changed request is a new one.
 */
export type RenamePageVariables = RenamePageRequest;
export type RenameSubtreeVariables = RenameSubtreeRequest;

/**
 * Rename (move) a page to a new path. May also unlink an existing redirect
 * page sitting at the new path on the server side.
 */
export function useRenamePage() {
  const queryClient = useQueryClient();
  const attempts = useAttemptKeys();

  return useMutation({
    mutationFn: async (data: RenamePageVariables): Promise<RenamePageResult> => {
      const response = await sendMove(attempts, { ...data }, (key) =>
        apiClient.pages.rename.$post({ json: data, header: { 'idempotency-key': key, prefer: 'respond-async' } }),
      );
      if (response.ok) {
        const body = (await response.json()) as { page: PageWithRevision; renamed_count?: number };
        return {
          page: body.page,
          renamedCount: typeof body.renamed_count === 'number' ? body.renamed_count : 1,
        };
      }
      if (response.status === 409 || response.status === 403) {
        // Several different things arrive as 409 here. Only the stale-revision
        // one means "someone edited underneath you" — reporting a page that is
        // merely mid-move, or a reused key, with that message would send the
        // user off to reconcile an edit conflict that does not exist.
        const body = await response.json().catch(() => null);
        if (response.status === 409 && errorCodeOf(body) === 'PAGE_REVISION_ERROR') throw new PageRevisionConflictError(m['errors.revision_conflict_update']());
        return throwHierarchyConflictOf(response.status, body, () => m['errors.rename_failed']());
      }
      if (response.status === 404) {
        // 404 covers grant-denied as well (existence-leak guard).
        throw new Error(m['errors.page_not_found']());
      }
      if (response.status === 400) {
        // A subtree rename can fail with a structured PAGE_RENAME_TREE_FAILED
        // body (destination collisions / partial move). Surface the offending
        // paths so the dialog can list them.
        throwIfRenameTreeConflict(await response.json().catch(() => null));
      }
      throw new Error(m['errors.rename_failed']());
    },
    onSuccess: () => {
      // A subtree rename moves many pages — invalidate the page + listing
      // caches so the sidebar tree and any list views refresh.
      queryClient.invalidateQueries({ queryKey: pageKeys.all });
      queryClient.invalidateQueries({ queryKey: PAGE_LIST_FAMILY_ROOT });
    },
    // `onSettled` (not `onSuccess`): `renameTree` (subtree rename) has no
    // transaction and moves pages individually with limited concurrency, so
    // a mid-way failure can leave some pages already moved while the mutation
    // rejects with a structured 400 (`partial: true`). Mounted subtree and
    // history views must refetch and converge in that case.
    onSettled: () => {
      invalidateUserSubpagesQueries(queryClient);
      queryClient.invalidateQueries({ queryKey: pageHistoryKeys.all });
    },
  });
}

/**
 * Rename (move) a whole subtree by path — for a portal-less folder that has no
 * page document of its own (so there is no page_id to key `useRenamePage` on).
 * Always a subtree move; returns how many pages were rewritten.
 */
export function useRenameSubtree() {
  const queryClient = useQueryClient();
  const attempts = useAttemptKeys();

  return useMutation({
    mutationFn: async (data: RenameSubtreeVariables): Promise<number> => {
      const response = await sendMove(attempts, { ...data }, (key) =>
        apiClient.pages['rename-subtree'].$post({ json: data, header: { 'idempotency-key': key, prefer: 'respond-async' } }),
      );
      if (response.ok) {
        const body = (await response.json()) as { renamed_count: number };
        return body.renamed_count;
      }
      if (response.status === 400) {
        // Structured PAGE_RENAME_TREE_FAILED (collisions / nothing to move /
        // partial), or a generic 400 → fall through to the generic error.
        throwIfRenameTreeConflict(await response.json().catch(() => null));
      }
      if (response.status === 409 || response.status === 403) return throwHierarchyConflict(response, () => m['errors.rename_failed']());
      if (response.status === 404) throw new Error(m['errors.page_not_found']());
      throw new Error(m['errors.rename_failed']());
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: pageKeys.all });
      queryClient.invalidateQueries({ queryKey: PAGE_LIST_FAMILY_ROOT });
    },
    // `onSettled`, not `onSuccess` — a structured partial failure can arrive
    // after some members moved, so mounted subtree and history views must
    // refetch either way.
    onSettled: () => {
      invalidateUserSubpagesQueries(queryClient);
      queryClient.invalidateQueries({ queryKey: pageHistoryKeys.all });
    },
  });
}
