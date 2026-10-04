import type { Element, ElementContent, Root, RootContent } from 'hast';
import { raw } from 'hast-util-raw';
import { toHtml } from 'hast-util-to-html';
import { describe, expect, it, vi } from 'vitest';
import {
  deepDataSvgHtml,
  hostilePageHtmlFixtures,
  KATEX_FORMULAS,
  katexHtml,
  PLACEHOLDER_HTML,
  producerHtmlFixtures,
  SHIKI_ONE_LINE_HTML,
} from './__fixtures__/page-html';
import { classTokens, KATEX_HTML_CLASSES, sanitizePageStyle } from './page-html-style';
import { decodeCanonicalBase64, sanitizePageHref, sanitizePageImageSource } from './page-svg-image';
import { buildSafePageHast } from './render-mdast';
import {
  isReservedChromeId,
  MAX_RENDER_DEPTH,
  PAGE_HTML_SCHEMA,
  PAGE_HTML_TOO_DEEP_TEXT,
  PageHtmlInvalidError,
  preparePageRenderInput,
  sanitizePageHast,
} from './sanitize-page-html';

// The shared SVG sanitizer is real everywhere in this file; the wrapper only
// lets one test make it throw for a marked input, to prove a throwing SVG
// fails just that one image.
vi.mock('@crowi/svg-sanitize', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@crowi/svg-sanitize')>();
  return {
    ...actual,
    sanitizeSvg: (input: string, policy: Parameters<typeof actual.sanitizeSvg>[1]) => {
      if (input.includes('THROW-RANGE-ERROR')) throw new RangeError('Maximum call stack size exceeded');
      if (input.includes('THROW-TYPE-ERROR')) throw new TypeError('boom');
      return actual.sanitizeSvg(input, policy);
    },
  };
});

const silent = { report: () => undefined };

function parse(html: string): Root {
  return raw({ type: 'root', children: [{ type: 'raw', value: html }] } as unknown as Root) as Root;
}

function sanitizeHtml(html: string): Root {
  return sanitizePageHast(parse(html), silent);
}

function htmlOf(tree: Root): string {
  return toHtml(tree);
}

/** Elements in document order. */
function elements(tree: Root | Element): Element[] {
  const out: Element[] = [];
  const stack: Array<RootContent | ElementContent | Root> = [tree];
  while (stack.length > 0) {
    const node = stack.pop() as RootContent | Root;
    if (node.type === 'element') out.push(node);
    if ('children' in node) stack.push(...([...node.children] as Array<RootContent>).reverse());
  }
  return out;
}

function storedHtmlAst(html: string) {
  return { type: 'root', children: [{ type: 'html', value: html }] };
}

const ALLOWED_TAGS = new Set(PAGE_HTML_SCHEMA.tagNames ?? []);

