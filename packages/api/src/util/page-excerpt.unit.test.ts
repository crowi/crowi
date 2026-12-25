import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { FEED_EXCERPT_MAX_CHARS } from '@crowi/api-contract';

import { RENDERER_PIPELINE_VERSION } from 'src/renderer/version';

import { buildExcerptFromAst, buildRevisionExcerpt, FEED_EXCERPT_MAX_DEPTH, FEED_EXCERPT_SCAN_CHARS, FEED_EXCERPT_SCAN_NODES } from './page-excerpt';

const text = (value: unknown) => ({ type: 'text', value });
const node = (type: string, ...children: unknown[]) => ({ type, children });
const paragraph = (...children: unknown[]) => node('paragraph', ...children);
const root = (...children: unknown[]) => node('root', ...children);
const excerptOf = (...blocks: unknown[]) => buildExcerptFromAst(root(...blocks));
const item = (...children: unknown[]) => node('listItem', ...children);

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const graphemes = (value: string) => Array.from(segmenter.segment(value), ({ segment }) => segment);

describe('buildExcerptFromAst', () => {
  it('takes the paragraph after a heading and leaves out what is not prose', () => {
    const result = excerptOf(
      { type: 'yaml', value: 'title: frontmatter' },
      { type: 'crowiFrontmatter', value: 'secret' },
      node('heading', text('Heading')),
      { type: 'code', value: 'code()' },
      node('table', node('tableRow', node('tableCell', text('cell')))),
      { type: 'html', value: '<p>html</p>' },
      node('crowiFigure', text('figure')),
      paragraph({ type: 'image', url: '/x.png', alt: 'alt' }),
      paragraph(
        text('See '),
        { type: 'link', url: 'https://example.com/hidden', children: [node('strong', text('the doc'))] },
        { type: 'inlineCode', value: 'code' },
        { type: 'html', value: '<b>' },
        { type: 'footnoteReference', identifier: '1' },
        { type: 'break' },
        text('now.'),
      ),
      paragraph(text('second')),
    );
    expect(result).toBe('See the doc now.');
  });

  it('reads the first non-empty item of a heading-and-list body, nested and task lists included', () => {
    const list = node(
      'list',
      item(paragraph()),
      item(node('list', { ...item(paragraph(text('nested task'))), checked: false })),
      item(paragraph(text('later'))),
    );
    expect(excerptOf(node('heading', text('Daily')), list)).toBe('nested task');
    expect(excerptOf(node('blockquote', paragraph(text('quoted'))))).toBe('quoted');
  });

  it('does not descend past the depth limit', () => {
    let block: unknown = paragraph(text('deep'));
    for (let i = 0; i <= FEED_EXCERPT_MAX_DEPTH; i++) block = node('blockquote', block);
    expect(excerptOf(block, paragraph(text('shallow')))).toBe('shallow');
  });

  it('cuts a long paragraph at the grapheme limit with an ellipsis', () => {
    const exact = 'a'.repeat(FEED_EXCERPT_MAX_CHARS);
    expect(excerptOf(paragraph(text(exact)))).toBe(exact);
    const long = excerptOf(paragraph(text(`${exact}b`))) as string;
    expect(graphemes(long)).toHaveLength(FEED_EXCERPT_MAX_CHARS);
    expect(long.endsWith('…')).toBe(true);
  });

  it('collapses whitespace and reads only the start of a huge value', () => {
    expect(excerptOf(paragraph(text('  a \n\t b  ')))).toBe('a b');
    const huge = `${' '.repeat(FEED_EXCERPT_SCAN_CHARS)}${'x'.repeat(4_000_000)}`;
    expect(excerptOf(paragraph(text(huge)), paragraph(text('next')))).toBe('next');
  });

  it.each([
    ['ZWJ emoji', '👨‍👩‍👧‍👦'.repeat(100)],
    ['surrogate pairs', `a${'😀'.repeat(300)}`],
    ['combining marks', `${'é'.repeat(100)}${'ぱ'.repeat(200)}`],
    ['stacked combining marks at the limit', 'é̂̃̄̅'.repeat(100)],
  ])('never splits a cluster of %s', (_name, source) => {
    const result = excerptOf(paragraph(text(source))) as string;
    expect(result.isWellFormed()).toBe(true);
    expect(result.endsWith('…')).toBe(true);
    const shown = graphemes(result.slice(0, -1));
    expect(shown.length).toBeLessThan(FEED_EXCERPT_MAX_CHARS);
    expect(shown).toEqual(graphemes(source).slice(0, shown.length));
  });

  it('answers null without prose or past the node limit', () => {
    expect(excerptOf(node('heading', text('only')), paragraph(text('   ')))).toBeNull();
    const many = Array.from({ length: FEED_EXCERPT_SCAN_NODES + 1 }, () => ({ type: 'thematicBreak' }));
    expect(excerptOf(...many, paragraph(text('late')))).toBeNull();
    expect(excerptOf(paragraph(...Array.from({ length: FEED_EXCERPT_SCAN_NODES + 1 }, () => ({ type: 'image' }))))).toBeNull();
  });

  it('answers null for a malformed tree instead of throwing', () => {
    for (const ast of [null, undefined, 'text', 3, [], {}, { type: 'root' }, { type: 'root', children: 'x' }]) {
      expect(buildExcerptFromAst(ast)).toBeNull();
    }
    expect(excerptOf(null, 1, 'x', { type: 3, children: [] }, node('x-plugin-foo', text('no')), { type: 'paragraph', children: 'no' })).toBeNull();
    expect(excerptOf(paragraph(text(5), null, node('inlineMath', text('no'))))).toBeNull();
  });

  it('skips unknown or broken nodes and keeps reading the rest', () => {
    const result = excerptOf(
      node('x-plugin-foo', paragraph(text('hidden'))),
      { type: 'crowiLinkCard' },
      null,
      { type: 'blockquote', children: 'broken' },
      paragraph(text(42), text('kept'), { type: 'crowiOpaque', children: [text('no')] }),
    );
    expect(result).toBe('kept');
  });
});

describe('buildRevisionExcerpt', () => {
  const source = { contentType: 'markdown', rendererVersion: RENDERER_PIPELINE_VERSION, renderedAst: root(paragraph(text('body'))) };

  it('requires Markdown and an AST of the current renderer', () => {
    expect(buildRevisionExcerpt(source)).toBe('body');
    expect(buildRevisionExcerpt({ ...source, contentType: null })).toBe('body');
    expect(buildRevisionExcerpt({ ...source, contentType: 'artifact' })).toBeNull();
    expect(buildRevisionExcerpt({ ...source, rendererVersion: 'old' })).toBeNull();
    expect(buildRevisionExcerpt({ ...source, renderedAst: undefined })).toBeNull();
    expect(buildRevisionExcerpt({ ...source, renderedAst: paragraph(text('not a root')) })).toBeNull();
  });
});

it('imports no database and no Crowi', () => {
  const code = readFileSync(join(__dirname, 'page-excerpt.ts'), 'utf8');
  const imports = Array.from(code.matchAll(/from '([^']+)'/g), (match) => match[1]);
  expect(imports.sort()).toEqual(['@crowi/api-contract', 'src/renderer/version']);
});
