import type { ImportStepContext } from 'src/service/import/authority';
import type { AttachmentPlan, TargetId } from 'src/service/import/plan-types';
import {
  type AttachmentDisplayDerivative,
  buildDisplayDerivativeKey,
  DISPLAY_DERIVATIVE_MODES,
  type DisplayDerivativeExt,
  displayDerivativeKeyCandidates,
} from 'src/util/image-display-derivative';

/**
 * The reads and writes of one attachment import step. Every method takes the step context that was just checked
 * against the accepted plan and the run's claim, so no caller can name an id or a storage key of its own.
 */

export interface AttachmentRow {
  id: TargetId;
  pageId: TargetId;
  authorId: TargetId;
  filePath: string;
  fileName: string;
  originalName: string;
  fileFormat: string;
  fileSize: number;
  createdAt: string;
}

export type AttachmentReadResult = { kind: 'missing' } | { kind: 'invalid' } | { kind: 'present'; row: AttachmentRow };

export interface ImportAttachmentRepository {
  readonly storeIdentity: object;
  read(ctx: ImportStepContext): Promise<AttachmentReadResult>;
  putOriginal(ctx: ImportStepContext, sourcePath: string): Promise<void>;
  prepareDisplay(ctx: ImportStepContext, sourcePath: string): Promise<AttachmentDisplayDerivative>;
  insert(ctx: ImportStepContext, display: AttachmentDisplayDerivative): Promise<void>;
}

/** The plan, or a value derived from it, is not one this import may write. */
export class ImportAttachmentPlanValueError extends Error {
  readonly code = 'plan-value-invalid';

  constructor() {
    super('import attachment value is invalid');
    this.name = 'ImportAttachmentPlanValueError';
  }
}

/** Whether the planned keys are exactly the ones derived from the planned page and attachment ids. */
export function hasDerivedAttachmentKeys(entry: AttachmentPlan): boolean {
  if (entry.blobKey !== `attachment/${entry.pageId}/${entry.attachmentId}`) return false;
  const candidates = displayDerivativeKeyCandidates(entry.pageId, entry.attachmentId);
  return entry.derivativeKeys.length === candidates.length && candidates.every((key, i) => entry.derivativeKeys[i] === key);
}

const RESIZED_EXTENSIONS: ReadonlyMap<unknown, DisplayDerivativeExt> = new Map<unknown, DisplayDerivativeExt>([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
]);

/**
 * Whether a preview record names only the planned attachment's own keys. Delivery reads whatever key a row stores,
 * so this is the gate between a preview record and the row.
 */
export function isValidAttachmentDisplayDerivative(
  entry: Pick<AttachmentPlan, 'pageId' | 'attachmentId'>,
  display: Readonly<{ mode?: unknown; format?: unknown; filePath?: unknown }>,
): boolean {
  if (!(DISPLAY_DERIVATIVE_MODES as readonly unknown[]).includes(display.mode)) return false;
  if (display.mode !== 'resized') return display.filePath === undefined && display.format === undefined;
  const ext = RESIZED_EXTENSIONS.get(display.format);
  return ext !== undefined && display.filePath === buildDisplayDerivativeKey(entry.pageId, entry.attachmentId, ext);
}
