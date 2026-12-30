// Credentials stay inside one invocation: a provider the adapter calls lazily,
// and a check that nothing the adapter hands back contains one of the values.
import type { ImportBlobInput } from './bundle-writer';
import { hasLoneSurrogate } from './canonical-json';
import { ImportBundleError } from './errors';
import type { ImportCredentialProvider } from './importer';
import { IMPORT_LIMITS } from './limits';
import { decodeBundleRef, decodeQualifiedRef, encodeBundleRef } from './source-ref';

const MAX_CREDENTIALS = 32;

/** The forms in which one supplied value may show up again. */
export interface KnownCredential {
  raw: string;
  encoded: string;
  /** Percent-encoded sourceId of a bundle ref; absent when the value is too long to be one. */
  segment: string | null;
}

const invalid = () => new ImportBundleError('import.bundle.invalid_schema');
const state = () => new ImportBundleError('import.bundle.state');

function describeCredential(raw: string): KnownCredential {
  let segment: string | null = null;
  try {
    segment = encodeBundleRef('page', raw).slice('page/'.length);
  } catch {
    // Longer than a ref field: it cannot be a legitimate sourceId.
  }
  return { raw, encoded: encodeURIComponent(raw), segment };
}

export function createImportCredentialProvider(options: {
  provider: ImportCredentialProvider;
  signal: AbortSignal;
  /** Records the first failure of the invocation. */
  onFailure: (error: ImportBundleError) => void;
  isSinkBusy: () => boolean;
}) {
  const { provider, signal, onFailure, isSinkBusy } = options;
  const cache = new Map<string, Promise<string | undefined>>();
  const values = new Set<string>();
  let known: KnownCredential[] = [];
  let totalBytes = 0;
  let pending = 0;
  let revoked = false;

  const refuse = (error: ImportBundleError): Promise<never> => {
    const rejected = Promise.reject(error);
    rejected.catch(() => {});
    return rejected;
  };

  const accept = (value: unknown): string | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || hasLoneSurrogate(value)) throw invalid();
    if (value === '') return value;
    totalBytes += Buffer.byteLength(value, 'utf8');
    if (totalBytes > IMPORT_LIMITS.selectionBytes) throw new ImportBundleError('import.bound.exceeded', { limit: IMPORT_LIMITS.selectionBytes });
    if (!values.has(value)) {
      values.add(value);
      known = [...known, describeCredential(value)];
    }
    return value;
  };

  const request = async (name: string): Promise<string | undefined> => {
    pending += 1;
    try {
      let supplied: unknown;
      try {
        supplied = await provider(name);
      } catch {
        // The provider's error may carry the secret or where it came from.
        throw new ImportBundleError('import.bundle.incomplete');
      }
      // The stage that asked has already ended: the value must not be handed on.
      if (revoked || signal.aborted) throw state();
      return accept(supplied);
    } catch (error) {
      const failure = error instanceof ImportBundleError ? error : invalid();
      onFailure(failure);
      throw failure;
    } finally {
      pending -= 1;
    }
  };

  const credentials: ImportCredentialProvider = (name) => {
    if (revoked || signal.aborted) return refuse(state());
    const nameBytes = typeof name === 'string' ? Buffer.byteLength(name, 'utf8') : 0;
    if (nameBytes === 0 || nameBytes > IMPORT_LIMITS.refFieldBytes) {
      const error = nameBytes === 0 ? invalid() : new ImportBundleError('import.bound.exceeded', { limit: IMPORT_LIMITS.refFieldBytes });
      onFailure(error);
      return refuse(error);
    }
    const cached = cache.get(name);
    if (cached) {
      const again = cached.then((value) => {
        if (revoked) throw state();
        return value;
      });
      again.catch(() => {});
      return again;
    }
    if (isSinkBusy() || cache.size >= MAX_CREDENTIALS) {
      const error = isSinkBusy() ? state() : new ImportBundleError('import.bound.exceeded', { limit: MAX_CREDENTIALS });
      onFailure(error);
      return refuse(error);
    }
    const promise = request(name);
    promise.catch(() => {});
    cache.set(name, promise);
    return promise;
  };

  return {
    credentials,
    known: (): readonly KnownCredential[] => known,
    pendingCalls: (): number => pending,
    /** No further value is handed out; the values already supplied still guard the output. */
    revoke(): void {
      revoked = true;
    },
    dispose(): void {
      revoked = true;
      cache.clear();
      values.clear();
      known = [];
    },
  };
}

