import { createHash } from 'node:crypto';

import { ImportBundleError } from './errors';
import { IMPORT_LIMITS } from './limits';

export type JsonValue = null | boolean | string | number | JsonValue[] | { [key: string]: JsonValue };

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export const hasLoneSurrogate = (text: string): boolean => LONE_SURROGATE.test(text);

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const invalid = () => new ImportBundleError('import.bundle.invalid_schema');
const exceeded = (limit: number) => new ImportBundleError('import.bound.exceeded', { limit });

interface Walk {
  maxBytes: number;
  maxNodes: number;
  bytes: number;
  nodes: number;
  /** `null` checks structure only, without building the serialization. */
  out: string[] | null;
  ancestors: Set<object>;
}

function addNodes(walk: Walk, count: number): void {
  walk.nodes += count;
  if (walk.nodes > walk.maxNodes) throw exceeded(walk.maxNodes);
}

function emit(walk: Walk, fragment: string, bytes = fragment.length): void {
  walk.bytes += bytes;
  if (walk.bytes > walk.maxBytes) throw exceeded(walk.maxBytes);
  walk.out?.push(fragment);
}

/** Printable ASCII that JSON writes as it is: one byte per character and nothing to escape. */
const PLAIN_TEXT = /^[ !#-[\]-~]*$/;

function emitString(walk: Walk, text: string): void {
  if (PLAIN_TEXT.test(text)) return emit(walk, walk.out ? `"${text}"` : '', walk.out ? text.length + 2 : 0);
  if (hasLoneSurrogate(text)) throw invalid();
  if (!walk.out) return;
  // Checked before escaping so an oversized string is never expanded.
  if (Buffer.byteLength(text, 'utf8') > walk.maxBytes - walk.bytes) throw exceeded(walk.maxBytes);
  const quoted = JSON.stringify(text);
  emit(walk, quoted, Buffer.byteLength(quoted, 'utf8'));
}

function visit(walk: Walk, value: unknown, depth: number): void {
  if (depth > IMPORT_LIMITS.jsonDepth) throw exceeded(IMPORT_LIMITS.jsonDepth);
  if (value === null || typeof value === 'boolean') return emit(walk, String(value));
  if (typeof value === 'string') return emitString(walk, value);
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw invalid();
    return emit(walk, JSON.stringify(value));
  }
  if (typeof value !== 'object') throw invalid();
  if (walk.ancestors.has(value)) throw invalid();
  walk.ancestors.add(value);
  if (Array.isArray(value)) {
    addNodes(walk, value.length);
    emit(walk, '[');
    for (let i = 0; i < value.length; i++) {
      if (i > 0) emit(walk, ',');
      visit(walk, value[i], depth + 1);
    }
    emit(walk, ']');
  } else {
    const prototype = Object.getPrototypeOf(value);
    // A plain object of any realm: its prototype is that realm's Object.prototype.
    if (prototype !== null && Object.getPrototypeOf(prototype) !== null) throw invalid();
    const keys: string[] = [];
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue;
      addNodes(walk, 2);
      keys.push(key);
    }
    keys.sort();
    emit(walk, '{');
    for (let i = 0; i < keys.length; i++) {
      if (i > 0) emit(walk, ',');
      emitString(walk, keys[i]);
      emit(walk, ':');
      visit(walk, (value as Record<string, unknown>)[keys[i]], depth + 1);
    }
    emit(walk, '}');
  }
  walk.ancestors.delete(value);
}

function walkJson(value: unknown, maxBytes: number, maxNodes: number, serialize: boolean): Walk {
  const walk: Walk = { maxBytes, maxNodes, bytes: 0, nodes: 0, out: serialize ? [] : null, ancestors: new Set() };
  addNodes(walk, 1);
  visit(walk, value, 1);
  return walk;
}

/** Depth, node count and JSON type check of a JavaScript value, without serializing or copying it. */
export function assertJsonStructure(value: unknown, maxNodes: number): void {
  walkJson(value, Number.POSITIVE_INFINITY, maxNodes, false);
}

export function measureJson(value: unknown, maxBytes: number, maxNodes: number): { bytes: number; nodes: number } {
  const { bytes, nodes } = walkJson(value, maxBytes, maxNodes, true);
  return { bytes, nodes };
}

/** RFC 8785 (JCS) bytes, without a trailing newline. */
export function canonicalJson(value: JsonValue, maxBytes: number, maxNodes: number = IMPORT_LIMITS.jsonNodes): Buffer {
  const walk = walkJson(value, maxBytes, maxNodes, true);
  return Buffer.from((walk.out as string[]).join(''), 'utf8');
}

