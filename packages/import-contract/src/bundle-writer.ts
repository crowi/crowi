import { createHash, type Hash } from 'node:crypto';
import { constants, renameSync } from 'node:fs';
import { type FileHandle, mkdir, open, readdir, realpath, rename, rm, rmdir, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import {
  assertDirectory,
  descriptorOf,
  lstatIfPresent,
  openRegular,
  PREPARING_DIR,
  PREPARING_FILES,
  readCandidateManifest,
  readChunks,
  readRecordPrefix,
  readWhole,
  replayRevisionOrder,
  throwIfAborted,
  toBundleError,
  updateHash,
  verifyBlob,
  verifyBundleFiles,
} from './bundle-files';
import { canonicalJson, type JsonValue, measureJson, parseCanonicalJson, sha256Hex } from './canonical-json';
import { ImportBundleError, type ImportBundleErrorCode } from './errors';
import { IMPORT_LIMITS } from './limits';
import { BundleOrderTracker } from './order';
import {
  assertRecord,
  assertSchema,
  type BlobDescriptor,
  BUNDLE_SCHEMA_VERSION,
  type BundleCompletion,
  BundleCompletionSchema,
  type BundleManifest,
  type BundleManifestInput,
  BundleManifestInputSchema,
  BundleManifestSchema,
  type Digest,
  type ImportCheckpoint,
  ImportCheckpointSchema,
  type ImportRecord,
  PreparationCheckpointSchema,
  type StreamDescriptor,
  selectionDigestOf,
} from './schemas';
import { blobPath, STREAM_KINDS, type StreamKind, streamPath } from './source-ref';

export interface BundleWriterOptions {
  resume?: boolean;
  signal?: AbortSignal;
}

export type ImportBlobInput = AsyncIterable<Uint8Array>;

export interface ImportCheckpointAck {
  acknowledgedCheckpoints: number;
  counts: Record<StreamKind, number>;
}

export type BundleCandidateValidator = (candidate: {
  dir: string;
  manifest: Readonly<BundleManifest>;
  bundleDigest: Digest;
  signal?: AbortSignal;
}) => Promise<void>;

export interface SealedBundle {
  manifest: BundleManifest;
  bundleDigest: Digest;
}

/**
 * Lower bound of the manifest being built, so an extraction stops as soon as it
 * cannot fit instead of only at seal.
 */
export class ManifestBudget {
  constructor(
    private bytes = 0,
    private nodes = 0,
  ) {}

  addBlob(descriptor: BlobDescriptor): void {
    const size = measureJson(descriptor, IMPORT_LIMITS.manifestBytes, IMPORT_LIMITS.manifestJsonNodes);
    // One separating comma per array element.
    this.bytes += size.bytes + 1;
    this.nodes += size.nodes;
    if (this.bytes > IMPORT_LIMITS.manifestBytes) throw new ImportBundleError('import.bound.exceeded', { limit: IMPORT_LIMITS.manifestBytes });
    if (this.nodes > IMPORT_LIMITS.manifestJsonNodes) {
      throw new ImportBundleError('import.bound.exceeded', { limit: IMPORT_LIMITS.manifestJsonNodes });
    }
  }
}

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const APPEND = constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW;
const SHA256_DIR = join('blobs', 'sha256');

const layoutError = () => new ImportBundleError('import.bundle.layout');
const checkpointInvalid = () => new ImportBundleError('import.checkpoint.invalid');

/** Refuses a symlink or an entry that group or others can reach. */
async function assertProtected(path: string, type: 'file' | 'directory'): Promise<void> {
  const stats = await lstatIfPresent(path);
  if (!stats || !(type === 'file' ? stats.isFile() : stats.isDirectory()) || (stats.mode & 0o077) !== 0) throw layoutError();
}

export async function syncDirectory(path: string): Promise<void> {
  const handle = await open(path, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function makeDirectory(path: string): Promise<void> {
  try {
    await mkdir(path, { mode: DIR_MODE });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  await assertProtected(path, 'directory');
}

async function writeFully(handle: FileHandle, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
  let offset = 0;
  while (offset < bytes.length) {
    throwIfAborted(signal);
    const length = Math.min(IMPORT_LIMITS.ioChunkBytes, bytes.length - offset);
    const { bytesWritten } = await handle.write(bytes, offset, length, null);
    if (bytesWritten === 0) throw new ImportBundleError('import.bundle.io');
    offset += bytesWritten;
  }
}

async function writeNewFile(path: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void> {
  const handle = await open(path, 'wx', FILE_MODE);
  try {
    await writeFully(handle, bytes, signal);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Rejects as soon as the signal fires, even while the source never settles. */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((done, failed) => {
    const onAbort = () => failed(new ImportBundleError('import.bundle.aborted'));
    if (signal.aborted) onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        done(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        failed(error);
      },
    );
  });
}

/** A detached copy of a caller's value: bounded, serialized once, then validated. */
function detach<T>(value: unknown, schema: Parameters<typeof assertSchema>[0], maxBytes: number, maxNodes: number): T {
  const copy: unknown = JSON.parse(canonicalJson(value as JsonValue, maxBytes, maxNodes).toString('utf8'));
  assertSchema<T>(schema, copy);
  return copy;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

async function resolveRoot(dir: string): Promise<string> {
  const absolute = resolve(dir);
  if (!basename(absolute)) throw layoutError();
  return join(await realpath(dirname(absolute)), basename(absolute));
}

async function runValidator(validate: BundleCandidateValidator, candidate: Parameters<BundleCandidateValidator>[0]): Promise<void> {
  try {
    await validate(candidate);
  } catch (error) {
    throw error instanceof ImportBundleError ? error : new ImportBundleError('import.bundle.incomplete');
  }
}

/**
 * Removes the working files and publishes `manifest.tmp`. The rename is the
 * publication boundary: `ensureLive` and the rename run with no await between.
 */
async function publishManifest(root: string, ensureLive: () => void, onPublished: () => void): Promise<void> {
  const preparing = join(root, PREPARING_DIR);
  if (await lstatIfPresent(preparing)) {
    await assertDirectory(preparing);
    for (const name of PREPARING_FILES) await rm(join(preparing, name), { force: true });
    await rmdir(preparing);
  }
  await syncDirectory(join(root, 'records'));
  await syncDirectory(join(root, 'blobs'));
  await syncDirectory(root);
  ensureLive();
  renameSync(join(root, 'manifest.tmp'), join(root, 'manifest.json'));
  onPublished();
  try {
    await syncDirectory(root);
  } catch {
    throw new ImportBundleError('import.bundle.seal_uncertain');
  }
}

/** Every entry below `root` must be a protected regular file or directory. */
async function assertTreeProtected(path: string): Promise<void> {
  await assertProtected(path, 'directory');
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) await assertTreeProtected(child);
    else await assertProtected(child, 'file');
  }
}

/** Walks an unsealed directory, refusing anything the writer does not create. */
async function scanUnsealed(root: string): Promise<{ shards: string[]; blobs: string[] }> {
  const list = async (path: string, accept: (name: string) => 'file' | 'directory' | null): Promise<string[]> => {
    await assertProtected(path, 'directory');
    const names = await readdir(path);
    for (const name of names) {
      const type = accept(name);
      if (!type) throw layoutError();
      await assertProtected(join(path, name), type);
    }
    return names;
  };
  await list(root, (name) => (['records', 'blobs', PREPARING_DIR].includes(name) ? 'directory' : null));
  const streams = new Set(STREAM_KINDS.map((kind) => `${kind}.ndjson`));
  const records = await list(join(root, 'records'), (name) => (streams.has(name) ? 'file' : null));
  if (records.length !== STREAM_KINDS.length) throw checkpointInvalid();
  await list(join(root, 'blobs'), (name) => (name === 'sha256' ? 'directory' : null));
  const shards = await list(join(root, SHA256_DIR), (name) => (/^[0-9a-f]{2}$/.test(name) ? 'directory' : null));
  const blobs: string[] = [];
  for (const shard of shards) {
    blobs.push(...(await list(join(root, SHA256_DIR, shard), (name) => (/^[0-9a-f]{64}$/.test(name) && name.startsWith(shard) ? 'file' : null))));
  }
  if (!(await lstatIfPresent(join(root, PREPARING_DIR)))) throw checkpointInvalid();
  await list(join(root, PREPARING_DIR), (name) => (PREPARING_FILES.includes(name) ? 'file' : null));
  return { shards, blobs };
}

async function readCheckpoint(root: string, signal?: AbortSignal) {
  const path = join(root, PREPARING_DIR, 'checkpoint.json');
  if (!(await lstatIfPresent(path))) throw checkpointInvalid();
  const { handle, size } = await openRegular(path);
  try {
    if (size > IMPORT_LIMITS.checkpointFileBytes) throw checkpointInvalid();
    const bytes = await readWhole(handle, size, signal);
    if (bytes.at(-1) !== 10) throw checkpointInvalid();
    const value: unknown = parseCanonicalJson(bytes.subarray(0, -1), IMPORT_LIMITS.checkpointFileBytes - 1, IMPORT_LIMITS.manifestJsonNodes);
    assertSchema<{
      payload: {
        version: 1;
        input: BundleManifestInput;
        selectionDigest: Digest;
        checkpoint: ImportCheckpoint;
        streams: StreamDescriptor[];
        blobs: BlobDescriptor[];
        acknowledgedCheckpoints: number;
      };
      checksum: Digest;
    }>(PreparationCheckpointSchema, value);
    const payload = canonicalJson(value.payload as unknown as JsonValue, IMPORT_LIMITS.checkpointFileBytes, IMPORT_LIMITS.manifestJsonNodes);
    if (sha256Hex(payload) !== value.checksum) throw checkpointInvalid();
    return value.payload;
  } finally {
    await handle.close();
  }
}

/** A failure to read what a checkpoint covers means the checkpoint cannot be used. */
function asCheckpointError(error: unknown): ImportBundleError {
  const bundleError = toBundleError(error);
  return bundleError.code === 'import.bundle.aborted' || bundleError.code === 'import.bundle.io' ? bundleError : checkpointInvalid();
}

const sameJson = (a: unknown, b: unknown): boolean =>
  canonicalJson(a as JsonValue, IMPORT_LIMITS.checkpointFileBytes, IMPORT_LIMITS.manifestJsonNodes).equals(
    canonicalJson(b as JsonValue, IMPORT_LIMITS.checkpointFileBytes, IMPORT_LIMITS.manifestJsonNodes),
  );

interface StreamState {
  handle: FileHandle | null;
  size: number;
  count: number;
  hash: Hash;
}

type State = 'open' | 'sealing' | 'failed' | 'sealed' | 'closed';

/**
 * Writes one bundle. Calls are sequential: each promise is awaited before the
 * next call, and any failure leaves the directory unsealed.
 */
export class BundleWriter {
  private state: State = 'open';
  private cause: ImportBundleErrorCode | null = null;
  private inflight: Promise<unknown> | null = null;
  private closing: Promise<void> | null = null;
  private opening = true;
  private checkpointState: ImportCheckpoint | null = null;
  private acknowledged = 0;
  private tracker = new BundleOrderTracker();
  private readonly controller = new AbortController();
  private readonly streams = new Map<StreamKind, StreamState>();
  private readonly blobs = new Map<Digest, number>();
  private budget: ManifestBudget;
  private readonly onExternalAbort = () => {
    this.fail('import.bundle.aborted');
    // While opening, `create`/`restore` still use the handles; `open` releases them.
    if (!this.inflight && !this.opening) void this.releaseHandles();
  };

  private constructor(
    private readonly root: string,
    private input: BundleManifestInput,
    private readonly externalSignal?: AbortSignal,
  ) {
    const size = measureJson(input, IMPORT_LIMITS.manifestBytes, IMPORT_LIMITS.manifestJsonNodes);
    this.budget = new ManifestBudget(size.bytes, size.nodes);
    externalSignal?.addEventListener('abort', this.onExternalAbort, { once: true });
  }

  get resumedCheckpoint(): ImportCheckpoint | null {
    return this.checkpointState;
  }

  static async open(dir: string, input: BundleManifestInput, options: BundleWriterOptions = {}): Promise<BundleWriter> {
    let writer: BundleWriter | undefined;
    try {
      throwIfAborted(options.signal);
      const snapshot = detach<BundleManifestInput>(input, BundleManifestInputSchema, IMPORT_LIMITS.manifestBytes, IMPORT_LIMITS.manifestJsonNodes);
      const root = await resolveRoot(dir);
      // A signal that already fired never notifies the listener added below.
      throwIfAborted(options.signal);
      writer = new BundleWriter(root, snapshot, options.signal);
      if (options.resume) await writer.restore();
      else await writer.create();
      throwIfAborted(writer.controller.signal);
      writer.opening = false;
      return writer;
    } catch (error) {
      await writer?.releaseHandles();
      writer?.detachSignal();
      throw writer?.controller.signal.aborted ? new ImportBundleError('import.bundle.aborted') : toBundleError(error);
    }
  }

  static async recoverSeal(dir: string, validateCandidate: BundleCandidateValidator, signal?: AbortSignal): Promise<SealedBundle> {
    try {
      throwIfAborted(signal);
      const root = await resolveRoot(dir);
      await assertProtected(root, 'directory');
      if (await lstatIfPresent(join(root, 'manifest.json'))) throw new ImportBundleError('import.bundle.state');
      if (!(await lstatIfPresent(join(root, 'manifest.tmp')))) throw new ImportBundleError('import.bundle.unsealed');
      await assertTreeProtected(root);
      const { manifest, bundleDigest } = await readCandidateManifest(root, signal);
      const candidate = deepFreeze(manifest);
      await verifyBundleFiles(root, candidate, { preparing: true, signal });
      await runValidator(validateCandidate, { dir: root, manifest: candidate, bundleDigest, signal });
      throwIfAborted(signal);
      await publishManifest(
        root,
        () => throwIfAborted(signal),
        () => {},
      );
      return { manifest: structuredClone(manifest), bundleDigest };
    } catch (error) {
      throw toBundleError(error);
    }
  }

  record(record: ImportRecord): Promise<void> {
    return this.run(async () => {
      const signal = this.controller.signal;
      throwIfAborted(signal);
      const bytes = canonicalJson(record as unknown as JsonValue, IMPORT_LIMITS.lineBytes - 1);
      const value: unknown = JSON.parse(bytes.toString('utf8'));
      const kind = (value as { kind?: unknown } | null)?.kind as StreamKind;
      if (!STREAM_KINDS.includes(kind)) throw new ImportBundleError('import.bundle.invalid_schema', { field: 'kind' });
      assertRecord(kind, value);
      if (value.kind === 'attachment') {
        const size = this.blobs.get(value.sha256);
        if (size === undefined) throw new ImportBundleError('import.bundle.state', { ref: value.ref, sha256: value.sha256 });
        if (size !== value.size) throw new ImportBundleError('import.bundle.size_mismatch', { ref: value.ref, sha256: value.sha256 });
      }
      this.tracker.accept(value);
      const stream = this.stream(kind);
      const line = Buffer.concat([bytes, Buffer.from('\n')]);
      await writeFully(stream.handle, line, signal);
      stream.hash.update(line);
      stream.size += line.length;
      stream.count += 1;
    });
  }

  blob(input: ImportBlobInput): Promise<BlobDescriptor> {
    return this.run(async () => {
      const signal = this.controller.signal;
      throwIfAborted(signal);
      const temporary = join(this.root, PREPARING_DIR, 'blob.tmp');
      const handle = await open(temporary, 'wx', FILE_MODE);
      let iterator: AsyncIterator<Uint8Array> | undefined;
      let exhausted = false;
      try {
        const hash = createHash('sha256');
        let size = 0;
        iterator = input[Symbol.asyncIterator]();
        for (;;) {
          throwIfAborted(signal);
          const next = await abortable(iterator.next(), signal);
          if (next.done) break;
          const chunk: unknown = next.value;
          if (!(chunk instanceof Uint8Array)) throw new ImportBundleError('import.bundle.invalid_schema');
          size += chunk.byteLength;
          if (size > IMPORT_LIMITS.blobBytes) throw new ImportBundleError('import.bound.exceeded', { limit: IMPORT_LIMITS.blobBytes });
          hash.update(chunk);
          await writeFully(handle, chunk, signal);
        }
        exhausted = true;
        await handle.sync();
        await handle.close();
        return await this.storeBlob(temporary, { sha256: hash.digest('hex'), size });
      } catch (error) {
        await handle.close().catch(() => {});
        await unlink(temporary).catch(() => {});
        throw error;
      } finally {
        if (!exhausted && iterator) await this.closeSource(input, iterator);
      }
    });
  }

  checkpoint(checkpoint: ImportCheckpoint): Promise<ImportCheckpointAck> {
    return this.run(async () => {
      const signal = this.controller.signal;
      throwIfAborted(signal);
      if (this.input.checkpointSupport !== 'resumable') throw new ImportBundleError('import.checkpoint.unsupported');
      const snapshot = detach<ImportCheckpoint>(checkpoint, ImportCheckpointSchema, IMPORT_LIMITS.checkpointFileBytes, IMPORT_LIMITS.jsonNodes);
      if (!sameJson(snapshot.adapter, this.input.source.adapter)) throw new ImportBundleError('import.checkpoint.mismatch');
      const streams = this.descriptors();
      const acknowledgedCheckpoints = this.acknowledged + 1;
      const payload = {
        version: 1,
        input: this.input,
        selectionDigest: selectionDigestOf(this.input.selection),
        checkpoint: snapshot,
        streams,
        blobs: this.sortedBlobs(),
        acknowledgedCheckpoints,
      } as unknown as JsonValue;
      const checksum = sha256Hex(canonicalJson(payload, IMPORT_LIMITS.checkpointFileBytes, IMPORT_LIMITS.manifestJsonNodes));
      const body = canonicalJson({ payload, checksum }, IMPORT_LIMITS.checkpointFileBytes - 1, IMPORT_LIMITS.manifestJsonNodes);

      for (const kind of STREAM_KINDS) await this.stream(kind).handle.sync();
      await syncDirectory(join(this.root, SHA256_DIR));
      await syncDirectory(join(this.root, 'blobs'));
      const preparing = join(this.root, PREPARING_DIR);
      const temporary = join(preparing, 'checkpoint.tmp');
      await rm(temporary, { force: true });
      await writeNewFile(temporary, Buffer.concat([body, Buffer.from('\n')]), signal);
      throwIfAborted(signal);
      await rename(temporary, join(preparing, 'checkpoint.json'));
      await syncDirectory(preparing);
      await syncDirectory(join(this.root, 'records'));
      await syncDirectory(this.root);
      this.acknowledged = acknowledgedCheckpoints;
      const counts = Object.fromEntries(streams.map((stream) => [stream.kind, stream.count])) as Record<StreamKind, number>;
      return { acknowledgedCheckpoints, counts };
    });
  }

  seal(completion: BundleCompletion, validateCandidate: BundleCandidateValidator): Promise<SealedBundle> {
    return this.run(async () => {
      // Set before the first await so any overlapping call is refused.
      this.state = 'sealing';
      const signal = this.controller.signal;
      throwIfAborted(signal);
      const done = detach<BundleCompletion>(completion, BundleCompletionSchema, IMPORT_LIMITS.manifestBytes, IMPORT_LIMITS.manifestJsonNodes);
      this.tracker.finish();
      for (const kind of STREAM_KINDS) {
        const stream = this.stream(kind);
        await stream.handle.sync();
        // Unlike a cleanup, a failed close here has to stop the seal.
        await stream.handle.close();
        this.streams.set(kind, { ...stream, handle: null });
      }
      await syncDirectory(join(this.root, 'records'));
      await syncDirectory(join(this.root, SHA256_DIR));
      await syncDirectory(join(this.root, 'blobs'));

      const bytes = this.manifestBytes(done);
      const bundleDigest = sha256Hex(bytes);
      const candidate = deepFreeze(JSON.parse(bytes.toString('utf8')) as BundleManifest);
      try {
        assertSchema(BundleManifestSchema, candidate);
      } catch (error) {
        const bundleError = toBundleError(error);
        throw bundleError.code === 'import.bundle.invalid_schema' ? new ImportBundleError('import.bundle.incomplete', bundleError.context) : bundleError;
      }
      await verifyBundleFiles(this.root, candidate, { preparing: true, signal });
      this.assertSealing();
      await runValidator(validateCandidate, { dir: this.root, manifest: candidate, bundleDigest, signal });
      this.assertSealing();

      const prepared = join(this.root, PREPARING_DIR, 'manifest.tmp');
      await writeNewFile(prepared, bytes, signal);
      await rename(prepared, join(this.root, 'manifest.tmp'));
      await syncDirectory(this.root);
      await publishManifest(
        this.root,
        () => this.assertSealing(),
        () => {
          this.state = 'sealed';
          this.detachSignal();
        },
      );
      return { manifest: JSON.parse(bytes.toString('utf8')) as BundleManifest, bundleDigest };
    });
  }

  abort(): Promise<void> {
    this.fail('import.bundle.aborted');
    this.closing ??= (async () => {
      await this.inflight?.catch(() => {});
      await this.releaseHandles();
      if (this.state === 'failed') this.state = 'closed';
      this.detachSignal();
    })();
    return this.closing;
  }

  private fail(cause: ImportBundleErrorCode): void {
    if (this.state !== 'open' && this.state !== 'sealing') return;
    this.state = 'failed';
    this.cause = cause;
    this.controller.abort();
  }

  private async run<T>(operation: () => Promise<T>): Promise<T> {
    if (this.state === 'sealed' || this.state === 'closed') throw new ImportBundleError('import.bundle.state');
    if (this.state === 'failed') throw new ImportBundleError(this.cause ?? 'import.bundle.state');
    if (this.inflight || this.state === 'sealing') {
      this.fail('import.bundle.state');
      throw new ImportBundleError('import.bundle.state');
    }
    const task = (async () => {
      try {
        const result = await operation();
        if (this.cause) throw new ImportBundleError(this.cause);
        return result;
      } catch (error) {
        if (this.state === 'sealed') throw toBundleError(error);
        this.state = 'failed';
        // A cancel or an overlapping call settled the outcome first.
        throw this.cause ? new ImportBundleError(this.cause) : toBundleError(error);
      }
    })();
    this.inflight = task;
    try {
      return await task;
    } finally {
      this.inflight = null;
      // The operation may have moved the state since the checks above.
      if ((this.state as State) === 'failed') await this.releaseHandles();
    }
  }

  private assertSealing(): void {
    if (this.state !== 'sealing') throw new ImportBundleError(this.cause ?? 'import.bundle.state');
    throwIfAborted(this.controller.signal);
  }

  private detachSignal(): void {
    this.externalSignal?.removeEventListener('abort', this.onExternalAbort);
  }

  private stream(kind: StreamKind): StreamState & { handle: FileHandle } {
    const stream = this.streams.get(kind);
    if (!stream?.handle) throw new ImportBundleError('import.bundle.state');
    return stream as StreamState & { handle: FileHandle };
  }

  private async releaseHandles(): Promise<void> {
    for (const stream of this.streams.values()) {
      const handle = stream.handle;
      stream.handle = null;
      await handle?.close().catch(() => {});
    }
  }

  private descriptors(): StreamDescriptor[] {
    return STREAM_KINDS.map((kind) => {
      const stream = this.streams.get(kind) as StreamState;
      return { kind, path: streamPath(kind), size: stream.size, sha256: stream.hash.copy().digest('hex'), count: stream.count };
    });
  }

  private sortedBlobs(): BlobDescriptor[] {
    return [...this.blobs].sort(([a], [b]) => (a < b ? -1 : 1)).map(([sha256, size]) => ({ sha256, size }));
  }

  private manifestBytes(completion: BundleCompletion): Buffer {
    const manifest = {
      schemaVersion: BUNDLE_SCHEMA_VERSION,
      requiredFeatures: this.input.requiredFeatures,
      source: this.input.source,
      extraction: {
        selection: this.input.selection,
        selectionDigest: selectionDigestOf(this.input.selection),
        startedAt: this.input.startedAt,
        finishedAt: completion.finishedAt,
        checkpointSupport: this.input.checkpointSupport,
        acknowledgedCheckpoints: this.acknowledged,
        zeroWork: completion.zeroWork,
        consistency: { ...completion.capabilities.consistency, gaps: completion.gaps },
        decisions: completion.decisions,
      },
      capabilities: completion.capabilities,
      streams: this.descriptors(),
      blobs: this.sortedBlobs(),
      extensions: this.input.extensions,
    } as unknown as JsonValue;
    const body = canonicalJson(manifest, IMPORT_LIMITS.manifestBytes - 1, IMPORT_LIMITS.manifestJsonNodes);
    return Buffer.concat([body, Buffer.from('\n')]);
  }

  private async closeSource(input: ImportBlobInput, iterator: AsyncIterator<Uint8Array>): Promise<void> {
    const closed = (async () => {
      await iterator.return?.();
    })().catch(() => {});
    // A cancelled source may still have a read pending, which `return` waits for.
    if (this.controller.signal.aborted) (input as { destroy?: () => void }).destroy?.();
    else await closed;
  }

  private async storeBlob(temporary: string, descriptor: BlobDescriptor): Promise<BlobDescriptor> {
    const shard = join(this.root, dirname(blobPath(descriptor.sha256)));
    const final = join(this.root, blobPath(descriptor.sha256));
    await makeDirectory(shard);
    await syncDirectory(join(this.root, SHA256_DIR));
    if (this.blobs.has(descriptor.sha256)) {
      if ((await lstatIfPresent(final))?.size !== descriptor.size) throw new ImportBundleError('import.bundle.size_mismatch');
      await unlink(temporary);
    } else {
      this.budget.addBlob(descriptor);
      await rename(temporary, final);
    }
    await syncDirectory(shard);
    this.blobs.set(descriptor.sha256, descriptor.size);
    return { ...descriptor };
  }

  private async create(): Promise<void> {
    try {
      await mkdir(this.root, { mode: DIR_MODE });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw layoutError();
      throw error;
    }
    await assertProtected(this.root, 'directory');
    await syncDirectory(dirname(this.root));
    for (const name of ['records', 'blobs', SHA256_DIR, PREPARING_DIR]) await makeDirectory(join(this.root, name));
    for (const kind of STREAM_KINDS) {
      throwIfAborted(this.controller.signal);
      const handle = await open(join(this.root, streamPath(kind)), APPEND | constants.O_CREAT | constants.O_EXCL, FILE_MODE);
      this.streams.set(kind, { handle, size: 0, count: 0, hash: createHash('sha256') });
      if (((await handle.stat()).mode & 0o077) !== 0) throw layoutError();
      await handle.sync();
    }
    for (const name of ['records', SHA256_DIR, 'blobs', PREPARING_DIR]) await syncDirectory(join(this.root, name));
    await syncDirectory(this.root);
  }

  /** Returns the directory to the last durable checkpoint. Everything is verified before anything is removed. */
  private async restore(): Promise<void> {
    const signal = this.controller.signal;
    if (this.input.checkpointSupport !== 'resumable') throw new ImportBundleError('import.checkpoint.unsupported');
    await assertProtected(this.root, 'directory');
    for (const name of ['manifest.json', 'manifest.tmp']) {
      if (await lstatIfPresent(join(this.root, name))) throw new ImportBundleError('import.checkpoint.unsupported');
    }
    const found = await scanUnsealed(this.root);
    const saved = await readCheckpoint(this.root, signal).catch((error) => {
      throw asCheckpointError(error);
    });

    const identity = (input: BundleManifestInput) => [input.source, input.checkpointSupport, input.requiredFeatures, input.extensions];
    if (
      !sameJson(identity(saved.input), identity(this.input)) ||
      saved.selectionDigest !== selectionDigestOf(this.input.selection) ||
      !sameJson(saved.checkpoint.adapter, this.input.source.adapter)
    ) {
      throw new ImportBundleError('import.checkpoint.mismatch');
    }

    const blobs = new Map(saved.blobs.map((blob) => [blob.sha256, blob.size]));
    const tracker = new BundleOrderTracker();
    try {
      await replayRevisionOrder(
        tracker,
        readRecordPrefix(this.root, descriptorOf(saved.streams, 'revision'), signal),
        readRecordPrefix(this.root, descriptorOf(saved.streams, 'link'), signal),
      );
      for (const kind of STREAM_KINDS) {
        if (kind === 'revision' || kind === 'link') continue;
        for await (const record of readRecordPrefix(this.root, descriptorOf(saved.streams, kind), signal)) {
          if (record.kind === 'attachment' && blobs.get(record.sha256) !== record.size) throw checkpointInvalid();
        }
      }
      for (const blob of saved.blobs) await verifyBlob(this.root, blob, signal);
    } catch (error) {
      throw asCheckpointError(error);
    }

    // Check every link count first so nothing is truncated if one is shared.
    for (const kind of STREAM_KINDS) {
      if ((await lstatIfPresent(join(this.root, streamPath(kind))))?.nlink !== 1) throw layoutError();
    }
    for (const kind of STREAM_KINDS) {
      throwIfAborted(signal);
      const { size, count } = descriptorOf(saved.streams, kind);
      const handle = await open(join(this.root, streamPath(kind)), APPEND);
      const hash = createHash('sha256');
      this.streams.set(kind, { handle, size, count, hash });
      if ((await handle.stat()).size > size) await handle.truncate(size);
      await handle.sync();
      await updateHash(hash, handle, size, signal);
    }

    for (const sha256 of found.blobs) {
      if (!blobs.has(sha256)) await unlink(join(this.root, blobPath(sha256)));
    }
    const preparing = join(this.root, PREPARING_DIR);
    for (const name of PREPARING_FILES) {
      if (name !== 'checkpoint.json') await rm(join(preparing, name), { force: true });
    }
    for (const shard of found.shards) {
      const path = join(this.root, SHA256_DIR, shard);
      if ((await readdir(path)).length === 0) await rmdir(path);
      else await syncDirectory(path);
    }
    for (const name of [SHA256_DIR, 'blobs', PREPARING_DIR, 'records']) await syncDirectory(join(this.root, name));
    await syncDirectory(this.root);

    for (const blob of saved.blobs) this.budget.addBlob(blob);
    for (const [sha256, size] of blobs) this.blobs.set(sha256, size);
    this.input = saved.input;
    this.tracker = tracker;
    this.acknowledged = saved.acknowledgedCheckpoints;
    this.checkpointState = saved.checkpoint;
  }
}
