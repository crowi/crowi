import { formatTocLine, tocLabel } from './toc';

describe('tocLabel', () => {
  it('strips inline html', () => {
    expect(tocLabel('Hello <b>world</b>')).toBe('Hello world');
  });

  it('collapses newlines and runs of whitespace', () => {
    expect(tocLabel('  Setext\n  heading   here \n')).toBe('Setext heading here');
  });
});

describe('formatTocLine', () => {
  it('prefixes the anchorId and repeats # by level', () => {
    expect(formatTocLine({ level: 1, text: 'Top', anchorId: 'top' })).toBe('top\t# Top');
    expect(formatTocLine({ level: 3, text: 'A <i>b</i>', anchorId: 'a-b' })).toBe('a-b\t### A b');
    expect(formatTocLine({ level: 6, text: 'Deep', anchorId: 'deep-1' })).toBe('deep-1\t###### Deep');
  });
});
