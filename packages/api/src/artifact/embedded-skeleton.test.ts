import { isCompleteArtifactDocument, wrapArtifactFragment } from './embedded-skeleton';

describe('embedded artifact skeleton (AC-2)', () => {
  it.each([
    '<!doctype html><p>x</p>',
    '<!DOCTYPE html>',
    '<html><body></body></html>',
    '<HTML lang="ja">',
    '<html\n>',
    '\uFEFF<!doctype html>',
    '  \n\t<!doctype html>',
    '\uFEFF \r\n<html>',
  ])('treats %j as a complete document', (html) => {
    expect(isCompleteArtifactDocument(html)).toBe(true);
  });

  it.each(['<div>hello</div>', 'plain text', '', '<htmlx>', '<!-- <!doctype html> -->', '<p><html></p>', '<!doctypex>'])('treats %j as a fragment', (html) => {
    expect(isCompleteArtifactDocument(html)).toBe(false);
  });

  it('wraps a fragment in a script-free document that is itself complete', () => {
    const wrapped = wrapArtifactFragment('<button>ok</button>');
    expect(isCompleteArtifactDocument(wrapped)).toBe(true);
    expect(wrapped).toContain('<body><button>ok</button></body></html>');
    expect(wrapped).toContain('<meta charset="utf-8">');
    expect(wrapped).toContain('name="viewport"');
    expect(wrapped).toContain('color-scheme:light dark');
    expect(wrapped).not.toContain('<script');
  });
});
