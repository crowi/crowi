/**
 * RFC-0006 Phase 6 Sub-batch D — Hono port of the raw streaming
 * attachment routes that previously lived on the Express bridge
 * (`packages/api/src/routes/ts-rest/attachment-stream.ts`, now
 * deleted).
 *
 *   GET /attachments/by-key/:key(*)  — public-keyed delivery
 *                                       (profile pictures only:
 *                                       `user/<ObjectId>.<ext>`)
 *   GET /attachments/:id             — by-id delivery with page grant
 *                                       check + placeholder fallback.
 *                                       feature-image-derivative-optimization
 *                                       Phase 2 — display-priority with
 *                                       original fallback (§9).
 *   GET /attachments/:id/original    — by-id delivery, ALWAYS original
 *                                       (feature-image-derivative-optimization
 *                                       Phase 2 §1/§2/§9). A byte-for-byte
 *                                       duplicate of what `:id` did before
 *                                       Phase 2 — never looks at
 *                                       `derivatives.display`.
 *
 * These endpoints stream `Readable` bytes from the storage driver
 * (local fs / S3) and never buffer the whole file. Hono lets us
 * surface a Node `Readable` as a Web `ReadableStream` via
 * `Readable.toWeb`, which the `@hono/node-server` adaptor then pipes
 * back onto the socket — equivalent posture to the old Express
 * `stream.pipe(res)` codepath, no buffering introduced.
 *
 * Auth: these routes are OUTSIDE the revision-owned `/pages/*` broad apply
 * (which covers list / add / usage). They rely on the broad `/attachments/*`
 * `createAttachmentAuth(crowi)` apply installed by the JSON attachment
 * handler (`handlers/attachment.ts`), which always registers first
 * (`hono/index.ts` calls `registerAttachmentRoutes` before
 * `registerAttachmentStreamRoutes`) — Hono middleware matches every
 * pattern that covers a request's path, so a SECOND `app.use(...,
 * createAttachmentAuth(crowi))` on a literal path here would run credential
 * resolution twice per request (double JWT/PAT verify, double
 * `User.findById`, double PAT `touchLastUsed()` —
 * feature-auth-cookie-fallback-scope's request-per-verify invariant). This
 * file therefore installs no auth middleware of its own; the single
 * broad-wildcard install is the ONLY auth pass every `/attachments/*`
 * request gets, and `createAttachmentAuth` evaluates the real request
 * method/path itself, so it makes the correct cookie-eligibility decision
 * (GET/HEAD on these three delivery routes only) regardless of which
 * handler file the matching route happens to live in.
 *
 * The by-id delivery routes (`/attachments/:id`, `/original`, `/download`)
 * additionally require the `attachments:read` scope (RFC-0010) — installed
 * directly via `requireScope(...)`, NOT `applyScope(...)` (these routes are
 * hand-coded, not `createRoute(...)` contracts).
 */
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';

import Debug from 'debug';
import type { Context } from 'hono';

import type Crowi from 'src/crowi';
import type { AttachmentDocument } from 'src/models/attachment';
import { type AttachmentDeliveryVariant, createAttachmentETag, evaluateAttachmentRequest } from 'src/util/attachment-http';
import FileUploader, { isMissingFileError } from 'src/util/file-uploader';
import { isValidObjectId, loadReadablePageRow } from 'src/util/ts-rest-helpers';

import type { CrowiHonoBindings, CrowiRouteApp } from '../app';
import { requireScope } from '../middleware/require-scope';

const debug = Debug('crowi:hono:handlers:attachment-stream');

/**
 * The only key shape `by-key` serves, as built by `User.createUserPictureFilePath`.
 * The route has no page grant or scope check, so the whole key is matched, not a
 * prefix. The extension stays unrestricted (may be empty) because uploads store
 * whatever the original filename carried.
 */
const BY_KEY_ALLOWED_KEY = /^user\/[0-9a-f]{24}\.[^/\\\0]*$/;

const KEY_EXT_TO_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
};

const guessMimeFromKey = (key: string): string => {
  const m = key.match(/\.([^.]+)$/);
  if (!m) return 'application/octet-stream';
  return KEY_EXT_TO_MIME[m[1].toLowerCase()] || 'application/octet-stream';
};

