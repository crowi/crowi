import { describe, expect, it } from 'vitest';
import { splitUrls } from './split-urls';

const urls = (text: string) =>
  splitUrls(text)
    .filter((segment) => segment.isUrl)
    .map((segment) => segment.text);

describe('splitUrls', () => {
  it.each<[input: string, expected: string[]]>([
    // Plain
    ['https://example.com', ['https://example.com']],
    ['http://example.com/a', ['http://example.com/a']],
    ['HTTPS://Example.com/A', ['HTTPS://Example.com/A']],
    ['http://localhost:4333/a', ['http://localhost:4333/a']],
    ['http://[::1]:3000/a', ['http://[::1]:3000/a']],
    // Query and fragment
    ['https://example.com/a?b=1&c=%E3%81%82#d-e', ['https://example.com/a?b=1&c=%E3%81%82#d-e']],
    ['https://example.com/a/?q=x.', ['https://example.com/a/?q=x']],
    ['https://example.com/?next=https://example.org/a', ['https://example.com/?next=https://example.org/a']],
    // Punctuation right after
    ['See https://example.com/a.', ['https://example.com/a']],
    ['https://example.com/a, https://example.com/b; https://example.com/c!?', ['https://example.com/a', 'https://example.com/b', 'https://example.com/c']],
    ['https://example.com/a...', ['https://example.com/a']],
    ['"https://example.com/a"', ['https://example.com/a']],
    ["'https://example.com/a'", ['https://example.com/a']],
    ['**https://example.com/a**', ['https://example.com/a']],
    ['<https://example.com/a>', ['https://example.com/a']],
    ['https://example.com/a。次', ['https://example.com/a']],
    ['https://example.com/a、https://example.com/b', ['https://example.com/a', 'https://example.com/b']],
    ['（https://example.com/a）', ['https://example.com/a']],
    ['「https://example.com/a」', ['https://example.com/a']],
    // Japanese with no space on either side
    ['詳細はhttps://example.com/aを見てください', ['https://example.com/a']],
    ['https://example.com/a.を見る', ['https://example.com/a']],
    ['https://example.com/a　次', ['https://example.com/a']],
    // Brackets
    ['(https://example.com/a)', ['https://example.com/a']],
    ['(see https://example.com/a), then', ['https://example.com/a']],
    ['https://en.wikipedia.org/wiki/Foo_(bar)', ['https://en.wikipedia.org/wiki/Foo_(bar)']],
    ['(https://en.wikipedia.org/wiki/Foo_(bar))', ['https://en.wikipedia.org/wiki/Foo_(bar)']],
    ['https://en.wikipedia.org/wiki/Foo_(bar).', ['https://en.wikipedia.org/wiki/Foo_(bar)']],
    ['[https://example.com/a]', ['https://example.com/a']],
    ['[https://example.com/a](https://example.com/b)', ['https://example.com/a', 'https://example.com/b']],
    // Several in one comment
    ['https://example.com/a https://example.com/b\nhttps://example.com/c', ['https://example.com/a', 'https://example.com/b', 'https://example.com/c']],
    // Not links
    ['javascript:alert(1)', []],
    ['data:text/html,x ftp://example.com file:///etc/hosts mailto:a@example.com', []],
    ['example.com www.example.com //example.com', []],
    ['https://', []],
    ['https://。', []],
    ['https://... http:///a', []],
    ['xhttps://example.com', []],
    ['https://example.com:99999/a', []],
    ['https://example.com:99999/?next=https://example.org https://example.com/a', ['https://example.com/a']],
    ['', []],
  ])('%j', (input, expected) => {
    expect(urls(input)).toEqual(expected);
    // Nothing of the comment is lost or reordered.
    expect(
      splitUrls(input)
        .map((segment) => segment.text)
        .join(''),
    ).toBe(input);
  });

  it.each([
    ['restarts a URL at every bracket', 'https://a.b)', 5_000],
    ['holds many starts but never parses', 'https://example.com:99999/', 0],
  ])('stays fast on a long run that %s', (_name, unit, expected) => {
    const input = unit.repeat(5_000);
    const startedAt = performance.now();
    expect(urls(input)).toHaveLength(expected);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });
});
