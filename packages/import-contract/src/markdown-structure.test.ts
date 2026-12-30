import type { Blockquote, Root } from 'mdast';

import {
  applyGithubAlerts,
  BARE_HTML_BREAK_RE,
  BREAK_PARENT_TYPES,
  type CrowiAlertVariant,
  GITHUB_ALERT_MARKER_LINE_RE,
  GITHUB_ALERT_VARIANTS,
  PHRASING_UNIT_TYPES,
} from './markdown-structure';

describe('public exports', () => {
  it('public barrel does not export the renderer internals', async () => {
    const barrel: Record<string, unknown> = await import('./index');
    for (const name of ['BARE_HTML_BREAK_RE', 'BREAK_PARENT_TYPES', 'PHRASING_UNIT_TYPES', 'GITHUB_ALERT_MARKER_LINE_RE', 'GITHUB_ALERT_VARIANTS']) {
      expect(barrel[name]).toBeUndefined();
    }
    // @ts-expect-error the variant type is not part of the public API
    const variant: import('./index').CrowiAlertVariant | null = null;
    expect(variant).toBeNull();
  });
});

describe('markdown structure internals', () => {
  describe('BARE_HTML_BREAK_RE (D-2)', () => {
    it.each([
      '<br>',
      '<br/>',
      '<br />',
      '<BR>',
      '<Br/>',
      '<bR />',
      '<br >',
      '<br  >',
      '<br\t>',
      '<br  />',
      '<br\t/>',
      '<br\n/>',
      '<BR >',
    ])('matches the accepted form %s', (value) => {
      expect(BARE_HTML_BREAK_RE.test(value)).toBe(true);
    });

    it.each([
      // JavaScript's `\s` matches these; remark-parse does not carry any of
      // them inside a tag (measured), so a value containing one can only come
      // from a plugin injecting it. Rejecting them keeps the accepted set to
      // shapes a Markdown source can actually produce.
      '<br\u00a0>',
      '<br\u2000/>',
      '<br\v>',
      '<br\f/>',
      '<br\ufeff>',
      // Whitespace AFTER the slash is not in CommonMark's open-tag grammar
      // (attributes, optional whitespace, optional `/`, `>`), so remark-parse
      // never emits this as an `html` node at all — measured, not assumed.
      // Kept as a regex-level case so the grammar boundary stays written down.
      '<br/ >',
      ' <br>',
      '<br> ',
      '<br class="x">',
      '<hr>',
      '<br><br>',
      'before<br>',
      '<br>after',
    ])('rejects %s', (value) => {
      expect(BARE_HTML_BREAK_RE.test(value)).toBe(false);
    });
  });

  describe('exported constants (D-3 / D-4)', () => {
    it('PHRASING_UNIT_TYPES is exactly paragraph/heading/tableCell', () => {
      expect(PHRASING_UNIT_TYPES).toEqual(new Set(['paragraph', 'heading', 'tableCell']));
    });

    it('BREAK_PARENT_TYPES is exactly the eight phrasing parents', () => {
      expect(BREAK_PARENT_TYPES).toEqual(new Set(['paragraph', 'heading', 'emphasis', 'strong', 'delete', 'link', 'linkReference', 'tableCell']));
    });
  });
});

describe('GitHub alert marker', () => {
  it('uses a stateless matcher, so no `lastIndex` carries between documents', () => {
    expect(GITHUB_ALERT_MARKER_LINE_RE.global).toBe(false);
    expect(GITHUB_ALERT_MARKER_LINE_RE.sticky).toBe(false);

    const body = '> [!NOTE]\n> body\n';
    const quote: Blockquote = {
      type: 'blockquote',
      children: [{ type: 'paragraph', children: [{ type: 'text', value: '[!NOTE]\nbody' }] }],
      position: { start: { line: 1, column: 1, offset: 0 }, end: { line: 2, column: 1, offset: body.length } },
    };
    const tree: Root = { type: 'root', children: [quote] };
    GITHUB_ALERT_MARKER_LINE_RE.lastIndex = 999;
    applyGithubAlerts(tree, body);
    expect(tree.children[0].type).toBe('crowiAlert');
    expect(GITHUB_ALERT_MARKER_LINE_RE.lastIndex).toBe(999);
  });

  it('lists exactly the five GitHub variants', () => {
    const variants: readonly CrowiAlertVariant[] = GITHUB_ALERT_VARIANTS;
    expect(variants).toEqual(['note', 'tip', 'important', 'warning', 'caution']);
  });
});
