/**
 * The attachment provider of the import target plan: which files of the sealed bundle the upload rules of the target
 * take, and which they refuse. It reads the attachment stream only; no bytes, database or storage.
 */
import { type AttachmentRecord, type BundleRef, type Digest, type LinkRecord, readRecords, STREAM_KINDS } from '@crowi/import-contract';
import { checkAttachmentUpload, isUploadAllowedMime } from 'src/util/attachment-upload-policy';
import { deriveImportAttachmentKeys, importRecordDigest, sortByRef } from './plan-allocation';
import {
  type AttachmentContribution,
  type AttachmentPreparation,
  type AttachmentRefusalReason,
  type Contribution,
  computePlanDecisionScopeDigest,
  ImportPlanSchema,
  type PreparationInput,
  type RefusedAttachment,
} from './plan-types';

export type AttachmentVerdictInput = Pick<AttachmentRecord, 'ref' | 'page' | 'filename' | 'declaredMime' | 'size' | 'sha256'>;

/** The same rules as an ordinary upload. */
const judge = (record: AttachmentVerdictInput, maxBytes: number) =>
  checkAttachmentUpload({ name: record.filename, declared: record.declaredMime ?? '' }, record.size, maxBytes);

/**
 * Why the upload rules refuse one record, or null when they take it. The plan provider and the comparison of a plan with
 * its bundle share it, so that both derive the same excluded set.
 */
export function refuseImportAttachment(bundleDigest: Digest, record: AttachmentVerdictInput, maxBytes: number): Omit<RefusedAttachment, 'fileName'> | null {
  const { effectiveMime, mimeAllowed, sizeAllowed } = judge(record, maxBytes);
  if (mimeAllowed && sizeAllowed) return null;
  const { ref, page: pageRef, size, sha256 } = record;
  const reasons: AttachmentRefusalReason[] = [...(mimeAllowed ? [] : ['disallowed-mime' as const]), ...(sizeAllowed ? [] : ['too-large' as const])];
  const scopeDigest = computePlanDecisionScopeDigest(bundleDigest, 'attachment', ref, 'leave-out', [pageRef, size, sha256, effectiveMime, maxBytes, reasons]);
  return { ref, pageRef, reasons, size, maxBytes, scopeDigest };
}

/** Whether a link record points at a file that is left out. */
export const pointsAtLeftOut = (link: LinkRecord | undefined, leftOut: Readonly<{ has(ref: BundleRef): boolean }>): boolean =>
  link?.classification.type === 'source' && leftOut.has(link.classification.ref);

export async function planImportAttachments(input: PreparationInput): Promise<Contribution<AttachmentPreparation>> {
  const { dir, manifest, bundleDigest, signal } = input.bundle;
  const { maxBytes } = (input.mode === 'plan' ? input.draft : input.accepted).target.upload;
  const attachments: AttachmentContribution[] = [];
  const refused: RefusedAttachment[] = [];
  const stream = manifest.streams[STREAM_KINDS.indexOf('attachment')] as (typeof manifest.streams)[number] & { kind: 'attachment' };
  for await (const record of readRecords(dir, stream, signal)) {
    const { ref, size, sha256 } = record;
    // Only the names are used, which depend on neither id.
    const { fileName, originalName } = deriveImportAttachmentKeys({
      pageId: '0'.repeat(24),
      attachmentId: '0'.repeat(24),
      filename: record.filename,
      sourceRefDigest: importRecordDigest(manifest.source, ref),
    });
    const refusal = refuseImportAttachment(bundleDigest, record, maxBytes);
    if (refusal) refused.push({ ...refusal, fileName });
    else attachments.push({ ref, effectiveMime: judge(record, maxBytes).effectiveMime, size, sha256, fileName, originalName });
  }
  return { kind: 'complete', value: { attachments: sortByRef(attachments), refused: sortByRef(refused) } };
}

export function parseAttachmentContributions(value: unknown): AttachmentContribution[] {
  const contributions = ImportPlanSchema.shape.preparation.shape.attachments.parse(value);
  const refs = new Set<string>();
  for (const { ref, effectiveMime, fileName, originalName } of contributions) {
    if (!isUploadAllowedMime(effectiveMime) || refs.has(ref) || fileName === '' || fileName !== originalName) {
      throw new Error('invalid attachment contribution');
    }
    refs.add(ref);
  }
  return contributions;
}
