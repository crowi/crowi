/**
 * RFC-0006 Phase 4 Batch 6 — `attachment` resource ported to
 * `@hono/zod-openapi` route definitions. Six endpoints:
 *
 *   GET    /pages/{pageId}/attachments        — list (page-scoped)
 *   POST   /pages/{pageId}/attachments        — add (multipart)
 *   GET    /pages/{pageId}/attachments/usage  — usage breakdown
 *   GET    /attachments/{id}/meta             — single attachment meta
 *   POST   /attachments/upload                — editor paste / D&D upload (multipart)
 *   DELETE /attachments/{id}                  — remove
 *   POST   /pages/{pageId}/attachment-uploads — issue a signed upload URL
 *   PUT    /attachment-uploads/{token}        — raw-bytes upload to that URL
 *                                               (the token is the credential;
 *                                               no auth middleware)
 *   POST   /pages/{pageId}/embedded-artifacts — add an HTML component sent as text
 *
 * Note: the raw streaming routes (`GET /attachments/{id}` /
 * `GET /attachments/by-key/{key}`) remain Express-mounted in the
 * bridge for now — they pipe Readable bytes and Hono's typed
 * response API does not express streaming-without-buffer cleanly.
 * Phase 6 cleanup converts them to native Hono `Response`-stream
 * handlers.
 *
 * Auth split:
 *   - `/pages/*` (list / add / usage) reuses the `revision` handler's
 *     broad `createJwtAuth(crowi)` apply — same shared-middleware
 *     pattern as page / page-preview / pageCollab / presence / draft.
 *     Header-only (Bearer), same as every other `createJwtAuth` consumer.
 *   - `/attachments/*` (meta / upload / remove) is OUTSIDE that prefix
 *     so the attachment handler installs `createAttachmentAuth(crowi)`
 *     (feature-auth-cookie-fallback-scope) on `/attachments/*` itself.
 *     `createAttachmentAuth` is its OWN boundary — `createJwtAuth` is
 *     header-only everywhere and never reads the `crowi.accessToken`
 *     cookie at all; only `createAttachmentAuth` does, and only for
 *     GET/HEAD on the three raw streaming delivery routes below
 *     (`/attachments/{id}`, `/attachments/{id}/original`,
 *     `/attachments/by-key/{key}`), which are hand-coded Hono routes
 *     outside this contract file (a browser `<img src>` / direct
 *     navigation to those cannot carry an Authorization header). Every
 *     endpoint IN this contract file (upload / meta / remove / add) is
 *     header-only — none of them accept the cookie, so this contract's
 *     `security: [{ bearerAuth: [] }]` on every route below is accurate
 *     as written.
 *
 * Multipart: `addAttachment` + `uploadAttachment` are implemented
 * Hono-native via `c.req.parseBody()`. multer is gone from this
 * resource (legacy `/_api/me/picture/upload` still uses it, so the
 * package dependency is removed in Phase 6 cleanup, not here). Both
 * routes reject an over-limit `Content-Length` before their body is ever
 * read — see `rejectOversizedContentLength` in the api handler
 * (`packages/api/src/hono/handlers/attachment.ts`) for why that check
 * has to run as middleware ahead of `.openapi()`'s generated multipart
 * validator rather than at the top of the handler.
 */
import { createRoute, z } from '@hono/zod-openapi';
import {
  AddAttachmentResponseSchema,
  ArtifactMimeInvalidErrorSchema,
  AttachmentErrorSchema,
  AttachmentUploadUrlErrorSchema,
  BeginAttachmentUploadRequestSchema,
  BeginAttachmentUploadResponseSchema,
  EmbedHtmlRequestSchema,
  PutAttachmentUploadResponseSchema,
  AttachmentMetaSchema,
  AttachmentUsageResponseSchema,
  ListAttachmentsResponseSchema,
  RemoveAttachmentResponseSchema,
  UploadAttachmentErrorSchema,
  UploadAttachmentResponseSchema,
  UploadPolicyResponseSchema,
} from '../schemas/attachment';
import { AuthenticationRequiredErrorSchema, InternalServerErrorSchema, ValidationErrorSchema } from '../schemas/common';
import { InsufficientScopeErrorSchema } from '../schemas/oauth';
import { ArtifactWriteRejectionSchema } from '../schemas/page';

