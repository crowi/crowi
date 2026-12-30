import crypto from 'crypto';
import Debug from 'debug';
import { Document, Model, model, Schema, Types } from 'mongoose';
import Crowi from 'src/crowi';
import { attachmentFileUrl } from 'src/util/attachment-file-url';
import FileUploader from 'src/util/file-uploader';
import {
  type AttachmentDerivatives,
  type AttachmentDisplayDerivative,
  DISPLAY_DERIVATIVE_MIME_TYPES,
  DISPLAY_DERIVATIVE_MODES,
  DISPLAY_DERIVATIVE_REASONS,
  DISPLAY_DERIVATIVE_RECIPE_VERSION,
  displayDerivativeKeyCandidates,
} from 'src/util/image-display-derivative';

export type { AttachmentDerivatives, AttachmentDisplayDerivative };

export interface AttachmentDocument extends Document {
  _id: Types.ObjectId;
  page: Types.ObjectId;
  creator: Types.ObjectId;
  filePath: string;
  fileName: string;
  originalName: string;
  fileFormat: string;
  fileSize: number;
  createdAt: Date;
  /**
   * feature-image-derivative-optimization Phase 1 — best-effort display
   * derivatives (currently just `display`). Absent entirely on
   * legacy/not-yet-evaluated attachments — treat that as a 5th state
   * distinct from every `mode`, and fall back to `filePath` (original).
   * Never `required` — additive, backward-compatible with existing rows.
   */
  derivatives?: AttachmentDerivatives;
  /**
   * Set only by an upload that declared `artifact` and passed ingest. It is the sole evidence that the stored bytes
   * may be delivered as an embedded artifact; absent on every other row.
   */
  artifact?: { ingestedAt: Date };

  // virtual
  fileUrl: string;

  // dynamic field
  url: string;
}

export interface AttachmentModel extends Model<AttachmentDocument> {
  getListByPageId(id: Types.ObjectId): Promise<AttachmentDocument[]>;
  guessExtByFileType(fileType: string): string;
  createAttachmentFilePath(pageId: Types.ObjectId, fileName: string, fileType: string): string;
  removeAttachmentsByPageId(pageId: Types.ObjectId): any;
  /**
   * The removal a joint hard delete drives after its Page delete was adopted: storage first, then the row, in batches,
   * so a row whose files could not all be removed stays for the next attempt. Resolves to how many rows remain.
   */
  removeAttachmentsDurablyByPageId(pageId: Types.ObjectId): Promise<number>;
  findDeliveryFile(attachment: AttachmentDocument, forceUpdate?: boolean): any;
  removeAttachment(attachment: AttachmentDocument): any;
}

