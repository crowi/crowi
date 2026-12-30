import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { type BundleManifest, blobPath } from '@crowi/import-contract';
import {
  type AttachmentRow,
  hasDerivedAttachmentKeys,
  ImportAttachmentPlanValueError,
  type ImportAttachmentRepository,
} from 'src/repository/import-attachment-repository';
import { checkAttachmentUpload } from 'src/util/attachment-upload-policy';
import { createLogger } from 'src/util/logger';
import { assertImportStep, type ImportAuthority, ImportAuthorityError, type ImportStepContext, readImportStepContext } from './authority';
import type { ImportStepCode, ImportStepIdentity, ImportStepMode, ImportStepResult } from './people-roles';
import type { AttachmentPlan, BundleInput } from './plan-types';

/**
 * Stores one planned attachment before its page is published: the original, then the preview, then the row. The row
 * is the record of completion, so a run that stopped part way puts the same bytes to the same keys again.
 */

export type PlannedAttachment = ImportStepIdentity & Readonly<{ kind: 'attachment.store'; attachment: Readonly<AttachmentPlan> }>;

/** The bundle does not hold the bytes the plan was made from. */
class BundleDamagedError extends Error {}

const blobSizes = new WeakMap<BundleManifest, ReadonlyMap<string, number>>();

function blobSizeOf(manifest: BundleManifest, sha256: string): number | undefined {
  let sizes = blobSizes.get(manifest);
  if (!sizes) {
    sizes = new Map(manifest.blobs.map((blob) => [blob.sha256, blob.size]));
    blobSizes.set(manifest, sizes);
  }
  return sizes.get(sha256);
}

/** A missing blob, a symlink or anything but a regular file is damage; any other failure to open is the machine's. */
async function openBlob(path: string) {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    // Non-blocking so that a FIFO put in the blob's place cannot hang the run; it has no effect on a regular file.
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ELOOP' || code === 'ENOTDIR') throw new BundleDamagedError();
    throw err;
  }
  try {
    if (!(await handle.stat()).isFile()) throw new BundleDamagedError();
  } catch (err) {
    await handle.close();
    throw err;
  }
  return handle;
}

/**
 * Copies the planned blob into a private temp file while checking its size and SHA-256, so what is stored is what was
 * checked even if the bundle changes underneath. The source file name never becomes a path.
 */
export async function stageVerifiedAttachmentBlob(
  bundle: BundleInput,
  entry: AttachmentPlan,
  tmpDir: string,
): Promise<{ sourcePath: string; cleanup: () => Promise<void> }> {
  if (blobSizeOf(bundle.manifest, entry.sha256) !== entry.size) throw new BundleDamagedError();
  const handle = await openBlob(join(bundle.dir, blobPath(entry.sha256)));
  const source = handle.createReadStream();
  try {
    await mkdir(tmpDir, { recursive: true });
    const dir = await mkdtemp(join(tmpDir, 'import-attachment-'));
    const cleanup = () => rm(dir, { recursive: true, force: true });
    try {
      const sourcePath = join(dir, 'blob');
      const hash = createHash('sha256');
      let size = 0;
      const verify = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          size += chunk.length;
          if (size > entry.size) return done(new BundleDamagedError());
          hash.update(chunk);
          done(null, chunk);
        },
      });
      const target = await open(sourcePath, 'wx', 0o600);
      await pipeline(source, verify, target.createWriteStream(), { signal: bundle.signal });
      if (size !== entry.size || hash.digest('hex') !== entry.sha256) throw new BundleDamagedError();
      return { sourcePath, cleanup };
    } catch (err) {
      await cleanup();
      throw err;
    }
  } finally {
    source.destroy();
  }
}

type Stop = { stop: 'conflict' | 'recovery-required'; code: ImportStepCode };
const conflict = (code: ImportStepCode): Stop => ({ stop: 'conflict', code });
const recovery = (code: ImportStepCode): Stop => ({ stop: 'recovery-required', code });

const matchesEntry = (row: AttachmentRow, entry: AttachmentPlan): boolean =>
  row.id === entry.attachmentId &&
  row.pageId === entry.pageId &&
  row.authorId === entry.authorId &&
  row.filePath === entry.blobKey &&
  row.fileName === entry.fileName &&
  row.originalName === entry.originalName &&
  row.fileFormat === entry.effectiveMime &&
  row.fileSize === entry.size &&
  Date.parse(row.createdAt) === Date.parse(entry.createdAt);

/** The stored row against the plan: absent, the planned one, or something else under the planned id. */
async function observe(repository: ImportAttachmentRepository, context: ImportStepContext, entry: AttachmentPlan): Promise<'missing' | 'matches' | 'differs'> {
  const read = await repository.read(context);
  if (read.kind === 'missing') return 'missing';
  return read.kind === 'present' && matchesEntry(read.row, entry) ? 'matches' : 'differs';
}

async function storeAttachment(authority: ImportAuthority, step: PlannedAttachment, mode: ImportStepMode): Promise<Stop | { wrote: boolean }> {
  const context = await assertImportStep(authority, step, mode);
  const info = readImportStepContext(context);
  const { attachmentRepository: repository, bundle, upload, tmpDir } = info.session;
  const entry = (info.step as PlannedAttachment).attachment;
  if (!hasDerivedAttachmentKeys(entry)) return conflict('plan-value-invalid');

  const state = await observe(repository, context, entry);
  if (state === 'differs') return conflict('target-changed');
  if (state === 'matches') return { wrote: false };
  if (step.index < info.completedSteps) return conflict('target-missing');
  if (!info.writable) return recovery('target-missing');

  const { mimeAllowed, sizeAllowed } = checkAttachmentUpload({ effective: entry.effectiveMime }, entry.size, upload.maxBytes);
  if (!mimeAllowed || !sizeAllowed || !upload.allowedMime.includes(entry.effectiveMime)) return conflict('plan-value-invalid');

  const staged = await stageVerifiedAttachmentBlob(bundle, entry, tmpDir);
  try {
    await repository.putOriginal(context, staged.sourcePath);
    await repository.insert(context, await repository.prepareDisplay(context, staged.sourcePath));
    const stored = await observe(repository, context, entry);
    if (stored === 'missing') return recovery('target-missing');
    return stored === 'matches' ? { wrote: true } : conflict('target-changed');
  } finally {
    await staged.cleanup();
  }
}

export async function executeAttachmentStep(step: PlannedAttachment, authority: ImportAuthority, mode: ImportStepMode): Promise<ImportStepResult> {
  const targetId = step.attachment.attachmentId;
  let outcome: Stop | { wrote: boolean };
  try {
    outcome = await storeAttachment(authority, step, mode);
  } catch (err) {
    if (err instanceof ImportAuthorityError) outcome = conflict('authority-invalid');
    else if (err instanceof ImportAttachmentPlanValueError) outcome = conflict('plan-value-invalid');
    else if (err instanceof BundleDamagedError) outcome = conflict('bundle-damaged');
    // Never the message or stack: they can quote a file name, a path or a storage setting.
    else outcome = recovery('storage-error');
  }
  if (!('stop' in outcome)) return { kind: outcome.wrote ? 'applied' : 'already-applied', targetId };
  createLogger('crowi:service:import').warn('import step stopped', { index: step.index, kind: step.kind, code: outcome.code, targetId });
  return { kind: outcome.stop, code: outcome.code, targetId };
}
