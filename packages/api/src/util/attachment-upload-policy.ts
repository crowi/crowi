/**
 * The accept/reject decision for an attachment upload, shared by the HTTP
 * upload routes and by callers that have no request at all. It takes the size
 * limit as an argument and knows nothing about HTTP: status codes and response
 * bodies belong to the caller.
 */
import { canonicalUploadMime, UPLOAD_ALLOWED_MIME } from '@crowi/api-contract';

/**
 * The MIME check is intent-independent: `paste` / `dnd` / the general
 * `addAttachment` route all check the same `UPLOAD_ALLOWED_MIME` allow-list
 * (see that constant's doc comment in `@crowi/api-contract` for why). The
 * size cap is intent-independent too.
 */
const UPLOAD_MIME_SET = new Set<string>(UPLOAD_ALLOWED_MIME);

export const isUploadAllowedMime = (mimeType: string): boolean => UPLOAD_MIME_SET.has(mimeType);

/** The multipart default when a client sends no `Content-Type` for a part at all. */
const DEFAULT_UPLOAD_MIME = 'application/octet-stream';

/**
 * feature-attachment-mime-fallback — extension → MIME used ONLY to backfill
 * an upload's declared type when the client didn't send one. A Web `File`
 * cannot distinguish "no `Content-Type` was sent" from an explicit
 * declaration of `application/octet-stream` (both surface as
 * `file.type === ''` → `DEFAULT_UPLOAD_MIME`), so
 * `resolveEffectiveUploadMimeFor` treats that default value as
 * "undeclared" and fills it in from the filename. MCP / curl / third-party
 * scripts routinely skip declaring a `Content-Type`, which used to store and
 * serve e.g. an uploaded `pixel.png` as a plain download.
 *
 * Deliberately NOT shared with `attachment-stream.ts`'s `KEY_EXT_TO_MIME` /
 * `INLINE_SAFE_MIME`. Those answer a different, intentionally narrow
 * question — which STORED types may be served *inline* — as part of the
 * attachment XSS boundary (see that file's doc comments). This table answers
 * "what kind of file is this" and is meant to grow as new upload types are
 * allow-listed; sharing it would let a future addition here silently widen
 * what may be delivered inline.
 *
 * Initial entries mirror `packages/cli/src/lib/media-type.ts`'s
 * `EXT_TO_MEDIA_TYPE` (not shared code — the CLI is a separate package with
 * its own reasons to declare a type). Keep in sync manually if either grows.
 *
 * Published as the `extensionHints` field of `GET /attachments/upload-policy`,
 * and reached by `me.ts` through the handler's `resolveEffectiveUploadMime`,
 * so profile-picture uploads resolve an undeclared type the same way. Still not
 * shared with `KEY_EXT_TO_MIME` / `INLINE_SAFE_MIME` for the reason above.
 */
export const UPLOAD_EXT_TO_MIME: Record<string, string> = {
  // Raster images — the types attachment delivery will serve inline.
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  avif: 'image/avif',
  apng: 'image/apng',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
  // Documents / text.
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  xml: 'application/xml',
  html: 'text/html',
  htm: 'text/html',
  // Office.
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  // Archives.
  zip: 'application/zip',
  gz: 'application/gzip',
  tar: 'application/x-tar',
  // Audio / video.
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
};

/**
 * Resolve the effective upload MIME: the client's declared type (under its
 * canonical name, see `UPLOAD_MIME_ALIASES`) when it is anything other than
 * `DEFAULT_UPLOAD_MIME`, otherwise a best-effort guess from the last
 * extension of `name`. An unknown/absent extension — or a
 * filename ending in a bare dot — still resolves to `DEFAULT_UPLOAD_MIME`:
 * this only replaces a wrong default with a better one, it never changes what
 * may be uploaded or how a stored attachment is delivered.
 */
export const resolveEffectiveUploadMimeFor = (name: string, declaredType: string): string => {
  const declared = declaredType || DEFAULT_UPLOAD_MIME;
  if (declared !== DEFAULT_UPLOAD_MIME) return canonicalUploadMime(declared);

  const dot = name.lastIndexOf('.');
  if (dot < 1 || dot === name.length - 1) return DEFAULT_UPLOAD_MIME;
  const ext = name.slice(dot + 1).toLowerCase();
  // `Object.hasOwn`, not a plain lookup: the map inherits from
  // `Object.prototype`, so a filename like `foo.constructor` would
  // otherwise resolve to a function and be declared as the MIME type — same
  // safe-lookup posture as the CLI's `mediaTypeForFilename`.
  return Object.hasOwn(UPLOAD_EXT_TO_MIME, ext) ? UPLOAD_EXT_TO_MIME[ext] : DEFAULT_UPLOAD_MIME;
};

/** A filename with a declared type still to be backfilled, or a type that was already resolved (and signed) and must not be re-derived. */
export type UploadMimeInput = { name: string; declared: string } | { effective: string };

export const checkAttachmentUpload = (input: UploadMimeInput, size: number, maxBytes: number) => {
  const effectiveMime = 'effective' in input ? input.effective : resolveEffectiveUploadMimeFor(input.name, input.declared);
  return { effectiveMime, mimeAllowed: isUploadAllowedMime(effectiveMime), sizeAllowed: size <= maxBytes };
};