const ARTIFACT_UPLOAD_REJECTION_RESPONSE = {
  description: 'The artifact upload was refused: ingest rule violation, HTML artifact delivery not configured, or over the artifact size limit',
  content: { 'application/json': { schema: ArtifactWriteRejectionSchema } },
};

const PageIdPathParamsSchema = z.object({
  pageId: z.string().openapi({ description: 'Page id (24-char hex ObjectId)', example: '507f1f77bcf86cd799439011' }),
});

const AttachmentIdPathParamsSchema = z.object({
  id: z.string().openapi({ description: 'Attachment id (24-char hex ObjectId)', example: '507f1f77bcf86cd799439011' }),
});

/**
 * Multipart body schema for the `addAttachment` / `uploadAttachment`
 * endpoints. The file field is declared as `z.any()` because the actual
 * payload is a Web `File` (Hono `c.req.parseBody()` surfaces it) — we
 * only need to describe the field name + format for the OpenAPI spec
 * and let the handler narrow at runtime.
 */
const AddAttachmentBodySchema = z.object({
  file: z.any().openapi({ type: 'string', format: 'binary' }).optional(),
  artifact: z.string().optional().openapi({ description: '`true` uploads an HTML file as an artifact that can be embedded in a page' }),
});

// No `intent` field: the MIME allow-list and the size cap are both
// intent-independent, so nothing server-side needs to read it. A client
// that still sends `intent` is unaffected — zod strips the unknown field.
const UploadAttachmentBodySchema = z.object({
  file: z.any().openapi({ type: 'string', format: 'binary' }).optional(),
  pageId: z.string().optional(),
});