/**
 * MIME types that may be delivered with `Content-Disposition: inline`.
 *
 * An attachment's `fileFormat` is the multipart client's SELF-DECLARED
 * `file.type` (`handlers/attachment.ts`'s `persistUploadToTmp`). Since
 * feature-attachment-upload-policy, `UPLOAD_ALLOWED_MIME` gates every upload
 * route alike (the editor's paste / dnd intents AND the general
 * page-attachment path) — but that allowlist only decides whether a type may
 * be STORED at all; it is far broader than what may safely render `inline`
 * (it includes e.g. `text/html` and office documents). Echoing a stored
 * `fileFormat` back as `Content-Type` with `inline` without a SEPARATE,
 * stricter check would let any user with edit rights execute HTML on the
 * wiki's own origin (the recommended topology rewrites `/api/*` onto the web
 * origin) and read the JWT out of localStorage. So delivery pins the type
 * instead of trusting it, and anything off this list degrades to
 * `application/octet-stream` + `attachment`.
 *
 * The rule for membership is "cannot reach this origin's DOM when rendered
 * under `X-Content-Type-Options: nosniff` and {@link SANDBOX_CSP}": raster
 * images and PDF render in their own non-DOM viewers, `text/*` entries are
 * displayed as literal text (never parsed as HTML), and `image/svg+xml` —
 * which IS a scriptable document — is admitted only because the sandbox
 * below denies it an origin to attack. Note this is a delivery-side decision,
 * NOT an upload-side one: containment has to reach attachments already stored
 * with a hostile `fileFormat`, which tightening the upload allowlist would not
 * do.
 */
const INLINE_SAFE_MIME = new Set<string>([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/avif',
  'image/apng',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'image/svg+xml',
  'application/pdf',
  'video/mp4',
  'video/webm',
  'audio/mpeg',
  'audio/wav',
  'text/plain',
  'text/markdown',
  'text/csv',
]);

/**
 * Sent with every inline delivery except PDF, and the reason `image/svg+xml`
 * can stay on the list above.
 *
 * SVG is not a raster format but a document that can carry `<script>`, and
 * uploaded SVG never passes through `@crowi/svg-sanitize` (that package guards
 * renderer-generated diagrams, not attachments). Typing it `image/svg+xml` and
 * relying on `Content-Disposition: attachment` to stop execution does NOT work:
 * the page renderer keeps raw `<object>` / `<embed>` (`known-tags.ts`), which —
 * unlike `<img>` — load an SVG into a real browsing context, and whether they
 * honour `Content-Disposition` is browser behaviour rather than a guarantee
 * (Firefox's CVE-2025-6430 is exactly that failure).
 *
 * A bare `sandbox` (no `allow-*` tokens) makes any document created from this
 * response scriptless AND puts it in an opaque origin, so even a hypothetical
 * script bypass has no wiki origin to read `localStorage` from. That is a
 * structural boundary rather than a filter, which is the point: a sanitizer is
 * a denylist that leaks (this repo's own `svg-sanitize` had a CSS-escape bypass
 * that shipped for weeks), whereas an opaque origin has nothing to bypass.
 *
 * Crucially this does NOT cost us SVG rendering, but the reason is narrower
 * than "CSP does not apply to subresources" — it does apply to documents even
 * when they are framed or embedded. The distinction is that an SVG fetched by
 * `<img>` is processed as an IMAGE, not as a Document, so this document-scoped
 * `sandbox` directive never comes into play; SVG-as-image also never runs
 * script in the first place. `<object>` / `<embed>` / `<iframe>` and top-level
 * navigation DO create documents, and those are exactly the contexts that
 * receive and enforce the sandbox. Keep that distinction in mind before
 * extending this policy to another directive or another embedding mechanism.
 *
 * Deliberately NOT sent on the download branch: Chrome blocks downloads from a
 * sandbox without `allow-downloads`, so adding it there would break every
 * non-inline attachment. And deliberately not on `application/pdf`, whose
 * built-in viewers have a history of interacting badly with sandboxing — PDF
 * script runs in the viewer, not in this origin, so it is not a token-theft
 * path in the first place.
 */
const SANDBOX_CSP = 'sandbox';

/**
 * Bare lowercase type, parameters (`; charset=...`) dropped, so allowlist
 * lookups can't be evaded by decorating the value. Takes `unknown` because the
 * input is persisted data: a row written by a raw Mongo import or an old
 * migration can hold a non-string `fileFormat`, and calling `.split` on it
 * would 500 the request rather than falling through to the safe branch.
 */
const bareMime = (raw: unknown): string => (typeof raw === 'string' ? raw.split(';')[0].trim().toLowerCase() : '');

/**
 * The single place that decides what a delivered attachment is typed as and
 * whether it may render inline. `filenameParam` is the `filename*=...` clause
 * to append when the caller has an originating name (the by-key profile-picture
 * route serves straight off a storage key and has none).
 */
