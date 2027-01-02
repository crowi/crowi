/**
 * Signed-URL attachment upload, for clients that cannot send multipart
 * (an MCP tool call carries JSON text only):
 *
 *   POST /pages/:pageId/attachment-uploads  — issue a 10-minute URL bound to
 *                                             one page, filename and size
 *   PUT  /attachment-uploads/:token         — raw file bytes to that URL
 *
 *   POST /pages/:pageId/embedded-artifacts  — an HTML component as JSON text,
 *                                             for a client that cannot reach
 *                                             the upload URL at all
 *
 * Begin rides on the revision handler's broad `/pages/*` `createJwtAuth`
 * apply (this module registers after it) plus `attachments:write`, and both
 * routes need `edit` on the page.
 *
 * PUT is deliberately outside both `/pages/*` and `/attachments/*`: each of
 * those prefixes has a broad auth middleware that answers 401 when no
 * credential is sent, and this route's only credential is the token in its
 * path. No `Authorization` header is read. The token proves only what was
 * true at issue time, so the PUT re-checks the user (`uploadTokenGate`) and
 * the page (`loadAttachableGrantedPage`) before reading any of the body,
 * then streams the body straight to a tmp file without buffering it.
 *
 * The token appears in the request path: nothing here may log the path, the
 * token, or the upload URL. Only begin's success response returns the URL.
 */
import { rm, writeFile } from 'node:fs/promises';

import {
  type AttachmentUploadUrlError,
  type AttachmentUploadUrlErrorCode,
  beginAttachmentUploadRoute,
  embedHtmlRoute,
  PAGE_OPERATION_REQUIREMENTS,
  putAttachmentUploadRoute,
} from '@crowi/api-contract';
import Debug from 'debug';
import { bodyLimit } from 'hono/body-limit';
import { createMiddleware } from 'hono/factory';

import { EMBEDDED_ARTIFACT_MAX_BYTES, embeddedArtifactMaxBytes } from 'src/artifact/constants';
import { ingestEmbeddedArtifact, ingestEmbeddedArtifactFile } from 'src/artifact/embedded-ingest';
import { artifactWriteRejectionBody } from 'src/artifact/write-rejection';
import type Crowi from 'src/crowi';
import { ARTIFACT_HTML_RULES_NOTE } from 'src/mcp/tools/artifact-note';
import { checkAttachmentUpload } from 'src/util/attachment-upload-policy';
import { createAttachmentUploadTokenUtil } from 'src/util/attachment-upload-token';
import FileUploader from 'src/util/file-uploader';
import { INITIAL_API_CREDENTIAL_VERSION, isCurrentApiCredentialVersion } from 'src/util/jwt';
import { DEV_CLIENT_BASE_URL } from 'src/util/oauth-resource';
import { createRateLimiter } from 'src/util/rate-limit';
import { resolveRedisKeyspaceIfEnabled } from 'src/util/redis-keyspace';
import { isValidObjectId } from 'src/util/ts-rest-helpers';
import { resolveUploadMaxBytes } from 'src/util/upload-limit';

import type { CrowiHonoBindings, CrowiRouteApp } from '../app';
import { withRateLimit } from '../middleware/rate-limit';
import { applyScope } from '../middleware/require-scope';

import { attachmentToResponse, disallowedMimeMessage, UPLOAD_RATE_LIMIT, UPLOAD_RATE_WINDOW_MS } from './attachment';
import {
  ARTIFACT_MIME_INVALID_BODY,
  allocateUploadTmpPath,
  buildAttachmentMarkdown,
  cleanupTmp,
  type EmbeddedArtifactUploadGate,
  loadAttachableGrantedPage,
  resolveEmbeddedArtifactUploadGate,
  saveAttachmentFromTmp,
  streamBodyToTmp,
} from './attachment-save';

/** Room for the JSON escapes of the largest accepted HTML (up to six bytes for one) and for the title. */
const EMBED_HTML_REQUEST_MAX_BYTES = EMBEDDED_ARTIFACT_MAX_BYTES * 6 + 16 * 1024;

const debug = Debug('crowi:hono:handlers:attachment-upload-url');

const errorBody = (code: AttachmentUploadUrlErrorCode, message: string): AttachmentUploadUrlError => ({ error: { code, message } });

