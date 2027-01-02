import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatTocLine, tocLabel } from './toc';

describe('tocLabel', () => {
  it('strips inline html', () => {
    assert.equal(tocLabel('Hello <b>world</b>'), 'Hello world');
  });

  it('collapses newlines and runs of whitespace', () => {
    assert.equal(tocLabel('  Setext\n  heading   here \n'), 'Setext heading here');
  });
});

describe('formatTocLine', () => {
  it('prefixes the anchorId and repeats # by level', () => {
    assert.equal(formatTocLine({ level: 1, text: 'Top', anchorId: 'top' }), 'top\t# Top');
    assert.equal(formatTocLine({ level: 3, text: 'A <i>b</i>', anchorId: 'a-b' }), 'a-b\t### A b');
    assert.equal(formatTocLine({ level: 6, text: 'Deep', anchorId: 'deep-1' }), 'deep-1\t###### Deep');
  });
});
