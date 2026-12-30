import { createHash, type Hash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { type FileHandle, lstat, open, opendir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { parseCanonicalJson, sha256Hex } from './canonical-json';
import { ImportBundleError } from './errors';
import { IMPORT_LIMITS } from './limits';
import { BundleOrderTracker } from './order';
import {
  assertRecord,
  assertSchema,
  type BlobDescriptor,
  BlobDescriptorSchema,
  BUNDLE_SCHEMA_VERSION,
  type BundleManifest,
  BundleManifestSchema,
  type Digest,
  type ImportRecord,
  type StreamDescriptor,
  StreamDescriptorSchema,
} from './schemas';
import { blobPath, STREAM_KINDS, type StreamKind, streamPath } from './source-ref';

export { blobPath, streamPath };

export const PREPARING_DIR = '.preparing';
export const PREPARING_FILES = ['blob.tmp', 'checkpoint.tmp', 'checkpoint.json', 'manifest.tmp'];

type ManifestName = 'manifest.json' | 'manifest.tmp';

export function toBundleError(error: unknown): ImportBundleError {
  // The original exception is dropped on purpose: its message carries paths.
  return error instanceof ImportBundleError ? error : new ImportBundleError('import.bundle.io');
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ImportBundleError('import.bundle.aborted');
}

/** `lstat` that reports a missing entry as `null`. */
export async function lstatIfPresent(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw toBundleError(error);
  }
}

export async function assertDirectory(path: string): Promise<void> {
  if (!(await lstatIfPresent(path))?.isDirectory()) throw new ImportBundleError('import.bundle.layout');
}

async function openRoot(dir: string): Promise<string> {
  const absolute = resolve(dir);
  const stats = await lstatIfPresent(absolute);
  if (!stats) throw new ImportBundleError('import.bundle.unsealed');
  if (!stats.isDirectory()) throw new ImportBundleError('import.bundle.layout');
  return realpath(absolute);
}

export async function openRegular(path: string): Promise<{ handle: FileHandle; size: number }> {
  if (!(await lstatIfPresent(path))?.isFile()) throw new ImportBundleError('import.bundle.layout');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw new ImportBundleError('import.bundle.layout');
    return { handle, size: stats.size };
  } catch (error) {
    await handle.close();
    throw toBundleError(error);
  }
}

