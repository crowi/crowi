import { hasLoneSurrogate, sha256Hex } from './canonical-json';
import { ImportBundleError } from './errors';
import { IMPORT_LIMITS } from './limits';
import type { BundleSource } from './schemas';

export const STREAM_KINDS = ['person', 'role', 'roleMembership', 'page', 'revision', 'policy', 'attachment', 'link', 'diagnostic'] as const;

export type StreamKind = (typeof STREAM_KINDS)[number];
export type RefKind = Exclude<StreamKind, 'diagnostic'>;
export type BundleRef<K extends RefKind = RefKind> = `${K}/${string}`;

export interface SourceRef<K extends RefKind = RefKind> {
  sourceInstance: string;
  datasetIdentity: string;
  entityKind: K;
  sourceId: string;
}

const DIGEST = /^[0-9a-f]{64}$/;

const invalidRef = () => new ImportBundleError('import.ref.invalid');

export function streamPath(kind: StreamKind): string {
  if (!STREAM_KINDS.includes(kind)) throw new ImportBundleError('import.bundle.layout');
  return `records/${kind}.ndjson`;
}

export function blobPath(sha256: string): string {
  if (typeof sha256 !== 'string' || !DIGEST.test(sha256)) throw new ImportBundleError('import.bundle.layout');
  return `blobs/sha256/${sha256.slice(0, 2)}/${sha256}`;
}

const isRefKind = (kind: string): kind is RefKind => kind !== 'diagnostic' && (STREAM_KINDS as readonly string[]).includes(kind);

function fieldBytes(value: string): Buffer {
  if (typeof value !== 'string' || value === '' || hasLoneSurrogate(value)) throw invalidRef();
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.length > IMPORT_LIMITS.refFieldBytes) throw new ImportBundleError('import.bound.exceeded', { limit: IMPORT_LIMITS.refFieldBytes });
  return bytes;
}

/** Characters a reference carries unescaped. */
const UNRESERVED = /^[A-Za-z0-9\-._~]+$/;

function percentEncode(value: string): string {
  const bytes = fieldBytes(value);
  if (UNRESERVED.test(value)) return value;
  let out = '';
  for (const byte of bytes) {
    const char = String.fromCharCode(byte);
    out += /[A-Za-z0-9\-._~]/.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

const MAX_ENCODED_FIELD = IMPORT_LIMITS.refFieldBytes * 3;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function percentDecode(encoded: string): string {
  if (encoded.length > MAX_ENCODED_FIELD) throw new ImportBundleError('import.bound.exceeded', { limit: MAX_ENCODED_FIELD });
  if (!/^(?:[A-Za-z0-9\-._~]|%[0-9A-F]{2})+$/.test(encoded)) throw invalidRef();
  // Nothing escaped: the encoded text is the value, once its size is checked.
  if (!encoded.includes('%')) return percentEncode(encoded);
  const bytes: number[] = [];
  for (let i = 0; i < encoded.length; i++) {
    if (encoded[i] === '%') {
      bytes.push(Number.parseInt(encoded.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(encoded.charCodeAt(i));
    }
  }
  let value: string;
  try {
    value = decoder.decode(Uint8Array.from(bytes));
  } catch {
    throw invalidRef();
  }
  if (percentEncode(value) !== encoded) throw invalidRef();
  return value;
}

export function encodeBundleRef<K extends RefKind>(kind: K, sourceId: string): BundleRef<K> {
  if (!isRefKind(kind)) throw invalidRef();
  return `${kind}/${percentEncode(sourceId)}` as BundleRef<K>;
}

export function decodeBundleRef(ref: string): { entityKind: RefKind; sourceId: string } {
  // The longest kind plus its separator is well below this allowance.
  if (typeof ref !== 'string') throw invalidRef();
  if (ref.length > MAX_ENCODED_FIELD + 32) throw new ImportBundleError('import.bound.exceeded', { limit: MAX_ENCODED_FIELD });
  const parts = ref.split('/');
  if (parts.length !== 2 || !isRefKind(parts[0])) throw invalidRef();
  return { entityKind: parts[0], sourceId: percentDecode(parts[1]) };
}

export function qualifyRef<K extends RefKind>(source: BundleSource, ref: BundleRef<K>): SourceRef<K> {
  const { entityKind, sourceId } = decodeBundleRef(ref);
  fieldBytes(source.instance);
  fieldBytes(source.dataset);
  return { sourceInstance: source.instance, datasetIdentity: source.dataset, entityKind: entityKind as K, sourceId };
}

export function encodeQualifiedRef(ref: SourceRef): string {
  if (!isRefKind(ref.entityKind)) throw invalidRef();
  return `v1/${percentEncode(ref.sourceInstance)}/${percentEncode(ref.datasetIdentity)}/${ref.entityKind}/${percentEncode(ref.sourceId)}`;
}

export function decodeQualifiedRef(text: string): SourceRef {
  if (typeof text !== 'string') throw invalidRef();
  if (text.length > MAX_ENCODED_FIELD * 3 + 64) throw new ImportBundleError('import.bound.exceeded', { limit: MAX_ENCODED_FIELD });
  const parts = text.split('/');
  if (parts.length !== 5 || parts[0] !== 'v1' || !isRefKind(parts[3])) throw invalidRef();
  return { sourceInstance: percentDecode(parts[1]), datasetIdentity: percentDecode(parts[2]), entityKind: parts[3], sourceId: percentDecode(parts[4]) };
}

export function canonicalRefBytes(ref: SourceRef): Buffer {
  if (!isRefKind(ref.entityKind)) throw invalidRef();
  const chunks: Buffer[] = [Buffer.from('crowi.import.ref.v1\0', 'ascii')];
  for (const value of [ref.sourceInstance, ref.datasetIdentity, ref.entityKind, ref.sourceId]) {
    const bytes = fieldBytes(value);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    chunks.push(length, bytes);
  }
  return Buffer.concat(chunks);
}

export function sourceRefDigest(ref: SourceRef): string {
  return sha256Hex(canonicalRefBytes(ref));
}
