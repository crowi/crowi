import { createHash } from 'node:crypto';

import type { StorageByteRange } from '@crowi/plugin-api';

export type AttachmentDeliveryVariant = 'canonical-display' | 'canonical-original' | 'original' | 'avatar';

export type AttachmentHttpDecision = { status: 200 | 304 | 416 } | { status: 206; range: StorageByteRange };

export type ParsedByteRange = { kind: 'ignore' } | { kind: 'unsatisfiable' } | { kind: 'range'; range: StorageByteRange };

/** Largest conditional / range header value that is parsed at all. */
const MAX_HEADER_LENGTH = 8192;

/** Bump when the meaning of the delivery policy behind an ETag changes. */
const ETAG_POLICY_VERSION = 1;

const RAW_BY_ID_RE = /^\/attachments\/[0-9a-fA-F]{24}(?:\/original)?$/;
const RAW_BY_KEY_PREFIX = '/attachments/by-key/';

/** `path` is the request path inside the Hono app (the `/api` prefix already stripped). `/download` is not a raw delivery path. */
export const isRawAttachmentDeliveryPath = (path: string): boolean =>
  RAW_BY_ID_RE.test(path) || (path.startsWith(RAW_BY_KEY_PREFIX) && path.length > RAW_BY_KEY_PREFIX.length);

export const createAttachmentETag = (input: {
  driverName: string;
  version: string;
  size: number;
  key: string;
  variant: AttachmentDeliveryVariant;
  contentType: string;
  disposition?: string;
  csp?: string;
}): string => {
  const payload = JSON.stringify([
    input.driverName,
    input.version,
    input.size,
    input.key,
    input.variant,
    input.contentType,
    input.disposition ?? null,
    input.csp ?? null,
    ETAG_POLICY_VERSION,
  ]);
  return `"${createHash('sha256').update(payload).digest('hex')}"`;
};

/** Entity tags of an If-None-Match value, or null when the field is malformed (the whole field is then ignored). `*` is kept as the literal `*`. */
const parseEntityTagList = (value: string): string[] | null => {
  if (value.length > MAX_HEADER_LENGTH) return null;
  const tags: string[] = [];
  let i = 0;
  const skipOws = () => {
    while (value[i] === ' ' || value[i] === '\t') i++;
  };
  for (;;) {
    skipOws();
    if (value[i] === ',') {
      i++;
      continue;
    }
    if (i >= value.length) break;
    if (value[i] === '*') {
      tags.push('*');
      i++;
    } else {
      const start = i;
      if (value.startsWith('W/', i)) i += 2;
      if (value[i] !== '"') return null;
      const close = value.indexOf('"', i + 1);
      if (close === -1) return null;
      const body = value.slice(i + 1, close);
      if ([...body].some((ch) => ch.charCodeAt(0) <= 0x20 || ch.charCodeAt(0) === 0x7f)) return null;
      i = close + 1;
      tags.push(value.slice(start, i));
    }
    skipOws();
    if (i < value.length && value[i] !== ',') return null;
  }
  return tags.length > 0 ? tags : null;
};

const stripWeak = (tag: string): string => (tag.startsWith('W/') ? tag.slice(2) : tag);

const normalizeDecimal = (digits: string): string => {
  const stripped = digits.replace(/^0+/, '');
  return stripped === '' ? '0' : stripped;
};

/** Compare two normalized decimal strings without converting them to numbers. */
const compareDecimal = (a: string, b: string): number => {
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  if (a === b) return 0;
  return a < b ? -1 : 1;
};

export const parseSingleByteRange = (value: string, size: number): ParsedByteRange => {
  if (value.length > MAX_HEADER_LENGTH) return { kind: 'ignore' };
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.replace(/^[ \t]+|[ \t]+$/g, ''));
  if (!match) return { kind: 'ignore' };
  const [, rawStart, rawEnd] = match;
  if (rawStart === '' && rawEnd === '') return { kind: 'ignore' };
  const sizeStr = String(size);

  if (rawStart === '') {
    const suffix = normalizeDecimal(rawEnd);
    if (suffix === '0' || size === 0) return { kind: 'unsatisfiable' };
    const take = compareDecimal(suffix, sizeStr) >= 0 ? size : Number(suffix);
    return { kind: 'range', range: { start: size - take, end: size - 1 } };
  }

  const start = normalizeDecimal(rawStart);
  let end: string | null = null;
  if (rawEnd !== '') {
    end = normalizeDecimal(rawEnd);
    if (compareDecimal(end, start) < 0) return { kind: 'ignore' };
  }
  if (compareDecimal(start, sizeStr) >= 0) return { kind: 'unsatisfiable' };
  const startNum = Number(start);
  let endNum = size - 1;
  if (end !== null && compareDecimal(end, String(size - 1)) < 0) endNum = Number(end);
  return { kind: 'range', range: { start: startNum, end: endNum } };
};

export const evaluateAttachmentRequest = (input: { method: 'GET' | 'HEAD'; headers: Headers; etag: string; size: number }): AttachmentHttpDecision => {
  const { method, headers, etag, size } = input;

  const ifNoneMatch = headers.get('if-none-match');
  if (ifNoneMatch !== null) {
    const tags = parseEntityTagList(ifNoneMatch);
    if (tags?.some((tag) => tag === '*' || stripWeak(tag) === etag)) return { status: 304 };
  }

  if (method === 'HEAD') return { status: 200 };

  const rangeHeader = headers.get('range');
  if (rangeHeader === null) return { status: 200 };

  const ifRange = headers.get('if-range');
  if (ifRange !== null) {
    const candidate = ifRange.replace(/^[ \t]+|[ \t]+$/g, '');
    if (ifRange.length > MAX_HEADER_LENGTH || !/^"[^"]*"$/.test(candidate) || candidate !== etag) return { status: 200 };
  }

  const parsed = parseSingleByteRange(rangeHeader, size);
  if (parsed.kind === 'ignore') return { status: 200 };
  if (parsed.kind === 'unsatisfiable') return { status: 416 };
  return { status: 206, range: parsed.range };
};
