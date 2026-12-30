// Runs a source adapter into a bundle: check, read through a sink, seal. It opens
// no target database; the only thing it writes is the bundle directory.
import { realpath, stat, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';

import { lstatIfPresent } from './bundle-files';
import { type BundleCandidateValidator, BundleWriter, type ImportBlobInput, type ImportCheckpointAck, type SealedBundle, syncDirectory } from './bundle-writer';
import { canonicalJson, type JsonValue, measureJson } from './canonical-json';
import { ImportBundleError, type ImportBundleErrorContext, isImportBundleErrorCode } from './errors';
import { assertNoKnownCredentials, createImportCredentialProvider, guardBlobCredentials, type KnownCredential } from './import-credentials';
import {
  type ImportCapability,
  type ImportCheckpointClaims,
  ImportCheckpointInvalidError,
  type ImportCheckpointState,
  type ImportCheckRequest,
  type ImportCheckResult,
  type ImportCredentialProvider,
  type ImportInputKind,
  type ImportInputRef,
  type ImportNotification,
  type ImportReadRequest,
  type ImportReadResult,
  type ImportSink,
  ImportSourceFailureError,
  isImportSourceFailureCode,
} from './importer';
import { IMPORT_LIMITS } from './limits';
import {
  assertRecord,
  assertSchema,
  type BlobDescriptor,
  BundleCompletionSchema,
  type BundleManifestInput,
  type BundleSource,
  BundleSourceSchema,
  type ExtractionDecision,
  IMPORT_CONTRACT_VERSION,
  type ImportCapabilities,
  ImportCapabilitiesSchema,
  type ImportCheckpoint,
  type ImportDiagnostic,
  ImportDiagnosticSchema,
  type ImportRecord,
} from './schemas';
import { STREAM_KINDS, type StreamKind } from './source-ref';
import type { ImportTrialCollector } from './trial-report';

export interface ImportProgress {
  readonly records: number;
  readonly blobs: number;
  readonly checkpoint?: ImportCheckpointAck;
}

export interface ImportPreparationBase {
  dir: string;
  signal?: AbortSignal;
  validateCandidate: BundleCandidateValidator;
  onFailure?: ImportNotification<ImportDiagnostic>;
  /** Collects the content-free observations of the run. Nothing about the run changes with it. */
  trial?: ImportTrialCollector;
}

export type ImportPreparationOptions = ImportPreparationBase &
  (
    | {
        mode: 'new' | 'resume';
        importer: ImportCapability;
        input: ImportInputRef;
        selection?: JsonValue;
        credentials: ImportCredentialProvider;
        decisions?: ExtractionDecision[];
        onCheck?: ImportNotification<Readonly<ImportCheckResult>>;
        onProgress?: ImportNotification<ImportProgress>;
      }
    | { mode: 'recover-seal' }
  );

const INPUT_KINDS: readonly ImportInputKind[] = ['api', 'archive', 'directory'];
const CONTRACT_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const CONTEXT_FIELDS = ['stream', 'line', 'ref', 'diagnosticId', 'sha256', 'field', 'limit', 'offset'] as const;

type RawObject = Record<string, unknown>;

const invalid = () => new ImportBundleError('import.bundle.invalid_schema');
const stateError = () => new ImportBundleError('import.bundle.state');
const incomplete = () => new ImportBundleError('import.bundle.incomplete');
const exceeded = (limit: number) => new ImportBundleError('import.bound.exceeded', { limit });

const isObject = (value: unknown): value is RawObject => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Anything thrown outside an adapter call: the SDK's own errors keep their code. */
function toSdkError(error: unknown): ImportBundleError {
  return error instanceof ImportBundleError ? error : incomplete();
}

/** What an adapter threw. Only the fixed codes it may report survive; its message never does. */
function fromAdapter(error: unknown): ImportBundleError {
  let code: unknown;
  try {
    code = (error as { code?: unknown } | null | undefined)?.code;
  } catch {
    return incomplete();
  }
  if (code === 'import.checkpoint.invalid' || isImportSourceFailureCode(code)) return new ImportBundleError(code);
  return incomplete();
}

/** Rebuilds an error with only the context that carries no known secret. */
function publicError(error: ImportBundleError, secrets: readonly KnownCredential[]): ImportBundleError {
  if (!isImportBundleErrorCode(error.code)) return incomplete();
  const context: RawObject = {};
  for (const field of CONTEXT_FIELDS) {
    const value = (error.context as RawObject | undefined)?.[field];
    if (typeof value !== 'string' && typeof value !== 'number') continue;
    try {
      assertNoKnownCredentials(value, secrets);
      context[field] = value;
    } catch {
      // Left out.
    }
  }
  return new ImportBundleError(error.code, context as ImportBundleErrorContext);
}

/** A detached copy of an untrusted value, bounded before it is built. */
function detachJson(value: unknown, maxBytes: number, maxNodes: number): JsonValue {
  return JSON.parse(canonicalJson(value as JsonValue, maxBytes, maxNodes).toString('utf8')) as JsonValue;
}

function assertKeys(value: unknown, required: readonly string[], optional: readonly string[] = []): asserts value is RawObject {
  if (!isObject(value)) throw invalid();
  for (const key of Object.keys(value)) {
    if (!required.includes(key) && !optional.includes(key)) throw new ImportBundleError('import.bundle.unknown_field');
  }
  if (required.some((key) => !Object.hasOwn(value, key))) throw invalid();
}

function assertIds(value: unknown): asserts value is string[] {
  if (!Array.isArray(value)) throw invalid();
  for (const id of value) {
    if (typeof id !== 'string' || id === '') throw invalid();
    if (Buffer.byteLength(id, 'utf8') > IMPORT_LIMITS.refFieldBytes) throw exceeded(IMPORT_LIMITS.refFieldBytes);
  }
}

function assertDiagnostics(value: unknown): asserts value is ImportDiagnostic[] {
  if (!Array.isArray(value)) throw invalid();
  for (const diagnostic of value) {
    canonicalJson(diagnostic as JsonValue, IMPORT_LIMITS.lineBytes - 1, IMPORT_LIMITS.jsonNodes);
    assertSchema(ImportDiagnosticSchema, diagnostic);
  }
}

function notify<T>(callback: ImportNotification<T> | undefined, value: () => T): void {
  if (!callback) return;
  let returned: unknown;
  try {
    returned = callback(value());
  } catch {
    throw incomplete();
  }
  if (returned === undefined) return;
  const thenable = returned as { then?: unknown } | null;
  if (typeof thenable?.then === 'function') (returned as PromiseLike<unknown>).then(undefined, () => undefined);
  throw incomplete();
}

/**
 * Reads the descriptor's metadata and functions once, and refuses one whose shape
 * is wrong. Support of this version of the contract is reported, not enforced.
 */
export function inspectImporter(importer: unknown) {
  if (!isObject(importer)) throw invalid();
  const { sourceKind, adapter, contractVersions, inputs, check, read } = importer;
  let observation: unknown;
  try {
    observation = importer.observation;
  } catch {
    // The words are only for observation.
  }
  if (typeof check !== 'function' || typeof read !== 'function') throw invalid();
  const metadata = detachJson({ sourceKind, adapter, contractVersions, inputs }, IMPORT_LIMITS.manifestBytes, IMPORT_LIMITS.manifestJsonNodes) as RawObject;
  // Borrows the source schema for the identifier rules of kind and adapter.
  assertSchema(BundleSourceSchema, {
    kind: metadata.sourceKind,
    instance: '-',
    dataset: '-',
    adapter: metadata.adapter,
    contractVersion: IMPORT_CONTRACT_VERSION,
  });
  const isUniqueList = (value: unknown, accepts: (item: unknown) => boolean): value is string[] =>
    Array.isArray(value) && value.length > 0 && new Set(value).size === value.length && value.every(accepts);
  if (!isUniqueList(metadata.contractVersions, (v) => typeof v === 'string' && CONTRACT_VERSION.test(v))) throw invalid();
  if (!isUniqueList(metadata.inputs, (v) => (INPUT_KINDS as readonly unknown[]).includes(v))) throw invalid();
  return {
    compatible: metadata.contractVersions.includes(IMPORT_CONTRACT_VERSION),
    contractVersions: metadata.contractVersions,
    sourceKind: metadata.sourceKind as string,
    adapter: metadata.adapter as BundleSource['adapter'],
    inputs: metadata.inputs as ImportInputKind[],
    check: check as ImportCapability['check'],
    read: read as ImportCapability['read'],
    receiver: importer as unknown as ImportCapability,
    observation,
  };
}

/** `inspectImporter`, and refuses a descriptor that does not fit this version of the contract. */
export function validateImporter(importer: unknown) {
  const inspected = inspectImporter(importer);
  if (!inspected.compatible) throw new ImportBundleError('import.bundle.unsupported_schema_version');
  return inspected;
}

function validateInput(value: unknown, inputs: readonly ImportInputKind[]): ImportInputRef {
  const input = detachJson(value, IMPORT_LIMITS.manifestBytes, IMPORT_LIMITS.jsonNodes);
  assertKeys(input, ['kind', 'locator']);
  const { kind, locator } = input;
  if (!(inputs as readonly unknown[]).includes(kind)) throw invalid();
  if (typeof locator !== 'string' || locator === '' || locator.includes('\0')) throw invalid();
  if (Buffer.byteLength(locator, 'utf8') > IMPORT_LIMITS.selectionBytes) throw exceeded(IMPORT_LIMITS.selectionBytes);
  return { kind: kind as ImportInputKind, locator };
}

function validateDecisions(value: unknown): ExtractionDecision[] {
  const decisions = detachJson(value, IMPORT_LIMITS.manifestBytes, IMPORT_LIMITS.manifestJsonNodes);
  // Checked before the source is read, so a bad decision does not cost a whole extraction.
  assertSchema(BundleCompletionSchema, {
    finishedAt: '2000-01-01T00:00:00.000Z',
    capabilities: {
      pages: { permissions: 'absent', history: 'unavailable' },
      attachments: { permissions: 'absent' },
      consistency: { snapshot: 'unknown', basis: [] },
      checkpoint: 'none',
    },
    gaps: [],
    decisions,
    zeroWork: false,
  });
  return decisions as unknown as ExtractionDecision[];
}

function validateCheckResult(raw: unknown): ImportCheckResult {
  const result = detachJson(raw, IMPORT_LIMITS.manifestBytes, IMPORT_LIMITS.manifestJsonNodes);
  assertKeys(result, ['source', 'capabilities', 'diagnostics']);
  assertSchema(ImportCapabilitiesSchema, result.capabilities);
  assertDiagnostics(result.diagnostics);
  if (result.source !== null) assertKeys(result.source, ['instance', 'dataset']);
  return result as unknown as ImportCheckResult;
}

function validateReadResult(raw: unknown): ImportReadResult {
  let candidate = raw;
  if (isObject(raw) && Object.hasOwn(raw, 'diagnostics') && raw.diagnostics === undefined) {
    const { diagnostics: _omitted, ...rest } = raw;
    candidate = rest;
  }
  const result = detachJson(candidate, IMPORT_LIMITS.manifestBytes, IMPORT_LIMITS.manifestJsonNodes);
  assertKeys(result, ['capabilities', 'gaps', 'zeroWork'], ['diagnostics']);
  assertSchema(ImportCapabilitiesSchema, result.capabilities);
  assertIds(result.gaps);
  if (typeof result.zeroWork !== 'boolean') throw invalid();
  if (result.diagnostics !== undefined) assertDiagnostics(result.diagnostics);
  return result as unknown as ImportReadResult;
}

function validateCheckpointState(raw: unknown): ImportCheckpointState {
  const state = detachJson(raw, IMPORT_LIMITS.checkpointStateBytes, IMPORT_LIMITS.jsonNodes);
  assertKeys(state, ['identity', 'cursor', 'completedScope', 'claims'], ['extensions']);
  const { claims } = state;
  assertKeys(claims, ['capabilities', 'gaps', 'zeroWork']);
  assertSchema(ImportCapabilitiesSchema, claims.capabilities);
  assertIds(claims.gaps);
  if (typeof claims.zeroWork !== 'boolean') throw invalid();
  return state as unknown as ImportCheckpointState;
}

/** The claims of the checkpoint a run resumes from. */
function claimsOf(checkpoint: ImportCheckpoint | null): ImportCheckpointClaims {
  try {
    return validateCheckpointState(checkpoint?.state).claims;
  } catch {
    throw new ImportBundleError('import.checkpoint.invalid');
  }
}

/** One preparation: its first failure, and the signal that stops everything else. */
class Invocation {
  failure: ImportBundleError | null = null;
  /** A call reached the sink after it had stopped accepting, so a candidate may miss data. */
  lateSend = false;
  writer: BundleWriter | null = null;
  onFail: () => void = () => {};
  readonly failed: Promise<never>;
  private reject!: (error: ImportBundleError) => void;
  private readonly controller = new AbortController();
  private readonly onExternalAbort = () => this.fail(new ImportBundleError('import.bundle.aborted'));

  constructor(
    private readonly external?: AbortSignal,
    private readonly trial?: ImportTrialCollector,
  ) {
    this.failed = new Promise<never>((_resolve, reject) => {
      this.reject = reject;
    });
    this.failed.catch(() => {});
    if (external?.aborted) this.onExternalAbort();
    else external?.addEventListener('abort', this.onExternalAbort, { once: true });
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** Only the first failure counts; it closes the invocation at once. */
  fail(error: ImportBundleError): void {
    if (this.failure) return;
    this.failure = error;
    this.onFail();
    this.reject(error);
    this.controller.abort();
    this.writer?.abort().catch(() => {});
  }

  throwIfFailed(): void {
    if (this.failure) throw this.failure;
  }

  /** An unexpected exception of the adapter is noted when it is the first failure of the run. */
  noteCrash(error: unknown, replacement: ImportBundleError): void {
    if (this.failure || replacement.code !== 'import.bundle.incomplete') return;
    try {
      if (error instanceof ImportSourceFailureError || error instanceof ImportBundleError || error instanceof ImportCheckpointInvalidError) return;
    } catch {
      // An error that cannot be told apart is noted.
    }
    this.trial?.crash(error);
  }

  /** Records `error` and throws whichever failure came first. */
  stop(error: ImportBundleError): never {
    this.fail(error);
    throw this.failure;
  }

  /**
   * Runs one adapter stage until it settles or the invocation fails. `onSettle`
   * is registered on the returned promise before any continuation of the adapter.
   */
  async stage<T>(call: () => Promise<T>, onSettle: () => void = () => {}): Promise<T> {
    this.throwIfFailed();
    let returned: Promise<T>;
    try {
      returned = Promise.resolve(call());
    } catch (error) {
      returned = Promise.reject(error);
    }
    const observed = returned.then(
      (value) => {
        onSettle();
        return value;
      },
      (error) => {
        onSettle();
        throw error;
      },
    );
    let value: T;
    try {
      value = await Promise.race([observed, this.failed]);
    } catch (error) {
      const failure = fromAdapter(error);
      this.noteCrash(error, failure);
      return this.stop(failure);
    }
    this.throwIfFailed();
    return value;
  }

  dispose(): void {
    this.external?.removeEventListener('abort', this.onExternalAbort);
  }
}

type Credentials = ReturnType<typeof createImportCredentialProvider>;

/**
 * The sink of one read: one operation at a time, diagnostics buffered until the
 * next one, and nothing accepted once the read has settled.
 */
export function createImportSink(options: {
  invocation: Invocation;
  writer: BundleWriter;
  source: BundleSource;
  selection: JsonValue;
  credentials: Credentials;
  onProgress?: ImportNotification<ImportProgress>;
  trial?: ImportTrialCollector;
}) {
  const { invocation, writer, source, selection, credentials, onProgress, trial } = options;
  let closed = false;
  let inflight: Promise<unknown> | null = null;
  let acknowledged: ImportCheckpointAck | undefined;
  const counts = { records: 0, blobs: 0 };
  const buffer: { value: ImportDiagnostic; bytes: number; nodes: number }[] = [];
  let bufferedBytes = 0;
  let bufferedNodes = 0;

  const guard = (value: unknown) => assertNoKnownCredentials(value, credentials.known());
  const progress = () => notify(onProgress, () => ({ ...counts, ...(acknowledged && { checkpoint: structuredClone(acknowledged) }) }));

  const write = async (record: ImportRecord): Promise<void> => {
    await writer.record(record);
    invocation.throwIfFailed();
    counts.records += 1;
    trial?.record(record);
    progress();
  };

  const flush = async (): Promise<void> => {
    for (let entry = buffer.shift(); entry; entry = buffer.shift()) {
      bufferedBytes -= entry.bytes;
      bufferedNodes -= entry.nodes;
      guard(entry.value);
      await write(entry.value);
    }
  };

  const refuseLate = () => {
    invocation.lateSend = true;
    invocation.fail(stateError());
  };

  const accept = () => {
    if (closed) refuseLate();
    invocation.throwIfFailed();
    if (inflight || credentials.pendingCalls() > 0) invocation.stop(stateError());
  };

  const operation = <P, T>(prepare: () => P, run: (prepared: P) => Promise<T>): Promise<T> => {
    let prepared: P;
    try {
      accept();
      // Detached before the first await, so later changes by the adapter are not seen.
      prepared = prepare();
    } catch (error) {
      invocation.fail(toSdkError(error));
      const rejected = Promise.reject(invocation.failure);
      rejected.catch(() => {});
      return rejected;
    }
    const task = (async () => {
      try {
        // Lets the settlement observer of `read` run first when the call came too late.
        await null;
        if (closed) refuseLate();
        invocation.throwIfFailed();
        await flush();
        return await run(prepared);
      } catch (error) {
        return invocation.stop(toSdkError(error));
      } finally {
        inflight = null;
      }
    })();
    task.catch(() => {});
    inflight = task;
    return task;
  };

  const sink: ImportSink = {
    record: (record) =>
      operation(() => {
        const value = detachJson(record, IMPORT_LIMITS.lineBytes - 1, IMPORT_LIMITS.jsonNodes) as unknown as ImportRecord;
        const kind = (value as { kind?: unknown } | null)?.kind as StreamKind;
        if (!STREAM_KINDS.includes(kind)) throw invalid();
        assertRecord(kind, value);
        guard(value);
        return value;
      }, write),

    blob: (input) =>
      operation(
        () => {
          if (typeof (input as ImportBlobInput | null | undefined)?.[Symbol.asyncIterator] !== 'function') throw invalid();
          return input;
        },
        async (chunks): Promise<BlobDescriptor> => {
          const guarded = guardBlobCredentials(chunks, credentials.known(), (error) => {
            const failure = fromAdapter(error);
            invocation.noteCrash(error, failure);
            // Latched here, so the writer's own error for the broken stream cannot replace it.
            invocation.fail(failure);
            return failure;
          });
          const descriptor = await writer.blob(guarded);
          invocation.throwIfFailed();
          counts.blobs += 1;
          trial?.blob();
          progress();
          return { ...descriptor };
        },
      ),

    checkpoint: (state) =>
      operation(
        () => {
          const detached = validateCheckpointState(state);
          guard(detached);
          guard(source);
          guard(selection);
          return detached;
        },
        async (detached) => {
          const result = await writer.checkpoint({ version: 1, adapter: { ...source.adapter }, state: detached as unknown as JsonValue });
          invocation.throwIfFailed();
          acknowledged = structuredClone(result);
          progress();
          return structuredClone(result);
        },
      ),

    diagnostic: (diagnostic) => {
      accept();
      let entry: (typeof buffer)[number];
      try {
        const bytes = canonicalJson(diagnostic as unknown as JsonValue, IMPORT_LIMITS.lineBytes - 1, IMPORT_LIMITS.jsonNodes);
        const value: unknown = JSON.parse(bytes.toString('utf8'));
        assertSchema<ImportDiagnostic>(ImportDiagnosticSchema, value);
        guard(value);
        const { nodes } = measureJson(value, IMPORT_LIMITS.lineBytes, IMPORT_LIMITS.jsonNodes);
        entry = { value, bytes: bytes.length + 1, nodes };
        if (bufferedBytes + entry.bytes > IMPORT_LIMITS.lineBytes) throw exceeded(IMPORT_LIMITS.lineBytes);
        if (bufferedNodes + nodes > IMPORT_LIMITS.jsonNodes) throw exceeded(IMPORT_LIMITS.jsonNodes);
      } catch (error) {
        return invocation.stop(toSdkError(error));
      }
      buffer.push(entry);
      bufferedBytes += entry.bytes;
      bufferedNodes += entry.nodes;
      queueMicrotask(() => {
        const index = buffer.indexOf(entry);
        if (!closed || index === -1) return;
        buffer.splice(index, 1);
        refuseLate();
      });
    },
  };

  return {
    sink,
    write,
    flush,
    close: () => {
      closed = true;
    },
    busy: () => inflight !== null,
    settled: async () => {
      await inflight?.catch(() => {});
    },
  };
}

/** Both manifest names are checked before a resume opens the source. */
async function assertResumable(dir: string): Promise<void> {
  const root = resolve(dir);
  const stats = await lstatIfPresent(root);
  if (!stats) return;
  if (!stats.isDirectory()) throw new ImportBundleError('import.bundle.layout');
  let published = false;
  for (const name of ['manifest.json', 'manifest.tmp']) {
    const file = await lstatIfPresent(join(root, name));
    if (!file) continue;
    if (!file.isFile()) throw new ImportBundleError('import.bundle.layout');
    published = true;
  }
  if (published) throw stateError();
}

/**
 * Refuses an output that is the directory input or lies inside it, under any
 * spelling, and returns the path the writer should create.
 */
async function outputOutside(locator: string, dir: string): Promise<string> {
  let input: string;
  let identity: { dev: bigint; ino: bigint };
  let parent: string;
  const absolute = resolve(dir);
  try {
    input = await realpath(locator);
    const stats = await stat(input, { bigint: true });
    if (!stats.isDirectory()) return dir;
    identity = stats;
    parent = await realpath(dirname(absolute));
  } catch {
    // Not a directory input (the check reports it), or no parent (the writer reports it).
    return dir;
  }
  const overlap = () => new ImportBundleError('import.input.output_overlap');
  const output = join(parent, basename(absolute));
  if (output === input || output.startsWith(input.endsWith(sep) ? input : input + sep)) throw overlap();
  const candidates = [output, parent];
  for (let path = parent; dirname(path) !== path; path = dirname(path)) candidates.push(dirname(path));
  for (const path of candidates) {
    let stats: { dev: bigint; ino: bigint };
    try {
      stats = await stat(path, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new ImportBundleError('import.bundle.io');
    }
    if (stats.dev === identity.dev && stats.ino === identity.ino) throw overlap();
  }
  return output;
}

/** Removes a candidate that a late call showed to be incomplete, so it cannot be recovered. */
async function removeCandidate(dir: string): Promise<void> {
  const root = resolve(dir);
  const candidate = join(root, 'manifest.tmp');
  try {
    if (!(await lstatIfPresent(candidate))) return;
    await unlink(candidate);
    await syncDirectory(root);
  } catch {
    throw new ImportBundleError('import.bundle.io');
  }
}

/** `validateCandidate`, recording that the candidate was accepted and only the publication is left. */
function observedValidator(validateCandidate: BundleCandidateValidator, trial: ImportTrialCollector | undefined): BundleCandidateValidator {
  if (!trial) return validateCandidate;
  return async (candidate) => {
    await validateCandidate(candidate);
    trial.stage('seal');
  };
}

async function recoverSeal(
  invocation: Invocation,
  dir: string,
  validateCandidate: BundleCandidateValidator,
  trial: ImportTrialCollector | undefined,
): Promise<SealedBundle> {
  try {
    invocation.throwIfFailed();
    trial?.stage('validate');
    const sealed = await BundleWriter.recoverSeal(dir, observedValidator(validateCandidate, trial), invocation.signal);
    trial?.stage('done');
    return sealed;
  } catch (error) {
    const bundleError = toSdkError(error);
    throw publicError(bundleError.code === 'import.bundle.seal_uncertain' ? bundleError : (invocation.failure ?? bundleError), []);
  } finally {
    invocation.dispose();
  }
}

async function extract(invocation: Invocation, options: RawObject, dir: string, validateCandidate: BundleCandidateValidator): Promise<SealedBundle> {
  const resume = options.mode === 'resume';
  const { importer, input: rawInput, selection: rawSelection, credentials: provider, decisions: rawDecisions, onCheck, onProgress } = options;
  let credentials: Credentials | undefined;
  let sinkHandle: ReturnType<typeof createImportSink> | undefined;
  let outputDir = dir;
  const trial = options.trial as ImportTrialCollector | undefined;
  // Each adapter call has its own channel, closed when that call settles.
  const checkChannel = trial?.channel();
  const readChannel = trial?.channel();
  try {
    invocation.throwIfFailed();
    if (typeof provider !== 'function') throw invalid();
    for (const callback of [onCheck, onProgress]) if (callback !== undefined && typeof callback !== 'function') throw invalid();

    const adapter = validateImporter(importer);
    trial?.declare(adapter.observation);
    const input = validateInput(rawInput, adapter.inputs);
    const selection = detachJson(rawSelection === undefined ? null : rawSelection, IMPORT_LIMITS.selectionBytes, IMPORT_LIMITS.jsonNodes);
    const decisions = validateDecisions(rawDecisions === undefined ? [] : rawDecisions);
    if (!resume && input.kind === 'directory') outputDir = await outputOutside(input.locator, dir);
    if (resume) await assertResumable(dir);

    credentials = createImportCredentialProvider({
      provider: provider as ImportCredentialProvider,
      signal: invocation.signal,
      onFailure: (error) => invocation.fail(error),
      isSinkBusy: () => sinkHandle?.busy() ?? false,
    });
    const activeCredentials = credentials;
    invocation.onFail = () => activeCredentials.revoke();
    const guard = (value: unknown) => assertNoKnownCredentials(value, activeCredentials.known());
    const limits = Object.freeze({ ...IMPORT_LIMITS });
    const request = (channel = checkChannel): ImportCheckRequest => ({
      ...(channel && { observe: channel.observe }),
      input: { ...input },
      selection: structuredClone(selection),
      contractVersion: IMPORT_CONTRACT_VERSION,
      credentials: activeCredentials.credentials,
      signal: invocation.signal,
      limits,
    });
    const afterStage = () => {
      if (activeCredentials.pendingCalls() > 0) invocation.stop(stateError());
    };

    const startedAt = new Date().toISOString();
    trial?.stage('check');
    const rawCheck = await invocation.stage(
      () => adapter.check.call(adapter.receiver, request()),
      () => checkChannel?.close(),
    );
    afterStage();
    const checked = validateCheckResult(rawCheck);
    for (const { code } of checked.diagnostics) trial?.checkDiagnostic(code);
    const source =
      checked.source === null
        ? null
        : ({
            kind: adapter.sourceKind,
            instance: checked.source.instance,
            dataset: checked.source.dataset,
            adapter: adapter.adapter,
            contractVersion: IMPORT_CONTRACT_VERSION,
          } satisfies BundleSource);
    if (source) assertSchema(BundleSourceSchema, source);
    const blocking = checked.diagnostics.filter((diagnostic) => diagnostic.disposition === 'blocking');
    if (!source && blocking.length === 0) throw invalid();
    for (const value of [selection, source, decisions, checked]) guard(value);
    notify(onCheck as ImportNotification<Readonly<ImportCheckResult>> | undefined, () => structuredClone(checked));
    invocation.throwIfFailed();
    if (blocking.length > 0 || !source) {
      const reported = blocking.map((diagnostic) => diagnostic.code).find(isImportSourceFailureCode);
      throw reported ? new ImportBundleError(reported) : incomplete();
    }
    const support = checked.capabilities.checkpoint;
    if (resume && support === 'none') throw new ImportBundleError('import.checkpoint.unsupported');

    const manifestInput: BundleManifestInput = {
      source,
      selection,
      startedAt,
      checkpointSupport: support,
      requiredFeatures: [],
      extensions: {},
    };
    const writer = await BundleWriter.open(outputDir, manifestInput, { resume, signal: invocation.signal });
    invocation.writer = writer;
    invocation.throwIfFailed();

    const resumedFrom = resume ? writer.resumedCheckpoint : null;
    const priorClaims = resume ? claimsOf(resumedFrom) : null;
    sinkHandle = createImportSink({
      invocation,
      writer,
      source,
      selection,
      credentials: activeCredentials,
      onProgress: onProgress as ImportNotification<ImportProgress> | undefined,
      trial,
    });
    const handle = sinkHandle;

    const readRequest: ImportReadRequest = {
      ...request(readChannel),
      selection: structuredClone(selection),
      source: structuredClone(source),
      checkpoint: structuredClone(resumedFrom),
    };
    trial?.stage('read');
    const rawRead = await invocation.stage(
      () => adapter.read.call(adapter.receiver, readRequest, handle.sink),
      () => {
        readChannel?.close();
        handle.close();
        activeCredentials.revoke();
      },
    );
    if (handle.busy()) invocation.stop(stateError());
    afterStage();

    const result = validateReadResult(rawRead);
    guard(result);
    assertClaims(result, support, priorClaims);

    await handle.flush();
    for (const diagnostic of result.diagnostics ?? []) {
      invocation.throwIfFailed();
      await handle.write(diagnostic);
    }
    for (const value of [selection, source, decisions]) guard(value);
    invocation.throwIfFailed();

    // A published bundle stays a success even if a late call failed the invocation meanwhile.
    trial?.stage('validate');
    const sealed = await writer.seal(
      { finishedAt: new Date().toISOString(), capabilities: result.capabilities, gaps: result.gaps, decisions, zeroWork: result.zeroWork },
      observedValidator(validateCandidate, trial),
    );
    trial?.stage('done');
    return sealed;
  } catch (error) {
    let failure = toSdkError(error);
    // The writer knows whether the manifest was published.
    if (failure.code !== 'import.bundle.seal_uncertain') {
      invocation.fail(failure);
      failure = invocation.failure as ImportBundleError;
    }
    await invocation.writer?.abort().catch(() => {});
    await sinkHandle?.settled();
    if (invocation.lateSend && invocation.writer) {
      try {
        await removeCandidate(outputDir);
      } catch (removal) {
        failure = toSdkError(removal);
      }
    }
    throw publicError(failure, credentials?.known() ?? []);
  } finally {
    await invocation.writer?.abort().catch(() => {});
    checkChannel?.close();
    readChannel?.close();
    // Names that hold a credential are dropped while the credentials are still known.
    trial?.dropUnlisted((name) => {
      try {
        assertNoKnownCredentials(name, credentials?.known() ?? []);
        return false;
      } catch {
        return true;
      }
    });
    credentials?.dispose();
    invocation.dispose();
  }
}

/** The final claims cover the whole selection, including what an earlier run read. */
function assertClaims(result: ImportReadResult, support: ImportCapabilities['checkpoint'], prior: ImportCheckpointClaims | null): void {
  if (result.capabilities.checkpoint !== support) throw incomplete();
  if (!prior) return;
  const gaps = new Set(result.gaps);
  if (prior.gaps.some((gap) => !gaps.has(gap))) throw incomplete();
  if (!prior.zeroWork && result.zeroWork) throw incomplete();
}

function reportFailure(onFailure: ImportNotification<ImportDiagnostic>, error: ImportBundleError): void {
  const diagnostic: ImportDiagnostic = {
    kind: 'diagnostic',
    id: 'core:prepare-failed',
    code: error.code,
    message: error.message,
    severity: 'blocking',
    information: 'none',
    subject: 'other',
    scope: 'selection',
    disposition: 'blocking',
    decisionScope: 'none',
  };
  try {
    assertSchema(ImportDiagnosticSchema, diagnostic);
    notify(onFailure, () => diagnostic);
  } catch {
    // The failure being reported stands.
  }
}

async function run(options: RawObject, onFailure: unknown): Promise<SealedBundle> {
  const { mode, dir, signal, validateCandidate } = options;
  if (mode !== 'new' && mode !== 'resume' && mode !== 'recover-seal') throw invalid();
  if (typeof dir !== 'string' || dir === '' || dir.includes('\0')) throw invalid();
  if (typeof validateCandidate !== 'function') throw invalid();
  if (onFailure !== undefined && typeof onFailure !== 'function') throw invalid();
  const abortSignal = signal as AbortSignal | undefined;
  if (abortSignal !== undefined && (typeof abortSignal?.aborted !== 'boolean' || typeof abortSignal.addEventListener !== 'function')) throw invalid();

  const trial = options.trial as ImportTrialCollector | undefined;
  const invocation = new Invocation(abortSignal, trial);
  const validate = validateCandidate as BundleCandidateValidator;
  return mode === 'recover-seal' ? recoverSeal(invocation, dir, validate, trial) : extract(invocation, options, dir, validate);
}

/**
 * Extracts a source into a sealed bundle, resumes an interrupted extraction from
 * its last checkpoint, or publishes a candidate that a stopped process left.
 * Rejects with an `ImportBundleError`; a rejected run leaves no sealed bundle
 * unless the error is `import.bundle.seal_uncertain`.
 */
export async function prepareImport(options: ImportPreparationOptions): Promise<SealedBundle> {
  let onFailure: unknown;
  try {
    if (!isObject(options)) throw invalid();
    onFailure = (options as RawObject).onFailure;
    return await run(options as RawObject, onFailure);
  } catch (error) {
    const failure = toSdkError(error);
    if (typeof onFailure === 'function') reportFailure(onFailure as ImportNotification<ImportDiagnostic>, failure);
    throw failure;
  }
}