const resolveDelivery = (rawMime: string, filenameParam?: string): Delivery => {
  const suffix = filenameParam ? `; ${filenameParam}` : '';
  const mime = bareMime(rawMime);
  if (INLINE_SAFE_MIME.has(mime)) {
    return { contentType: mime, disposition: `inline${suffix}`, csp: mime === 'application/pdf' ? undefined : SANDBOX_CSP };
  }
  return { contentType: 'application/octet-stream', disposition: `attachment${suffix}` };
};

type StreamErrorCode = 'FILE_MISSING' | 'FORBIDDEN_FOR_DELETE' | 'ATTACHMENT_NOT_FOUND' | 'INVALID_ATTACHMENT_ID' | 'UPLOAD_FAILED';

const errorBody = (code: StreamErrorCode, message: string) => ({
  error: { code, message },
});

/**
 * Convert a Node `Readable` into a Web `ReadableStream` so Hono's
 * `c.body(...)` can surface it as the response body. `Readable.toWeb`
 * propagates the underlying stream's `'error'` event by erroring the
 * Web stream, which the adaptor surfaces as a chunked-encoding
 * truncation on the wire — identical observable behaviour to the
 * legacy Express `stream.pipe(res)` codepath aborting mid-response.
 */
const toWebStream = (stream: Readable): ReadableStream => {
  return Readable.toWeb(stream) as ReadableStream;
};

/**
 * Percent-encode a filename for RFC 8187 `filename*=UTF-8''…`.
 *
 * `encodeURIComponent` alone is not enough for this grammar. It leaves
 * `'`, `(`, `)` and `*` unescaped even though they are not `attr-char`,
 * so a name containing them produces a header a strict parser rejects.
 * It also throws `URIError` on a lone surrogate, and `Attachment.originalName`
 * is an unconstrained `String` fed straight from the client-supplied upload
 * filename — so that input is reachable. Replacing unpaired surrogates with
 * U+FFFD first makes the encode total.
 */
export const encodeRfc8187 = (name: string): string => {
  // `String.prototype.toWellFormed` (ES2024) swaps lone surrogates for
  // U+FFFD. It is present on every Node version this package supports but
  // is not in the configured `lib`, hence the guarded call rather than a
  // direct one — and a manual surrogate sweep as the fallback so the
  // encode is total either way.
  const wellFormedOf = (name as { toWellFormed?: () => string }).toWellFormed;
  const wellFormed =
    typeof wellFormedOf === 'function'
      ? wellFormedOf.call(name)
      : // Replace any surrogate code unit that is not part of a valid pair.
        name.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '�');
  return encodeURIComponent(wellFormed).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
};

/** The response headers a delivery decision produces — see {@link resolveDelivery}. */
type Delivery = { contentType: string; disposition?: string; csp?: string; contentLength?: number };

/**
 * Build a streaming `Response` from a {@link Delivery}. Shared by every delivery branch below.
 *
 * `extraHeaders` are final values chosen by the caller (cache validators,
 * `Content-Range`, ...). With the defaults (200, no extras) the result is the
 * same as before ranged delivery existed, which is what the strict download
 * route relies on.
 */
const streamResponse = (stream: Readable | null, delivery: Delivery, status = 200, extraHeaders?: Record<string, string>): Response => {
  const headers = new Headers();
  if (status !== 416) {
    headers.set('Content-Type', delivery.contentType);
    if (delivery.disposition) headers.set('Content-Disposition', delivery.disposition);
    if (delivery.csp) headers.set('Content-Security-Policy', delivery.csp);
    if (delivery.contentLength !== undefined) headers.set('Content-Length', String(delivery.contentLength));
  }
  for (const [name, value] of new Headers(extraHeaders)) headers.set(name, value);
  if (status === 304) {
    headers.delete('Content-Length');
    headers.delete('Content-Range');
  }
  const body = stream && status !== 304 && status !== 416 ? toWebStream(stream) : null;
  return new Response(body, { status, headers });
};

/** A cache may keep the bytes but must ask again, so that a permission change applies to the next request. */
const REVALIDATE = { 'Cache-Control': 'private, no-cache, no-transform' } as const;
const NO_STORE = { 'Cache-Control': 'private, no-store' } as const;

/**
 * A relay for a snapshot's stream that only completes successfully when exactly
 * `expectedLength` bytes arrived. The chunk that reaches the expected length is
 * held back until the source reports a clean EOF; any further byte (or a chunk
 * that crosses the length) destroys the relay instead, so a client never
 * receives a complete `Content-Length` worth of body from an over-long source
 * and sees the truncation. `close` (the snapshot's) runs exactly once when the
 * relay ends, errors or is destroyed.
 */
