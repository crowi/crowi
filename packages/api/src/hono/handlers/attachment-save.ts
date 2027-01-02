/**
 * Shared "the upload bytes are already on local disk" half of attachment
 * creation, plus the raw-body streaming helpers the signed-URL upload route
 * (`attachment-upload-url.ts`) needs.
 *
 * `attachment.ts` (multipart `addAttachmentRoute`) and
 * `attachment-upload-url.ts` (raw-bytes `PUT /attachment-uploads/{token}`)
 * both end with "a tmp file exists → store it → create the Attachment row".
 * That tail lives here so both routes store an upload the same way. The
 * import direction is one-way: `attachment.ts` → this module, and
 * `attachment-upload-url.ts` imports both.
 */
import { randomBytes } from 'node:crypto';
import fs, { mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import {
  type ArtifactWriteRejection,
  attachmentMediaKind,
  buildAttachmentMediaMarkdown,
  EMBEDDED_ARTIFACT_LINK_FRAGMENT,
  PAGE_OPERATION_REQUIREMENTS,
} from '@crowi/api-contract';
import Debug from 'debug';
import type { Types } from 'mongoose';

import { embeddedArtifactMaxBytes } from 'src/artifact/constants';
import type { ArtifactWriteFailure } from 'src/artifact/ingest';
import { type ArtifactPolicySnapshot, resolveArtifactPolicySnapshot } from 'src/artifact/policy';
import { AI_D03_DELIVERY_NOT_CONFIGURED, AI_R01_BODY_TOO_LARGE, artifactWriteRejectionBody } from 'src/artifact/write-rejection';
import type Crowi from 'src/crowi';
import type { AttachmentDocument, AttachmentModel } from 'src/models/attachment';
import type { PageDocument } from 'src/models/page';
import type { UserDocument } from 'src/models/user';
import { authorizePageMutation } from 'src/service/page-authorization-write';
import type { FileUploader } from 'src/util/file-uploader';
import { generateDisplayDerivativeForUpload } from 'src/util/image-display-derivative';
import { type LoadedGrantedPage, loadGrantedPage, pageNotFoundResponse } from 'src/util/ts-rest-helpers';

const debug = Debug('crowi:hono:handlers:attachment-save');

export const cleanupTmp = (tmpPath: string | null) => {
  if (!tmpPath) return;
  fs.unlink(tmpPath, (err) => {
    if (err) debug('failed to unlink tmp file', err);
  });
};

/**
 * feature-image-derivative-optimization Phase 1 §8 — the single call site
 * every upload path (footer add / editor paste-D&D / signed-URL PUT) uses to
 * kick off display-derivative generation, right after `Attachment.create`
 * and before the source tmp file is cleaned up. `oldFilePath` is always
 * `undefined` here: every caller just created a brand-new Attachment row,
 * so there is no prior `derivatives.display` to compare against.
 *
 * `generateDisplayDerivativeForUpload` is itself designed to never reject
 * (every failure mode — admission timeout, decode error, storage error,
 * anything unexpected — is classified, best-effort persisted as `mode:
 * 'failed'`, and swallowed). The `.catch()` here is defence-in-depth only,
 * so a bug in that guarantee can never turn into a failed upload response.
 */
export const runDisplayDerivativeGeneration = async (crowi: Crowi, attachmentId: Types.ObjectId, pageId: Types.ObjectId, sourcePath: string): Promise<void> => {
  await generateDisplayDerivativeForUpload({ crowi, attachmentId, pageId, sourcePath, oldFilePath: undefined }).catch((err) => {
    debug('display derivative generation call failed unexpectedly', err);
  });
};

/** M-6: adding, uploading and removing an attachment need `edit` on its Page, over every lifecycle a reader reaches. */
const canWriteAttachments = async (crowi: Crowi, page: PageDocument, user: UserDocument): Promise<boolean> =>
  (await authorizePageMutation(crowi, page, user._id, PAGE_OPERATION_REQUIREMENTS.writeAttachments.level, { lifecycle: 'any' })) === 'allow';

/**
 * The single "may this user write attachments on this page" decision, shared by every attachment write route (add,
 * upload, remove, and the signed-URL begin and PUT). A Page the caller can read but not edit is refused the same way
 * as one they cannot read.
 */
export const loadAttachableGrantedPage = async (
  crowi: Crowi,
  Page: Parameters<typeof loadGrantedPage>[0],
  pageId: string,
  user: UserDocument,
): Promise<LoadedGrantedPage> => {
  const grant = await loadGrantedPage(Page, pageId, user);
  if ('error' in grant) return grant;
  if (!(await canWriteAttachments(crowi, grant.page, user))) return { error: pageNotFoundResponse };
  return grant;
};

export interface SaveAttachmentFromTmpInput {
  crowi: Crowi;
  Attachment: AttachmentModel;
  fileUploader: FileUploader;
  page: PageDocument;
  user: UserDocument;
  tmpPath: string;
  mimetype: string;
  originalName: string;
  size: number;
  /** The file at `tmpPath` already passed embedded artifact ingest, and `size` is its normalized length. */
  embeddedArtifact?: boolean;
}

/**
 * Store an upload that is already on disk at `tmpPath` and create its
 * Attachment row. Takes ownership of `tmpPath`: the file is removed whether
 * this resolves or throws. The returned document has `creator` populated.
 */
export const saveAttachmentFromTmp = async (input: SaveAttachmentFromTmpInput): Promise<AttachmentDocument> => {
  const { crowi, Attachment, fileUploader, page, user, tmpPath, mimetype, originalName, size, embeddedArtifact } = input;
  try {
    // Mirror multer's `filename + originalname` shape so
    // `createAttachmentFilePath` infers the same key as before.
    const fileName = path.basename(tmpPath) + originalName;
    const filePath = Attachment.createAttachmentFilePath(page._id, fileName, mimetype);
    const tmpFileStream = fs.createReadStream(tmpPath, { flags: 'r', autoClose: true });

    await fileUploader.uploadFile(filePath, mimetype, tmpFileStream, {});

    const created = (await Attachment.create({
      page: page._id,
      creator: user._id,
      filePath,
      originalName,
      fileName,
      fileFormat: mimetype,
      fileSize: size,
      ...(embeddedArtifact ? { artifact: { ingestedAt: new Date() } } : {}),
    })) as AttachmentDocument;

    // Independent of each other — derivative generation writes to the
    // Attachment row via a separate `updateOne` (never mutates `created` in
    // memory) and `populate('creator')` only reads the User collection, so
    // running them concurrently shaves the derivative-generation latency off
    // the response without changing what either produces.
    await Promise.all([runDisplayDerivativeGeneration(crowi, created._id, page._id, tmpPath), created.populate('creator')]);

    return created;
  } finally {
    cleanupTmp(tmpPath);
  }
};

/** A fresh, unique tmp file path under `tmpDir` (the directory is created if missing). */
export const allocateUploadTmpPath = (tmpDir: string): string => {
  mkdirSync(tmpDir, { recursive: true });
  return path.join(tmpDir, `${Date.now()}-${randomBytes(8).toString('hex')}`);
};

export type StreamBodyToTmpResult = { ok: true; bytes: number } | { ok: false; reason: 'too_large' | 'size_mismatch' | 'aborted' };

class StreamTooLargeError extends Error {}

/** fs errors carry `syscall` (`open`, `write`, …); a client disconnect does not. */
const isFsError = (err: unknown): boolean => typeof err === 'object' && err !== null && 'syscall' in err;

/**
 * Stream a raw request body to `tmpPath` without buffering it in memory,
 * counting bytes as they pass. Stops as soon as the count exceeds
 * `maxBytes`, and requires the final count to equal `declaredBytes` (the
 * request's `Content-Length`) — a body cut short by a proxy or a client
 * disconnect must never be stored as if it were the whole file. Every
 * non-`ok` result has already removed `tmpPath`; a disk error is rethrown
 * (after the same cleanup) so the caller reports it as a server failure.
 */
export const streamBodyToTmp = async (
  body: ReadableStream<Uint8Array> | null,
  tmpPath: string,
  opts: { maxBytes: number; declaredBytes: number },
): Promise<StreamBodyToTmpResult> => {
  if (body === null) {
    // The caller already required `declaredBytes >= 1`, so a missing body
    // contradicts the declaration.
    return { ok: false, reason: 'size_mismatch' };
  }

  let received = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      if (received > opts.maxBytes) {
        callback(new StreamTooLargeError('upload body exceeds the size limit'));
        return;
      }
      callback(null, chunk);
    },
  });

  try {
    await pipeline(Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]), counter, fs.createWriteStream(tmpPath));
  } catch (err) {
    await rm(tmpPath, { force: true });
    if (err instanceof StreamTooLargeError) return { ok: false, reason: 'too_large' };
    if (isFsError(err)) throw err;
    return { ok: false, reason: 'aborted' };
  }

  if (received !== opts.declaredBytes) {
    await rm(tmpPath, { force: true });
    return { ok: false, reason: 'size_mismatch' };
  }
  return { ok: true, bytes: received };
};