/** Reads the first `length` bytes (or up to EOF) in `ioChunkBytes` slices. */
export async function* readChunks(handle: FileHandle, length: number, signal?: AbortSignal): AsyncGenerator<Buffer> {
  let position = 0;
  while (position < length) {
    throwIfAborted(signal);
    const buffer = Buffer.allocUnsafe(Math.min(IMPORT_LIMITS.ioChunkBytes, length - position));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) return;
    position += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

export async function updateHash(hash: Hash, handle: FileHandle, length: number, signal?: AbortSignal): Promise<number> {
  let total = 0;
  for await (const chunk of readChunks(handle, length, signal)) {
    hash.update(chunk);
    total += chunk.length;
  }
  return total;
}

/** The descriptor of one kind in a schema-checked list, which holds every kind in `STREAM_KINDS` order. */
export function descriptorOf<K extends StreamKind>(streams: readonly StreamDescriptor[], kind: K): StreamDescriptor & { kind: K } {
  return streams[STREAM_KINDS.indexOf(kind)] as StreamDescriptor & { kind: K };
}

export async function readWhole(handle: FileHandle, size: number, signal?: AbortSignal): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of readChunks(handle, size, signal)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

/** Where one record's line lies in its stream file. `length` excludes the trailing LF and both count bytes. */
export type RecordLocation = Readonly<{ offset: number; length: number; lineDigest: Digest }>;

type StreamRecord<K extends StreamKind> = Extract<ImportRecord, { kind: K }>;

/** The strict decode of one line, without its LF. */
function decodeLine<K extends StreamKind>(stream: K, bytes: Buffer): StreamRecord<K> {
  if (bytes.length === 0) throw new ImportBundleError('import.bundle.noncanonical');
  const value: unknown = parseCanonicalJson(bytes, IMPORT_LIMITS.lineBytes - 1);
  if ((value as { kind?: unknown } | null)?.kind !== stream) throw new ImportBundleError('import.bundle.invalid_schema', { field: 'kind' });
  assertRecord(stream, value);
  return value as StreamRecord<K>;
}

/**
 * Reads one stream. `prefix` reads only the first `descriptor.size` bytes of a
 * longer file, which is how a resumed writer checks what a checkpoint covers.
 */
async function* readStream<K extends StreamKind>(
  dir: string,
  descriptor: StreamDescriptor & { kind: K },
  prefix: boolean,
  signal?: AbortSignal,
): AsyncGenerator<{ record: StreamRecord<K>; offset: number; line: Buffer }> {
  const stream = descriptor.kind;
  let line = 0;
  let handle: FileHandle | undefined;
  try {
    assertSchema(StreamDescriptorSchema, descriptor);
    throwIfAborted(signal);
    const root = await openRoot(dir);
    await assertDirectory(join(root, 'records'));
    const file = await openRegular(join(root, streamPath(stream)));
    handle = file.handle;
    if (prefix ? file.size < descriptor.size : file.size !== descriptor.size) throw new ImportBundleError('import.bundle.size_mismatch');

    const hash = createHash('sha256');
    let total = 0;
    let pending: Buffer[] = [];
    let pendingLength = 0;
    let offset = 0;
    const tooLong = () => new ImportBundleError('import.bound.exceeded', { limit: IMPORT_LIMITS.lineBytes });
    // Reading one byte past a full stream notices a file that grew meanwhile.
    for await (const chunk of readChunks(handle, prefix ? descriptor.size : descriptor.size + 1, signal)) {
      hash.update(chunk);
      total += chunk.length;
      let start = 0;
      for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
        line += 1;
        const piece = chunk.subarray(start, end);
        if (pendingLength + piece.length + 1 > IMPORT_LIMITS.lineBytes) throw tooLong();
        const bytes = pendingLength === 0 ? piece : Buffer.concat([...pending, piece]);
        pending = [];
        pendingLength = 0;
        start = end + 1;
        yield { record: decodeLine(stream, bytes), offset, line: bytes };
        offset += bytes.length + 1;
      }
      if (start < chunk.length) {
        pending.push(chunk.subarray(start));
        pendingLength += chunk.length - start;
        if (pendingLength >= IMPORT_LIMITS.lineBytes) throw tooLong();
      }
    }
    if (total !== descriptor.size) throw new ImportBundleError('import.bundle.size_mismatch');
    if (pendingLength > 0) throw new ImportBundleError('import.bundle.noncanonical');
    if (line !== descriptor.count) throw new ImportBundleError('import.bundle.count_mismatch');
    if (hash.digest('hex') !== descriptor.sha256) throw new ImportBundleError('import.bundle.digest_mismatch');
  } catch (error) {
    const bundleError = toBundleError(error);
    throw new ImportBundleError(bundleError.code, { stream, ...(line > 0 && { line }), ...bundleError.context });
  } finally {
    await handle?.close();
  }
}

async function* recordsOf<K extends StreamKind>(
  dir: string,
  descriptor: StreamDescriptor & { kind: K },
  prefix: boolean,
  signal?: AbortSignal,
): AsyncGenerator<StreamRecord<K>> {
  for await (const { record } of readStream(dir, descriptor, prefix, signal)) yield record;
}

/** Records are provisional until the iteration ends normally. */
export function readRecords<K extends StreamKind>(
  dir: string,
  descriptor: StreamDescriptor & { kind: K },
  signal?: AbortSignal,
): AsyncIterable<StreamRecord<K>> {
  return recordsOf(dir, descriptor, false, signal);
}

export function readRecordPrefix<K extends StreamKind>(
  dir: string,
  descriptor: StreamDescriptor & { kind: K },
  signal?: AbortSignal,
): AsyncIterable<StreamRecord<K>> {
  return recordsOf(dir, descriptor, true, signal);
}

/** `readRecords` with the location of each line, under the same end-of-stream contract. */
export async function* readIndexedRecords<K extends StreamKind>(
  dir: string,
  descriptor: StreamDescriptor & { kind: K },
  signal?: AbortSignal,
): AsyncIterable<{ record: StreamRecord<K> } & RecordLocation> {
  for await (const { record, offset, line } of readStream(dir, descriptor, false, signal)) {
    yield { record, offset, length: line.length, lineDigest: sha256Hex(line) };
  }
}

/**
 * Reads one record at a location `readIndexedRecords` gave. The stream file must still have the descriptor's size and
 * the line its digest; nothing else of the stream is read.
 */
