import type { ImportBlobInput, ImportCheckpointAck } from './bundle-writer';
import type { JsonValue } from './canonical-json';
import type { ImportLimits } from './limits';
import type { BlobDescriptor, BundleSource, DiagnosticId, ImportCapabilities, ImportCheckpoint, ImportDiagnostic, ImportRecord } from './schemas';
import type { ImportObservationVocabulary, ImportObserve } from './trial-report';

/** What a source adapter reads from: an API endpoint, an archive file or a directory. */
export type ImportInputKind = 'api' | 'archive' | 'directory';

export interface ImportInputRef {
  readonly kind: ImportInputKind;
  /** A source API endpoint or a local path. Never persisted. */
  readonly locator: string;
}

/** Asks the operator for a secret by name; `undefined` means it was not provided. */
export type ImportCredentialProvider = (name: string) => Promise<string | undefined>;

/**
 * A synchronous notification. The `undefined` return type keeps an `async`
 * function from being passed, whose rejection nobody would see.
 */
export type ImportNotification<T> = (value: T) => undefined;

export interface ImportCheckpointClaims {
  readonly capabilities: ImportCapabilities;
  readonly gaps: readonly DiagnosticId[];
  readonly zeroWork: boolean;
}

/** What a source adapter saves at a checkpoint. It must hold no secret. */
export interface ImportCheckpointState {
  /** Fingerprint of the source and selection, so a resume can verify it reads the same thing. */
  readonly identity: JsonValue;
  readonly cursor: JsonValue;
  /** Enough of what was already read to rebuild the final claims after a resume. */
  readonly completedScope: JsonValue;
  /** The accumulated claims at this barrier. */
  readonly claims: ImportCheckpointClaims;
  readonly extensions?: JsonValue;
}

export interface ImportCapability {
  readonly sourceKind: string;
  readonly adapter: Readonly<BundleSource['adapter']>;
  readonly contractVersions: readonly string[];
  readonly inputs: readonly ImportInputKind[];
  /** The words the source reports through `observe`, for the diagnostic file of a preparation. */
  readonly observation?: ImportObservationVocabulary;
  check(request: ImportCheckRequest): Promise<ImportCheckResult>;
  read(request: ImportReadRequest, sink: ImportSink): Promise<ImportReadResult>;
}

export interface ImportCheckRequest {
  input: ImportInputRef;
  selection?: JsonValue;
  contractVersion: BundleSource['contractVersion'];
  credentials: ImportCredentialProvider;
  signal: AbortSignal;
  limits: ImportLimits;
  /** Present only while a diagnostic file is being made; call it as `request.observe?.(event)`. It changes nothing. */
  observe?: ImportObserve;
}

export interface ImportCheckResult {
  source: Pick<BundleSource, 'instance' | 'dataset'> | null;
  capabilities: ImportCapabilities;
  diagnostics: ImportDiagnostic[];
}

export interface ImportReadRequest extends Omit<ImportCheckRequest, 'selection'> {
  selection: JsonValue;
  source: BundleSource;
  checkpoint: ImportCheckpoint | null;
}

export interface ImportReadResult {
  capabilities: ImportCapabilities;
  diagnostics?: ImportDiagnostic[];
  gaps: DiagnosticId[];
  zeroWork: boolean;
}

/**
 * Where a source adapter puts what it reads. Await every call before the next
 * one; a resolved `record` or `blob` is not yet durable, only a resolved
 * `checkpoint` is.
 */
export interface ImportSink {
  record(record: ImportRecord): Promise<void>;
  blob(input: ImportBlobInput): Promise<BlobDescriptor>;
  checkpoint(state: ImportCheckpointState): Promise<ImportCheckpointAck>;
  diagnostic(diagnostic: ImportDiagnostic): void;
}

/** Thrown by an adapter that cannot continue from the checkpoint it was given. */
export class ImportCheckpointInvalidError extends Error {
  readonly code: 'import.checkpoint.invalid' = 'import.checkpoint.invalid';

  constructor() {
    super('Source checkpoint is no longer valid.');
    this.name = 'ImportCheckpointInvalidError';
  }
}

const SOURCE_FAILURE_CODES = {
  'import.source.invalid_selection': true,
  'import.source.no_pages': true,
  'import.source.unavailable': true,
  'import.source.read_failed': true,
  'import.source.unsupported_entry': true,
  'import.source.invalid_encoding': true,
  'import.source.changed': true,
  'import.source.access_denied': true,
  'import.source.invalid_response': true,
  'import.source.result_limit': true,
  'import.source.credential_in_content': true,
  'import.link.parse_failed': true,
  'import.link.unlocated_destination': true,
  'import.link.overlap': true,
  'import.link.missing_destination': true,
  'import.link.extra_destination': true,
  'import.link.destination_mismatch': true,
  'import.link.invalid_classification': true,
  'import.bound.exceeded': true,
} as const;

export type ImportSourceFailureCode = keyof typeof SOURCE_FAILURE_CODES;

export const isImportSourceFailureCode = (code: unknown): code is ImportSourceFailureCode =>
  typeof code === 'string' && Object.hasOwn(SOURCE_FAILURE_CODES, code);

/** Thrown by an adapter to report a fixed reason why the source cannot be read. */
export class ImportSourceFailureError extends Error {
  readonly code: ImportSourceFailureCode;

  constructor(code: ImportSourceFailureCode) {
    super('The source reported a failure.');
    this.name = 'ImportSourceFailureError';
    this.code = code;
  }
}
