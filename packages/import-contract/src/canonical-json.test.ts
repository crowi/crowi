import { canonicalJson, guardBoundedJson, type JsonValue, measureJson, parseBoundedJson, parseCanonicalJson, sha256Hex } from './canonical-json';
import { IMPORT_LIMITS } from './limits';

const MAX = IMPORT_LIMITS.lineBytes;
const text = (value: JsonValue) => canonicalJson(value, MAX).toString('utf8');
const parse = (json: string, maxNodes?: number) => parseCanonicalJson(Buffer.from(json), MAX, maxNodes);
const code = (expected: string) => expect.objectContaining({ code: expected });

describe('canonical JSON', () => {
  it('orders keys by UTF-16 code unit, including integer-like and non-BMP keys', () => {
    expect(text({ 2: 'b', 10: 'a', a: null })).toBe('{"10":"a","2":"b","a":null}');
    // The key order of the sorting example in RFC 8785.
    const keys = ['\u20ac', '\r', '\ufb33', '1', '\ud83d\ude00', '\u0080', '\u00f6'];
    const sorted = text(Object.fromEntries(keys.map((key) => [key, 0])));
    expect(Object.keys(JSON.parse(sorted)).filter((key) => key !== '1')).toEqual(['\r', '\u0080', '\u00f6', '\u20ac', '\ud83d\ude00', '\ufb33']);
    expect(sorted.startsWith('{"\\r":0,"1":0,')).toBe(true);
  });

  it('escapes control characters and writes safe integers', () => {
    expect(text('\b\t\n\f\r"\\\u0001é')).toBe('"\\b\\t\\n\\f\\r\\"\\\\\\u0001é"');
    expect(text([-0, -1, Number.MAX_SAFE_INTEGER, true, false, null])).toBe('[0,-1,9007199254740991,true,false,null]');
  });

  it('writes and measures every character as JSON.stringify does, whatever surrounds it', () => {
    const characters = [...Array.from({ length: 0x180 }, (_, n) => String.fromCharCode(n)), '\u2028', '\u20ac', '\ud83d\ude00'];
    for (const character of characters) {
      for (const value of [character, `a${character}`, `${character}z`]) {
        const quoted = JSON.stringify(value);
        const bytes = Buffer.byteLength(quoted);
        expect(text(value)).toBe(quoted);
        expect(measureJson(value, bytes, 1)).toEqual({ bytes, nodes: 1 });
        expect(() => measureJson(value, bytes - 1, 1)).toThrow(code('import.bound.exceeded'));
      }
    }
  });

  it('keeps __proto__ as an ordinary own key', () => {
    const value = parse('{"__proto__":{"a":1},"b":2}') as Record<string, JsonValue>;
    expect(Object.hasOwn(value, '__proto__')).toBe(true);
    expect(text(value)).toBe('{"__proto__":{"a":1},"b":2}');
  });

  it.each([
    ['undefined', { a: undefined }],
    ['a float', 1.5],
    ['an unsafe integer', 2 ** 53],
    ['NaN', Number.NaN],
    ['a Date', new Date(0)],
    ['a lone surrogate', '\ud800'],
    ['a lone surrogate key', { '\udc00': 1 }],
    ['a function', () => 1],
  ])('rejects %s', (_name, value) => {
    expect(() => canonicalJson(value as JsonValue, MAX)).toThrow(code('import.bundle.invalid_schema'));
  });

  it('rejects a cycle', () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    expect(() => canonicalJson(cycle as JsonValue, MAX)).toThrow(code('import.bundle.invalid_schema'));
  });

  it.each([
    ['a BOM', '\ufeff{}'],
    ['a duplicate key', '{"a":1,"a":1}'],
    ['unsorted keys', '{"b":1,"a":2}'],
    ['whitespace', '{"a": 1}'],
    ['a trailing newline', '{}\n'],
    ['an escaped form of a plain character', '"\\u0061"'],
    ['broken JSON', '{'],
  ])('refuses to parse %s', (_name, json) => {
    expect(() => parse(json)).toThrow(code('import.bundle.noncanonical'));
  });

  it('refuses invalid UTF-8', () => {
    expect(() => parseCanonicalJson(Uint8Array.from([0x22, 0xc3, 0x28, 0x22]), MAX)).toThrow(code('import.bundle.noncanonical'));
  });

  it('hashes raw bytes', () => {
    expect(sha256Hex(Buffer.from('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('bounds the canonical byte length exactly', () => {
    expect(canonicalJson('é', 4).length).toBe(4);
    expect(() => canonicalJson('é', 3)).toThrow(code('import.bound.exceeded'));
    expect(() => parseCanonicalJson(Buffer.from('"é"'), 3)).toThrow(code('import.bound.exceeded'));
  });

  it('bounds nesting at 64 levels', () => {
    const nested = (depth: number) => '['.repeat(depth) + ']'.repeat(depth);
    expect(() => parse(nested(64))).not.toThrow();
    expect(() => parse(nested(65))).toThrow(code('import.bound.exceeded'));
    expect(() => canonicalJson(JSON.parse(nested(65)) as JsonValue, MAX)).toThrow(code('import.bound.exceeded'));
  });

  describe.each([
    ['jsonNodes', IMPORT_LIMITS.jsonNodes],
    ['manifestJsonNodes', IMPORT_LIMITS.manifestJsonNodes],
  ])('the %s limit', (_name, limit) => {
    // The root counts as one node, then each array element.
    const array = (nodes: number) => `[${new Array(nodes - 1).fill('0').join(',')}]`;

    it('accepts just below and exactly the limit and refuses one more', () => {
      expect(() => parse(array(limit - 1), limit)).not.toThrow();
      expect(() => parse(array(limit), limit)).not.toThrow();
      expect(() => parse(array(limit + 1), limit)).toThrow(code('import.bound.exceeded'));
    });
  });

  it('counts object keys and values, nested opaque values included, and ignores structure inside strings', () => {
    // root + key + object + key + value
    const json = '{"a":{"[{,:\\"":"[1,2,3]"}}';
    expect(() => parse(json, 5)).not.toThrow();
    expect(() => parse(json, 4)).toThrow(code('import.bound.exceeded'));
    expect(() => canonicalJson(JSON.parse(json) as JsonValue, MAX, 4)).toThrow(code('import.bound.exceeded'));
  });

  it('refuses millions of elements before JSON.parse', () => {
    const bytes = Buffer.from(`[${new Array(3_000_000).fill('0').join(',')}]`);
    const spy = jest.spyOn(JSON, 'parse');
    try {
      expect(bytes.length).toBeLessThan(MAX);
      expect(() => parseCanonicalJson(bytes, MAX)).toThrow(code('import.bound.exceeded'));
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('bounded JSON a person wrote', () => {
  const guard = (json: string, maxBytes = MAX, maxNodes: number = IMPORT_LIMITS.jsonNodes) => guardBoundedJson(Buffer.from(json), maxBytes, maxNodes);
  const bounded = (json: string, maxBytes = MAX, maxNodes: number = IMPORT_LIMITS.jsonNodes) => parseBoundedJson(Buffer.from(json), maxBytes, maxNodes);

  it('accepts whitespace and any key order, and the same key in different objects', () => {
    const json = '{ "b": [ { "a": 1 }, { "a": 2 } ],\n  "a": "\\u0061{,}" }\n';
    expect(guard(json)).toBe(json);
    expect(bounded(json)).toEqual({ b: [{ a: 1 }, { a: 2 }], a: 'a{,}' });
  });

  it.each([
    '1.5',
    '-0.0',
    '1e3',
    '1E+2',
    '9007199254740993',
    '{"a":[123456789012345678901234567890]}',
  ])('returns %s as text from the guard and refuses it from the parse', (number) => {
    const json = `{"n": ${number}}`;
    expect(guard(json)).toBe(json);
    expect(() => bounded(json)).toThrow(code('import.bundle.invalid_schema'));
  });

  it.each([
    ['a duplicate key', '{"a":1,"a":2}'],
    ['a duplicate key written with an escape', '{"x":{"a":1,"\\u0061":2}}'],
    ['a duplicate key after a nested object', '{"a":{"b":1},"a":2}'],
    ['a duplicate key after a string holding structure', '{"a":"},{","b":1,"a":2}'],
    ['a BOM', '\ufeff{}'],
    ['broken JSON', '{"a":}'],
    ['a trailing comma', '[1,]'],
  ])('refuses %s in both', (_name, json) => {
    expect(() => guard(json)).toThrow(code('import.bundle.invalid_schema'));
    expect(() => bounded(json)).toThrow(code('import.bundle.invalid_schema'));
  });

  it('refuses invalid UTF-8 in both', () => {
    const bytes = Uint8Array.from([0x22, 0xc3, 0x28, 0x22]);
    expect(() => guardBoundedJson(bytes, MAX, 10)).toThrow(code('import.bundle.invalid_schema'));
    expect(() => parseBoundedJson(bytes, MAX, 10)).toThrow(code('import.bundle.invalid_schema'));
  });

  it.each([
    ['depth', () => ['['.repeat(65) + ']'.repeat(65), MAX, IMPORT_LIMITS.jsonNodes] as const],
    ['nodes', () => ['[0,0,0,0]', MAX, 4] as const],
    ['bytes', () => ['"abcdef"', 7, IMPORT_LIMITS.jsonNodes as number] as const],
  ])('refuses a %s overrun in both', (_name, input) => {
    const [json, maxBytes, maxNodes] = input();
    expect(() => guard(json, maxBytes, maxNodes)).toThrow(code('import.bound.exceeded'));
    expect(() => bounded(json, maxBytes, maxNodes)).toThrow(code('import.bound.exceeded'));
  });

  it('leaves the canonical parse refusing a duplicate key as noncanonical', () => {
    expect(() => parse('{"a":1,"\\u0061":2}')).toThrow(code('import.bundle.noncanonical'));
  });
});
