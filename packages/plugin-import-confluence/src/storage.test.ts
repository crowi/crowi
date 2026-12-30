import { execFileSync } from 'node:child_process';
import { dirname } from 'node:path';

import { IMPORT_LIMITS, ImportSourceFailureError } from '@crowi/import-contract';
import { STORAGE_ENTITIES } from './entities';
import { STORAGE_MAX_CELLS, STORAGE_MAX_NODES } from './limits';
import { attributeOf, collectUserIds, parseStorage, StorageTree, type XmlElement, type XmlText } from './storage';
import { convert, limits } from './test-fixtures';

const root = (storage: string, bounds = IMPORT_LIMITS): XmlElement => StorageTree.rootOf(parseStorage(storage, bounds));

const codeOf = (run: () => unknown): string | null => {
  try {
    run();
    return null;
  } catch (error) {
    expect(error).toBeInstanceOf(ImportSourceFailureError);
    return (error as ImportSourceFailureError).code;
  }
};
const INVALID = 'import.source.invalid_encoding';
const LIMIT = 'import.source.result_limit';

describe('entities', () => {
  test('the XHTML 1.0 entities read as the characters of their names', () => {
    const names = Object.keys(STORAGE_ENTITIES);
    expect(names).toHaveLength(253);
    // parse5 is an ES module, which the module loader of jest cannot require.
    const script = `const { parseFragment } = require('parse5'); process.stdout.write(JSON.stringify(process.argv.slice(1).map((name) => parseFragment('&' + name + ';').childNodes[0].value)))`;
    const decoded = JSON.parse(execFileSync(process.execPath, ['-e', script, ...names], { cwd: dirname(__dirname), encoding: 'utf8' })) as string[];
    names.forEach((name, index) => {
      // The two differ between the DTDs of XHTML 1.0 and HTML.
      const expected = name === 'lang' ? '\u2329' : name === 'rang' ? '\u232A' : decoded[index];
      const [child] = root(`<p>&${name};</p>`).children;
      expect([name, ((child as XmlElement).children[0] as XmlText).value]).toEqual([name, expected]);
    });
  });

  test('CDATA keeps the spelling', () => {
    const [p] = root('<p><![CDATA[&nbsp; <b>]]></p>').children as XmlElement[];
    expect(p.children).toEqual([{ type: 'text', value: '&nbsp; <b>', cdata: true }]);
  });
});

test('names follow the namespace, not the prefix', () => {
  const [a, b, c] = root('<x:page xmlns:x="http://atlassian.com/resource/identifier" x:content-title="t"/><ri:url ri:value="v"/><ac:a xmlns:ac="urn:other"/>')
    .children as XmlElement[];
  expect([a.name, attributeOf(a, 'ri:content-title'), b.name, c.name]).toEqual(['ri:page', 't', 'ri:url', 'unknown']);
});

test('collects valid account ids once, in document order', () => {
  const long = 'x'.repeat(IMPORT_LIMITS.refFieldBytes + 1);
  const storage = ['b', 'a', 'b', '', 'c&#10;d', long, 'é'].map((id) => `<ri:user ri:account-id="${id}"/>`).join('') + '<ri:user ri:userkey="k"/>';
  expect(collectUserIds(parseStorage(storage, IMPORT_LIMITS))).toEqual(['b', 'a', 'é']);
});

test.each([
  ['a DTD', '<!DOCTYPE x SYSTEM "file:///etc/passwd"><p/>'],
  ['an external entity', '<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><p>&e;</p>'],
  ['an undefined entity', '<p>&nope;</p>'],
  ['an entity named like a property', '<p>&constructor;</p>'],
  ['a processing instruction', '<p><?x y?></p>'],
  ['an XML declaration', '<?xml version="1.0"?><p/>'],
  ['an undeclared prefix', '<zz:p/>'],
  ['a duplicate attribute', '<p a="1" a="2"/>'],
  ['an unclosed tag', '<p>'],
  ['a mismatched tag', '<p></q>'],
  ['a second root', '</crowi-storage-root><crowi-storage-root>'],
  ['a lone surrogate', '<p>\uD800</p>'],
  ['a character XML cannot hold', '<p>\u0001</p>'],
  ['a reference to NUL', '<p>&#0;</p>'],
])('refuses %s with a fixed code and no input in the message', (_name, storage) => {
  let caught: Error | undefined;
  try {
    parseStorage(storage, IMPORT_LIMITS);
  } catch (error) {
    caught = error as Error;
  }
  expect(caught).toBeInstanceOf(ImportSourceFailureError);
  expect((caught as ImportSourceFailureError).code).toBe(INVALID);
  expect(caught?.message).toBe('The source reported a failure.');
  expect((caught as Error & { cause?: unknown }).cause).toBeUndefined();
});