/** Structural invariants every sanitized tree must hold, whatever the input. */
function expectPolicyClean(tree: Root): void {
  const attributes = PAGE_HTML_SCHEMA.attributes ?? {};
  const globalNames = new Set((attributes['*'] ?? []).map((a) => (Array.isArray(a) ? a[0] : a)));
  for (const el of elements(tree)) {
    expect(ALLOWED_TAGS.has(el.tagName), `tag ${el.tagName}`).toBe(true);
    const own = new Set((attributes[el.tagName] ?? []).map((a) => (Array.isArray(a) ? a[0] : a)));
    for (const key of Object.keys(el.properties ?? {})) {
      expect(globalNames.has(key) || own.has(key), `${el.tagName}.${key}`).toBe(true);
    }
    for (const value of Object.values(el.properties ?? {})) {
      if (typeof value === 'string') expect(value).not.toMatch(/^\s*(javascript:|vbscript:|data:text\/html)/i);
    }
    const href = el.properties?.href;
    if (href !== undefined) expect(sanitizePageHref(href)).toBe(href);
    const style = el.properties?.style;
    if (typeof style === 'string') {
      expect(style).not.toMatch(/url\(|var\(|calc\(|expression|!important|position:\s*(fixed|absolute|sticky)|z-index|opacity|transform/i);
    }
    const id = el.properties?.id;
    if (typeof id === 'string') expect(isReservedChromeId(id)).toBe(false);
    for (const token of classTokens(el.properties?.className)) {
      expect(token).not.toMatch(/^(fixed|absolute|inset-0|peer|group|z-|crowi-content-boundary|crowi-application-chrome)$/);
    }
  }
  const serialized = htmlOf(tree);
  expect(serialized).not.toMatch(/<(script|style|iframe|object|embed|form|button|textarea|select|dialog|template|meta|base|link|math|x-evil)\b/i);
  expect(serialized).not.toMatch(/\son[a-z]+=/i);
  expect(serialized).not.toMatch(/\s(autofocus|tabindex|contenteditable|accesskey|popover|formaction|srcset|usemap|ismap|is|slot|name)=/i);
}

describe('sanitizePageHast — T table (hostile input)', () => {
  for (const fixture of hostilePageHtmlFixtures) {
    it(`${fixture.id} ${fixture.label}: through the real pipeline, the output holds the closed policy`, () => {
      const ast = fixture.ast ?? storedHtmlAst(fixture.html as string);
      const tree = buildSafePageHast(ast, { sectionWrap: true });
      expectPolicyClean(tree);
    });
  }

  it('T-1: removes script / iframe / template subtrees and every event handler, keeping the following text', () => {
    const out = htmlOf(
      sanitizeHtml('<script>x()</script><p onclick="x()" OnMouseOver="y()">after</p><iframe srcdoc="<b>"></iframe><template><p>t</p></template>'),
    );
    expect(out).toBe('<p>after</p>');
  });

  it('T-1: hName / hChildren attacks are judged by the same policy as raw HTML', () => {
    const viaHName = buildSafePageHast({
      type: 'root',
      children: [{ type: 'paragraph', data: { hName: 'script', hChildren: [{ type: 'text', value: 'window.x=1' }] }, children: [] }],
    });
    expect(htmlOf(viaHName)).toBe('');
    const viaProps = buildSafePageHast({
      type: 'root',
      children: [
        {
          type: 'paragraph',
          data: { hProperties: { onclick: 'x()', id: '_r_1_', style: 'position:fixed', className: 'fixed z-50 mention' } },
          children: [{ type: 'text', value: 'p' }],
        },
      ],
    });
    expect(htmlOf(viaProps)).toBe('<p>p</p>');
    const viaRawChild = buildSafePageHast({
      type: 'root',
      children: [
        { type: 'paragraph', data: { hChildren: [{ type: 'raw', value: '<img src=x onerror=alert(1)><form><button>b</button></form>' }] }, children: [] },
      ],
    });
    // The form closes the paragraph during HTML5 parsing; nothing of it survives.
    expect(htmlOf(viaRawChild)).toBe('<p><img src="x"></p><p></p>');
  });

  it('T-1: custom elements, unknown namespaces and MathML are removed with their subtree; inactive known wrappers are unwrapped', () => {
    const out = htmlOf(sanitizeHtml('<p><x-evil>gone</x-evil><o:p>gone</o:p><big>kept</big><font color="red">kept2</font></p>'));
    expect(out).toBe('<p>keptkept2</p>');
    const math = htmlOf(sanitizeHtml('<p>a<math><mi>x</mi></math>b</p>'));
    expect(math).toBe('<p>ab</p>');
  });

  it('T-2: forms and their fake submit labels are removed, and links keep only safe targets', () => {
    expect(htmlOf(sanitizeHtml('<form action="/x"><label>権限を変更</label><input name="a"><button>送信</button></form><p>x</p>'))).toBe('<p>x</p>');
    expect(htmlOf(sanitizeHtml('<a href="https://e.example" target="_blank" rel="opener">a</a>'))).toBe(
      '<a target="_blank" rel="noopener noreferrer" href="https://e.example">a</a>',
    );
    expect(htmlOf(sanitizeHtml('<a href="https://e.example" target="_top" ping="https://t.example" download referrerpolicy="unsafe-url">a</a>'))).toBe(
      '<a href="https://e.example">a</a>',
    );
  });

  it('T-2: summary survives only directly under details', () => {
    expect(htmlOf(sanitizeHtml('<details open><summary>s</summary>b</details>'))).toBe('<details open><summary>s</summary>b</details>');
    expect(htmlOf(sanitizeHtml('<div><summary>loose</summary></div>'))).toBe('<div>loose</div>');
  });

  it('T-2: only a disabled checkbox input survives, rebuilt from fixed attributes', () => {
    expect(htmlOf(sanitizeHtml('<input type="checkbox" checked disabled class="fixed" id="x" name="n" onclick="x()">'))).toBe(
      '<input type="checkbox" disabled checked>',
    );
    expect(htmlOf(sanitizeHtml('<input type="checkbox" checked>'))).toBe('');
    expect(htmlOf(sanitizeHtml('<input type="text" disabled value="x">'))).toBe('');
  });

  it('T-3: classes outside the closed set are dropped, including boundary and chrome classes the author writes', () => {
    const out = sanitizeHtml(
      '<div class="crowi-figure fixed z-50 peer group crowi-content-boundary crowi-math-boundary crowi-application-chrome crowi-link-card katex">x</div>',
    );
    expect(classTokens(elements(out)[0].properties?.className)).toEqual(['crowi-figure', 'crowi-link-card']);
  });

  it('T-3: forged KaTeX classes still pass the K-2 value checks and cannot carry interactive children', () => {
    const out = sanitizeHtml(
      '<span class="katex" style="position:fixed;z-index:9;width:99999em;top:-20000px"><a href="/x">l</a><input type="checkbox" disabled>x</span>',
    );
    expect(htmlOf(out)).toBe('<span class="katex">x</span>');
  });

  it('T-4: React useId / Radix ids are removed from headings and data-section-id, including suffixed and nested forms', () => {
    const ids = ['_r_5_', '_R_1b_', 'radix-_r_1v_', 'radix-_R_1b_', '_r_5_-form-item', '_R_1b_-trigger'];
    // Client counter 0..255 in base32, the shape `useId` generates.
    for (let i = 0; i < 256; i++) ids.push(`_r_${i.toString(32)}_`, `_R_${i.toString(32)}_`);
    const html = `<details><summary>s</summary>${ids.map((id) => `<h2 id="${id}">h</h2><section data-section-id="${id}">s</section>`).join('')}</details>`;
    const out = sanitizeHtml(html);
    for (const el of elements(out)) {
      expect(el.properties?.id).toBeUndefined();
      expect(el.properties?.dataSectionId).toBeUndefined();
    }
    // The heading text is kept.
    expect(elements(out).filter((el) => el.tagName === 'h2')).toHaveLength(ids.length);
  });

  it('T-4: reserved ids arriving through hProperties are removed the same way', () => {
    const tree = buildSafePageHast(
      {
        type: 'root',
        children: [{ type: 'heading', depth: 2, data: { hProperties: { id: 'radix-_r_3_' } }, children: [{ type: 'text', value: 'h' }] }],
      },
      { sectionWrap: true },
    );
    expect(htmlOf(tree)).toBe('<section><h2>h</h2></section>');
  });

  it('T-4: body headings may keep chrome-like names (the chrome no longer looks them up), and other elements lose every id and name', () => {
    expect(htmlOf(sanitizeHtml('<h2 id="main-content">m</h2><div id="main-content" name="x">d</div>'))).toBe('<h2 id="main-content">m</h2><div>d</div>');
  });

  it('T-6: a foreign-namespace or DOCTYPE SVG fails just that figure, never falling back to the unchecked input', () => {
    const out = htmlOf(sanitizeHtml('<p>a</p><svg xmlns="urn:evil"><rect/></svg><p>b</p>'));
    expect(out).toBe('<p>a</p><span>図を表示できません。</span><p>b</p>');
  });
});

describe('sanitizePageHast — H-2 / H-5 attribute rules', () => {
  it('keeps the closed global attributes with value checks', () => {
    const out = sanitizeHtml(`<p title="t" lang="ja-JP" dir="rtl">x</p><p title="${'a'.repeat(4097)}" lang="bad lang" dir="up">y</p>`);
    expect(htmlOf(out)).toBe('<p title="t" lang="ja-JP" dir="rtl">x</p><p>y</p>');
  });

  it('keeps table and list attributes only inside their ranges', () => {
    const out = htmlOf(
      sanitizeHtml(
        '<table><tr><th scope="col" colspan="2" align="center">h</th><td rowspan="300" colspan="0" align="justify" valign="top">c</td></tr></table><ol start="-3" reversed><li value="7">a</li><li value="x">b</li></ol>',
      ),
    );
    expect(out).toContain('<th colspan="2" scope="col" align="center">h</th>');
    expect(out).toContain('<td valign="top">c</td>');
    expect(out).toContain('<ol start="-3" reversed><li value="7">a</li><li>b</li></ol>');
  });

  it('keeps data-source-line, alert variant, image display, presentation and placeholder metadata only with valid values', () => {
    const out = htmlOf(
      sanitizeHtml(
        '<p data-source-line="12">a</p><p data-source-line="-1">b</p><aside data-crowi-alert-variant="warning">w</aside><aside data-crowi-alert-variant="evil">e</aside>' +
          '<img src="/a.png" data-crowi-image-width="50%" data-crowi-image-height="5000px"><figure class="crowi-figure" data-crowi-image-align="center" data-crowi-image-float="up"></figure>' +
          '<div data-crowi-renderer-presentation="diagram" data-crowi-renderer-state="ready" data-other="x">d</div><div data-crowi-renderer-presentation="widget">w</div>',
      ),
    );
    expect(out).toContain('<p data-source-line="12">a</p><p>b</p>');
    expect(out).toContain('<aside data-crowi-alert-variant="warning">w</aside><aside>e</aside>');
    expect(out).toContain('<img src="/a.png" data-crowi-image-width="50%">');
    expect(out).toContain('<figure class="crowi-figure" data-crowi-image-align="center"></figure>');
    expect(out).toContain('<div data-crowi-renderer-presentation="diagram" data-crowi-renderer-state="ready">d</div><div>w</div>');
  });

  it('allows role / aria only in the producer exceptions', () => {
    const out = htmlOf(
      sanitizeHtml(
        '<span role="img" aria-label="smile emoji">😄</span><span role="img" aria-label="x"><b>b</b></span><div role="status">s</div>' +
          PLACEHOLDER_HTML.errorNotFound +
          PLACEHOLDER_HTML.mermaidError +
          '<div class="crowi-embed-placeholder" aria-hidden="true">not empty</div><p aria-hidden="true" aria-live="polite">p</p>',
      ),
    );
    expect(out).toContain('<span role="img" aria-label="smile emoji">😄</span><span><b>b</b></span><div>s</div>');
    expect(out).toContain('crowi-embed-placeholder-error-not_found" role="status"');
    expect(out).toContain('data-crowi-renderer-state="error" role="status"');
    expect(out).toContain('<div class="crowi-embed-placeholder">not empty</div><p>p</p>');
  });

  it('accepts heading ids by the Unicode slug grammar without rewriting them', () => {
    const ids = ['constructor', '__proto__', 'prototype', 'हिन्दी', 'が'.normalize('NFD'), 'a＿b', 'a'.repeat(1024), 'duplicate-1'];
    const out = sanitizeHtml(ids.map((id) => `<h2 id="${id}">x</h2>`).join(''));
    expect(elements(out).map((el) => el.properties?.id)).toEqual(ids);
    expect(elements(sanitizeHtml('<h2 id="a b">x</h2><h2 id="a#b">y</h2>')).map((el) => el.properties?.id)).toEqual([undefined, undefined]);
  });
});

describe('sanitizePageHast — H-7 URLs', () => {
  it.each([
    ['https://example.com/a?b#c', true],
    ['http://example.com', true],
    ['mailto:a@example.com', true],
    ['/path/to/page', true],
    ['relative/path', true],
    ['#fragment', true],
    ['  https://example.com  ', true],
    ['//evil.example', false],
    ['/\\evil.example', false],
    ['javascript:alert(1)', false],
    ['JaVaScRiPt:alert(1)', false],
    ['java\tscript:alert(1)', false],
    ['vbscript:x', false],
    ['file:///etc/passwd', false],
    ['blob:https://example.com/x', false],
    ['data:text/html,x', false],
    ['https://exa\u0085mple.com', false],
  ])('href %j allowed=%s', (href, allowed) => {
    expect(sanitizePageHref(href) !== null).toBe(allowed);
  });

  it('an anchor whose href is rejected stays as a text container', () => {
    expect(htmlOf(sanitizeHtml('<a href="javascript:alert(1)">t</a>'))).toBe('<a>t</a>');
  });

  it('image sources: remote, same-origin, signature-checked raster and re-sanitised SVG data', () => {
    expect(sanitizePageImageSource('https://cdn.example/x.png').kind).toBe('url');
    expect(sanitizePageImageSource('/api/attachments/abc').kind).toBe('url');
    expect(sanitizePageImageSource('//cdn.example/x.png').kind).toBe('rejected');
    const png = producerHtmlFixtures['P-3 plantuml png'].ast.children[0] as unknown as { value: string };
    const pngSrc = /src="([^"]+)"/.exec(png.value)?.[1] as string;
    expect(sanitizePageImageSource(pngSrc).kind).toBe('raster');
    expect(sanitizePageImageSource(pngSrc.replace('image/png', 'image/jpeg')).kind).toBe('rejected');
    expect(sanitizePageImageSource('data:image/png;base64,iVBORw0KGgo').kind).toBe('rejected');
    expect(sanitizePageImageSource('data:image/bmp;base64,Qk0=').kind).toBe('rejected');
    expect(sanitizePageImageSource('data:image/svg+xml,%3Csvg%2F%3E').kind).toBe('rejected');
  });

  it('decodes only canonical base64', () => {
    expect(decodeCanonicalBase64('YQ==')).toEqual(new Uint8Array([97]));
    expect(decodeCanonicalBase64('YR==')).toBeNull();
    expect(decodeCanonicalBase64('YQ')).toBeNull();
    expect(decodeCanonicalBase64('Y Q==')).toBeNull();
  });
});

describe('page-html-style — H-4 profiles', () => {
  it('G-1 keeps colours, typography and bounded box lengths, and drops everything else', () => {
    expect(
      sanitizePageStyle(
        'color: #ABC; background-color: rgba(1, 2, 3, 0.5); font-weight: bold; text-align: center; width: 50%; height: auto; padding-left: 2em; border-top-width: 1px; border-style: dashed; border-color: hsl(120, 50%, 50%)',
        'general',
      ),
    ).toBe(
      'color:#abc;background-color:rgba(1, 2, 3, 0.5);font-weight:bold;text-align:center;width:50%;height:auto;padding-left:2em;border-top-width:1px;border-style:dashed;border-color:hsl(120, 50%, 50%)',
    );
    expect(
      sanitizePageStyle(
        'margin:0;font-size:99px;line-height:9;display:none;position:relative;top:0;z-index:1;transform:none;opacity:0;filter:none;clip:auto;pointer-events:none;animation:x;transition:x;float:left',
        'general',
      ),
    ).toBeUndefined();
  });

  it('G-1 rejects out-of-range lengths and colour channels', () => {
    expect(sanitizePageStyle('width:4097px;height:101%;max-width:-1px;padding-top:101em;color:rgb(256,0,0);background-color:#12', 'general')).toBeUndefined();
  });

  it('rejects rules, at-rules, !important, escapes, url / var / calc and custom properties outside Shiki', () => {
    expect(sanitizePageStyle('@import url(x); a{color:red} color:red !important; col\\6f r:red; color:\\72 ed', 'general')).toBeUndefined();
    expect(sanitizePageStyle('width:calc(1px + 1px);color:var(--x);background-color:attr(x);width:min(1px,2px);--x:red', 'general')).toBeUndefined();
    expect(sanitizePageStyle('}x{', 'general')).toBeUndefined();
  });

  it('treats comments as separators, never joining tokens', () => {
    expect(sanitizePageStyle('color: re/**/d', 'general')).toBeUndefined();
    expect(sanitizePageStyle('border-width: 1px/**/2px', 'general')).toBe('border-width:1px 2px');
  });

  it('normalises a style object through the same checks', () => {
    expect(sanitizePageStyle({ color: 'red', position: 'fixed', backgroundColor: '#fff', zIndex: 9 }, 'general')).toBe('color:red;background-color:#fff');
  });

  it('S-1 adds only the Shiki variables', () => {
    expect(
      sanitizePageStyle(
        '--shiki-light:#D73A49;--shiki-dark:#F97583;--shiki-light-font-style:italic;--shiki-dark-font-weight:bold;--shiki-light-text-decoration:underline;--other:red',
        'shiki',
      ),
    ).toBe('--shiki-light:#d73a49;--shiki-dark:#f97583;--shiki-light-font-style:italic;--shiki-dark-font-weight:bold;--shiki-light-text-decoration:underline');
    expect(sanitizePageStyle('--shiki-light:url(x)', 'shiki')).toBeUndefined();
    expect(sanitizePageStyle('--shiki-light:#fff', 'general')).toBeUndefined();
  });

  it('R-1 adds aspect-ratio and limits sizes to pixels', () => {
    expect(sanitizePageStyle('aspect-ratio:1.7778;width:320px;height:180px', 'placeholder')).toBe('aspect-ratio:1.7778;width:320px;height:180px');
    expect(sanitizePageStyle('aspect-ratio:21;width:50%', 'placeholder')).toBeUndefined();
  });

  it('K-2 allows the KaTeX layout grammar, including negative offsets, within bounds', () => {
    expect(
      sanitizePageStyle(
        'height:1.2495em;vertical-align:-0.538em;top:-2.5445em;margin-right:0.0714em;margin-left:-0.4445em;min-width:0.853em;border-bottom-width:0.04em;position:relative;text-shadow:0.02em 0.01em 0.04px;width:100%;margin:0 -1em 0.5em 0',
        'katex',
      ),
    ).toBe(
      'height:1.2495em;vertical-align:-0.538em;top:-2.5445em;margin-right:0.0714em;margin-left:-0.4445em;min-width:0.853em;border-bottom-width:0.04em;position:relative;text-shadow:0.02em 0.01em 0.04px;width:100%;margin:0 -1em 0.5em 0',
    );
    expect(
      sanitizePageStyle('position:absolute;right:0;z-index:1;transform:none;text-shadow:1px 1px red;top:-1001em;height:-1em;width:50%;top:1rem', 'katex'),
    ).toBeUndefined();
  });
});

describe('sanitizePageHast — producer preservation (P table)', () => {
  function styleDeclarations(value: unknown): Record<string, string> {
    const out: Record<string, string> = {};
    if (typeof value !== 'string') return out;
    for (const part of value.split(';')) {
      const index = part.indexOf(':');
      if (index > 0) out[part.slice(0, index).trim()] = part.slice(index + 1).trim();
    }
    return out;
  }

  function katexSpans(tree: Root): Element[] {
    return elements(tree)
      .filter((el) => el.tagName === 'span')
      .sort((a, b) => (a.position?.start.offset ?? 0) - (b.position?.start.offset ?? 0));
  }

  for (const formula of KATEX_FORMULAS) {
    it(`P-1 ${formula.label}: every KaTeX class and inline declaration survives`, () => {
      const input = parse(katexHtml(formula.tex, formula.display));
      const output = sanitizePageHast(input, silent);
      const inSpans = elements(input).filter((el) => el.tagName === 'span');
      const outSpans = elements(output).filter((el) => el.tagName === 'span');
      expect(outSpans).toHaveLength(inSpans.length);
      const sortKey = (el: Element) => `${classTokens(el.properties?.className).join(' ')}|${JSON.stringify(styleDeclarations(el.properties?.style))}`;
      const inKeys = inSpans.map(sortKey).sort();
      const outKeys = outSpans
        .map((el) => {
          const decl = styleDeclarations(el.properties?.style);
          return `${classTokens(el.properties?.className).join(' ')}|${JSON.stringify(decl)}`;
        })
        .sort();
      const normalizeColors = (key: string) => key.toLowerCase();
      expect(outKeys.map(normalizeColors)).toEqual(inKeys.map(normalizeColors));
      expect(elements(output).filter((el) => el.tagName === 'svg')).toHaveLength(elements(input).filter((el) => el.tagName === 'svg').length);
      void katexSpans;
    });
  }

  it('P-1: every class the pinned KaTeX emits for the corpus is in K-1', () => {
    for (const formula of KATEX_FORMULAS) {
      for (const el of elements(parse(katexHtml(formula.tex, formula.display)))) {
        for (const token of classTokens(el.properties?.className)) expect(KATEX_HTML_CLASSES.has(token), token).toBe(true);
      }
    }
  });

  it('K-1 additions (accentunder / colorbox / delimsizinginner / nobreak) are math-only: forged outside a math root they are dropped', () => {
    const out = sanitizeHtml('<span class="accentunder colorbox delimsizinginner nobreak">x</span>');
    expect(elements(out)[0].properties?.className).toBeUndefined();
  });

  it('B-2: display math is wrapped in the app-owned boundary; inline math is not', () => {
    const display = htmlOf(sanitizeHtml(katexHtml(String.raw`\sum_i i`, true)));
    expect(display.startsWith('<div class="crowi-math-boundary"><div class="katex-block"><span class="katex-display">')).toBe(true);
    const inline = htmlOf(sanitizeHtml(katexHtml('x+y', false)));
    expect(inline.startsWith('<span class="katex-inline"><span class="katex">')).toBe(true);
    expect(inline).not.toContain('crowi-math-boundary');
  });

  it('B-2: a wrapper that holds anything besides math falls back to the general policy', () => {
    const out = htmlOf(sanitizeHtml('<div class="katex-block"><span class="katex">a</span><p>extra</p></div>'));
    expect(out).toBe('<div><span class="katex">a</span><p>extra</p></div>');
  });

  it('K-3: KaTeX stretchy SVG is kept as static svg/path/line only', () => {
    const out = sanitizeHtml(katexHtml(String.raw`\cancel{y}\widehat{abc}`, false));
    const svgs = elements(out).filter((el) => el.tagName === 'svg');
    expect(svgs.length).toBeGreaterThan(0);
    for (const svg of svgs) {
      for (const el of elements(svg)) expect(['svg', 'path', 'line']).toContain(el.tagName);
      expect(svg.properties?.style).toBeUndefined();
    }
    const forged = htmlOf(
      sanitizeHtml(
        '<span class="katex"><svg xmlns="http://www.w3.org/2000/svg" style="position:fixed" onload="x()"><use href="#a"/><path d="M0 0" style="fill:red" class="x"/></svg></span>',
      ),
    );
    expect(forged).toBe('<span class="katex"><svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"></path></svg></span>');
  });

  it('P-1: a KaTeX parse error keeps its span, title and colour', () => {
    const out = htmlOf(sanitizeHtml(katexHtml(String.raw`\frac{`, false)));
    expect(out).toMatch(/<span class="katex-error" style="color:#cc0000" title="ParseError: [^"]*">\\frac\{<\/span>/);
  });

  it('P-6: Shiki keeps its classes and per-token colour variables; tabindex is removed', () => {
    const out = sanitizeHtml(SHIKI_ONE_LINE_HTML);
    const pre = elements(out).find((el) => el.tagName === 'pre') as Element;
    expect(classTokens(pre.properties?.className)).toEqual(['shiki', 'shiki-themes', 'github-light', 'github-dark']);
    expect(pre.properties?.style).toBe('--shiki-light:#24292e;--shiki-dark:#e1e4e8;--shiki-light-bg:#fff;--shiki-dark-bg:#24292e');
    expect(pre.properties?.tabIndex).toBeUndefined();
    const tokenSpans = elements(out).filter((el) => el.tagName === 'span' && typeof el.properties?.style === 'string');
    expect(tokenSpans.length).toBe(5);
    expect(htmlOf(out)).toContain('const');
  });

  it('P-6: Shiki variables are refused outside pre.shiki', () => {
    expect(htmlOf(sanitizeHtml('<span style="--shiki-light:#fff;color:red">x</span>'))).toBe('<span style="color:red">x</span>');
  });

  it('P-7: placeholder reservations keep their sizes and aria-hidden', () => {
    expect(htmlOf(sanitizeHtml(PLACEHOLDER_HTML.fixed))).toBe(
      '<div class="crowi-embed-placeholder crowi-embed-placeholder-fixed" style="width:320px;height:180px" aria-hidden="true"></div>',
    );
    expect(htmlOf(sanitizeHtml(PLACEHOLDER_HTML.sizeLimit))).toContain('data-reason="entry-too-large" role="status"');
  });

  it('P-8: footnote references, labels and back references keep their linked ids and aria', () => {
    const out = htmlOf(buildSafePageHast(producerHtmlFixtures['P-8 footnotes (multiple references)'].ast));
    expect(out).toContain('<a href="#user-content-fn-1" id="user-content-fnref-1" data-footnote-ref aria-describedby="footnote-label">1</a>');
    expect(out).toContain('<a href="#user-content-fn-1" id="user-content-fnref-1-2" data-footnote-ref aria-describedby="footnote-label">1</a>');
    expect(out).toContain('<section data-footnotes class="footnotes"><h2 id="footnote-label" class="sr-only">Footnotes</h2>');
    expect(out).toContain('<li id="user-content-fn-1">');
    expect(out).toContain('href="#user-content-fnref-1-2" data-footnote-backref aria-label="Back to reference 1-2" class="data-footnote-backref"');
    expect(out).toContain('<li id="user-content-fn-note">');
  });

  it('F-1: a forged footnote reference to no definition keeps only its text and safe href', () => {
    const out = htmlOf(
      sanitizeHtml(
        '<sup><a href="#user-content-fn-x" id="user-content-fnref-x" data-footnote-ref aria-describedby="footnote-label" class="sr-only">1</a></sup><p class="sr-only footnotes">p</p>',
      ),
    );
    expect(out).toBe('<sup><a href="#user-content-fn-x">1</a></sup><p>p</p>');
  });
});

describe('sanitizePageHast — H-6 SVG', () => {
  it('turns inline SVG into a sanitised image with dimensions', () => {
    const out = sanitizeHtml('<svg viewBox="0 0 30 20" width="30" height="20"><rect width="5" height="5" style="fill:red"/><script>x()</script></svg>');
    const img = elements(out)[0];
    expect(img.tagName).toBe('img');
    expect(img.properties?.width).toBe(30);
    expect(img.properties?.height).toBe(20);
    const svg = new TextDecoder().decode(decodeCanonicalBase64(String(img.properties?.src).replace('data:image/svg+xml;base64,', '')) as Uint8Array);
    expect(svg).toContain('<rect');
    expect(svg).not.toContain('script');
    expect(svg).not.toContain('style=');
  });

  it('P-3: the PlantUML SVG keeps its filter, gradient and text inside the image while links stop being live', () => {
    const fixture = producerHtmlFixtures['P-3 plantuml svg'];
    const out = buildSafePageHast(fixture.ast);
    const img = elements(out).find((el) => el.tagName === 'img') as Element;
    const svg = new TextDecoder().decode(decodeCanonicalBase64(String(img.properties?.src).slice('data:image/svg+xml;base64,'.length)) as Uint8Array);
    for (const part of ['<filter', '<feGaussianBlur', '<linearGradient', 'url(#', 'gradient', '>Alice<', '>link<']) expect(svg).toContain(part);
    // The link's text stays; the link itself does not.
    expect(svg).not.toMatch(/href="https:/);
    expect(img.properties?.width).toBe(217);
    expect(img.properties?.height).toBe(174);
  });

  it('keeps an SVG whose dimensions cannot be derived, without width / height', () => {
    const img = elements(sanitizeHtml('<svg><rect width="1" height="1"/></svg>'))[0];
    expect(img.tagName).toBe('img');
    expect(img.properties?.width).toBeUndefined();
  });

  it('T-6: a 12,000-level data SVG fails only its own figure; siblings, other figures and footnotes stay', () => {
    const ast = {
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [
            { type: 'text', value: 'before' },
            { type: 'footnoteReference', identifier: 'a', label: 'a' },
          ],
        },
        { type: 'html', value: deepDataSvgHtml() },
        { type: 'html', value: '<svg viewBox="0 0 1 1"><rect width="1" height="1"/></svg>' },
        { type: 'paragraph', children: [{ type: 'text', value: 'after' }] },
        { type: 'footnoteDefinition', identifier: 'a', label: 'a', children: [{ type: 'paragraph', children: [{ type: 'text', value: 'fn' }] }] },
      ],
    };
    const out = htmlOf(buildSafePageHast(ast));
    expect(out).toContain('before');
    expect(out).toContain('after');
    expect(out).toContain('<span>図を表示できません。</span>');
    expect(out).toContain('data:image/svg+xml;base64,');
    expect(out).toContain('<li id="user-content-fn-a">');
  });

  it.each([
    'THROW-RANGE-ERROR',
    'THROW-TYPE-ERROR',
  ])('a sanitizer that throws (%s) fails only that figure and never reaches the whole-body handler', (marker) => {
    const tree = buildSafePageHast({
      type: 'root',
      children: [
        { type: 'paragraph', children: [{ type: 'text', value: 'a' }] },
        { type: 'html', value: `<svg viewBox="0 0 1 1"><text>${marker}</text></svg>` },
        { type: 'html', value: `<span class="katex"><svg viewBox="0 0 1 1"><text>${marker}</text></svg></span>` },
        { type: 'paragraph', children: [{ type: 'text', value: 'b' }] },
      ],
    });
    expect(htmlOf(tree)).toBe('<p>a</p>\n<span>図を表示できません。</span>\n<span class="katex"><span>図を表示できません。</span></span>\n<p>b</p>');
  });
});

