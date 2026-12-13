import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decodePagePathFromUrl, decodeRelativeRefPath, isExternalRef, resolveRelativeHref, resolveWikiPath, wikiLinkTargetToHref } from '../index';

// Shared corpus with the iOS app's `WikiPathResolverTests.swift`.
const PATH_CORPUS: Array<[source: string, ref: string, expected: string | null]> = [
  ['/X/logs/page', 'sibling', '/X/logs/sibling'],
  ['/X/logs/page', './sibling', '/X/logs/sibling'],
  ['/X/logs/page', '..', '/X/'],
  ['/X/logs/page', '../..', '/'],
  ['/X/logs/page', '../sibling', '/X/sibling'],
  ['/X/logs/', 'sibling', '/X/logs/sibling'],
  ['/X/logs/', '..', '/X/'],
  ['/X/logs/page', 'sub/', '/X/logs/sub/'],
  ['/X/logs/page', 'sub', '/X/logs/sub'],
  ['/X/logs/page', '/abs/page', '/abs/page'],
  ['/X/logs/page', '../../../../..', '/'],
  ['/X/logs/page', 'https://example.com', null],
  ['/X/logs/page', 'http://x', null],
  ['/X/logs/page', '//example.com', null],
  ['/X/logs/page', 'mailto:a@b.c', null],
  ['/X/logs/page', '#anchor', null],
  ['/X/logs/page', '', null],
  ['/X/logs/page', 'a/b:c', '/X/logs/a/b:c'],
  ['/X/logs/page', 'Q1:plan', null],
  ['/X/logs/page', './Q1:plan', '/X/logs/Q1:plan'],
  ['/X/logs/page', './a+b', '/X/logs/a+b'],
  ['/Weall/dev/memo/2026/08/18/weall-skill-family改善監査', './spec転記経路の2つの穴', '/Weall/dev/memo/2026/08/18/spec転記経路の2つの穴'],
];

const URL_CORPUS: Array<[href: string, path: string, resolved: string]> = [
  ['sibling', '/X/logs/sibling', '/X/logs/sibling'],
  ['./sibling', '/X/logs/sibling', '/X/logs/sibling'],
  ['..', '/X/', '/X/'],
  ['../x#h', '/X/x', '/X/x#h'],
  ['b?return=/../c#h', '/X/logs/b', '/X/logs/b?return=/../c#h'],
  ['sibling?filter=a%26b', '/X/logs/sibling', '/X/logs/sibling?filter=a%26b'],
  ['50%-off', '/X/logs/50%-off', '/X/logs/50%25-off'],
  ['50%25-off', '/X/logs/50%-off', '/X/logs/50%25-off'],
  ['a%2520b', '/X/logs/a%20b', '/X/logs/a%2520b'],
  ['my page', '/X/logs/my page', '/X/logs/my+page'],
  ['my%20page', '/X/logs/my page', '/X/logs/my+page'],
  ['my+page', '/X/logs/my page', '/X/logs/my+page'],
  ['日本', '/X/logs/日本', '/X/logs/%E6%97%A5%E6%9C%AC'],
  ['%E6%97%A5%E6%9C%AC', '/X/logs/日本', '/X/logs/%E6%97%A5%E6%9C%AC'],
  ['Q1%3Aplan', '/X/logs/Q1:plan', '/X/logs/Q1%3Aplan'],
  ['./Q1:plan', '/X/logs/Q1:plan', '/X/logs/Q1%3Aplan'],
  ['b?q=%E6%97%A5#%E7%AF%80', '/X/logs/b', '/X/logs/b?q=%E6%97%A5#%E7%AF%80'],
];

const UNRESOLVABLE = ['%FF', '%2Fnotes', 'a%2Fb', '#h', '?q', '/abs', 'Q1:plan', 'mailto:x', 'https://e.com', 'a\uD800'];

describe('resolveWikiPath / isExternalRef', () => {
  for (const [source, ref, expected] of PATH_CORPUS) {
    it(`${source} + ${JSON.stringify(ref)} → ${expected}`, () => {
      assert.equal(resolveWikiPath(source, ref), expected);
      assert.equal(isExternalRef(ref), expected === null);
    });
  }
});

describe('resolveRelativeHref', () => {
  for (const [href, path, resolved] of URL_CORPUS) {
    it(`${href} → ${path}`, () => {
      const result = resolveRelativeHref('/X/logs/a', href);
      assert.deepEqual(result, { path, href: resolved });
      assert.equal(decodePagePathFromUrl(resolved.split(/[?#]/)[0]), path);
    });
  }

  for (const href of UNRESOLVABLE) {
    it(`${JSON.stringify(href)} → null`, () => {
      assert.equal(resolveRelativeHref('/X/logs/a', href), null);
    });
  }
});

describe('decodeRelativeRefPath', () => {
  it('decodes segment by segment and keeps a stray % literal', () => {
    assert.equal(decodeRelativeRefPath('./my+page'), './my page');
    assert.equal(decodeRelativeRefPath('./%E6%97%A5'), './日');
    assert.equal(decodeRelativeRefPath('50%-off'), '50%-off');
    assert.equal(decodeRelativeRefPath('%FF'), null);
  });
});

describe('wikiLinkTargetToHref', () => {
  it('keeps absolute targets, encodes explicit relative ones, and rejects the rest', () => {
    assert.equal(wikiLinkTargetToHref('/a b#s'), '/a b#s');
    assert.equal(wikiLinkTargetToHref('./my page#s'), './my+page#s');
    assert.equal(wikiLinkTargetToHref('../a%20b'), '../a%2520b');
    for (const target of ['b', '..', 'http://x', 'javascript:alert(1)', './a\uD800']) {
      assert.equal(wikiLinkTargetToHref(target), null, target);
    }
  });
});
