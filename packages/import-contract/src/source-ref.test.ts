import { IMPORT_LIMITS } from './limits';
import {
  canonicalRefBytes,
  decodeBundleRef,
  decodeQualifiedRef,
  encodeBundleRef,
  encodeQualifiedRef,
  qualifyRef,
  type SourceRef,
  sourceRefDigest,
} from './source-ref';
import { source } from './test-fixtures';

const code = (expected: string) => expect.objectContaining({ code: expected });
const ref: SourceRef = { sourceInstance: 'i', datasetIdentity: 'd', entityKind: 'page', sourceId: 'a' };

describe('source references', () => {
  it.each([
    ['separators and NUL', '/ % : \0', 'page/%2F%20%25%20%3A%20%00'],
    ['a non-BMP character', '😀', 'page/%F0%9F%98%80'],
    ['NFC', '\u00e9', 'page/%C3%A9'],
    ['NFD', 'e\u0301', 'page/e%CC%81'],
    ['a leading BOM', '\ufeffa', 'page/%EF%BB%BFa'],
    ['unreserved characters', 'Az09-._~', 'page/Az09-._~'],
  ])('round-trips %s', (_name, id, encoded) => {
    expect(encodeBundleRef('page', id)).toBe(encoded);
    expect(decodeBundleRef(encoded)).toEqual({ entityKind: 'page', sourceId: id });
  });

  it.each([
    'page/%c3%a9',
    'page/%41',
    'page/a b',
    'page/%C3',
    'page/',
    'page',
    'page/a/b',
    'diagnostic/a',
    'other/a',
    'page/%',
  ])('rejects the non-canonical or invalid form %s', (text) => {
    expect(() => decodeBundleRef(text)).toThrow(code('import.ref.invalid'));
  });

  it('bounds a field by its decoded bytes, escaped or not', () => {
    for (const [unit, encoded] of [
      ['a', 'a'],
      ['/', '%2F'],
    ]) {
      const longest = unit.repeat(IMPORT_LIMITS.refFieldBytes);
      expect(decodeBundleRef(`page/${encoded.repeat(IMPORT_LIMITS.refFieldBytes)}`).sourceId).toBe(longest);
      expect(() => decodeBundleRef(`page/${encoded.repeat(IMPORT_LIMITS.refFieldBytes + 1)}`)).toThrow(code('import.bound.exceeded'));
      expect(() => encodeBundleRef('page', `${longest}${unit}`)).toThrow(code('import.bound.exceeded'));
    }
  });

  it('rejects lone surrogates and empty fields', () => {
    expect(() => encodeBundleRef('page', '\ud800')).toThrow(code('import.ref.invalid'));
    expect(() => encodeBundleRef('page', '')).toThrow(code('import.ref.invalid'));
    expect(() => encodeQualifiedRef({ ...ref, sourceInstance: '' })).toThrow(code('import.ref.invalid'));
  });

  it('qualifies a bundle ref and round-trips the qualified form', () => {
    const qualified = qualifyRef({ ...source, instance: 'a/b', dataset: 'c d' }, 'role/x%2Fy');
    expect(qualified).toEqual({ sourceInstance: 'a/b', datasetIdentity: 'c d', entityKind: 'role', sourceId: 'x/y' });
    const text = encodeQualifiedRef(qualified);
    expect(text).toBe('v1/a%2Fb/c%20d/role/x%2Fy');
    expect(decodeQualifiedRef(text)).toEqual(qualified);
    expect(() => decodeQualifiedRef('v2/a/b/role/x')).toThrow(code('import.ref.invalid'));
  });

  it('distinguishes all four elements with length-prefixed canonical bytes', () => {
    const hex = '63726f77692e696d706f72742e7265662e763100' + '0000000169' + '0000000164' + '0000000470616765' + '0000000161';
    expect(canonicalRefBytes(ref).toString('hex')).toBe(hex);
    const digest = sourceRefDigest(ref);
    expect(digest).toBe('f33e26003f0cc77b5ffa35ef6faef5ec4a605e7aabebdd75433f66fe932c83ea');
    expect(digest.slice(0, 8)).toBe('f33e2600');
    expect(digest.slice(0, 16)).toBe('f33e26003f0cc77b');
    const variants: SourceRef[] = [
      { ...ref, sourceInstance: 'x' },
      { ...ref, datasetIdentity: 'x' },
      { ...ref, entityKind: 'role' },
      { ...ref, sourceId: 'x' },
    ];
    expect(new Set([digest, ...variants.map(sourceRefDigest)]).size).toBe(5);
  });

  it('bounds the decoded field and the encoded form', () => {
    const limit = IMPORT_LIMITS.refFieldBytes;
    expect(decodeBundleRef(encodeBundleRef('page', '/'.repeat(limit))).sourceId).toHaveLength(limit);
    expect(() => encodeBundleRef('page', 'a'.repeat(limit + 1))).toThrow(code('import.bound.exceeded'));
    expect(() => decodeBundleRef(`page/${'a'.repeat(limit + 1)}`)).toThrow(code('import.bound.exceeded'));
    expect(() => decodeBundleRef(`page/${'%61'.repeat(limit + 1)}`)).toThrow(code('import.bound.exceeded'));
  });
});
