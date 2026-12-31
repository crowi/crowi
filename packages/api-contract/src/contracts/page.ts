/**
 * RFC-0006 Phase 4 Batch 4 — `page` resource ported to
 * `@hono/zod-openapi` route definitions. 14 endpoints — the largest
 * single resource in the API. Wire-format parity with the ts-rest era
 * is preserved.
 *
 * Auth: every endpoint requires JWT auth, but the Hono handler does
 * NOT install `createJwtAuth(crowi)` itself — the `revision` handler
 * already applies `app.use('/pages/*', createJwtAuth(crowi))` on the
 * shared chain (see `packages/api/src/hono/handlers/revision.ts`).
 * Hono does **not** dedupe middleware by reference, so re-installing
 * the same factory output on `/pages/*` would run JWT verify and
 * `User.findById` twice per request. The runtime contract is "register
 * `registerRevisionRoutes` before `registerPageRoutes` in `buildHonoApp`".
 *
 * Route-order considerations:
 *
 *  - `/pages/list`, `/pages/grant`, `/pages/seen`, `/pages/seen-users`,
 *    `/pages/like`, `/pages/unlike`, `/pages/watch`, `/pages/revert`,
 *    `/pages/rename`, `/pages/preview` are all literal sub-paths of
 *    `/pages`. They share the prefix `/pages/` with the revision
 *    routes (`/pages/{page_id}/revisions`, `/pages/revisions`,
 *    `/pages/revisions/{id}`) but Hono's pattern matcher dispatches
 *    by `method + full path` so there's no ambiguity:
 *      - GET /pages          (this contract — `getPage`)
 *      - GET /pages/list     (this contract — `listPages`)
 *      - GET /pages/revisions  (revision contract — list-by-ids)
 *      - GET /pages/{page_id}/revisions (revision — list-by-page)
 *  - `getPage` (`GET /pages`) and `createPage` (`POST /pages`) share
 *    the same path with different methods — Hono routes by `method+path`
 *    so this is fine.
 *  - `previewPage` (`POST /pages/preview`) lives in the `pagePreview`
 *    contract (separate file) but is also on `/pages/*` so it goes
 *    through the same `createJwtAuth` apply installed by `revision`.
 */
import { createRoute, z } from '@hono/zod-openapi';
// Shared with `GET /pages/autocomplete` — same per-user fixed-window
// limiter envelope, reused verbatim (see claimPageLinkAccessRoute's 429
// below) so the wire shape isn't duplicated across resources.
import { AutocompleteRateLimitErrorSchema } from '../schemas/autocomplete';
import { AuthenticationRequiredErrorSchema, InternalServerErrorSchema, InvalidPageIdErrorSchema, ValidationErrorSchema } from '../schemas/common';
import { InsufficientScopeErrorSchema } from '../schemas/oauth';
import {
  ArtifactContentTypeHeaderSchema,
  ArtifactWriteRejectionSchema,
  AuthorizationFrozenErrorSchema,
  ClaimPageLinkAccessBodySchema,
  ClaimPageLinkAccessResponseSchema,
  CreatePageRequestSchema,
  GetPageRequestSchema,
  GetPageResponseSchema,
  GetPageSectionRequestSchema,
  GetPageSectionResponseSchema,
  GetSeenUsersRequestSchema,
  GetWatchStatusRequestSchema,
  HierarchyBeforeOperationConflictSchema,
  HierarchyExecuteFieldsSchema,
  HierarchyIdentityConflictSchema,
  HierarchyMoveConflictSchema,
  BatchMoveBadRequestErrorSchema,
  BatchMoveExecuteRequestSchema,
  BatchMoveNotFinishedErrorSchema,
  BatchMovePendingSchema,
  BatchMovePreviewRequestSchema,
  BatchMovePreviewSchema,
  BatchMoveResultSchema,
  BatchMoveReverseSchema,
  BatchMoveStatusSchema,
  HierarchyBusyErrorSchema,
  HierarchyPendingResponseSchema,
  HierarchyPolicyUnusableErrorSchema,
  PolicyModelRequiredErrorSchema,
  PreviewStaleErrorSchema,
  HierarchyPolicyInUseErrorSchema,
  HierarchyPreviewConflictSchema,
  IdempotencyKeyConflictErrorSchema,
  IdempotencyKeyRequiredErrorSchema,
  ListPageChildrenRequestSchema,
  ListPageChildrenResponseSchema,
  ListPagesRequestSchema,
  ListPagesResponseSchema,
  MovePagePreviewRequestSchema,
  MovePreviewSchema,
  PageCreationCancelledResponseSchema,
  PageCreationConflictErrorSchema,
  PageCreationIdParamSchema,
  PageCreationPendingResponseSchema,
  PageCreationReceiptResponseSchema,
  PageIdPreviewRequestSchema,
  PageContentTypeUnsupportedErrorSchema,
  PageNotFoundErrorSchema,
  PageLinkShareUnavailableErrorSchema,
  PageNotGrantedErrorSchema,
  PageLiveEditConflictErrorSchema,
  PageLiveWriteNotSavedErrorSchema,
  PageRevisionErrorSchema,
  PageSectionNotFoundErrorSchema,
  PageSchema,
  PageTransitionIncompleteErrorSchema,
  PageTransitionInProgressErrorSchema,
  PageWriteNotGrantedErrorSchema,
  RenamePageRequestSchema,
  RenamePageResponseSchema,
  RenameSubtreeRequestSchema,
  RenameSubtreeResponseSchema,
  RenameTreeErrorSchema,
  RevertToRevisionRequestSchema,
  SeenPageRequestSchema,
  SeenUsersResponseSchema,
  SetPageGrantRequestSchema,
  SetWatchStatusRequestSchema,
  UpdatePageRequestSchema,
  WatchStatusResponseSchema,
} from '../schemas/page';