export async function readRecordRange<K extends StreamKind>(
  dir: string,
  descriptor: StreamDescriptor & { kind: K },
  location: RecordLocation,
  signal?: AbortSignal,
): Promise<StreamRecord<K>> {
  const stream = descriptor.kind;
  let handle: FileHandle | undefined;
  try {
    assertSchema(StreamDescriptorSchema, descriptor);
    throwIfAborted(signal);
    const { offset, length, lineDigest } = location;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length >= IMPORT_LIMITS.lineBytes) {
      throw new ImportBundleError('import.bundle.noncanonical');
    }
    const root = await openRoot(dir);
    await assertDirectory(join(root, 'records'));
    const file = await openRegular(join(root, streamPath(stream)));
    handle = file.handle;
    if (file.size !== descriptor.size || offset + length >= file.size) throw new ImportBundleError('import.bundle.size_mismatch');

    const bytes = Buffer.allocUnsafe(length + 1);
    let read = 0;
    while (read < bytes.length) {
      throwIfAborted(signal);
      const { bytesRead } = await handle.read(bytes, read, bytes.length - read, offset + read);
      if (bytesRead === 0) throw new ImportBundleError('import.bundle.size_mismatch');
      read += bytesRead;
    }
    if (bytes[length] !== 10) throw new ImportBundleError('import.bundle.noncanonical');
    const line = bytes.subarray(0, length);
    if (sha256Hex(line) !== lineDigest) throw new ImportBundleError('import.bundle.digest_mismatch');
    return decodeLine(stream, line);
  } catch (error) {
    const bundleError = toBundleError(error);
    throw new ImportBundleError(bundleError.code, { stream, ...bundleError.context });
  } finally {
    await handle?.close();
  }
}

/**
 * Feeds the revision and link streams to one tracker, keeping one link of
 * lookahead. The caller decides whether the last page group is complete.
 */
export async function replayRevisionOrder(
  tracker: BundleOrderTracker,
  revisions: AsyncIterable<Extract<ImportRecord, { kind: 'revision' }>>,
  linkRecords: AsyncIterable<Extract<ImportRecord, { kind: 'link' }>>,
): Promise<void> {
  const links = linkRecords[Symbol.asyncIterator]();
  try {
    let link = await links.next();
    for await (const revision of revisions) {
      tracker.accept(revision);
      while (!link.done && link.value.revision === revision.ref) {
        tracker.accept(link.value);
        link = await links.next();
      }
    }
    if (!link.done) throw new ImportBundleError('import.link.order', { stream: 'link', ref: link.value.ref });
  } finally {
    await links.return?.();
  }
}

export async function verifyBlob(dir: string, descriptor: BlobDescriptor, signal?: AbortSignal): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    assertSchema(BlobDescriptorSchema, descriptor);
    const context = { sha256: descriptor.sha256 };
    throwIfAborted(signal);
    const root = await openRoot(dir);
    const relative = blobPath(descriptor.sha256);
    const parts = relative.split('/');
    for (let i = 1; i < parts.length; i++) await assertDirectory(join(root, ...parts.slice(0, i)));
    const file = await openRegular(join(root, relative));
    handle = file.handle;
    if (file.size !== descriptor.size) throw new ImportBundleError('import.bundle.size_mismatch', context);
    const hash = createHash('sha256');
    if ((await updateHash(hash, handle, descriptor.size + 1, signal)) !== descriptor.size) {
      throw new ImportBundleError('import.bundle.size_mismatch', context);
    }
    if (hash.digest('hex') !== descriptor.sha256) throw new ImportBundleError('import.bundle.digest_mismatch', context);
  } catch (error) {
    throw toBundleError(error);
  } finally {
    await handle?.close();
  }
}

/** Calls `accept` for each entry and fails on the first one it refuses, without listing the rest. */
async function scanDirectory(path: string, accept: (name: string, stats: Stats) => boolean, signal?: AbortSignal): Promise<void> {
  await assertDirectory(path);
  for await (const entry of await opendir(path)) {
    throwIfAborted(signal);
    const stats = await lstat(join(path, entry.name));
    if (!accept(entry.name, stats)) throw new ImportBundleError('import.bundle.layout');
  }
}

async function checkLayout(root: string, manifest: BundleManifest, preparing: boolean, signal?: AbortSignal): Promise<void> {
  const missing = () => new ImportBundleError('import.bundle.layout');
  const top = new Set<string>();
  await scanDirectory(
    root,
    (name, stats) => {
      top.add(name);
      if (name === 'records' || name === 'blobs') return stats.isDirectory();
      if (preparing) return (name === 'manifest.tmp' && stats.isFile()) || (name === PREPARING_DIR && stats.isDirectory());
      return name === 'manifest.json' && stats.isFile();
    },
    signal,
  );
  if (!top.has('records') || !top.has('blobs') || (!preparing && !top.has('manifest.json'))) throw missing();

  const streamFiles = new Set(STREAM_KINDS.map((kind) => `${kind}.ndjson`));
  let streams = 0;
  await scanDirectory(
    join(root, 'records'),
    (name, stats) => {
      streams += 1;
      return streamFiles.has(name) && stats.isFile();
    },
    signal,
  );
  if (streams !== STREAM_KINDS.length) throw missing();

  const digests = new Set(manifest.blobs.map((blob) => blob.sha256));
  const shards = new Set(manifest.blobs.map((blob) => blob.sha256.slice(0, 2)));
  let hasSha256 = false;
  await scanDirectory(
    join(root, 'blobs'),
    (name, stats) => {
      hasSha256 = name === 'sha256' && stats.isDirectory();
      return hasSha256;
    },
    signal,
  );
  if (!hasSha256) throw missing();

  let seenShards = 0;
  let seenBlobs = 0;
  await scanDirectory(
    join(root, 'blobs', 'sha256'),
    (name, stats) => {
      seenShards += 1;
      return shards.has(name) && stats.isDirectory();
    },
    signal,
  );
  if (seenShards !== shards.size) throw missing();
  for (const shard of shards) {
    await scanDirectory(
      join(root, 'blobs', 'sha256', shard),
      (name, stats) => {
        seenBlobs += 1;
        return name.startsWith(shard) && digests.has(name) && stats.isFile();
      },
      signal,
    );
  }
  if (seenBlobs !== digests.size) throw missing();

  if (preparing && top.has(PREPARING_DIR)) {
    await scanDirectory(join(root, PREPARING_DIR), (name, stats) => PREPARING_FILES.includes(name) && stats.isFile(), signal);
  }
}