function checkPlain(text: string, secrets: readonly KnownCredential[]): void {
  for (const secret of secrets) {
    if (text.includes(secret.raw) || text.includes(secret.encoded)) throw invalid();
  }
}

function checkText(text: string, secrets: readonly KnownCredential[]): void {
  checkPlain(text, secrets);
  for (const secret of secrets) {
    if (secret.segment !== null && text.includes(secret.segment)) throw invalid();
  }
  if (!text.includes('/')) return;
  let decoded: string[] = [];
  try {
    decoded = [decodeBundleRef(text).sourceId];
  } catch {
    try {
      const ref = decodeQualifiedRef(text);
      decoded = [ref.sourceInstance, ref.datasetIdentity, ref.sourceId];
    } catch {
      // Not a reference.
    }
  }
  for (const value of decoded) checkPlain(value, secrets);
}

/**
 * Refuses a bounded, detached JSON value that holds a known credential in a
 * key, a string, or the decimal form of a number.
 */
export function assertNoKnownCredentials(value: unknown, secrets: readonly KnownCredential[]): void {
  if (secrets.length === 0) return;
  if (typeof value === 'string') return checkText(value, secrets);
  if (typeof value === 'number') {
    const digits = String(value);
    for (const secret of secrets) if (digits.includes(secret.raw)) throw invalid();
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) assertNoKnownCredentials(item, secrets);
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    checkText(key, secrets);
    assertNoKnownCredentials(item, secrets);
  }
}

/**
 * Checks a blob before the writer sees it. Each chunk is copied whole before the
 * next await, so the bytes that are searched are the bytes that are stored, even
 * if the adapter reuses its buffer.
 */
export function guardBlobCredentials(
  input: ImportBlobInput,
  secrets: readonly KnownCredential[],
  onSourceError: (error: unknown) => ImportBundleError,
): ImportBlobInput {
  const needles = secrets.flatMap((secret) =>
    [secret.raw, secret.encoded, ...(secret.segment === null ? [] : [secret.segment])].map((text) => Buffer.from(text, 'utf8')),
  );
  const overlap = needles.reduce((longest, needle) => Math.max(longest, needle.length - 1), 0);

  const guarded = (async function* guarded() {
    let iterator: AsyncIterator<Uint8Array> | undefined;
    let exhausted = false;
    let tail: Buffer = Buffer.alloc(0);
    let total = 0;
    try {
      try {
        iterator = input[Symbol.asyncIterator]();
      } catch (error) {
        throw onSourceError(error);
      }
      for (;;) {
        let next: IteratorResult<Uint8Array>;
        try {
          next = await iterator.next();
        } catch (error) {
          throw onSourceError(error);
        }
        if (next === null || typeof next !== 'object') throw invalid();
        if (next.done) break;
        const chunk: unknown = next.value;
        if (!(chunk instanceof Uint8Array)) throw invalid();
        total += chunk.byteLength;
        if (total > IMPORT_LIMITS.blobBytes) throw new ImportBundleError('import.bound.exceeded', { limit: IMPORT_LIMITS.blobBytes });
        const copy = new Uint8Array(chunk);
        for (let offset = 0; offset < copy.length; offset += IMPORT_LIMITS.ioChunkBytes) {
          const view = copy.subarray(offset, offset + IMPORT_LIMITS.ioChunkBytes);
          if (needles.length > 0) {
            const scanned = tail.length === 0 ? Buffer.from(view.buffer, view.byteOffset, view.byteLength) : Buffer.concat([tail, view]);
            if (needles.some((needle) => scanned.includes(needle))) throw invalid();
            tail = Buffer.from(scanned.subarray(Math.max(0, scanned.length - overlap)));
          }
          yield view;
        }
      }
      exhausted = true;
    } finally {
      if (!exhausted && iterator) {
        try {
          await iterator.return?.();
        } catch {
          // The first failure is the one to report.
        }
      }
    }
  })();

  // The writer destroys a source whose read is still pending when it is cancelled.
  const { destroy } = input as { destroy?: unknown };
  return typeof destroy === 'function' ? Object.assign(guarded, { destroy: () => destroy.call(input) }) : guarded;
}