describe('limits', () => {
  test('bytes, counted in UTF-8', () => {
    expect(codeOf(() => parseStorage('éé', limits({ bodyBytes: 4 })))).toBeNull();
    expect(codeOf(() => parseStorage('éé', limits({ bodyBytes: 3 })))).toBe(LIMIT);
  });

  test('depth: the root is 1, and attributes and text are one below their element', () => {
    const nested = (n: number) => `${'<a>'.repeat(n)}${'</a>'.repeat(n)}`;
    expect(codeOf(() => parseStorage(nested(3), limits({ jsonDepth: 4 })))).toBeNull();
    expect(codeOf(() => parseStorage(nested(4), limits({ jsonDepth: 4 })))).toBe(LIMIT);
    expect(codeOf(() => parseStorage('<a b="1"/>', limits({ jsonDepth: 2 })))).toBe(LIMIT);
    expect(codeOf(() => parseStorage('<a b="1"/>', limits({ jsonDepth: 3 })))).toBeNull();
    for (const storage of ['<a>t</a>', '<a><![CDATA[t]]></a>', '<a><!--t--></a>']) {
      expect(codeOf(() => parseStorage(storage, limits({ jsonDepth: 2 })))).toBe(LIMIT);
      expect(codeOf(() => parseStorage(storage, limits({ jsonDepth: 3 })))).toBeNull();
    }
  });

  // The root and its four namespace declarations are 5 nodes.
  const budget = STORAGE_MAX_NODES - 5;

  test.each([
    ['elements', (n: number) => '<a/>'.repeat(n)],
    ['comments', (n: number) => '<!---->'.repeat(n)],
    ['attributes', (n: number) => `<a${Array.from({ length: n - 1 }, (_, i) => ` a${i}=""`).join('')}/>`],
    ['namespace declarations', (n: number) => `<a${Array.from({ length: n - 1 }, (_, i) => ` xmlns:a${i}="u"`).join('')}/>`],
  ])('nodes: %s up to the limit, not one more', (_name, make) => {
    expect(codeOf(() => parseStorage(make(budget), IMPORT_LIMITS))).toBeNull();
    expect(codeOf(() => parseStorage(make(budget + 1), IMPORT_LIMITS))).toBe(LIMIT);
  });

  test('a tree near the limit can be read again and again', () => {
    const storage = '<a/>'.repeat(budget);
    for (let i = 0; i < 3; i++) expect(codeOf(() => parseStorage(storage, IMPORT_LIMITS))).toBeNull();
  });

  test('deep nesting and very many attributes stop at the limit, however large the input', () => {
    const attributes = (n: number) => `<a${Array.from({ length: n }, (_, i) => ` a${i}=""`).join('')}/>`;
    expect(codeOf(() => parseStorage('<a>'.repeat(1_000_000), IMPORT_LIMITS))).toBe(LIMIT);
    expect(codeOf(() => parseStorage(attributes(600_000), IMPORT_LIMITS))).toBe(LIMIT);
  });

  test('stops at the limit instead of reading a much larger input', () => {
    // An input many times over the limit takes about as long as one just over it.
    const time = (storage: string): number => {
      const started = process.hrtime.bigint();
      expect(codeOf(() => parseStorage(storage, IMPORT_LIMITS))).toBe(LIMIT);
      return Number(process.hrtime.bigint() - started);
    };
    const best = (storage: string) => Math.min(time(storage), time(storage), time(storage));
    for (const unit of ['<a/>', '<a b=""/>']) {
      const small = best(unit.repeat(STORAGE_MAX_NODES + 1));
      const large = best(unit.repeat((STORAGE_MAX_NODES + 1) * 3));
      // Reading the whole input would take three times as long.
      expect(large).toBeLessThan(small * 2);
    }
  });
});

describe('cells', () => {
  const table = (rows: string) => `<table><tbody>${rows}</tbody></table>`;
  const side = Math.sqrt(STORAGE_MAX_CELLS);

  test('the area of all tables of a page, header included, is bounded', () => {
    // A synthesized header row counts.
    expect(codeOf(() => convert(table(`<tr><td colspan="${side}" rowspan="${side - 1}"/></tr>`)))).toBeNull();
    expect(codeOf(() => convert(table(`<tr><td colspan="${side}" rowspan="${side}"/></tr>`)))).toBe(LIMIT);
    expect(codeOf(() => convert(table(`<tr><th colspan="${side}" rowspan="${side}"/></tr>`)))).toBeNull();
    const half = table(`<tr><th colspan="${side}" rowspan="${side / 2}"/></tr>`);
    expect(codeOf(() => convert(half + half))).toBeNull();
    expect(codeOf(() => convert(half + half + table('<tr><th/></tr>')))).toBe(LIMIT);
    // Nested tables are charged too.
    expect(codeOf(() => convert(table(`<tr><th colspan="${side}" rowspan="${side}"><table><tbody><tr><th/></tr></tbody></table></th></tr>`)))).toBe(LIMIT);
  });

  test.each([
    'colspan="1000000000000"',
    'rowspan="9007199254740991"',
    `colspan="${side}" rowspan="${side + 1}"`,
  ])('a huge span %s stops before anything is allocated', (spans) => {
    expect(codeOf(() => convert(table(`<tr><td ${spans}/></tr>`)))).toBe(LIMIT);
  });

  test('many rows without cells under a wide cell stop', () => {
    expect(codeOf(() => convert(table(`<tr><td colspan="100"/></tr>${'<tr/>'.repeat(1000)}`)))).toBe(LIMIT);
  });

  test.each(['0', '-1', '1.5', 'x', '', '9007199254740993', '123456789012345678901'])('refuses the span %j', (span) => {
    expect(codeOf(() => convert(table(`<tr><td colspan="${span}"/></tr>`)))).toBe(INVALID);
  });

  test('refuses overlapping cells', () => {
    expect(codeOf(() => convert(table('<tr><td/><td rowspan="2"/></tr><tr><td colspan="2"/></tr>')))).toBe(INVALID);
  });
});
