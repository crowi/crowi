// @vitest-environment node
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { hostilePageHtmlFixtures } from './__fixtures__/page-html';
import { renderMdastToReactResult } from './render-mdast';

/**
 * RFC-0026 §13 — the hostile-HTML suite the EDIT/MANAGE split depends on,
 * run through the real page pipeline under the strict policy: an EDIT
 * author's raw HTML must not run code, submit or navigate, steal focus, or
 * draw over the application in a MANAGE viewer's session. A body the
 * sanitizer refuses outright (fails closed) shows nothing of the author's
 * markup, which passes trivially.
 */
describe('hostile author HTML under the strict policy (RFC-0026 §13)', () => {
  const renderStrict = (ast: unknown) => {
    const result = renderMdastToReactResult(ast, { sectionWrap: true, policy: 'strict', components: {} });
    return result.status === 'ok' ? renderToStaticMarkup(result.node) : '';
  };

  for (const fixture of hostilePageHtmlFixtures) {
    it(`${fixture.id} ${fixture.label}: no live script, handler, form, focus steal, overlay or unsafe URL reaches the markup`, () => {
      const html = renderStrict(fixture.ast ?? { type: 'root', children: [{ type: 'html', value: fixture.html }] });
      // React's own `<link rel="preload" as="image">` hint for each image is not body markup.
      expect(html.replace(/<link rel="preload" as="image"[^>]*>/g, '')).not.toMatch(
        /<(script|style|iframe|object|embed|form|button|textarea|select|dialog|template|meta|base|link|label)\b/i,
      );
      expect(html).not.toMatch(/<input(?![^>]*type="checkbox")/i);
      expect(html).not.toMatch(/\son[a-z]+=/i);
      expect(html).not.toMatch(/(href|src|action|formaction)="\s*(javascript|vbscript|data:text)/i);
      expect(html).not.toMatch(/\s(autofocus|tabindex|contenteditable|accesskey|popover|popovertarget|commandfor|srcset|target="_(top|parent)")/i);
      expect(html).not.toMatch(/position:\s*(fixed|absolute|sticky)|z-index|opacity|transform/i);
      expect(html).not.toMatch(/\sid="(radix-)?_[rR]_/);
    });
  }

  it('a Markdown heading whose slug falls in the generated-id range keeps its text but not the id', () => {
    const ast = {
      type: 'root',
      children: [{ type: 'heading', depth: 2, data: { hProperties: { id: 'radix-_r_5_' } }, children: [{ type: 'text', value: 'radix-_r_5_' }] }],
    };
    const html = renderStrict(ast);
    expect(html).toContain('radix-_r_5_</h2>');
    expect(html).not.toMatch(/\s(id|data-section-id)="radix-_r_5_"/);
  });
});