export default (crowi: Crowi) => {
  const debug = Debug('crowi:models:attachment');
  const fileUploader = FileUploader(crowi);

  function generateFileHash(fileName) {
    const hasher = crypto.createHash('md5');
    hasher.update(fileName);

    return hasher.digest('hex');
  }

  // feature-image-derivative-optimization Phase 1 — every enum here is
  // sourced from `image-display-derivative.ts` (the generator's own
  // classification tables), not hand-duplicated, so the storage layer
  // rejects anything the generator could never actually produce (a typo'd
  // `reason`, a `format` that isn't one of the 3 fixed MIME strings, a
  // `recipeVersion` other than the current literal) instead of silently
  // accepting an arbitrary Number/String.
  const attachmentDisplayDerivativeSchema = new Schema<AttachmentDisplayDerivative>(
    {
      recipeVersion: { type: Number, required: true, enum: [DISPLAY_DERIVATIVE_RECIPE_VERSION] },
      mode: { type: String, required: true, enum: DISPLAY_DERIVATIVE_MODES },
      reason: { type: String, enum: DISPLAY_DERIVATIVE_REASONS },
      // Only set when mode === 'resized' — the derivative object's storage key.
      filePath: { type: String },
      // MIME type string (e.g. `image/jpeg`), NOT a sharp decoder identifier — see image-display-derivative.ts.
      format: { type: String, enum: DISPLAY_DERIVATIVE_MIME_TYPES },
      width: { type: Number },
      height: { type: Number },
      size: { type: Number },
      generatedAt: { type: Date, required: true },
    },
    { _id: false },
  );

  const attachmentDerivativesSchema = new Schema<AttachmentDerivatives>(
    {
      display: { type: attachmentDisplayDerivativeSchema, default: undefined },
    },
    { _id: false },
  );

  const attachmentSchema = new Schema<AttachmentDocument, AttachmentModel>(
    {
      page: { type: Schema.Types.ObjectId, ref: 'Page', index: true },
      creator: { type: Schema.Types.ObjectId, ref: 'User', index: true },
      filePath: { type: String, required: true },
      fileName: { type: String, required: true },
      originalName: { type: String },
      fileFormat: { type: String, required: true },
      fileSize: { type: Number, default: 0 },
      createdAt: { type: Date, default: Date.now },
      derivatives: { type: attachmentDerivativesSchema, default: undefined },
      artifact: { type: new Schema({ ingestedAt: { type: Date, required: true } }, { _id: false }), default: undefined },
    },
    {
      toJSON: {
        virtuals: true,
      },
    },
  );

  attachmentSchema.virtual('fileUrl').get(function (this: AttachmentDocument) {
    // Streamed via the Hono handler at `packages/api/src/hono/handlers/attachment.ts`.
    // The legacy `/files/:id` route now 302-redirects here for back-compat
    // with body URLs persisted before the migration.
    return attachmentFileUrl(String(this._id));
  });

  attachmentSchema.statics.getListByPageId = function (id) {
    return Attachment.find({ page: id }).sort({ updatedAt: 1 }).populate('creator').exec();
  };

  attachmentSchema.statics.guessExtByFileType = function (fileType) {
    let ext = '';
    const isImage = fileType.match(/^image\/(.+)/i);

    if (isImage) {
      ext = isImage[1].toLowerCase();
    }

    return ext;
  };

  attachmentSchema.statics.createAttachmentFilePath = function (pageId, fileName, fileType) {
    let ext = '';
    const fnExt = fileName.match(/(.*)(?:\.([^.]+$))/);

    if (fnExt) {
      ext = '.' + fnExt[2];
    } else {
      ext = Attachment.guessExtByFileType(fileType);
      if (ext !== '') {
        ext = '.' + ext;
      }
    }

    return 'attachment/' + pageId + '/' + generateFileHash(fileName) + ext;
  };

  attachmentSchema.statics.removeAttachmentsByPageId = async function (pageId) {
    const attachments = await Attachment.getListByPageId(pageId);
    await Promise.all(attachments.map((attachment) => Attachment.removeAttachment(attachment)));

    return attachments;
  };

  const DURABLE_REMOVAL_BATCH = 100;

  attachmentSchema.statics.removeAttachmentsDurablyByPageId = async function (pageId: Types.ObjectId): Promise<number> {
    let remaining = 0;
    let after: Types.ObjectId | null = null;
    for (;;) {
      const filter: Record<string, unknown> = { page: pageId };
      if (after) filter._id = { $gt: after };
      const batch = (await Attachment.find(filter).sort({ _id: 1 }).limit(DURABLE_REMOVAL_BATCH).exec()) as AttachmentDocument[];
      for (const attachment of batch) {
        // The original, the published display key and every deterministic derivative candidate, each acknowledged
        // (a file already gone counts as removed) before the row goes — a row is never dropped over a file still stored.
        const keys = new Set<string>([attachment.filePath, ...displayDerivativeKeyCandidates(attachment.page, attachment._id)]);
        const publishedKey = attachment.derivatives?.display?.filePath;
        if (publishedKey) keys.add(publishedKey);
        const results = await Promise.allSettled([...keys].map((key) => fileUploader.deleteFile(attachment._id, key)));
        if (results.some((result) => result.status === 'rejected')) {
          debug('durable attachment removal kept row %s: a storage delete failed', String(attachment._id));
          remaining += 1;
          continue;
        }
        await Attachment.deleteOne({ _id: attachment._id }).exec();
      }
      if (batch.length < DURABLE_REMOVAL_BATCH) return remaining;
      after = batch[batch.length - 1]._id;
    }
  };

  attachmentSchema.statics.findDeliveryFile = function (attachment, forceUpdate) {
    // TODO
    forceUpdate = forceUpdate || false;

    return fileUploader.findDeliveryFile(attachment._id, attachment.filePath);
  };

  // feature-image-derivative-optimization spec §10 — `findOneAndDelete`
  // makes the row-delete and the "final snapshot" read a single atomic
  // Mongo operation, so a `derivatives.display` published by a concurrent
  // generator moments before this call is reliably captured (unlike
  // trusting the caller-supplied `attachment` argument, which may have
  // been read before that publish). Row delete stays FIRST and original
  // delete failure still surfaces as a thrown error afterwards — the
  // `DELETE /api/attachments/:id` contract (500 on original-delete
  // failure) is unchanged.
  attachmentSchema.statics.removeAttachment = async function (attachment) {
    const deleted = (await Attachment.findOneAndDelete({ _id: attachment._id })) as AttachmentDocument | null;
    if (!deleted) {
      // Already removed by a concurrent call (or never existed) — idempotent no-op.
      return;
    }

    let originalDeleteError: unknown;
    try {
      await fileUploader.deleteFile(deleted._id, deleted.filePath);
    } catch (err) {
      originalDeleteError = err;
    }

    // Always attempt derivative cleanup, regardless of whether the original
    // delete above succeeded — union of (a) the publish-recorded display
    // key (if any) and (b) the deterministic v1 key candidates
    // (jpg/png/webp). (b) alone catches a "put succeeded, publish never
    // ran" orphan (spec §7 end / §10 case D), which (a) can't see because
    // `derivatives.display` was never set. `deleteFile` is idempotent, so
    // sweeping all candidates unconditionally is safe.
    const derivativeKeys = new Set<string>(displayDerivativeKeyCandidates(deleted.page, deleted._id));
    const publishedKey = deleted.derivatives?.display?.filePath;
    if (publishedKey) derivativeKeys.add(publishedKey);

    await Promise.all(
      [...derivativeKeys].map((key) =>
        fileUploader.deleteFile(deleted._id, key).catch((err) => {
          debug('best-effort derivative delete failed during removeAttachment for %s: %s', key, err instanceof Error ? err.message : String(err));
        }),
      ),
    );

    if (originalDeleteError) throw originalDeleteError;
  };

  const Attachment = model<AttachmentDocument, AttachmentModel>('Attachment', attachmentSchema);

  return Attachment;
};