// Generic 400 envelope shared by createPage / updatePage / deletePage /
// renamePage / revertDeletedPage / setPageGrant. The error `code` is a
// resource-specific literal (PAGE_EXISTS, PAGE_INVALID_NAME,
// PAGE_NOT_GRANTED — actually 403 not 400 — PAGE_CREATE_FAILED, etc.),
// so we leave both fields as free strings rather than enumerating them.
const PageBadRequestErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
});

// Delete body — mirrors the ts-rest contract one-shot inline schema. The trash form (no `completely`) also takes
// the preview token and scope confirmation a model-authority trash needs; a hard delete reads none of them.
const DeletePageRequestSchema = HierarchyExecuteFieldsSchema.extend({
  page_id: z.string(),
  revision_id: z.string().optional(),
  completely: z.boolean().optional(),
});

const RevertDeletedPageRequestSchema = HierarchyExecuteFieldsSchema.extend({
  page_id: z.string(),
});

/** 403 of a content write: the caller can read the Page but may not edit it, or the token lacks `pages:write`. */
const PageWriteForbiddenSchema = z.union([PageWriteNotGrantedErrorSchema, InsufficientScopeErrorSchema]);
/** 403 of a path operation: the caller may read the Page but not change what the operation would change, or the token lacks `pages:write`. */
const HierarchyForbiddenSchema = z.union([PageNotGrantedErrorSchema, InsufficientScopeErrorSchema]);

// The 409s each route already had; a path operation's own conflicts are added beside them, never in their place.
const RenameExistingConflictSchema = z.union([PageRevisionErrorSchema, IdempotencyKeyConflictErrorSchema, PageTransitionInProgressErrorSchema]);
const RevertExistingConflictSchema = z.union([IdempotencyKeyConflictErrorSchema, PageTransitionInProgressErrorSchema]);

const previewResponses = {
  200: {
    description: 'What the operation would do, counted over the Pages the caller can read',
    content: { 'application/json': { schema: MovePreviewSchema } },
  },
  400: {
    description:
      'VALIDATION_ERROR / INVALID_PAGE_ID / the path, portal or occupant refusal the execute would answer (TOP_PAGE_GRANT_PUBLIC_ONLY: a page that is not public cannot land at the top page `/`)',
    content: {
      'application/json': {
        schema: z.union([ValidationErrorSchema, InvalidPageIdErrorSchema, PageBadRequestErrorSchema, RenameTreeErrorSchema]),
      },
    },
  },
  401: {
    description: 'Authentication required',
    content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
  },
  403: {
    description: 'PAGE_NOT_GRANTED (the caller may read the Page but not manage what the operation changes) / INSUFFICIENT_SCOPE',
    content: { 'application/json': { schema: HierarchyForbiddenSchema } },
  },
  404: {
    description: 'Page not found (also covers a Page the caller cannot read, and one another operation holds)',
    content: { 'application/json': { schema: PageNotFoundErrorSchema } },
  },
  409: {
    description:
      'AUTHORIZATION_OPERATION_IN_PROGRESS / POLICY_UNUSABLE / ROOT_PAGE_FOLLOWS_DEFAULT (a page keeping its own permissions cannot land at the top page `/`)',
    content: { 'application/json': { schema: HierarchyBeforeOperationConflictSchema } },
  },
  500: {
    description: 'Internal error',
    content: { 'application/json': { schema: InternalServerErrorSchema } },
  },
} as const;

export const movePagePreviewRoute = createRoute({
  method: 'post',
  path: '/pages/move-preview',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: 'Preview a page move (by page id) or a folder move (by path)',
  request: {
    body: {
      content: { 'application/json': { schema: MovePagePreviewRequestSchema } },
    },
  },
  responses: previewResponses,
});

export const trashPagePreviewRoute = createRoute({
  method: 'post',
  path: '/pages/trash-preview',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: 'Preview moving a page to the trash',
  request: {
    body: {
      content: { 'application/json': { schema: PageIdPreviewRequestSchema } },
    },
  },
  responses: previewResponses,
});

export const restorePagePreviewRoute = createRoute({
  method: 'post',
  path: '/pages/restore-preview',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: 'Preview restoring a trashed page to the path it was trashed from',
  request: {
    body: {
      content: { 'application/json': { schema: PageIdPreviewRequestSchema } },
    },
  },
  responses: previewResponses,
});

const pendingResponse = {
  description: 'Accepted and not finished yet. Resend the same body with the same Idempotency-Key to continue, or ask an administrator to run the repair.',
  content: { 'application/json': { schema: HierarchyPendingResponseSchema } },
} as const;

const movePendingResponse = {
  ...pendingResponse,
  description:
    'Accepted and not finished yet. A Web session that sent `Prefer: respond-async` is answered this way once the move outlives the response budget: the move keeps running, its progress is at GET /pages/access-operations/{operationId}, and resending the same body with the same Idempotency-Key answers its result. A move that stops part way is resumed automatically.',
} as const;

const forbiddenResponse = {
  description: 'PAGE_NOT_GRANTED / INSUFFICIENT_SCOPE',
  content: { 'application/json': { schema: HierarchyForbiddenSchema } },
} as const;

const internalErrorResponse = {
  description: 'Internal error',
  content: { 'application/json': { schema: InternalServerErrorSchema } },
} as const;

const PageIdBodySchema = z.object({
  page_id: z.string(),
});

const PageResponseSchema = z.object({ page: PageSchema });