const UPLOAD_URL_INVALID_BODY = errorBody('UPLOAD_URL_INVALID', 'This upload URL is expired or invalid. Request a new one and start over.');
const INVALID_PAGE_ID_BODY = errorBody('INVALID_PAGE_ID', 'Invalid pageId');
const PAGE_NOT_FOUND_BODY = errorBody('PAGE_NOT_FOUND', 'Page not found');
const UPLOAD_FAILED_BODY = errorBody('UPLOAD_FAILED', 'Failed to save attachment');
const SIZE_MISMATCH_BODY = errorBody(
  'SIZE_MISMATCH',
  'The request body length does not match the size_bytes declared for this upload URL. Send the raw file bytes (not multipart or form data).',
);

/**
 * What a stored file answers with. The creator is left out: a signed URL is its
 * own credential and can leak (proxy logs), so nothing about the issuer goes
 * back to whoever holds it.
 */
const storedFileResponse = (created: Parameters<typeof attachmentToResponse>[0], input: { embeddedArtifact: boolean; label?: string }) => {
  const r = attachmentToResponse(created, false);
  return {
    attachment: { id: r._id, originalName: r.originalName, fileFormat: r.fileFormat, fileSize: r.fileSize, url: r.url, createdAt: r.createdAt },
    url: r.url,
    markdown: buildAttachmentMarkdown({
      originalName: input.label ?? r.originalName,
      url: r.url,
      fileFormat: r.fileFormat,
      embeddedArtifact: input.embeddedArtifact,
    }),
  };
};

const fileTooLargeBody = (maxBytes: number) => errorBody('FILE_TOO_LARGE', `File exceeds the ${maxBytes}-byte upload limit`);

/**
 * The origin `upload_url` is built on: `CLIENT_URL` only, never the
 * request's `Host` / `X-Forwarded-Host` (attacker-controlled — the same rule
 * as `oauth.ts`'s `clientBaseUrl`). Without `CLIENT_URL`, production returns
 * `null` (begin fails with 503) because a localhost URL handed to an external
 * client can only fail; elsewhere it falls back to the dev web origin.
 * Read per call so a runtime `CLIENT_URL` change is honoured.
 */
export const resolveUploadPublicOrigin = (crowi: Crowi): string | null => {
  const base = crowi.getBaseUrl();
  if (base) return base.replace(/\/+$/, '');
  if (crowi.node_env === 'production') return null;
  return DEV_CLIENT_BASE_URL;
};

/**
 * The PUT procedure, as fixed English text. Only server-made values
 * (URL, limit, expiry) are embedded — never the caller's filename.
 * `artifactMaxBytes` is given for an upload declared as an artifact.
 */
export const buildUploadInstructions = (input: {
  uploadUrl: string;
  maxBytes: number;
  expiresAt: Date;
  artifact?: boolean;
  artifactMaxBytes?: number;
}): string =>
  [
    `HTTP PUT the file to upload_url: ${input.uploadUrl}`,
    `- Do not send an Authorization header. The URL itself is the credential: it is valid only for this page, this filename and this size, until ${input.expiresAt.toISOString()}. It is not single-use, so do not PUT again after a successful upload.`,
    '- The request body must be the raw file bytes, nothing else: not multipart, not form data. With curl use --data-binary, not -d.',
    '- Content-Length is required and must equal the size_bytes you declared; otherwise the request fails with 400 SIZE_MISMATCH. Chunked transfer is rejected.',
    '- Content-Type is ignored; the stored MIME type is the one resolved when the URL was issued.',
    `- Maximum size: ${input.maxBytes} bytes.`,
    `- Example: curl --fail-with-body -X PUT --data-binary @FILE '${input.uploadUrl}'`,
    '- The response JSON contains markdown. Put it into the page body with crowi_update_page (using the revision_id from crowi_get_page).',
    '- If the PUT times out, check the page attachment list before sending again; the upload may already have been saved.',
    '- If the PUT ends in a dropped or reset connection, treat the URL as rejected: start over with a new upload URL, and check that size_bytes equals the byte size of the body, that the body is the raw bytes, and that the URL has not expired.',
    ...(input.artifact
      ? [
          '- This upload is an artifact: send an HTML fragment or a complete HTML document.',
          `- The same rules as an artifact page apply (no external references, among others): ${ARTIFACT_HTML_RULES_NOTE}`,
          `- Maximum artifact size: ${input.artifactMaxBytes} bytes.`,
          '- A rule violation makes the PUT answer 422 ARTIFACT_WRITE_REJECTED with ruleId, reason and target; nothing is stored.',
          '- Write the markdown from the response into the page body as its own paragraph with crowi_update_page. The link text becomes the title of the frame.',
        ]
      : []),
  ].join('\n');