export const boundedDeliveryStream = (source: Readable, expectedLength: number, close: () => Promise<void>): Readable => {
  let closePromise: Promise<void> | null = null;
  const closeOnce = () => {
    closePromise ??= close().catch((err) => debug('snapshot close error', err));
    return closePromise;
  };

  async function* relay(): AsyncGenerator<Buffer> {
    let seen = 0;
    let held: Buffer | null = null;
    try {
      for await (const raw of source) {
        const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array);
        if (chunk.length === 0) continue;
        if (held || seen + chunk.length > expectedLength) throw new Error('Storage stream is longer than the expected length');
        seen += chunk.length;
        if (seen === expectedLength) {
          held = chunk;
          continue;
        }
        yield chunk;
      }
      if (seen !== expectedLength) throw new Error('Storage stream is shorter than the expected length');
      if (held) yield held;
    } finally {
      source.destroy();
      await closeOnce();
    }
  }

  const relayed = Readable.from(relay(), { objectMode: false });
  // `finally` above never runs for a relay destroyed before its first read.
  relayed.once('close', () => {
    source.destroy();
    void closeOnce();
  });
  return relayed;
};

type DeliveryAttempt = { kind: 'response'; response: Response } | { kind: 'missing'; source: 'snapshot' | 'legacy'; forceFull: boolean };

const isVersionMismatch = (err: unknown): boolean => (err as { code?: string } | null)?.code === 'STORAGE_READ_VERSION_MISMATCH';

