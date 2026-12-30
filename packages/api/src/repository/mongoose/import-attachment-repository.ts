import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import {
  type AttachmentReadResult,
  hasDerivedAttachmentKeys,
  ImportAttachmentPlanValueError,
  type ImportAttachmentRepository,
  isValidAttachmentDisplayDerivative,
} from 'src/repository/import-attachment-repository';
import type { PlannedAttachment } from 'src/service/import/attachments';
import {
  assertWritableImportStep,
  ImportAuthorityError,
  type ImportStepContext,
  type ImportStepInfo,
  readImportStepContext,
} from 'src/service/import/authority';
import type { AttachmentPlan } from 'src/service/import/plan-types';
import FileUploader from 'src/util/file-uploader';
import { DISPLAY_DERIVATIVE_RECIPE_VERSION, generateAndStoreDisplayDerivative } from 'src/util/image-display-derivative';

const ROW_FIELDS = ['_id', 'page', 'creator', 'filePath', 'fileName', 'originalName', 'fileFormat', 'fileSize', 'createdAt'] as const;

/** Judges the stored values themselves: hydrating would fill a missing size or date with a default and cast the rest. */
function judgeRow(raw: Record<string, unknown>): AttachmentReadResult {
  const { _id, page, creator, filePath, fileName, originalName, fileFormat, fileSize, createdAt } = raw;
  if (!ROW_FIELDS.every((field) => Object.hasOwn(raw, field))) return { kind: 'invalid' };
  if (!(_id instanceof Types.ObjectId && page instanceof Types.ObjectId && creator instanceof Types.ObjectId)) return { kind: 'invalid' };
  if (typeof filePath !== 'string' || typeof fileName !== 'string' || typeof originalName !== 'string' || typeof fileFormat !== 'string') {
    return { kind: 'invalid' };
  }
  if (typeof fileSize !== 'number' || !Number.isSafeInteger(fileSize) || fileSize < 0) return { kind: 'invalid' };
  if (!(createdAt instanceof Date) || Number.isNaN(createdAt.getTime())) return { kind: 'invalid' };
  return {
    kind: 'present',
    row: {
      id: _id.toHexString(),
      pageId: page.toHexString(),
      authorId: creator.toHexString(),
      filePath,
      fileName,
      originalName,
      fileFormat,
      fileSize,
      createdAt: createdAt.toISOString(),
    },
  };
}

export function createImportAttachmentRepository(crowi: Crowi, storeIdentity: object): ImportAttachmentRepository {
  const attachments = () => crowi.model('Attachment');

  const entryOf = (info: ImportStepInfo): AttachmentPlan => {
    if (info.session.storeIdentity !== storeIdentity || info.step.kind !== 'attachment.store') throw new ImportAuthorityError();
    return (info.step as PlannedAttachment).attachment;
  };
  const writableEntry = async (ctx: ImportStepContext) => entryOf(await assertWritableImportStep(ctx));

  return {
    storeIdentity,

    async read(ctx) {
      const entry = entryOf(readImportStepContext(ctx));
      const raw = await attachments().findById(entry.attachmentId).select(ROW_FIELDS.join(' ')).read('primary').lean().exec();
      return raw === null ? { kind: 'missing' } : judgeRow(raw as unknown as Record<string, unknown>);
    },

    async putOriginal(ctx, sourcePath) {
      const entry = await writableEntry(ctx);
      if (!hasDerivedAttachmentKeys(entry)) throw new ImportAttachmentPlanValueError();
      const stored = await FileUploader(crowi).uploadFile(entry.blobKey, entry.effectiveMime, sourcePath);
      if (stored.key !== entry.blobKey) throw new Error('storage returned another key');
    },

    async prepareDisplay(ctx, sourcePath) {
      const { pageId, attachmentId } = await writableEntry(ctx);
      try {
        return await generateAndStoreDisplayDerivative({ crowi, pageId, attachmentId, sourcePath });
      } catch {
        return { recipeVersion: DISPLAY_DERIVATIVE_RECIPE_VERSION, mode: 'failed', reason: 'unknown-error', generatedAt: new Date() };
      }
    },

    async insert(ctx, display) {
      const entry = await writableEntry(ctx);
      if (!hasDerivedAttachmentKeys(entry) || !isValidAttachmentDisplayDerivative(entry, display)) throw new ImportAttachmentPlanValueError();
      await attachments().create({
        _id: new Types.ObjectId(entry.attachmentId),
        page: new Types.ObjectId(entry.pageId),
        creator: new Types.ObjectId(entry.authorId),
        filePath: entry.blobKey,
        fileName: entry.fileName,
        originalName: entry.originalName,
        fileFormat: entry.effectiveMime,
        fileSize: entry.size,
        createdAt: new Date(entry.createdAt),
        derivatives: { display },
      });
    },
  };
}