describe('L-1 structural guard', () => {
  function nestedParagraphs(depth: number) {
    // root (0) > blockquote (1) > … > paragraph (depth) > text (depth + 1)
    let node: Record<string, unknown> = { type: 'paragraph', children: [{ type: 'text', value: 'deepest' }] };
    for (let i = 1; i < depth; i++) node = { type: 'blockquote', children: [node] };
    return {
      type: 'root',
      children: [
        { type: 'paragraph', children: [{ type: 'text', value: 'before' }] },
        node,
        { type: 'paragraph', children: [{ type: 'text', value: 'after' }] },
      ],
    };
  }

  it(`keeps a node at depth ${MAX_RENDER_DEPTH} and replaces a node at depth ${MAX_RENDER_DEPTH + 1}, keeping siblings`, () => {
    const keep = JSON.stringify(preparePageRenderInput(nestedParagraphs(MAX_RENDER_DEPTH - 1)));
    expect(keep).toContain('deepest');
    expect(keep).not.toContain(PAGE_HTML_TOO_DEEP_TEXT);
    const cut = JSON.stringify(preparePageRenderInput(nestedParagraphs(MAX_RENDER_DEPTH)));
    expect(cut).not.toContain('deepest');
    expect(cut).toContain(PAGE_HTML_TOO_DEEP_TEXT);
    expect(cut).toContain('before');
    expect(cut).toContain('after');
  });

  it('the parsed-HTML guard applies the same limit to raw HTML nesting', () => {
    const deep = `${'<span>'.repeat(MAX_RENDER_DEPTH + 5)}x${'</span>'.repeat(MAX_RENDER_DEPTH + 5)}`;
    const out = htmlOf(sanitizeHtml(`<p>a</p>${deep}<p>b</p>`));
    expect(out).toContain('<p>a</p>');
    expect(out).toContain('<p>b</p>');
    expect(out).toContain(PAGE_HTML_TOO_DEEP_TEXT);
    expect(out).not.toContain('>x<');
  });

  it('replaces only the cyclic edge and copies a shared (non-cyclic) object for each branch', () => {
    const shared = { type: 'text', value: 'shared' };
    const loop: Record<string, unknown> = { type: 'paragraph', children: [] as unknown[] };
    (loop.children as unknown[]).push({ type: 'text', value: 'in loop' }, loop);
    const input = { type: 'root', children: [{ type: 'paragraph', children: [shared] }, loop, { type: 'paragraph', children: [shared] }] };
    const out = htmlOf(buildSafePageHast(input));
    expect(out).toBe(`<p>shared</p>\n<p>in loop${PAGE_HTML_TOO_DEEP_TEXT}</p>\n<p>shared</p>`);
  });

  it('a root that is not a tree is the one failure that cannot be localised', () => {
    expect(() => preparePageRenderInput({ type: 'paragraph' })).toThrow(PageHtmlInvalidError);
    expect(() => preparePageRenderInput([])).toThrow(PageHtmlInvalidError);
    expect(() => sanitizePageHast({ type: 'element' } as unknown as Root)).toThrow(PageHtmlInvalidError);
  });

  it('never mutates the (frozen) input AST and is idempotent over producer and hostile fixtures', () => {
    const deepFreeze = (value: unknown): void => {
      if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
      Object.freeze(value);
      for (const v of Object.values(value)) deepFreeze(v);
    };
    const inputs: unknown[] = [
      ...Object.values(producerHtmlFixtures).map((f) => f.ast),
      ...hostilePageHtmlFixtures.map((f) => f.ast ?? storedHtmlAst(f.html as string)),
    ];
    for (const input of inputs) {
      const copy = structuredClone(input);
      deepFreeze(input);
      const once = buildSafePageHast(input, { sectionWrap: true });
      expect(input).toEqual(copy);
      const twice = sanitizePageHast(structuredClone(once), silent);
      expect(htmlOf(twice)).toBe(htmlOf(once));
    }
  });

  it('logs only a failure code and counts, never body content', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    buildSafePageHast(
      storedHtmlAst('<svg xmlns="urn:secret-ns"><text>SECRET-BODY</text></svg><img src="data:image/svg+xml;base64,PHN2Zz5TRUNSRVQ8L3N2Zz4=" alt="SECRET-ALT">'),
    );
    buildSafePageHast(nestedParagraphs(MAX_RENDER_DEPTH + 2));
    expect(warn).toHaveBeenCalled();
    for (const call of warn.mock.calls) {
      const text = JSON.stringify(call);
      expect(text).not.toMatch(/SECRET|secret-ns|<svg|base64|xmlns/);
      expect(call[0]).toMatch(/^\[page-html\] page-(html-invalid|html-budget|svg-invalid)$/);
    }
  });
});
