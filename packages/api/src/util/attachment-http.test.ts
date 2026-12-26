import { createAttachmentETag, evaluateAttachmentRequest, isRawAttachmentDeliveryPath, parseSingleByteRange } from './attachment-http';

const ETAG = '"abc"';
const decide = (headers: Record<string, string>, size = 100, method: 'GET' | 'HEAD' = 'GET') =>
  evaluateAttachmentRequest({ method, headers: new Headers(headers), etag: ETAG, size });

describe('parseSingleByteRange', () => {
  it.each([
    ['bytes=0-9', 100, { start: 0, end: 9 }],
    ['bytes=90-', 100, { start: 90, end: 99 }],
    ['bytes=-10', 100, { start: 90, end: 99 }],
    ['bytes=-500', 100, { start: 0, end: 99 }],
    ['bytes=50-5000', 100, { start: 50, end: 99 }],
    ['  BYTES=007-008  ', 100, { start: 7, end: 8 }],
    ['bytes=5-99999999999999999999999', 100, { start: 5, end: 99 }],
  ])('%s -> range', (value, size, range) => {
    expect(parseSingleByteRange(value, size)).toEqual({ kind: 'range', range });
  });

  it.each([
    ['bytes=100-', 100],
    ['bytes=-0', 100],
    ['bytes=-0000', 100],
    ['bytes=0-0', 0],
    ['bytes=-5', 0],
    ['bytes=99999999999999999999999-', 100],
  ])('%s -> unsatisfiable', (value, size) => {
    expect(parseSingleByteRange(value, size)).toEqual({ kind: 'unsatisfiable' });
  });

  it.each([
    '',
    'bytes=',
    'bytes=-',
    'items=0-1',
    'bytes=5-2',
    'bytes=0-1,3-4',
    'bytes=+1-2',
    'bytes=1.5-2',
    'bytes=1e2-3',
    'bytes= 1-2',
    'bytes=1 -2',
    'bytes=a-b',
    'bytes=0-1'.padEnd(9000, ' x'),
  ])('%j -> ignore', (value) => {
    expect(parseSingleByteRange(value, 100)).toEqual({ kind: 'ignore' });
  });
});

describe('evaluateAttachmentRequest', () => {
  it('304 on a matching If-None-Match: exact, weak, list, star', () => {
    for (const value of [ETAG, `W/${ETAG}`, `"x", ${ETAG}`, `"x",W/${ETAG} , "y"`, '*', `"a,b", ${ETAG}`]) {
      expect(decide({ 'If-None-Match': value })).toEqual({ status: 304 });
    }
  });

  it('ignores an If-None-Match that does not match, is malformed, oversized, or only a date', () => {
    for (const value of ['"other"', `${ETAG} junk`, '"unterminated', 'abc', `"a,${ETAG}`, `"x",${'"y",'.repeat(3000)}`]) {
      expect(decide({ 'If-None-Match': value })).toEqual({ status: 200 });
    }
    expect(decide({ 'If-Modified-Since': 'Wed, 21 Oct 2015 07:28:00 GMT' })).toEqual({ status: 200 });
  });

  it('If-None-Match wins over Range, HEAD ignores Range', () => {
    expect(decide({ 'If-None-Match': ETAG, Range: 'bytes=0-1' })).toEqual({ status: 304 });
    expect(decide({ Range: 'bytes=0-1' }, 100, 'HEAD')).toEqual({ status: 200 });
    expect(decide({ 'If-None-Match': ETAG }, 100, 'HEAD')).toEqual({ status: 304 });
  });

  it('maps Range to 206 / 416 / 200', () => {
    expect(decide({ Range: 'bytes=0-9' })).toEqual({ status: 206, range: { start: 0, end: 9 } });
    expect(decide({ Range: 'bytes=100-' })).toEqual({ status: 416 });
    expect(decide({ Range: 'bytes=0-1,4-5' })).toEqual({ status: 200 });
    expect(decide({ Range: 'bytes=0-9' }, 0)).toEqual({ status: 416 });
  });

  it('honours If-Range only for the current strong tag', () => {
    expect(decide({ Range: 'bytes=0-9', 'If-Range': ETAG })).toEqual({ status: 206, range: { start: 0, end: 9 } });
    for (const value of [`W/${ETAG}`, '"stale"', 'Wed, 21 Oct 2015 07:28:00 GMT', `${ETAG}, "x"`, 'garbage', `"${'a'.repeat(9000)}"`]) {
      expect(decide({ Range: 'bytes=0-9', 'If-Range': value })).toEqual({ status: 200 });
    }
  });

  it('never evaluates If-Match / If-Unmodified-Since', () => {
    expect(decide({ 'If-Match': '"nope"', 'If-Unmodified-Since': 'Wed, 21 Oct 2015 07:28:00 GMT' })).toEqual({ status: 200 });
  });
});

describe('createAttachmentETag', () => {
  const base = { driverName: 'local', version: 'v1', size: 10, key: 'attachment/a', variant: 'original' as const, contentType: 'image/png' };

  it('is a stable quoted sha-256 and changes with every input', () => {
    const tag = createAttachmentETag(base);
    expect(tag).toMatch(/^"[0-9a-f]{64}"$/);
    expect(createAttachmentETag({ ...base })).toBe(tag);
    const variants = [
      { driverName: 's3' },
      { version: 'v2' },
      { size: 11 },
      { key: 'attachment/b' },
      { variant: 'avatar' as const },
      { contentType: 'text/plain' },
      { disposition: 'inline' },
      { csp: 'sandbox' },
    ];
    const tags = new Set(variants.map((v) => createAttachmentETag({ ...base, ...v })));
    expect(tags.size).toBe(variants.length);
    expect(tags.has(tag)).toBe(false);
  });
});

describe('isRawAttachmentDeliveryPath', () => {
  it.each([
    ['/attachments/0123456789abcdef01234567', true],
    ['/attachments/0123456789abcdef01234567/original', true],
    ['/attachments/by-key/user%2Fabc.png', true],
    ['/attachments/0123456789abcdef01234567/download', false],
    ['/attachments/0123456789abcdef01234567/meta', false],
    ['/attachments/by-key/', false],
    ['/attachments/upload', false],
  ])('%s -> %s', (path, expected) => {
    expect(isRawAttachmentDeliveryPath(path)).toBe(expected);
  });
});