export const getPageRoute = createRoute({
  method: 'get',
  path: '/pages',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: 'Get page data by path or page_id',
  request: {
    query: GetPageRequestSchema,
  },
  responses: {
    200: {
      description:
        'The requested page with populated revision. `revision.renderedAst` shape is content-negotiated via the `X-Crowi-Ast-Version` request header (RFC-0023): requests declaring `X-Crowi-Ast-Version: 1` receive the typed `{astVersion, root}` envelope; all other requests receive the stored bare mdast Root verbatim. The response varies on this header (`Vary: X-Crowi-Ast-Version`). `page.access` is the access of the caller with this credential; `access: null` means it could not be evaluated (unknown: neither permission nor denial) and never fails the request.',
      content: { 'application/json': { schema: GetPageResponseSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description:
        'PAGE_NOT_GRANTED: a live, published Page exists at the path (or id) but the caller may not read it. A Page occupies its path whether or not the caller may read it, so this direct read does not hide it; lists, search, the tree, counts and autocomplete still do.',
      content: { 'application/json': { schema: PageNotGrantedErrorSchema } },
    },
    404: {
      description:
        "Page not found: no Page, another user's draft, a Page in a transition, a redirect whose target the caller may not read, or a trashed Page the caller may not read",
      content: { 'application/json': { schema: PageNotFoundErrorSchema } },
    },
    // feature-live-page-sync-reconcile — separates a genuine unknown-error
    // 500 (e.g. a transient render-artifact / renderer failure) from the
    // not-found/not-granted 404/403 branches above, so a reconcile head-GET
    // can tell "page is really gone/forbidden" from "read failed, try
    // again later" (see `packages/api/src/hono/handlers/page.ts`'s split catch).
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const getPageSectionRoute = createRoute({
  method: 'get',
  path: '/pages/section',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: 'Get one section (a toc heading and everything under it) of a markdown page by anchorId',
  request: {
    query: GetPageSectionRequestSchema,
  },
  responses: {
    200: {
      description: 'The markdown of the section the anchorId names, with its heading line',
      content: { 'application/json': { schema: GetPageSectionResponseSchema } },
    },
    400: {
      description: 'Invalid request (e.g. anchor missing or empty)',
      content: { 'application/json': { schema: ValidationErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description:
        'PAGE_NOT_GRANTED (same answer as GET /pages: a live, published Page the caller may not read) or INSUFFICIENT_SCOPE (the token lacks pages:read)',
      content: { 'application/json': { schema: z.union([PageNotGrantedErrorSchema, InsufficientScopeErrorSchema]) } },
    },
    404: {
      description: 'PAGE_NOT_FOUND (same cases as GET /pages) or PAGE_SECTION_NOT_FOUND (the anchorId is not in the revision toc)',
      content: { 'application/json': { schema: z.union([PageNotFoundErrorSchema, PageSectionNotFoundErrorSchema]) } },
    },
    422: {
      description: 'The selected revision is an artifact (HTML) page; sections are markdown only',
      content: { 'application/json': { schema: PageContentTypeUnsupportedErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const listPagesRoute = createRoute({
  method: 'get',
  path: '/pages/list',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: 'List pages by path, creator or literal path prefix (paginated)',
  request: {
    query: ListPagesRequestSchema,
  },
  responses: {
    200: {
      description:
        'Page list (newest first) with optional portal page and an accurate `total` (the full, unpaginated count of the same viewer-visible set `pages` is a page of). The portal document is the only row carrying `revision.renderedAst`; its shape is content-negotiated via the `X-Crowi-Ast-Version` request header (RFC-0023, same semantics as GET /pages). The response varies on this header (`Vary: X-Crowi-Ast-Version`). A successful `path_prefix` request lists the viewer-visible pages whose path literally starts with the prefix (portalPage/contentPage are null) and echoes it as `appliedPathPrefix`, even for an empty result. Its rows also carry `backlinkCount`, the number of backlinks from pages the caller may read; the listing is complete once `offset + pages.length >= total`. Each page carries `access`, the access of the caller with this credential; `access: null` means it could not be evaluated (unknown: neither permission nor denial) and never fails the request. `portalPage` / `contentPage` carry `access` too.',
      content: { 'application/json': { schema: ListPagesResponseSchema } },
    },
    400: {
      description:
        'Validation error. With `path_prefix`: combined with `path` / `user` / `revision_id`, `include_deleted=true`, `limit` outside 1-100, or `offset` outside 0-2147483647 (checked in that order, fixed messages).',
      content: { 'application/json': { schema: ValidationErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'Token lacks the `pages:read` scope',
      content: { 'application/json': { schema: InsufficientScopeErrorSchema } },
    },
    500: {
      description: 'Internal error while listing, for any request shape (never an empty list)',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const listPageChildrenRoute = createRoute({
  method: 'get',
  path: '/pages/children',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: 'List child segments under a portal path, up to `depth` levels (sidebar tree)',
  request: {
    query: ListPageChildrenRequestSchema,
  },
  responses: {
    200: {
      description:
        "Child segments under the path, depth-first with siblings alphabetical, spanning `depth` levels (default 1). Flat — a row's own `path` places it in the tree. `pageAccess` / `portalAccess` are the caller's access to the page and portal saved at the row; null when there is none or access could not be evaluated (unknown: neither permission nor denial).",
      content: { 'application/json': { schema: ListPageChildrenResponseSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
  },
});

export const createPageRoute = createRoute({
  method: 'post',
  path: '/pages',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: 'Create a new page',
  request: {
    // RFC-0020 — optional write discriminator (`markdown | artifact`, exact
    // lowercase). Omitted = `markdown`. Validated by the handler's own
    // AI-D01 check, not by this schema (see ArtifactContentTypeHeaderSchema).
    headers: ArtifactContentTypeHeaderSchema,
    body: {
      content: { 'application/json': { schema: CreatePageRequestSchema } },
    },
  },
  responses: {
    200: {
      description:
        'The created page with populated revision, or — when the published Page is not readable to the caller in its current state — only the created receipt (`outcome: created`, `pageId`).',
      content: { 'application/json': { schema: z.union([PageResponseSchema, PageCreationReceiptResponseSchema]) } },
    },
    202: {
      description: 'The creation was accepted and did not publish yet. Not a success: resume it with POST /pages/{pageId}/creation/resume, or cancel it.',
      content: { 'application/json': { schema: PageCreationPendingResponseSchema } },
    },
    400: {
      description:
        'Invalid request (PAGE_INVALID_NAME / PAGE_EXISTS / NON_EXISTENT_USER_PAGE / PAGE_CREATE_FAILED / INVALID_GRANT / ARTIFACT_WRITE_REJECTED AI-D01)',
      content: { 'application/json': { schema: z.union([ArtifactWriteRejectionSchema, PageBadRequestErrorSchema]) } },
    },
    409: {
      description:
        'The accepted creation cannot publish as requested (CREATION_SCOPE_CHANGED / PATH_CONFLICT / CREATION_CANCELLED), or the authority cutover refuses its initial access (AUTHORIZATION_FROZEN: any creation while frozen, a private legacy grant after the cutover)',
      content: { 'application/json': { schema: z.union([PageCreationConflictErrorSchema, AuthorizationFrozenErrorSchema]) } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    413: {
      description: 'The HTML artifact exceeds the configured size/complexity limit (RFC-0020)',
      content: { 'application/json': { schema: ArtifactWriteRejectionSchema } },
    },
    422: {
      description: 'HTML artifact delivery is not configured on this server (RFC-0020 AI-D03)',
      content: { 'application/json': { schema: ArtifactWriteRejectionSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const resumePageCreationRoute = createRoute({
  method: 'post',
  path: '/pages/{pageId}/creation/resume',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: "Resume the caller's own accepted page creation",
  description:
    'Publishes a creation the caller accepted earlier (a 202 from POST /pages or POST /pages/drafts) from its staged seed. No body: the content and path are the ones accepted. Only the creating user can resume; a creation made for someone else is not found.',
  request: { params: PageCreationIdParamSchema },
  responses: {
    200: {
      description: 'The creation is published (now, or already earlier). Only the id is returned.',
      content: { 'application/json': { schema: PageCreationReceiptResponseSchema } },
    },
    202: {
      description: 'Still not published; retry later.',
      content: { 'application/json': { schema: PageCreationPendingResponseSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'The token lacks the pages:write scope',
      content: { 'application/json': { schema: InsufficientScopeErrorSchema } },
    },
    404: {
      description: "No creation of the caller's with this id",
      content: { 'application/json': { schema: PageNotFoundErrorSchema } },
    },
    409: {
      description: 'The scope it was accepted under changed, it was cancelled, or its path is taken',
      content: { 'application/json': { schema: PageCreationConflictErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const cancelPageCreationRoute = createRoute({
  method: 'delete',
  path: '/pages/{pageId}/creation',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: "Cancel the caller's own accepted page creation",
  description: 'Cancels a creation that has not published. A published creation, or one whose publication cannot be ruled out, is never cancelled.',
  request: { params: PageCreationIdParamSchema },
  responses: {
    200: {
      description: 'The creation is cancelled (now, or already earlier).',
      content: { 'application/json': { schema: PageCreationCancelledResponseSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'The token lacks the pages:write scope',
      content: { 'application/json': { schema: InsufficientScopeErrorSchema } },
    },
    404: {
      description: "No creation of the caller's with this id",
      content: { 'application/json': { schema: PageNotFoundErrorSchema } },
    },
    409: {
      description: 'Already published, or its publication cannot be ruled out (CREATION_NOT_CANCELLABLE)',
      content: { 'application/json': { schema: PageCreationConflictErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const updatePageRoute = createRoute({
  method: 'put',
  path: '/pages',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: 'Update existing page',
  request: {
    // RFC-0020 — optional write discriminator. Omitted = keep the current
    // Revision's kind (populated `revision.contentType ?? 'markdown'`), or
    // `markdown` for a pointerless Page. See ArtifactContentTypeHeaderSchema.
    headers: ArtifactContentTypeHeaderSchema,
    body: {
      content: { 'application/json': { schema: UpdatePageRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'The updated page with new revision',
      content: { 'application/json': { schema: PageResponseSchema } },
    },
    400: {
      description: 'Invalid request (PAGE_UPDATE_FAILED / INVALID_GRANT / ARTIFACT_WRITE_REJECTED AI-D01/AI-D02)',
      content: { 'application/json': { schema: z.union([ArtifactWriteRejectionSchema, PageBadRequestErrorSchema]) } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description:
        'INSUFFICIENT_SCOPE (the credential lacks pages:write; details.requiredScope names it) / PAGE_NOT_GRANTED (the caller can read the Page but may not edit it; details.requiredLevel is edit)',
      content: { 'application/json': { schema: PageWriteForbiddenSchema } },
    },
    404: {
      description: 'Page not found (missing, unreadable to the caller, or hidden)',
      content: { 'application/json': { schema: PageNotFoundErrorSchema } },
    },
    409: {
      description:
        'PAGE_REVISION_ERROR (stale revision_id: someone else updated the page) / PAGE_LIVE_EDIT_CONFLICT (the change overlaps unsaved edits of someone editing the page; nothing was changed. `details.avoidLines` names the lines of `details.revisionId` to leave alone when resending)',
      content: { 'application/json': { schema: z.union([PageRevisionErrorSchema, PageLiveEditConflictErrorSchema]) } },
    },
    413: {
      description: 'The HTML artifact exceeds the configured size/complexity limit (RFC-0020)',
      content: { 'application/json': { schema: ArtifactWriteRejectionSchema } },
    },
    422: {
      description: 'HTML artifact delivery is not configured on this server (RFC-0020 AI-D03)',
      content: { 'application/json': { schema: ArtifactWriteRejectionSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
    503: {
      description: 'PAGE_LIVE_WRITE_NOT_SAVED: applied to the document being edited, but no revision was saved. Send the same request again.',
      content: { 'application/json': { schema: PageLiveWriteNotSavedErrorSchema } },
    },
  },
});

export const setPageGrantRoute = createRoute({
  method: 'put',
  path: '/pages/grant',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: 'Update page grant (visibility) only — no revision pushed',
  request: {
    body: {
      content: { 'application/json': { schema: SetPageGrantRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'The page with the updated grant',
      content: { 'application/json': { schema: PageResponseSchema } },
    },
    400: {
      description: 'Invalid request (INVALID_GRANT / PAGE_GRANT_UPDATE_FAILED / TOP_PAGE_GRANT_PUBLIC_ONLY: the top page `/` takes only the public grant)',
      content: { 'application/json': { schema: PageBadRequestErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    404: {
      description: 'Page not found (also covers grant-denied)',
      content: { 'application/json': { schema: PageNotFoundErrorSchema } },
    },
    409: {
      description: 'Legacy visibility changes are frozen by the authority cutover (AUTHORIZATION_FROZEN): while frozen and after the cutover',
      content: { 'application/json': { schema: AuthorizationFrozenErrorSchema } },
    },
  },
});

export const seenPageRoute = createRoute({
  method: 'post',
  path: '/pages/seen',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: 'Mark a page as seen by the current user (idempotent)',
  request: {
    body: {
      content: { 'application/json': { schema: SeenPageRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'The current seen-users list and count',
      content: { 'application/json': { schema: SeenUsersResponseSchema } },
    },
    400: {
      description: 'Invalid page_id',
      content: { 'application/json': { schema: InvalidPageIdErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    404: {
      description: 'Page not found (also covers grant-denied)',
      content: { 'application/json': { schema: PageNotFoundErrorSchema } },
    },
  },
});

export const getSeenUsersRoute = createRoute({
  method: 'get',
  path: '/pages/seen-users',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: 'List users who have seen a page',
  request: {
    query: GetSeenUsersRequestSchema,
  },
  responses: {
    200: {
      description: 'Seen-users list (optionally capped by `limit`) and full count',
      content: { 'application/json': { schema: SeenUsersResponseSchema } },
    },
    400: {
      description: 'Invalid page_id',
      content: { 'application/json': { schema: InvalidPageIdErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    404: {
      description: 'Page not found (also covers grant-denied)',
      content: { 'application/json': { schema: PageNotFoundErrorSchema } },
    },
  },
});

export const likePageRoute = createRoute({
  method: 'post',
  path: '/pages/like',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: 'Add the current user to the page like relation',
  request: {
    body: {
      content: { 'application/json': { schema: PageIdBodySchema } },
    },
  },
  responses: {
    200: {
      description:
        "The page, viewer-scoped: `likerCount` / `seenUsersCount` are the current relation counts (not a liker ID array — feature-page-relations-collections D-2), `isLiked` reflects the caller's own membership as of this response.",
      content: { 'application/json': { schema: PageResponseSchema } },
    },
    400: {
      description: 'Invalid page_id',
      content: { 'application/json': { schema: InvalidPageIdErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    404: {
      description: 'Page not found (also covers grant-denied)',
      content: { 'application/json': { schema: PageNotFoundErrorSchema } },
    },
  },
});

export const unlikePageRoute = createRoute({
  method: 'post',
  path: '/pages/unlike',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: 'Remove the current user from the page like relation',
  request: {
    body: {
      content: { 'application/json': { schema: PageIdBodySchema } },
    },
  },
  responses: {
    200: {
      description:
        "The page, viewer-scoped: `likerCount` / `seenUsersCount` are the current relation counts (not a liker ID array — feature-page-relations-collections D-2), `isLiked` reflects the caller's own membership as of this response.",
      content: { 'application/json': { schema: PageResponseSchema } },
    },
    400: {
      description: 'Invalid page_id',
      content: { 'application/json': { schema: InvalidPageIdErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    404: {
      description: 'Page not found (also covers grant-denied)',
      content: { 'application/json': { schema: PageNotFoundErrorSchema } },
    },
  },
});

// feature-restricted-grant-share-banner Phase 1 — the only endpoint that
// resolves a page by id AND performs grant-on-first-access, which needs the
// page's access key. Every other
// by-id path (`getPageRoute`'s `page_id` branch, `likePageRoute` /
// `unlikePageRoute` / etc. via `loadGrantedPage`) is unchanged and does
// NOT invite the caller into `grantedUsers` — only `IdRedirector` (the
// share-URL landing component) calls this route. See the spec's
// "アクセス制御の実装" section for why grant-on-access is confined to this
// one endpoint instead of living inside `getPageRoute`.
export const claimPageLinkAccessRoute = createRoute({
  method: 'post',
  path: '/pages/link-access',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: 'Claim link-share access to a page with the access key of its share URL',
  request: {
    body: {
      content: { 'application/json': { schema: ClaimPageLinkAccessBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'The resolved page, with `granted` telling whether this call just added the caller to grantedUsers',
      content: { 'application/json': { schema: ClaimPageLinkAccessResponseSchema } },
    },
    400: {
      description: 'Invalid page_id or access',
      content: { 'application/json': { schema: ValidationErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description:
        'The caller has no access to the page (isGrantedFor is false) or lacks scope / is a non-web session — 403 is about the caller lacking access, never about the page grant type per se. PAGE_LINK_SHARE_UNAVAILABLE: the caller may not read the page (its existence is known to them) and either the access key does not match or the page no longer shares by link',
      content: {
        'application/json': {
          schema: z.union([PageNotGrantedErrorSchema, PageLinkShareUnavailableErrorSchema, InsufficientScopeErrorSchema]),
        },
      },
    },
    404: {
      description: 'Page not found',
      content: { 'application/json': { schema: PageNotFoundErrorSchema } },
    },
    409: {
      description:
        'A new legacy link claim is frozen while the authority cutover is frozen (AUTHORIZATION_FROZEN); a reader who needs no new claim is answered as usual',
      content: { 'application/json': { schema: AuthorizationFrozenErrorSchema } },
    },
    // Per-user rate limit (30 req/min) — same wire shape as autocomplete's
    // 429 (`{ error: 'rate_limited', message, retryAfterSeconds }`), reused
    // rather than duplicated (see the `AutocompleteRateLimitErrorSchema`
    // import above).
    429: {
      description: 'Rate limit exceeded for POST /pages/link-access (per-user). Same wire shape as autocomplete rate limiting.',
      content: { 'application/json': { schema: AutocompleteRateLimitErrorSchema } },
    },
  },
});

export const getWatchStatusRoute = createRoute({
  method: 'get',
  path: '/pages/watch',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: 'Get watch (notification subscription) status for a page',
  request: {
    query: GetWatchStatusRequestSchema,
  },
  responses: {
    200: {
      description: 'Watching status (true / false)',
      content: { 'application/json': { schema: WatchStatusResponseSchema } },
    },
    400: {
      description: 'Invalid page_id',
      content: { 'application/json': { schema: InvalidPageIdErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    404: {
      description: 'Page not found (also covers grant-denied)',
      content: { 'application/json': { schema: PageNotFoundErrorSchema } },
    },
  },
});

export const setWatchStatusRoute = createRoute({
  method: 'put',
  path: '/pages/watch',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: 'Set watch (notification subscription) status for a page',
  request: {
    body: {
      content: { 'application/json': { schema: SetWatchStatusRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'Updated watching status',
      content: { 'application/json': { schema: WatchStatusResponseSchema } },
    },
    400: {
      description: 'Invalid page_id',
      content: { 'application/json': { schema: InvalidPageIdErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    404: {
      description: 'Page not found (also covers grant-denied)',
      content: { 'application/json': { schema: PageNotFoundErrorSchema } },
    },
  },
});

export const deletePageRoute = createRoute({
  method: 'delete',
  path: '/pages',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: 'Soft-delete (or hard-delete with completely=true) a page',
  request: {
    // RFC-0021 Phase 2c-2a — required by the SOFT branch only, and enforced in
    // the handler for the same reason as rename: a required header in zod is
    // rejected before the handler runs, and the shared defaultHook's
    // VALIDATION_ERROR does not name the header. Hard delete never reads it.
    headers: z.object({ 'idempotency-key': z.string().optional() }),
    body: {
      content: { 'application/json': { schema: DeletePageRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'The deleted page (soft-delete: trashed path; hard-delete: original snapshot)',
      content: { 'application/json': { schema: PageResponseSchema } },
    },
    202: pendingResponse,
    400: {
      description: 'PAGE_DELETE_FAILED / IDEMPOTENCY_KEY_REQUIRED / PAGE_TRANSITION_INCOMPLETE / VALIDATION_ERROR',
      content: {
        'application/json': {
          schema: z.union([PageBadRequestErrorSchema, IdempotencyKeyRequiredErrorSchema, PageTransitionIncompleteErrorSchema, ValidationErrorSchema]),
        },
      },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: forbiddenResponse,
    404: {
      description: 'Page not found (also covers grant-denied)',
      content: { 'application/json': { schema: PageNotFoundErrorSchema } },
    },
    409: {
      description:
        'Trash: stale revision_id / IDEMPOTENCY_KEY_CONFLICT / PAGE_TRANSITION_IN_PROGRESS / the preview conflicts. Hard delete: IDEMPOTENCY_KEY_CONFLICT / PAGE_TRANSITION_IN_PROGRESS / AUTHORIZATION_OPERATION_IN_PROGRESS / POLICY_UNUSABLE / OPERATION_IDENTITY_CONFLICT / POLICY_IN_USE',
      content: {
        'application/json': {
          schema: z.union([
            z.union([RenameExistingConflictSchema, HierarchyPreviewConflictSchema]),
            z.union([IdempotencyKeyConflictErrorSchema, PageTransitionInProgressErrorSchema, HierarchyIdentityConflictSchema, HierarchyPolicyInUseErrorSchema]),
          ]),
        },
      },
    },
    500: internalErrorResponse,
  },
});

export const revertDeletedPageRoute = createRoute({
  method: 'post',
  path: '/pages/revert',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: 'Revert a soft-deleted page (restore from /trash/...)',
  request: {
    // RFC-0021 Phase 2c-2a — optional here, enforced in the handler (see the
    // rename route for why).
    headers: z.object({ 'idempotency-key': z.string().optional() }),
    body: {
      content: { 'application/json': { schema: RevertDeletedPageRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'The restored page',
      content: { 'application/json': { schema: PageResponseSchema } },
    },
    202: pendingResponse,
    400: {
      description:
        'PAGE_REVERT_FAILED / IDEMPOTENCY_KEY_REQUIRED / PAGE_TRANSITION_INCOMPLETE / VALIDATION_ERROR / TOP_PAGE_GRANT_PUBLIC_ONLY (a page that is not public cannot be restored to the top page `/`)',
      content: {
        'application/json': {
          schema: z.union([PageBadRequestErrorSchema, IdempotencyKeyRequiredErrorSchema, PageTransitionIncompleteErrorSchema, ValidationErrorSchema]),
        },
      },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: forbiddenResponse,
    404: {
      description: 'Page not found (also covers grant-denied)',
      content: { 'application/json': { schema: PageNotFoundErrorSchema } },
    },
    409: {
      description: 'IDEMPOTENCY_KEY_CONFLICT / PAGE_TRANSITION_IN_PROGRESS / the preview conflicts',
      content: {
        'application/json': {
          schema: z.union([RevertExistingConflictSchema, HierarchyPreviewConflictSchema]),
        },
      },
    },
    500: internalErrorResponse,
  },
});

export const revertToRevisionRoute = createRoute({
  method: 'post',
  path: '/pages/revert-to-revision',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: 'Revert a page to one of its past revisions (non-destructive — stacks a new revision)',
  request: {
    // No content-type header — a revert always re-derives its kind from the
    // target Revision's own `contentType` (RFC-0020), not from the caller.
    body: {
      content: { 'application/json': { schema: RevertToRevisionRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'The page with the reverted body as its new latest revision',
      content: { 'application/json': { schema: PageResponseSchema } },
    },
    400: {
      description: 'PAGE_REVERT_TO_REVISION_FAILED (e.g. the revision does not belong to the page) / ARTIFACT_WRITE_REJECTED (RFC-0020 AI-D02)',
      content: { 'application/json': { schema: z.union([ArtifactWriteRejectionSchema, PageBadRequestErrorSchema]) } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description:
        'INSUFFICIENT_SCOPE (the credential lacks pages:write; details.requiredScope names it) / PAGE_NOT_GRANTED (the caller can read the Page but may not edit it; details.requiredLevel is edit)',
      content: { 'application/json': { schema: PageWriteForbiddenSchema } },
    },
    404: {
      description: 'Page not found (missing, unreadable to the caller, or hidden)',
      content: { 'application/json': { schema: PageNotFoundErrorSchema } },
    },
    413: {
      description: 'The stored HTML artifact exceeds the configured size/complexity limit (RFC-0020)',
      content: { 'application/json': { schema: ArtifactWriteRejectionSchema } },
    },
    422: {
      description: 'HTML artifact delivery is not configured on this server (RFC-0020 AI-D03)',
      content: { 'application/json': { schema: ArtifactWriteRejectionSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const renamePageRoute = createRoute({
  method: 'post',
  path: '/pages/rename',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: 'Rename (move) a page — optionally together with its subtree',
  request: {
    // Required for both single-page and include_descendants renames. It stays
    // optional in the schema because the handler returns the specific
    // IDEMPOTENCY_KEY_REQUIRED error instead of defaultHook's VALIDATION_ERROR.
    headers: z.object({ 'idempotency-key': z.string().optional(), prefer: z.string().optional() }),
    body: {
      content: { 'application/json': { schema: RenamePageRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'The renamed (root) page plus how many pages were moved',
      content: { 'application/json': { schema: RenamePageResponseSchema } },
    },
    202: movePendingResponse,
    400: {
      description:
        'PAGE_INVALID_NAME / PAGE_EXISTS / PAGE_RENAME_FAILED / PAGE_RENAME_TREE_FAILED / IDEMPOTENCY_KEY_REQUIRED / PAGE_TRANSITION_INCOMPLETE / VALIDATION_ERROR / TOP_PAGE_GRANT_PUBLIC_ONLY (a page that is not public cannot be moved to the top page `/`)',
      content: {
        'application/json': {
          schema: z.union([
            PageBadRequestErrorSchema,
            RenameTreeErrorSchema,
            IdempotencyKeyRequiredErrorSchema,
            PageTransitionIncompleteErrorSchema,
            ValidationErrorSchema,
          ]),
        },
      },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: forbiddenResponse,
    404: {
      description: 'Page not found (also covers grant-denied)',
      content: { 'application/json': { schema: PageNotFoundErrorSchema } },
    },
    409: {
      description: 'Stale revision_id / IDEMPOTENCY_KEY_CONFLICT / PAGE_TRANSITION_IN_PROGRESS / the move conflicts',
      content: {
        'application/json': {
          schema: z.union([RenameExistingConflictSchema, HierarchyMoveConflictSchema]),
        },
      },
    },
    500: internalErrorResponse,
  },
});

export const renameSubtreeRoute = createRoute({
  method: 'post',
  path: '/pages/rename-subtree',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: 'Rename (move) a whole subtree by path (for portal-less folders)',
  request: {
    // Required at runtime. Kept optional here so the handler can return the
    // specific IDEMPOTENCY_KEY_REQUIRED error for a missing header.
    headers: z.object({ 'idempotency-key': z.string().optional(), prefer: z.string().optional() }),
    body: {
      content: { 'application/json': { schema: RenameSubtreeRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'How many pages were moved',
      content: { 'application/json': { schema: RenameSubtreeResponseSchema } },
    },
    202: movePendingResponse,
    400: {
      description: 'PAGE_INVALID_NAME / PAGE_RENAME_TREE_FAILED / IDEMPOTENCY_KEY_REQUIRED / VALIDATION_ERROR',
      content: {
        'application/json': {
          schema: z.union([PageBadRequestErrorSchema, RenameTreeErrorSchema, IdempotencyKeyRequiredErrorSchema, ValidationErrorSchema]),
        },
      },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: forbiddenResponse,
    404: {
      description: 'Model authority: no Page under the path is readable to the caller',
      content: { 'application/json': { schema: PageNotFoundErrorSchema } },
    },
    409: {
      description: 'IDEMPOTENCY_KEY_CONFLICT / the move conflicts / PAGE_TRANSITION_IN_PROGRESS',
      content: {
        'application/json': {
          schema: z.union([IdempotencyKeyConflictErrorSchema, HierarchyMoveConflictSchema, PageTransitionInProgressErrorSchema]),
        },
      },
    },
    500: internalErrorResponse,
  },
});

const batchMoveBadRequestResponse = {
  description: 'VALIDATION_ERROR / BATCH_MOVE_ENTRY_INVALID / BATCH_MOVE_TOO_LARGE',
  content: { 'application/json': { schema: z.union([ValidationErrorSchema, BatchMoveBadRequestErrorSchema]) } },
} as const;

const unauthorizedResponse = {
  description: 'Authentication required',
  content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
} as const;

export const batchMovePreviewRoute = createRoute({
  method: 'post',
  path: '/pages/batch-moves/preview',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: 'Preview moving many pages by a mapping table',
  request: {
    body: {
      content: { 'application/json': { schema: BatchMovePreviewRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'What the batch would do, and every conflict the caller may know about. Nothing is written.',
      content: { 'application/json': { schema: BatchMovePreviewSchema } },
    },
    400: batchMoveBadRequestResponse,
    401: unauthorizedResponse,
    403: forbiddenResponse,
    409: {
      description: 'POLICY_MODEL_REQUIRED / AUTHORIZATION_OPERATION_IN_PROGRESS / PAGE_TRANSITION_IN_PROGRESS',
      content: { 'application/json': { schema: z.union([PolicyModelRequiredErrorSchema, HierarchyBusyErrorSchema, PageTransitionInProgressErrorSchema]) } },
    },
    500: internalErrorResponse,
  },
});

export const batchMoveExecuteRoute = createRoute({
  method: 'post',
  path: '/pages/batch-moves',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: 'Move many pages by a previewed mapping table',
  request: {
    // Required at runtime; optional here so the handler answers IDEMPOTENCY_KEY_REQUIRED instead of VALIDATION_ERROR.
    headers: z.object({ 'idempotency-key': z.string().optional() }),
    body: {
      content: { 'application/json': { schema: BatchMoveExecuteRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'Every page is at its final path',
      content: { 'application/json': { schema: BatchMoveResultSchema } },
    },
    202: {
      description: 'Accepted and not finished yet. Resend the same body with the same Idempotency-Key to continue, or ask an administrator to run the repair.',
      content: { 'application/json': { schema: BatchMovePendingSchema } },
    },
    400: {
      description: 'VALIDATION_ERROR / BATCH_MOVE_ENTRY_INVALID / BATCH_MOVE_TOO_LARGE / IDEMPOTENCY_KEY_REQUIRED',
      content: {
        'application/json': { schema: z.union([ValidationErrorSchema, BatchMoveBadRequestErrorSchema, IdempotencyKeyRequiredErrorSchema]) },
      },
    },
    401: unauthorizedResponse,
    403: forbiddenResponse,
    404: {
      description: 'Page not found (also covers a Page the caller cannot read)',
      content: { 'application/json': { schema: PageNotFoundErrorSchema } },
    },
    409: {
      description:
        'POLICY_MODEL_REQUIRED / AUTHORIZATION_OPERATION_IN_PROGRESS / PAGE_TRANSITION_IN_PROGRESS / PREVIEW_STALE / POLICY_UNUSABLE / IDEMPOTENCY_KEY_CONFLICT',
      content: {
        'application/json': {
          schema: z.union([
            PolicyModelRequiredErrorSchema,
            HierarchyBusyErrorSchema,
            PageTransitionInProgressErrorSchema,
            PreviewStaleErrorSchema,
            HierarchyPolicyUnusableErrorSchema,
            IdempotencyKeyConflictErrorSchema,
          ]),
        },
      },
    },
    500: internalErrorResponse,
  },
});

export const batchMoveStatusRoute = createRoute({
  method: 'get',
  path: '/pages/batch-moves/{operationId}',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: "Where the caller's own batch move stands",
  request: { params: z.object({ operationId: z.string() }) },
  responses: {
    200: {
      description: 'Counts and whether the batch can be resumed or undone',
      content: { 'application/json': { schema: BatchMoveStatusSchema } },
    },
    401: unauthorizedResponse,
    403: forbiddenResponse,
    404: {
      description: 'No batch of this id belongs to the caller',
      content: { 'application/json': { schema: PageNotFoundErrorSchema } },
    },
    500: internalErrorResponse,
  },
});

export const batchMoveReverseRoute = createRoute({
  method: 'get',
  path: '/pages/batch-moves/{operationId}/reverse',
  tags: ['page'],
  security: [{ bearerAuth: [] }],
  summary: "The mapping table that moves the caller's own finished batch back",
  request: { params: z.object({ operationId: z.string() }) },
  responses: {
    200: {
      description: 'A table to preview and execute like any other, with what it leaves behind. Nothing is written.',
      content: { 'application/json': { schema: BatchMoveReverseSchema } },
    },
    401: unauthorizedResponse,
    403: forbiddenResponse,
    404: {
      description: 'No batch of this id belongs to the caller',
      content: { 'application/json': { schema: PageNotFoundErrorSchema } },
    },
    409: {
      description: 'BATCH_MOVE_NOT_FINISHED',
      content: { 'application/json': { schema: BatchMoveNotFinishedErrorSchema } },
    },
    500: internalErrorResponse,
  },
});

export const batchMoveRoutes = {
  batchMovePreviewRoute,
  batchMoveExecuteRoute,
  batchMoveStatusRoute,
  batchMoveReverseRoute,
};

/**
 * Ordered export for the runtime handler chain and the stub chain in
 * `client.ts`. Order is chosen so literal sub-paths register before
 * any route that could collide on the matcher tree, even though Hono
 * dispatches by `method + path` (paranoid + future-proof).
 *
 * Cross-resource ordering note: revision routes register BEFORE these
 * (in `buildHonoApp`) so the `/pages/*` `createJwtAuth` apply happens
 * once and is shared with page handlers — see the file header.
 */
export const pageRoutes = {
  // GET /pages — getPage (path-or-id query)
  getPageRoute,
  // GET /pages/section — getPageSection (one toc section of a markdown page)
  getPageSectionRoute,
  // GET /pages/list — listPages (paginated)
  listPagesRoute,
  // GET /pages/children — listPageChildren (sidebar tree)
  listPageChildrenRoute,
  // POST /pages — createPage
  createPageRoute,
  // POST /pages/{pageId}/creation/resume — resume an accepted creation
  resumePageCreationRoute,
  // DELETE /pages/{pageId}/creation — cancel an accepted creation
  cancelPageCreationRoute,
  // PUT /pages — updatePage
  updatePageRoute,
  // PUT /pages/grant — setPageGrant
  setPageGrantRoute,
  // POST /pages/seen — seenPage
  seenPageRoute,
  // GET /pages/seen-users — getSeenUsers
  getSeenUsersRoute,
  // POST /pages/like — likePage
  likePageRoute,
  // POST /pages/unlike — unlikePage
  unlikePageRoute,
  // POST /pages/link-access — claimPageLinkAccess (grant-on-first-access)
  claimPageLinkAccessRoute,
  // GET /pages/watch — getWatchStatus
  getWatchStatusRoute,
  // PUT /pages/watch — setWatchStatus
  setWatchStatusRoute,
  // DELETE /pages — deletePage
  deletePageRoute,
  // POST /pages/revert — revertDeletedPage
  revertDeletedPageRoute,
  // POST /pages/revert-to-revision — revertToRevision
  revertToRevisionRoute,
  // POST /pages/move-preview / trash-preview / restore-preview — what a path operation would do
  movePagePreviewRoute,
  trashPagePreviewRoute,
  restorePagePreviewRoute,
  // POST /pages/rename — renamePage
  renamePageRoute,
  // POST /pages/rename-subtree — renameSubtree (portal-less folder)
  renameSubtreeRoute,
};
