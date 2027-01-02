import {
  codeSpan,
  escapeText,
  ImportBundleError,
  ImportSourceFailureError,
  joinBodies,
  linkAddress,
  type MarkdownSink,
  MarkdownWriter,
  normalizeSourceText,
  plainAtom,
  renderAtoms,
  renderImage,
  renderLink,
  startsWithScheme,
} from './index';

const sink = () => {
  const links: string[] = [];
  let codes = 0;
  const value: MarkdownSink = {
    link: (address) => links.push(address),
    inlineCode: () => {
      codes += 1;
    },
  };
  return { value, links, codes: () => codes };
};

describe('writing source strings', () => {
  test('escapes syntax and keeps what escapes cannot in code', () => {
    expect(escapeText('# *a* [b]')).toBe('\\# \\*a\\* \\[b\\]');
    expect(escapeText('https://x.test a@b', true)).toBe('https\\://x.test a\\@b');
    expect(codeSpan('a`b')).toBe('``a`b``');
    expect(codeSpan('a|b', true)).toBe('`a\\|b`');
    const out = sink();
    expect(renderAtoms([plainAtom('see [[x]]')], out.value)).toBe('see `[[x]]`');
    expect(out.codes()).toBe(1);
  });

  test('records each destination as the parser reads it', () => {
    const out = sink();
    expect(renderLink('a', 'https://x.test/a b\u0001', out.value)).toBe('[a](<https://x.test/a b%01>)');
    expect(renderImage('[x]', '<i>', out.value)).toBe('![\\[x\\]](<%3Ci%3E>)');
    expect(renderAtoms([plainAtom('t', { link: 'p|q' })], out.value, { table: true })).toBe('[t](<p\\|q>)');
    expect(out.links).toEqual(['https://x.test/a b%01', '%3Ci%3E', 'p|q']);
    expect(linkAddress('a\nb')).toBe('a%0Ab');
  });

  test('a scheme is read as a browser reads it', () => {
    expect(startsWithScheme(' \u0001No\ttion:page/1', 'notion:')).toBe(true);
    expect(startsWithScheme('Confluence-user:x', 'confluence-')).toBe(true);
    expect(startsWithScheme('https://notion.test', 'notion:')).toBe(false);
  });

  test('normalizes line ends and NUL, and refuses a lone surrogate', () => {
    expect(normalizeSourceText('a\r\nb\rc\0d')).toEqual({ text: 'a\nb\nc\uFFFDd', replacedNul: true });
    expect(normalizeSourceText('a')).toEqual({ text: 'a', replacedNul: false });
    expect(() => normalizeSourceText('\uD800')).toThrow(ImportSourceFailureError);
  });

  test('keeps adjacent lists apart and bounds the size', () => {
    expect(joinBodies(['- a', '', '- b', 'c', '1. d'], 1000)).toBe('- a\n\n<!-- -->\n\n- b\n\nc\n\n<!-- -->\n\n1. d');
    expect(joinBodies(['a', '- b'], 1000)).toBe('a\n\n- b');
    expect(joinBodies([], 0)).toBe('');
    expect(() => joinBodies(['abc', 'def'], 7)).toThrow(ImportBundleError);
    expect(joinBodies(['abc', 'def'], 8)).toBe('abc\n\ndef');
    const writer = new MarkdownWriter(3);
    writer.block('abc');
    expect(writer.text()).toBe('abc');
    expect(() => writer.block('d')).toThrow(ImportBundleError);
  });
});