async function readManifestFile(dir: string, name: ManifestName, signal?: AbortSignal): Promise<{ manifest: BundleManifest; bundleDigest: Digest }> {
  let handle: FileHandle | undefined;
  try {
    throwIfAborted(signal);
    const root = await openRoot(dir);
    if (!(await lstatIfPresent(join(root, name)))) throw new ImportBundleError('import.bundle.unsealed');
    const file = await openRegular(join(root, name));
    handle = file.handle;
    if (file.size > IMPORT_LIMITS.manifestBytes) throw new ImportBundleError('import.bound.exceeded', { limit: IMPORT_LIMITS.manifestBytes });
    const bytes = await readWhole(handle, file.size, signal);
    if (bytes.length !== file.size) throw new ImportBundleError('import.bundle.size_mismatch');
    if (bytes.at(-1) !== 10) throw new ImportBundleError('import.bundle.noncanonical');
    const value: unknown = parseCanonicalJson(bytes.subarray(0, -1), IMPORT_LIMITS.manifestBytes - 1, IMPORT_LIMITS.manifestJsonNodes);

    // Judged before the schema, so a newer bundle is named as such.
    const header = (value ?? {}) as { schemaVersion?: unknown; requiredFeatures?: unknown };
    if (typeof header.schemaVersion === 'string' && header.schemaVersion !== BUNDLE_SCHEMA_VERSION) {
      throw new ImportBundleError('import.bundle.unsupported_schema_version', { field: 'schemaVersion' });
    }
    if (Array.isArray(header.requiredFeatures) && header.requiredFeatures.some((feature) => typeof feature === 'string')) {
      throw new ImportBundleError('import.bundle.unknown_required_feature', { field: 'requiredFeatures' });
    }
    assertSchema<BundleManifest>(BundleManifestSchema, value);
    await checkLayout(root, value, name === 'manifest.tmp', signal);
    return { manifest: value, bundleDigest: sha256Hex(bytes) };
  } catch (error) {
    throw toBundleError(error);
  } finally {
    await handle?.close();
  }
}

export function readManifest(dir: string, signal?: AbortSignal): Promise<{ manifest: BundleManifest; bundleDigest: Digest }> {
  return readManifestFile(dir, 'manifest.json', signal);
}

/** The same checks on a manifest that a seal wrote but did not publish. */
export function readCandidateManifest(dir: string, signal?: AbortSignal): Promise<{ manifest: BundleManifest; bundleDigest: Digest }> {
  return readManifestFile(dir, 'manifest.tmp', signal);
}

export async function verifyBundleFiles(dir: string, manifest: BundleManifest, options: { preparing: boolean; signal?: AbortSignal }): Promise<void> {
  const { preparing, signal } = options;
  try {
    assertSchema(BundleManifestSchema, manifest);
    throwIfAborted(signal);
    const root = await openRoot(dir);
    await checkLayout(root, manifest, preparing, signal);
    const tracker = new BundleOrderTracker();
    await replayRevisionOrder(
      tracker,
      readRecords(root, descriptorOf(manifest.streams, 'revision'), signal),
      readRecords(root, descriptorOf(manifest.streams, 'link'), signal),
    );
    tracker.finish();
    for (const kind of STREAM_KINDS) {
      if (kind === 'revision' || kind === 'link') continue;
      for await (const _record of readRecords(root, descriptorOf(manifest.streams, kind), signal));
    }
    for (const blob of manifest.blobs) await verifyBlob(root, blob, signal);
    throwIfAborted(signal);
  } catch (error) {
    throw toBundleError(error);
  }
}