const MARKDOWN_LABEL_SPECIALS = /[\\[\]<>`*]/g;

/**
 * The Markdown snippet the editor itself would insert for an attachment:
 * an image embed for `image/*`, the `@[audio]` / `@[video]` embed for the
 * playable audio and video formats, a plain link otherwise. The relative
 * `/api/attachments/<id>` URL is the form the attachment list's `inUse`
 * scan recognises, so placing the snippet in the body marks it in use.
 * The label is the original filename with the characters that would end or
 * restyle a link label backslash-escaped; filenames cannot contain control
 * characters or newlines (validated when the upload URL is issued).
 * For an embedded artifact the URL carries the fragment that turns the link,
 * written as its own paragraph, into a frame.
 */
export const buildAttachmentMarkdown = (input: { originalName: string; url: string; fileFormat: string; embeddedArtifact?: boolean }): string => {
  const mediaKind = input.embeddedArtifact ? null : attachmentMediaKind(input.fileFormat);
  if (mediaKind) return buildAttachmentMediaMarkdown(mediaKind, input.url);
  const label = input.originalName.replace(MARKDOWN_LABEL_SPECIALS, (ch) => `\\${ch}`);
  const link = `[${label}](${input.embeddedArtifact ? `${input.url}#${EMBEDDED_ARTIFACT_LINK_FRAGMENT}` : input.url})`;
  return input.fileFormat.startsWith('image/') ? `!${link}` : link;
};

export const ARTIFACT_MIME_INVALID_BODY = {
  error: { code: 'ARTIFACT_MIME_INVALID' as const, message: 'Only a text/html file can be uploaded as an artifact.' },
};

export type EmbeddedArtifactUploadGate = { ok: true; snapshot: ArtifactPolicySnapshot } | { ok: false; body: ArtifactWriteRejection };

/**
 * Whether an upload declaring `artifact` may proceed: HTML artifact delivery must be configured and `sizeBytes`
 * within the embedded limit, both decided from one policy snapshot. A refusal is the 422 body.
 */
export const resolveEmbeddedArtifactUploadGate = (crowi: Crowi, sizeBytes: number): EmbeddedArtifactUploadGate => {
  const snapshot = resolveArtifactPolicySnapshot(crowi);
  const refuse = (failure: ArtifactWriteFailure): EmbeddedArtifactUploadGate => {
    debug('artifact upload rejected', { reason: failure.reason, ruleId: failure.ruleId });
    return { ok: false, body: artifactWriteRejectionBody(failure) };
  };
  if (!snapshot.writeEnabled) return refuse(AI_D03_DELIVERY_NOT_CONFIGURED);
  if (sizeBytes > embeddedArtifactMaxBytes(snapshot.maxBytes)) return refuse(AI_R01_BODY_TOO_LARGE);
  return { ok: true, snapshot };
};