export const registerAttachmentStreamRoutes = (app: CrowiRouteApp, crowi: Crowi) => {
  const Attachment = crowi.model('Attachment');
  const Page = crowi.model('Page');
  const fileUploader = FileUploader(crowi);

  /** Absolute path to the placeholder image served when an attachment is gone. */
  const FILE_NOT_FOUND_IMAGE = path.join(crowi.publicDir, 'images', 'file-not-found.png');

  /**
   * Stream the `file-not-found.png` placeholder as `200 image/png`.
   * Phase 3 (RFC-0004) — used by `GET /attachments/:id` when the
   * attachment record is missing, its page is unreadable, OR its backing
   * object is gone from storage. We deliberately return `200` (not `404`)
   * so an embedded `<img>` renders the placeholder inline.
   */
  const buildPlaceholderResponse = (c: Context<CrowiHonoBindings>): Response => {
    // A HEAD never needs the body, so no file handle is opened for it.
    const stream = c.req.raw.method === 'HEAD' ? null : fs.createReadStream(FILE_NOT_FOUND_IMAGE);
    return streamResponse(stream, { contentType: 'image/png' }, 200, NO_STORE);
  };

  /**
   * feature-image-derivative-optimization Phase 2 §2 — the "authenticate,
   * load the Attachment record, check the page grant" prologue shared by
   * `GET /attachments/:id` (display-priority) and `GET /attachments/:id/original`
   * (always-original). Extracted so both handlers share the exact same
   * OBSERVABLE behaviour for this part (401 / 400 INVALID_ATTACHMENT_ID /
   * placeholder for a missing record and for an unreadable page).
   */
  const loadAuthorizedAttachment = async (
    c: Context<CrowiHonoBindings>,
  ): Promise<{ ok: true; attachment: AttachmentDocument } | { ok: false; response: Response }> => {
    const user = c.get('user');
    if (!user) {
      return { ok: false, response: c.json({ error: { code: 'AUTHENTICATION_REQUIRED', message: 'Authentication is required' } }, 401) };
    }

    const id = c.req.param('id');
    if (!isValidObjectId(id)) {
      return { ok: false, response: c.json(errorBody('INVALID_ATTACHMENT_ID', 'Invalid attachment id'), 400) };
    }

    let attachment: AttachmentDocument | null;
    try {
      attachment = (await Attachment.findById(id)) as AttachmentDocument | null;
    } catch (err) {
      debug('attachment lookup error', err);
      return { ok: false, response: c.json(errorBody('UPLOAD_FAILED', 'Failed to load attachment'), 500) };
    }

    if (!attachment) {
      // A missing record means the file was deleted or never existed;
      // serve the placeholder so embedded references render gracefully.
      return { ok: false, response: buildPlaceholderResponse(c) };
    }

    const grant = await loadReadablePageRow(Page, attachment.page.toString(), user);
    if ('error' in grant) {
      // Answered exactly as a missing record, so the response does not reveal that an attachment exists on a page
      // the caller cannot read.
      return { ok: false, response: buildPlaceholderResponse(c) };
    }

    return { ok: true, attachment };
  };

  /**
   * {@link loadAuthorizedAttachment} for callers that must not receive a
   * placeholder: a missing record and an unreadable page both become
   * `404 ATTACHMENT_NOT_FOUND` instead of `200 image/png`.
   *
   * Everything else — auth, id validation, the page-grant check, and the
   * decision to answer "no such attachment" and "not granted" alike so the
   * response cannot be used to probe for attachment ids — is the shared
   * implementation. Only the one answer that differs is overridden, so the
   * routes cannot drift apart on the authorization boundary.
   */
  const loadAuthorizedAttachmentStrict = async (
    c: Context<CrowiHonoBindings>,
  ): Promise<{ ok: true; attachment: AttachmentDocument } | { ok: false; response: Response }> => {
    const result = await loadAuthorizedAttachment(c);
    if (result.ok) return result;
    // The shared loader signals "nothing to serve" by handing back the
    // placeholder response; that is the only 200 it can produce on the
    // failure path, which makes it an unambiguous discriminator.
    if (result.response.status === 200) {
      return { ok: false, response: c.json(errorBody('ATTACHMENT_NOT_FOUND', 'Attachment not found'), 404) };
    }
    return result;
  };

  /** {@link resolveDelivery} for a stored attachment — identical for the display AND original branches (§9). */
  const buildDeliveryHeaders = (attachment: AttachmentDocument, rawMime: string): Delivery =>
    resolveDelivery(rawMime, `filename*=UTF-8''${encodeRfc8187(attachment.originalName || attachment.fileName)}`);

  /**
   * Deliver one stored object for an already-authorized request. When the
   * active driver can open a version-pinned snapshot, the validator, `304`,
   * `416`, `HEAD` and byte ranges are answered from it; otherwise (and after a
   * version mismatch) the whole object is served through `legacyGet`, exactly as
   * before. Throws for failures that are not "the object is missing".
   */
  const deliverStoredObject = async (
    c: Context<CrowiHonoBindings>,
    key: string,
    variant: AttachmentDeliveryVariant,
    delivery: Delivery,
    legacyGet: () => Promise<Readable>,
    forceFull = false,
  ): Promise<DeliveryAttempt> => {
    const serveLegacy = async (noStore: boolean): Promise<DeliveryAttempt> => {
      let stream: Readable;
      try {
        stream = await legacyGet();
      } catch (err) {
        const missing = variant === 'avatar' ? (err as { code?: string }).code === 'ENOENT' : isMissingFileError(err);
        if (missing) return { kind: 'missing', source: 'legacy', forceFull: noStore };
        throw err;
      }
      return { kind: 'response', response: streamResponse(stream, delivery, 200, noStore ? NO_STORE : REVALIDATE) };
    };

    if (forceFull) return serveLegacy(true);

    let opened: Awaited<ReturnType<typeof fileUploader.openDeliveryFile>>;
    try {
      opened = await fileUploader.openDeliveryFile(key);
    } catch (err) {
      if (isMissingFileError(err)) return { kind: 'missing', source: 'snapshot', forceFull: false };
      throw err;
    }
    if (!opened) return serveLegacy(false);

    const { driverName, snapshot } = opened;
    let handedOff = false;
    try {
      const { size } = snapshot;
      const etag = createAttachmentETag({
        driverName,
        version: snapshot.version,
        size,
        key,
        variant,
        contentType: delivery.contentType,
        disposition: delivery.disposition,
        csp: delivery.csp,
      });
      const method = c.req.raw.method === 'HEAD' ? 'HEAD' : 'GET';
      const decision = evaluateAttachmentRequest({ method, headers: c.req.raw.headers, etag, size });
      const validators = { ...REVALIDATE, ETag: etag, 'Accept-Ranges': 'bytes' };

      if (decision.status === 416) {
        return {
          kind: 'response',
          response: streamResponse(null, delivery, 416, { ...NO_STORE, 'Accept-Ranges': 'bytes', 'Content-Range': `bytes */${size}` }),
        };
      }
      if (decision.status === 304) {
        return { kind: 'response', response: streamResponse(null, delivery, 304, validators) };
      }
      const range = decision.status === 206 ? decision.range : undefined;
      const length = range ? range.end - range.start + 1 : size;
      const sized: Delivery = { ...delivery, contentLength: length };
      const headers: Record<string, string> = range ? { ...validators, 'Content-Range': `bytes ${range.start}-${range.end}/${size}` } : validators;
      const status = range ? 206 : 200;
      if (method === 'HEAD' || length === 0) {
        return { kind: 'response', response: streamResponse(null, sized, status, headers) };
      }

      let stream: Readable;
      try {
        stream = await snapshot.read(range);
      } catch (err) {
        if (isVersionMismatch(err)) {
          await snapshot.close().catch((closeErr) => debug('snapshot close error', closeErr));
          return serveLegacy(true);
        }
        if (isMissingFileError(err)) return { kind: 'missing', source: 'snapshot', forceFull: false };
        throw err;
      }
      const bounded = boundedDeliveryStream(stream, length, () => snapshot.close());
      handedOff = true;
      try {
        return { kind: 'response', response: streamResponse(bounded, sized, status, headers) };
      } catch (err) {
        bounded.destroy();
        throw err;
      }
    } finally {
      if (!handedOff) await snapshot.close().catch((err) => debug('snapshot close error', err));
    }
  };

  /**
   * Resolve + stream the ORIGINAL file for an already-authorized attachment.
   * Shared by the `/attachments/:id` original-fallback branch and
   * `/attachments/:id/original` (which is nothing but this) — both used to
   * carry an identical copy of this block (feature-image-derivative-optimization
   * Phase 2 §9).
   */
  const deliverOriginal = async (
    c: Context<CrowiHonoBindings>,
    attachment: AttachmentDocument,
    variant: 'canonical-original' | 'original',
    debugLabel: string,
    forceFull = false,
  ): Promise<Response> => {
    let attempt: DeliveryAttempt;
    try {
      attempt = await deliverStoredObject(
        c,
        attachment.filePath,
        variant,
        buildDeliveryHeaders(attachment, attachment.fileFormat),
        () => Attachment.findDeliveryFile(attachment),
        forceFull,
      );
    } catch (err) {
      debug(debugLabel, err);
      return c.json(errorBody('UPLOAD_FAILED', 'Failed to deliver file'), 500);
    }
    // The record exists but the backing object is gone from storage
    // (local `ENOENT` / S3 `NoSuchKey`). Serve the placeholder so
    // embedded references render gracefully.
    return attempt.kind === 'response' ? attempt.response : buildPlaceholderResponse(c);
  };

  // No `createAttachmentAuth` install here — see this file's top doc
  // comment. The broad `/attachments/*` apply in `handlers/attachment.ts`
  // (registered first, `hono/index.ts`) is the single auth pass every route
  // in this file gets; a second literal install would double it.
  //
  // All three by-id delivery routes require `attachments:read`.
  // Installed directly via `requireScope(...)` (not `applyScope(...)`,
  // which only binds to `createRoute(...)` contracts) — these are
  // hand-coded stream routes. MUST run after `createAttachmentAuth` populates
  // `authScopes`: the JSON attachment handler's broad `/attachments/*`
  // auth apply (`registerAttachmentRoutes`) always registers before this
  // handler (`hono/index.ts`), so that invariant holds.
  // `app.on('GET', ...)`, not `app.use`: DELETE shares this path and keeps its own `attachments:write` guard. HEAD is dispatched as GET.
  app.on('GET', '/attachments/:id{[0-9a-fA-F]{24}}', requireScope('attachments:read'));
  app.use('/attachments/:id{[0-9a-fA-F]{24}}/original', requireScope('attachments:read'));
  app.use('/attachments/:id{[0-9a-fA-F]{24}}/download', requireScope('attachments:read'));

  // --------------------------------------------------------------
  // GET /attachments/:id/download
  // --------------------------------------------------------------
  // The strict counterpart of `/original`, for programmatic clients
  // (the CLI) rather than browsers.
  //
  // `/attachments/:id` and `/original` deliberately answer a missing
  // record, an unreadable page or a missing storage object with
  // `200 image/png` — the `file-not-found.png` placeholder — so an
  // embedded `<img>` degrades gracefully. That is right for a browser and
  // wrong for a client extracting bytes: it cannot tell "here is your
  // file" from "there is nothing to give you", so it would happily save
  // the placeholder and, when moving content between instances, carry a
  // broken image across without ever noticing.
  //
  // So this route never substitutes a placeholder. All three cases are
  // 404s. A missing object has its own code; an unreadable page shares
  // the missing record's code, so the response does not reveal that the
  // attachment exists.
  //
  // The response is always `application/octet-stream` + an attachment
  // disposition. Callers here want the bytes, not a rendering decision,
  // and pinning one media type keeps the delivery-safety question
  // (`INLINE_SAFE_MIME`, sandbox CSP) out of this route entirely — it can
  // never be the vector that serves stored HTML inline. The real MIME is
  // already available from the attachment listing.
  app.get('/attachments/:id{[0-9a-fA-F]{24}}/download', async (c) => {
    const auth = await loadAuthorizedAttachmentStrict(c);
    if (!auth.ok) return auth.response;

    let stream: Readable;
    try {
      stream = await Attachment.findDeliveryFile(auth.attachment);
    } catch (err) {
      // NOTE (known limitation): the built-in local driver reports a
      // missing object by checking `existsSync` and synthesising `ENOENT`,
      // so a file that exists but cannot be *read* (EACCES) is reported
      // here as missing too. Likewise `isMissingFileError` treats any
      // S3 HTTP 404 as missing, which includes `NoSuchBucket` — a
      // misconfigured bucket therefore looks like a missing attachment.
      // Both are pre-existing behaviours of the shared classifier; this
      // route inherits rather than fixes them, and doing better needs a
      // typed missing-object error at the plugin-API boundary.
      if (isMissingFileError(err)) {
        return c.json(errorBody('FILE_MISSING', 'The attachment record exists but its stored file is gone'), 404);
      }
      debug('strict download delivery error', err);
      return c.json(errorBody('UPLOAD_FAILED', 'Failed to deliver file'), 500);
    }

    const filename = auth.attachment.originalName || auth.attachment.fileName;
    return streamResponse(stream, {
      contentType: 'application/octet-stream',
      disposition: `attachment; filename*=UTF-8''${encodeRfc8187(filename)}`,
      // Declaring the recorded size is what makes a cut-short delivery
      // observable at all. The node adapter reads a few chunks before it
      // writes the head, and a read error there is swallowed into
      // `done = true` with no chunks collected; it then fills in
      // `content-length: 0` when the header is absent, so the caller
      // receives a perfectly well-formed empty `200`
      // (`@hono/node-server` `dist/index.mjs` — the preread loop and the
      // `if (done && !('content-length' in resHeaderRecord))` line after
      // it). The local driver can produce exactly that: it checks
      // `existsSync` and hands back a stream it has not opened, so a file
      // removed in between fails on first read. Setting the header
      // ourselves keeps the adapter from filling in a zero, and the
      // client compares.
      //
      // `fileSize` is the size persisted at upload and this route always
      // serves that same original, so the two agree. Should they ever
      // disagree, the caller gets a truncation error rather than bytes —
      // the right failure for a route whose entire contract is "the whole
      // attachment or an error". Legacy rows default to `0`; those send
      // no header and keep the previous behaviour.
      ...(auth.attachment.fileSize > 0 ? { contentLength: auth.attachment.fileSize } : {}),
    });
  });

  // --------------------------------------------------------------
  // GET /attachments/by-key/:key(*)
  // --------------------------------------------------------------
  // Hono path params don't natively cover greedy "rest of the URL",
  // so we use `:key{.+}` to capture everything after the prefix.
  app.get('/attachments/by-key/:key{.+}', async (c) => {
    const rawKey = c.req.param('key');
    if (typeof rawKey !== 'string' || rawKey.length === 0) {
      return c.json(errorBody('FILE_MISSING', 'Missing storage key'), 400);
    }

    let key: string;
    try {
      key = decodeURIComponent(rawKey);
    } catch {
      return c.json(errorBody('FILE_MISSING', 'Invalid storage key'), 400);
    }

    if (!BY_KEY_ALLOWED_KEY.test(key)) {
      return c.json(errorBody('FORBIDDEN_FOR_DELETE', 'Storage key not permitted by this endpoint'), 403);
    }

    // Profile pictures are delivered straight off the storage key, so the type
    // comes from the extension rather than a stored `fileFormat` — but `.svg`
    // is reachable here too, so the same policy applies.
    let attempt: DeliveryAttempt;
    try {
      attempt = await deliverStoredObject(c, key, 'avatar', resolveDelivery(guessMimeFromKey(key)), () => fileUploader.findDeliveryFile(null, key));
    } catch (err) {
      debug('by-key delivery error', err);
      return c.json(errorBody('UPLOAD_FAILED', 'Failed to deliver file'), 500);
    }
    if (attempt.kind === 'missing') return c.json(errorBody('ATTACHMENT_NOT_FOUND', 'File not found'), 404);
    return attempt.response;
  });

  // --------------------------------------------------------------
  // GET /attachments/:id
  // --------------------------------------------------------------
  // We register a narrower handler on the 24-hex pattern so the
  // `:id` route doesn't intercept `/attachments/upload` /
  // `/attachments/:id/meta` etc. — Hono dispatches by literal-segment
  // priority within the same prefix, and `upload` / `:id/meta` are
  // defined on the same Hono instance via the JSON attachment
  // handler, but matching on `/^[0-9a-f]{24}$/` here makes the
  // boundary explicit.
  //
  // feature-image-derivative-optimization Phase 2 §9 — display-priority
  // with original fallback: if `derivatives.display` is `mode: 'resized'`
  // AND the derivative object is actually still there, serve it (with its
  // recorded MIME `format`); otherwise (never evaluated / passthrough /
  // unsupported / failed / object missing) fall back to original — exactly
  // what this handler always did. The fallback only applies when the
  // storage `get()` fails BEFORE handing back a `Readable` — once a
  // `Response` is constructed, a stream error mid-flight surfaces as a
  // truncated response on the wire, same as original delivery always did.
  app.get('/attachments/:id{[0-9a-fA-F]{24}}', async (c) => {
    const result = await loadAuthorizedAttachment(c);
    if (!result.ok) return result.response;
    const { attachment } = result;

    // §9 step 3 — the derivative is only ever eligible when the recorded
    // mode is `resized` AND both `filePath`/`format` are set. The generator
    // (`image-display-derivative.ts`) always sets them together for
    // `resized`, but the Mongoose schema can't express that co-requirement,
    // so this narrows defensively rather than trusting the stored shape.
    const display = attachment.derivatives?.display;
    let forceFull = false;
    if (display?.mode === 'resized' && display.filePath && display.format) {
      const displayPath = display.filePath;
      try {
        // `display.format` is generator-produced rather than client-declared,
        // but it goes through the same policy so there is exactly one place
        // that decides what may render inline.
        const attempt = await deliverStoredObject(c, displayPath, 'canonical-display', buildDeliveryHeaders(attachment, display.format), () =>
          fileUploader.findDeliveryFile(attachment._id, displayPath),
        );
        if (attempt.kind === 'response') return attempt.response;
        // §9 step 4 — a missing derivative key is a plain cache miss; fall
        // through to original below.
        forceFull = attempt.forceFull;
      } catch (err) {
        // Any other storage error is a genuine failure.
        debug('attachment display-derivative delivery error', err);
        return c.json(errorBody('UPLOAD_FAILED', 'Failed to deliver file'), 500);
      }
    }

    return deliverOriginal(c, attachment, 'canonical-original', 'attachment delivery error', forceFull);
  });

  // --------------------------------------------------------------
  // GET /attachments/:id/original
  // --------------------------------------------------------------
  // feature-image-derivative-optimization Phase 2 §1/§2/§9 — original,
  // always. A byte-for-byte duplicate of what `/attachments/:id` did before
  // Phase 2: never reads `derivatives`/`mode`/`reason`, always resolves via
  // the same `Attachment.findDeliveryFile` (original-fixed) static. Scope
  // (`attachments:read`) is enforced by the `requireScope(...)` `app.use`
  // registered above; auth is the broad `/attachments/*` createAttachmentAuth apply.
  app.get('/attachments/:id{[0-9a-fA-F]{24}}/original', async (c) => {
    const result = await loadAuthorizedAttachment(c);
    if (!result.ok) return result.response;
    return deliverOriginal(c, result.attachment, 'original', 'attachment original delivery error');
  });

  // --------------------------------------------------------------
  // GET /files/:id  →  302 /api/attachments/:id
  // --------------------------------------------------------------
  // feature-migration-files-url-rewrite §3 — runtime safety net for v1
  // `/files/<id>` references the `files-url-to-attachments` body migration
  // hasn't (or can't) rewrite: migration misses, un-migrated bodies, and
  // bare relative `/files/<id>` requests that the web app forwards here via
  // `next.config.ts`'s `/files/:id` rewrite. The legacy `/files/:id` compat
  // redirect was removed with the Express host (RFC-0006 Phase 6 Sub-batch
  // D); this restores it on Hono. NOTE the path is OUTSIDE the `/api`
  // prefix (the prefix stripper in `path-rewrite.ts` only touches
  // `/api/*`), so the registered literal `/files/:id` is reachable at the
  // server root, matching the next.config rewrite target.
  //
  // No auth is installed on this literal (it is OUTSIDE every broad
  // auth apply — `/pages/*` createJwtAuth, `/attachments/*`
  // createAttachmentAuth — so none catches it).
  // The redirect just emits a 302 to `/api/attachments/:id`, whose
  // own handler enforces JWT + the page grant; authorization is deferred to
  // the redirect target. The 24-hex constraint keeps this disjoint from any
  // other `/files/...` shape (there is none) and rejects malformed ids.
  app.get('/files/:id{[0-9a-fA-F]{24}}', (c) => {
    return c.redirect(`/api/attachments/${c.req.param('id')}`, 302);
  });

  return app;
};