export const registerAttachmentUploadUrlRoutes = (app: CrowiRouteApp, crowi: Crowi) => {
  const Attachment = crowi.model('Attachment');
  const Page = crowi.model('Page');
  const User = crowi.model('User');
  const fileUploader = FileUploader(crowi);
  const tokenUtil = createAttachmentUploadTokenUtil();

  // Once per registration (once per process), same as `attachment.ts`: the
  // value is fixed for the process lifetime, so begin and PUT on the same
  // process always agree. The PUT re-checks against it only to cover a URL
  // issued by a process configured differently (restart, replica drift).
  const uploadMaxBytes = resolveUploadMaxBytes(crowi.getEnv().CROWI_UPLOAD_MAX_BYTES);

  const uploadLimiter = createRateLimiter({
    name: 'attachment-upload-url',
    limit: UPLOAD_RATE_LIMIT,
    windowMs: UPLOAD_RATE_WINDOW_MS,
    redisClient: crowi.redis ?? null,
    keyspace: resolveRedisKeyspaceIfEnabled(crowi),
  });
  const uploadRateLimit = withRateLimit({
    limiter: uploadLimiter,
    wireShape: 'attachment-upload-envelope',
    message: (retry) => `Upload limit reached. Try again in ${retry} seconds.`,
  });

  // Resolves the issuing user from the token so the limiter (which reads
  // `c.get('user')`) can run. An invalid token is answered here, before the
  // limiter, so it never consumes anyone's budget.
  const uploadTokenGate = createMiddleware<CrowiHonoBindings>(async (c, next) => {
    const claims = tokenUtil.verifyUploadToken(c.req.param('token') ?? '');
    if (!claims || !isValidObjectId(claims.sub)) {
      return c.json(UPLOAD_URL_INVALID_BODY, 401);
    }
    const user = await User.findById(claims.sub);
    if (!user || !isCurrentApiCredentialVersion(claims.apiCredentialVersion, user)) {
      return c.json(UPLOAD_URL_INVALID_BODY, 401);
    }
    if (user.status !== User.STATUS_ACTIVE) {
      return c.json(errorBody('UPLOAD_FORBIDDEN', 'The user who issued this upload URL is no longer active.'), 403);
    }
    c.set('user', user);
    await next();
  });

  applyScope(app, beginAttachmentUploadRoute, PAGE_OPERATION_REQUIREMENTS.writeAttachments.scope);
  applyScope(app, embedHtmlRoute, PAGE_OPERATION_REQUIREMENTS.writeAttachments.scope);
  app.on(embedHtmlRoute.method, embedHtmlRoute.getRoutingPath(), uploadRateLimit);
  // Refused before the JSON is read into memory; the handler still holds the HTML itself to its own limit.
  app.on(
    embedHtmlRoute.method,
    embedHtmlRoute.getRoutingPath(),
    bodyLimit({ maxSize: EMBED_HTML_REQUEST_MAX_BYTES, onError: (c) => c.json(fileTooLargeBody(EMBEDDED_ARTIFACT_MAX_BYTES), 413) }),
  );
  // Installed before `.openapi()` so it runs ahead of the route's param
  // validation and handler (same `method + routingPath` pattern as `applyScope`).
  app.on(putAttachmentUploadRoute.method, putAttachmentUploadRoute.getRoutingPath(), uploadTokenGate, uploadRateLimit);

  return (
    app
      // --------------------------------------------------------------
      // POST /pages/:pageId/attachment-uploads
      // --------------------------------------------------------------
      .openapi(beginAttachmentUploadRoute, async (c) => {
        const user = c.get('user');
        const { pageId } = c.req.valid('param');
        const { filename, mime_type, size_bytes, artifact } = c.req.valid('json');

        const grant = await loadAttachableGrantedPage(crowi, Page, pageId, user);
        if ('error' in grant) {
          if (grant.error.status === 400) return c.json(INVALID_PAGE_ID_BODY, 400);
          return c.json(PAGE_NOT_FOUND_BODY, 404);
        }

        const check = checkAttachmentUpload({ name: filename, declared: mime_type ?? '' }, size_bytes, uploadMaxBytes);
        if (!check.sizeAllowed) {
          return c.json(fileTooLargeBody(uploadMaxBytes), 413);
        }

        const mime = check.effectiveMime;
        if (!check.mimeAllowed) {
          return c.json(errorBody('DISALLOWED_MIME', disallowedMimeMessage(mime)), 415);
        }

        let artifactMaxBytes: number | undefined;
        if (artifact) {
          if (mime !== 'text/html') return c.json(ARTIFACT_MIME_INVALID_BODY, 400);
          const gate = resolveEmbeddedArtifactUploadGate(crowi, size_bytes);
          if (!gate.ok) return c.json(gate.body, 422);
          artifactMaxBytes = embeddedArtifactMaxBytes(gate.snapshot.maxBytes);
        }

        const origin = resolveUploadPublicOrigin(crowi);
        if (origin === null) {
          return c.json(errorBody('PUBLIC_ORIGIN_UNSET', 'CLIENT_URL is not configured, so no upload URL reachable by an external client can be issued.'), 503);
        }

        const { token, expiresAt } = tokenUtil.signUploadToken({
          sub: user._id.toString(),
          apiCredentialVersion: user.apiCredentialVersion ?? INITIAL_API_CREDENTIAL_VERSION,
          pageId: grant.page._id.toString(),
          filename,
          mime,
          size: size_bytes,
          ...(artifact ? { artifact: true as const } : {}),
        });
        const uploadUrl = `${origin}/api/attachment-uploads/${token}`;

        return c.json(
          {
            upload_url: uploadUrl,
            method: 'PUT' as const,
            headers: {},
            expires_at: expiresAt.toISOString(),
            max_bytes: uploadMaxBytes,
            instructions: buildUploadInstructions({ uploadUrl, maxBytes: uploadMaxBytes, expiresAt, artifact, artifactMaxBytes }),
          },
          200,
        );
      })
      // --------------------------------------------------------------
      // PUT /attachment-uploads/:token   (raw bytes)
      // --------------------------------------------------------------
      .openapi(putAttachmentUploadRoute, async (c) => {
        const user = c.get('user');
        const { token } = c.req.valid('param');

        // Re-verified rather than handed over from the gate, so the two
        // share no mutable state.
        const claims = tokenUtil.verifyUploadToken(token);
        if (!claims) {
          return c.json(UPLOAD_URL_INVALID_BODY, 401);
        }

        const grant = await loadAttachableGrantedPage(crowi, Page, claims.pageId, user);
        if ('error' in grant) {
          if (grant.error.status === 400) return c.json(INVALID_PAGE_ID_BODY, 400);
          return c.json(PAGE_NOT_FOUND_BODY, 404);
        }

        const check = checkAttachmentUpload({ effective: claims.mime }, claims.size, uploadMaxBytes);
        if (!check.mimeAllowed) {
          return c.json(errorBody('DISALLOWED_MIME', disallowedMimeMessage(claims.mime)), 415);
        }

        // Node's HTTP parser already rejects a non-numeric Content-Length
        // before this handler runs; the format check is defensive only.
        const contentLength = c.req.header('content-length');
        if (contentLength === undefined || !/^\d+$/.test(contentLength) || !Number.isSafeInteger(Number(contentLength))) {
          return c.json(errorBody('CONTENT_LENGTH_REQUIRED', 'Content-Length is required. Send the file as a single request body, not chunked.'), 411);
        }
        const declaredBytes = Number(contentLength);
        if (declaredBytes === 0) {
          return c.json(errorBody('EMPTY_BODY', 'The request body is empty.'), 400);
        }
        if (declaredBytes !== claims.size) {
          return c.json(SIZE_MISMATCH_BODY, 400);
        }
        // Decided again here: the policy or its size limit may have changed since the URL was issued.
        let artifactGate: Extract<EmbeddedArtifactUploadGate, { ok: true }> | null = null;
        if (claims.artifact) {
          let gate: EmbeddedArtifactUploadGate;
          try {
            gate = resolveEmbeddedArtifactUploadGate(crowi, declaredBytes);
          } catch (err) {
            debug('artifact upload gate failed', err);
            return c.json(UPLOAD_FAILED_BODY, 500);
          }
          if (!gate.ok) return c.json(gate.body, 422);
          artifactGate = gate;
        }
        // `declaredBytes === claims.size` here, so the verdict on the signed size is the verdict on this body.
        if (!check.sizeAllowed) {
          return c.json(fileTooLargeBody(uploadMaxBytes), 413);
        }
        const effectiveMax = Math.min(claims.size, uploadMaxBytes, artifactGate ? embeddedArtifactMaxBytes(artifactGate.snapshot.maxBytes) : Infinity);

        // Read per request (not once at registration) so a test can point it
        // at an isolated directory.
        const tmpPath = allocateUploadTmpPath(crowi.tmpDir);
        let streamed: Awaited<ReturnType<typeof streamBodyToTmp>>;
        try {
          streamed = await streamBodyToTmp(c.req.raw.body, tmpPath, { maxBytes: effectiveMax, declaredBytes });
        } catch (err) {
          debug('upload body could not be written to the tmp file', err);
          return c.json(UPLOAD_FAILED_BODY, 500);
        }
        if (!streamed.ok) {
          if (streamed.reason === 'too_large') return c.json(fileTooLargeBody(effectiveMax), 413);
          return c.json(SIZE_MISMATCH_BODY, 400);
        }

        let storedBytes = streamed.bytes;
        if (artifactGate) {
          try {
            const ingested = await ingestEmbeddedArtifactFile(tmpPath, artifactGate.snapshot);
            if (!ingested.ok) {
              cleanupTmp(tmpPath);
              debug('artifact upload rejected', { reason: ingested.failure.reason, ruleId: ingested.failure.ruleId });
              return c.json(artifactWriteRejectionBody(ingested.failure), 422);
            }
            storedBytes = ingested.bytes;
          } catch (err) {
            cleanupTmp(tmpPath);
            debug('artifact upload could not be ingested', err);
            return c.json(UPLOAD_FAILED_BODY, 500);
          }
        }

        let created: Awaited<ReturnType<typeof saveAttachmentFromTmp>>;
        try {
          created = await saveAttachmentFromTmp({
            crowi,
            Attachment,
            fileUploader,
            page: grant.page,
            user,
            tmpPath,
            mimetype: claims.mime,
            originalName: claims.filename,
            size: storedBytes,
            embeddedArtifact: artifactGate !== null,
          });
        } catch (err) {
          debug('signed-URL upload could not be saved', err);
          return c.json(UPLOAD_FAILED_BODY, 500);
        }

        return c.json(storedFileResponse(created, { embeddedArtifact: artifactGate !== null }), 201);
      })
      // --------------------------------------------------------------
      // POST /pages/:pageId/embedded-artifacts   (HTML as JSON text)
      // --------------------------------------------------------------
      .openapi(embedHtmlRoute, async (c) => {
        const user = c.get('user');
        const { pageId } = c.req.valid('param');
        const { title, html } = c.req.valid('json');

        const grant = await loadAttachableGrantedPage(crowi, Page, pageId, user);
        if ('error' in grant) {
          if (grant.error.status === 400) return c.json(INVALID_PAGE_ID_BODY, 400);
          return c.json(PAGE_NOT_FOUND_BODY, 404);
        }

        const sizeBytes = Buffer.byteLength(html, 'utf8');
        if (sizeBytes > uploadMaxBytes) return c.json(fileTooLargeBody(uploadMaxBytes), 413);

        const tmpPath = allocateUploadTmpPath(crowi.tmpDir);
        try {
          const gate = resolveEmbeddedArtifactUploadGate(crowi, sizeBytes);
          if (!gate.ok) return c.json(gate.body, 422);
          const ingested = await ingestEmbeddedArtifact(html, gate.snapshot);
          if (!ingested.ok) {
            debug('embedded html rejected', { reason: ingested.failure.reason, ruleId: ingested.failure.ruleId });
            return c.json(artifactWriteRejectionBody(ingested.failure), 422);
          }
          await writeFile(tmpPath, ingested.bytes);
          const created = await saveAttachmentFromTmp({
            crowi,
            Attachment,
            fileUploader,
            page: grant.page,
            user,
            tmpPath,
            mimetype: 'text/html',
            // A stored name may not contain a path separator; the title keeps it.
            originalName: `${title.replace(/[/\\]/g, '-')}.html`,
            size: ingested.bytes.byteLength,
            embeddedArtifact: true,
          });
          return c.json(storedFileResponse(created, { embeddedArtifact: true, label: title }), 201);
        } catch (err) {
          await rm(tmpPath, { force: true });
          debug('embedded html could not be saved', err);
          return c.json(UPLOAD_FAILED_BODY, 500);
        }
      })
  );
};