/** What the structural scan of a raw text found beyond its size. */
interface Scanned {
  duplicateKey: boolean;
  /** A number written with a fraction or an exponent. */
  nonIntegerNumber: boolean;
}

/** One open object or array of the text; `keys` is `null` for an array. */
interface Frame {
  keys: Set<string> | null;
  expectKey: boolean;
}

const decodeKey = (token: string): string | null => {
  if (!token.includes('\\')) return token.slice(1, -1);
  try {
    return JSON.parse(token) as string;
  } catch {
    return null;
  }
};

/**
 * Bounds nesting and node count on the raw text, so a small but structurally
 * dense input is refused before `JSON.parse` allocates it, and notes a repeated
 * object key (compared after unescaping). Malformed JSON is left for the parser
 * to reject.
 */
function preScan(text: string, maxNodes: number): Scanned {
  const scanned: Scanned = { duplicateKey: false, nonIntegerNumber: false };
  const frames: Frame[] = [];
  let nodes = 0;
  let depth = 0;
  let inScalar = false;
  let inNumber = false;
  const count = (valueDepth: number) => {
    nodes += 1;
    if (nodes > maxNodes) throw exceeded(maxNodes);
    if (valueDepth > IMPORT_LIMITS.jsonDepth) throw exceeded(IMPORT_LIMITS.jsonDepth);
  };
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      inScalar = false;
      count(depth + 1);
      const start = i;
      for (i += 1; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i += 1;
      const frame = frames.at(-1);
      if (frame?.keys && frame.expectKey) {
        frame.expectKey = false;
        const key = decodeKey(text.slice(start, i + 1));
        if (key !== null) {
          if (frame.keys.has(key)) scanned.duplicateKey = true;
          else frame.keys.add(key);
        }
      }
    } else if (char === '{' || char === '[') {
      inScalar = false;
      count(depth + 1);
      depth += 1;
      frames.push({ keys: char === '{' ? new Set() : null, expectKey: char === '{' });
    } else if (char === '}' || char === ']') {
      inScalar = false;
      depth -= 1;
      frames.pop();
    } else if (char === ',' || char === ':' || char === ' ' || char === '\t' || char === '\n' || char === '\r') {
      inScalar = false;
      const frame = frames.at(-1);
      if (char === ',' && frame?.keys) frame.expectKey = true;
    } else if (!inScalar) {
      inScalar = true;
      inNumber = char === '-' || (char >= '0' && char <= '9');
      count(depth + 1);
    } else if (inNumber && (char === '.' || char === 'e' || char === 'E')) {
      scanned.nonIntegerNumber = true;
    }
  }
  return scanned;
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The structural checks every bounded parse shares; `malformed` is the error for text that is not acceptable JSON. */
function scanJson(bytes: Uint8Array, maxBytes: number, maxNodes: number, malformed: () => ImportBundleError) {
  if (bytes.byteLength > maxBytes) throw exceeded(maxBytes);
  let text: string;
  try {
    text = decoder.decode(bytes);
  } catch {
    throw malformed();
  }
  if (text.charCodeAt(0) === 0xfeff) throw malformed();
  const scanned = preScan(text, maxNodes);
  if (scanned.duplicateKey) throw malformed();
  let value: JsonValue;
  try {
    value = JSON.parse(text) as JsonValue;
  } catch {
    throw malformed();
  }
  return { text, value, scanned };
}

/**
 * Checks UTF-8, grammar, duplicate keys, nesting, node and byte bounds of JSON text and returns the text.
 * Numbers are not restricted: use it for a source file that holds fractions or large integers.
 */
export function guardBoundedJson(bytes: Uint8Array, maxBytes: number, maxNodes: number): string {
  return scanJson(bytes, maxBytes, maxNodes, invalid).text;
}

/** `guardBoundedJson`, then parses and accepts only the JSON subset of bundles (safe integers, no lone surrogate). */
export function parseBoundedJson(bytes: Uint8Array, maxBytes: number, maxNodes: number): JsonValue {
  const { value, scanned } = scanJson(bytes, maxBytes, maxNodes, invalid);
  if (scanned.nonIntegerNumber) throw invalid();
  // The walk refuses unsafe integers and lone surrogates.
  assertJsonStructure(value, maxNodes);
  return value;
}

/** Parses bytes that must be exactly the canonical serialization of their value. */
export function parseCanonicalJson(bytes: Uint8Array, maxBytes: number, maxNodes: number = IMPORT_LIMITS.jsonNodes): JsonValue {
  const noncanonical = () => new ImportBundleError('import.bundle.noncanonical');
  const { value } = scanJson(bytes, maxBytes, maxNodes, noncanonical);
  if (!canonicalJson(value, maxBytes, maxNodes).equals(bytes)) throw noncanonical();
  return value;
}