export const listAttachmentsRoute = createRoute({
  method: 'get',
  path: '/pages/{pageId}/attachments',
  tags: ['attachment'],
  security: [{ bearerAuth: [] }],
  summary: 'List attachments for a page',
  request: {
    params: PageIdPathParamsSchema,
  },
  responses: {
    200: {
      description: 'Attachment list (with `inUse` derived from the latest revision body)',
      content: { 'application/json': { schema: ListAttachmentsResponseSchema } },
    },
    400: {
      description: 'Invalid page id',
      content: { 'application/json': { schema: AttachmentErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    404: {
      description: 'Page not found or not granted',
      content: { 'application/json': { schema: AttachmentErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const addAttachmentRoute = createRoute({
  method: 'post',
  path: '/pages/{pageId}/attachments',
  tags: ['attachment'],
  security: [{ bearerAuth: [] }],
  summary: 'Add an attachment to a page (multipart/form-data)',
  request: {
    params: PageIdPathParamsSchema,
    body: {
      content: { 'multipart/form-data': { schema: AddAttachmentBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Attachment created',
      content: { 'application/json': { schema: AddAttachmentResponseSchema } },
    },
    400: {
      description: 'Missing file / invalid page id / `artifact` declared for a file that is not HTML (`ARTIFACT_MIME_INVALID`)',
      content: { 'application/json': { schema: z.union([AttachmentErrorSchema, ArtifactMimeInvalidErrorSchema]) } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    404: {
      description: 'Page not found or not granted',
      content: { 'application/json': { schema: AttachmentErrorSchema } },
    },
    413: {
      description: 'Request body exceeds the multipart envelope ceiling',
      content: { 'application/json': { schema: AttachmentErrorSchema } },
    },
    415: {
      description: 'MIME type not in the unified upload allow-list (feature-attachment-upload-policy)',
      content: { 'application/json': { schema: AttachmentErrorSchema } },
    },
    422: ARTIFACT_UPLOAD_REJECTION_RESPONSE,
    500: {
      description: 'Upload / storage failure',
      content: { 'application/json': { schema: AttachmentErrorSchema } },
    },
  },
});

export const getAttachmentUsageRoute = createRoute({
  method: 'get',
  path: '/pages/{pageId}/attachments/usage',
  tags: ['attachment'],
  security: [{ bearerAuth: [] }],
  summary: 'Get the full attachment usage breakdown for a page (latest vs past)',
  request: {
    params: PageIdPathParamsSchema,
  },
  responses: {
    200: {
      description: 'Usage breakdown (latest / past split, with referencing revisions)',
      content: { 'application/json': { schema: AttachmentUsageResponseSchema } },
    },
    400: {
      description: 'Invalid page id',
      content: { 'application/json': { schema: AttachmentErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    404: {
      description: 'Page not found or not granted',
      content: { 'application/json': { schema: AttachmentErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const getAttachmentMetaRoute = createRoute({
  method: 'get',
  path: '/attachments/{id}/meta',
  tags: ['attachment'],
  security: [{ bearerAuth: [] }],
  summary: 'Get metadata for a single attachment by id',
  request: {
    params: AttachmentIdPathParamsSchema,
  },
  responses: {
    200: {
      description: 'Attachment metadata (no `inUse` — that flag is page-scoped)',
      content: { 'application/json': { schema: AttachmentMetaSchema } },
    },
    400: {
      description: 'Invalid attachment id',
      content: { 'application/json': { schema: AttachmentErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    404: {
      description: 'Attachment not found / not granted',
      content: { 'application/json': { schema: AttachmentErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const uploadAttachmentRoute = createRoute({
  method: 'post',
  path: '/attachments/upload',
  tags: ['attachment'],
  security: [{ bearerAuth: [] }],
  summary: 'Upload an attachment from the editor (paste / drag-and-drop)',
  request: {
    body: {
      content: { 'multipart/form-data': { schema: UploadAttachmentBodySchema } },
    },
  },
  responses: {
    200: {
      description: 'Upload accepted; returns the lean { url, filename, mimeType, sizeBytes } shape the editor splices into the source',
      content: { 'application/json': { schema: UploadAttachmentResponseSchema } },
    },
    400: {
      description: 'Missing / malformed fields',
      content: { 'application/json': { schema: UploadAttachmentErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'No permission for the target page',
      content: { 'application/json': { schema: UploadAttachmentErrorSchema } },
    },
    413: {
      description: 'Body exceeds the unified upload size cap',
      content: { 'application/json': { schema: UploadAttachmentErrorSchema } },
    },
    415: {
      description: 'MIME type not in the unified upload allow-list (feature-attachment-upload-policy)',
      content: { 'application/json': { schema: UploadAttachmentErrorSchema } },
    },
    429: {
      description: 'Per-user rate limit exceeded',
      content: { 'application/json': { schema: UploadAttachmentErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
  },
});

export const removeAttachmentRoute = createRoute({
  method: 'delete',
  path: '/attachments/{id}',
  tags: ['attachment'],
  security: [{ bearerAuth: [] }],
  summary: 'Remove an attachment',
  request: {
    params: AttachmentIdPathParamsSchema,
  },
  responses: {
    200: {
      description: 'Attachment removed',
      content: { 'application/json': { schema: RemoveAttachmentResponseSchema } },
    },
    400: {
      description: 'Invalid attachment id',
      content: { 'application/json': { schema: AttachmentErrorSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'Forbidden (kept for legacy parity; current policy only requires view-grant)',
      content: { 'application/json': { schema: AttachmentErrorSchema } },
    },
    404: {
      description: 'Attachment not found / page not granted',
      content: { 'application/json': { schema: AttachmentErrorSchema } },
    },
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: AttachmentErrorSchema } },
    },
  },
});

/**
 * Publishes the server's upload policy (allowed MIME types, extension hints,
 * size limits) so a client stops guessing. `upload-policy` cannot collide
 * with the raw-stream `GET
 * /attachments/{id}` route (`attachment-stream.ts`, mounted outside this
 * contract file): that route constrains `:id` to a 24-char hex ObjectId, so
 * a literal path segment like `upload-policy` never matches it.
 */
export const getUploadPolicyRoute = createRoute({
  method: 'get',
  path: '/attachments/upload-policy',
  tags: ['attachment'],
  security: [{ bearerAuth: [] }],
  summary: 'Get the server upload policy (allowed MIME types, extension hints, size limits)',
  responses: {
    200: {
      description: 'Current upload policy, derived from server-side constants (never a value maintained separately)',
      content: { 'application/json': { schema: UploadPolicyResponseSchema } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
  },
});

/**
 * Signed-URL upload, step 1: issue a short-lived URL bound to this page and
 * to one filename and byte size. Nothing is stored by this call. Used by the
 * MCP tool `crowi_begin_attachment_upload`, whose arguments cannot carry
 * binary data.
 */
export const beginAttachmentUploadRoute = createRoute({
  method: 'post',
  path: '/pages/{pageId}/attachment-uploads',
  tags: ['attachment'],
  security: [{ bearerAuth: [] }],
  summary: 'Issue a temporary upload URL for one file on a page',
  description:
    'Returns `upload_url`, valid for 10 minutes and bound to this page, `filename` and `size_bytes`. Send the raw file bytes to it with `PUT /attachment-uploads/{token}`; that request needs no `Authorization` header because the URL itself is the credential. The URL is not single-use. Requires the `attachments:write` scope.',
  request: {
    params: PageIdPathParamsSchema,
    body: {
      required: true,
      content: { 'application/json': { schema: BeginAttachmentUploadRequestSchema } },
    },
  },
  responses: {
    200: {
      description: 'Upload URL issued',
      content: { 'application/json': { schema: BeginAttachmentUploadResponseSchema } },
    },
    400: {
      description:
        'Invalid page id (`INVALID_PAGE_ID`), invalid request body (`VALIDATION_ERROR`), or `artifact` declared for a file that is not HTML (`ARTIFACT_MIME_INVALID`)',
      content: { 'application/json': { schema: z.union([AttachmentUploadUrlErrorSchema, ValidationErrorSchema]) } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'The credential lacks the `attachments:write` scope',
      content: { 'application/json': { schema: InsufficientScopeErrorSchema } },
    },
    404: {
      description: 'Page not found or not granted (`PAGE_NOT_FOUND`)',
      content: { 'application/json': { schema: AttachmentUploadUrlErrorSchema } },
    },
    413: {
      description: '`size_bytes` exceeds the upload size limit (`FILE_TOO_LARGE`)',
      content: { 'application/json': { schema: AttachmentUploadUrlErrorSchema } },
    },
    415: {
      description: 'MIME type not in the upload allow-list (`DISALLOWED_MIME`)',
      content: { 'application/json': { schema: AttachmentUploadUrlErrorSchema } },
    },
    422: ARTIFACT_UPLOAD_REJECTION_RESPONSE,
    500: {
      description: 'Internal server error',
      content: { 'application/json': { schema: InternalServerErrorSchema } },
    },
    503: {
      description: 'The public origin (`CLIENT_URL`) is not configured in production (`PUBLIC_ORIGIN_UNSET`)',
      content: { 'application/json': { schema: AttachmentUploadUrlErrorSchema } },
    },
  },
});

/**
 * Signed-URL upload, step 2: the raw file bytes as the request body. The
 * `{token}` path segment is the only credential (no `Authorization`
 * header is read). `Content-Length` is required and must equal the
 * `size_bytes` declared in step 1; `Content-Type` is ignored and the MIME
 * resolved in step 1 is stored.
 */
export const putAttachmentUploadRoute = createRoute({
  method: 'put',
  path: '/attachment-uploads/{token}',
  tags: ['attachment'],
  security: [],
  summary: 'Upload the raw bytes of a file to a temporary upload URL',
  description:
    'Authorized by the signed `{token}` from `POST /pages/{pageId}/attachment-uploads`; any `Authorization` header is ignored. The body is the raw file bytes (not multipart). `Content-Length` is required and must equal the declared `size_bytes`; chunked requests are rejected. The response `markdown` can be placed in the page body to embed or link the file.',
  request: {
    params: z.object({
      token: z.string().min(1).max(4096).openapi({ description: 'Signed upload token from `upload_url`' }),
    }),
    body: {
      required: true,
      content: { 'application/octet-stream': { schema: z.any().openapi({ type: 'string', format: 'binary' }) } },
    },
  },
  responses: {
    201: {
      description: 'Attachment created',
      content: { 'application/json': { schema: PutAttachmentUploadResponseSchema } },
    },
    400: {
      description:
        'Invalid page id (`INVALID_PAGE_ID`), empty body (`EMPTY_BODY`), body length differs from the declared size (`SIZE_MISMATCH`), or malformed token parameter (`VALIDATION_ERROR`)',
      content: { 'application/json': { schema: z.union([AttachmentUploadUrlErrorSchema, ValidationErrorSchema]) } },
    },
    401: {
      description: 'The upload URL is expired, tampered with, or its issuer no longer exists (`UPLOAD_URL_INVALID`)',
      content: { 'application/json': { schema: AttachmentUploadUrlErrorSchema } },
    },
    403: {
      description: 'The issuing user is no longer active (`UPLOAD_FORBIDDEN`)',
      content: { 'application/json': { schema: AttachmentUploadUrlErrorSchema } },
    },
    404: {
      description: 'Page not found or no longer granted (`PAGE_NOT_FOUND`)',
      content: { 'application/json': { schema: AttachmentUploadUrlErrorSchema } },
    },
    411: {
      description: '`Content-Length` is missing, e.g. chunked transfer (`CONTENT_LENGTH_REQUIRED`)',
      content: { 'application/json': { schema: AttachmentUploadUrlErrorSchema } },
    },
    413: {
      description: 'Body exceeds the upload size limit (`FILE_TOO_LARGE`)',
      content: { 'application/json': { schema: AttachmentUploadUrlErrorSchema } },
    },
    415: {
      description: 'The signed MIME type is no longer in the upload allow-list (`DISALLOWED_MIME`)',
      content: { 'application/json': { schema: AttachmentUploadUrlErrorSchema } },
    },
    422: ARTIFACT_UPLOAD_REJECTION_RESPONSE,
    429: {
      description: 'Per-user rate limit exceeded',
      content: { 'application/json': { schema: UploadAttachmentErrorSchema } },
    },
    500: {
      description: 'Storage failure (`UPLOAD_FAILED`)',
      content: { 'application/json': { schema: AttachmentUploadUrlErrorSchema } },
    },
  },
});

/**
 * Add an HTML component to a page from JSON text. It is stored exactly like an
 * artifact upload to a signed URL, without the second request. Used by the MCP
 * tool `crowi_embed_html`.
 */
export const embedHtmlRoute = createRoute({
  method: 'post',
  path: '/pages/{pageId}/embedded-artifacts',
  tags: ['attachment'],
  security: [{ bearerAuth: [] }],
  summary: 'Add an HTML component to a page from its source text',
  description:
    'Checks the HTML with the artifact rules and stores it as an attachment of the page. The page body is not changed: write the returned `markdown` into it as its own paragraph to show the component. Requires the `attachments:write` scope.',
  request: {
    params: PageIdPathParamsSchema,
    body: {
      required: true,
      content: { 'application/json': { schema: EmbedHtmlRequestSchema } },
    },
  },
  responses: {
    201: {
      description: 'Attachment created',
      content: { 'application/json': { schema: PutAttachmentUploadResponseSchema } },
    },
    400: {
      description: 'Invalid page id (`INVALID_PAGE_ID`) or invalid request body (`VALIDATION_ERROR`)',
      content: { 'application/json': { schema: z.union([AttachmentUploadUrlErrorSchema, ValidationErrorSchema]) } },
    },
    401: {
      description: 'Authentication required',
      content: { 'application/json': { schema: AuthenticationRequiredErrorSchema } },
    },
    403: {
      description: 'The credential lacks the `attachments:write` scope',
      content: { 'application/json': { schema: InsufficientScopeErrorSchema } },
    },
    404: {
      description: 'Page not found or not granted (`PAGE_NOT_FOUND`)',
      content: { 'application/json': { schema: AttachmentUploadUrlErrorSchema } },
    },
    413: {
      description: 'The HTML exceeds the upload size limit (`FILE_TOO_LARGE`)',
      content: { 'application/json': { schema: AttachmentUploadUrlErrorSchema } },
    },
    422: ARTIFACT_UPLOAD_REJECTION_RESPONSE,
    429: {
      description: 'Per-user rate limit exceeded',
      content: { 'application/json': { schema: UploadAttachmentErrorSchema } },
    },
    500: {
      description: 'Storage failure (`UPLOAD_FAILED`)',
      content: { 'application/json': { schema: AttachmentUploadUrlErrorSchema } },
    },
  },
});

export const attachmentRoutes = {
  // `/pages/{pageId}/attachments/usage` MUST register before
  // `/pages/{pageId}/attachments` so the literal `/usage` suffix wins;
  // Hono is method+path based but the no-op stub chain mirrored on the
  // client side benefits from the same ordering convention used by
  // revision / notification / page.
  getAttachmentUsageRoute,
  listAttachmentsRoute,
  addAttachmentRoute,
  uploadAttachmentRoute,
  getAttachmentMetaRoute,
  removeAttachmentRoute,
  getUploadPolicyRoute,
  beginAttachmentUploadRoute,
  putAttachmentUploadRoute,
  embedHtmlRoute,
};
