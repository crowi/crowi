import { createPageViaApi, getPageRenderedAst, listLoadedPluginNamesViaApi } from '../src/api';
import { E2E_API_URL, E2E_WEB_URL } from '../src/config';
import { countPluginRenderCacheRows, forceStaleRendererVersion, getPluginRenderCacheFetchedAt } from '../src/db';
import { expect, test } from '../src/fixtures';

/**
 * feature-renderer-plugin-boundary Phase 2 (§1/§9) — the dedicated
 * reference-runner integration suite for the optional renderer plugins
 * packages/api and packages/web do not import for real
 * (`katex.e2e.test.ts` / `mermaid.e2e.test.ts` in `@crowi/api`,
 * `render-mdast.test.tsx` in `@crowi/web`, all use local fakes —
 * see those files' own doc comments). This is the one place outside the
 * plugin packages themselves, `apps/crowi-runner`, and `packages/e2e`
 * where a genuine `@crowi/plugin-renderer-{katex,mermaid}` import is
 * expected — the E2E runner (`packages/e2e/runner/`) resolves them the
 * same way `apps/crowi-runner` does at boot (`createRequire(projectDir)`
 * + `.npmrc`'s `@crowi/plugin-*` hoist).
 *
 * Single scenario, end to end through a real browser + a real API process
 * (separate origins, `E2E_API_URL`/`E2E_WEB_URL` — `packages/e2e/src/config.ts`):
 *   1. both plugins are loaded.
 *   2. one page is saved mixing KaTeX/Mermaid source.
 *   3. the API side is asserted directly: a `PluginRenderCache` row exists
 *      for Mermaid (KaTeX has none — a synchronous node renderer, no
 *      embed/code-block cache entry), the serialized AST
 *      (`page.revision.renderedAst`) carries each plugin's REAL output
 *      including the new `data-crowi-renderer-presentation`/`-state`
 *      contract (spec §3.1).
 *   4. a genuine cache HIT is proven deterministically: the page's stored
 *      `rendererVersion` is corrupted directly via MongoDB
 *      (`forceStaleRendererVersion`, `packages/e2e/src/db.ts`) — the same
 *      "revision predates this pipeline version" shape
 *      `computeRevisionRenderArtifactsAsync` already falls back for — so
 *      the next `GET` re-runs the full pipeline (`runRender(mode: 'read',
 *      ...)`) through the SAME `PluginRenderCache`-backed dispatch a save
 *      uses. A plain GET never fires `pageEvent('update', ...)`, so this
 *      replay never races the render-cache invalidation listener
 *      (`packages/api/src/events/render-cache.ts`) the way re-saving the
 *      page (a real revision UPDATE, which asynchronously invalidates the
 *      whole page's cache the moment it lands) would — a race a black-box
 *      E2E client cannot deterministically avoid. The replayed AST still
 *      carries the `ready` contract (functionally correct) AND the
 *      plugin's cache row's `fetchedAt` is bit-identical to what it was
 *      right after the original save: a real miss/re-render always stamps
 *      a fresh `fetchedAt` on write (`renderer/cache/index.ts`'s
 *      `persistRenderResult`), so an unchanged value can only mean the
 *      plugin's real `render()` was skipped the second time (same-source
 *      cache-hit-skips-render is additionally covered, in isolation, at
 *      the registry/pipeline level by `mermaid.e2e.test.ts` in
 *      `@crowi/api`).
 *   5. the browser side is asserted: KaTeX's CSS self-serves from the API
 *      origin with `Access-Control-Allow-Origin` set to the web origin
 *      (cross-origin — same guarantee the referenced font URL the CSS
 *      itself points at also gets), the browser actually parses AND
 *      applies it (the `<link>`'s `.sheet` is non-null and the rendered
 *      `.katex` element's computed `font-family` resolves to KaTeX's own
 *      `KaTeX_Main` font — an HTTP 200 alone proves neither), and the
 *      Mermaid diagram renders `ready` and opens the click-to-enlarge
 *      dialog (`renderer-presentation.tsx`).
 */

const KATEX_PLUGIN = '@crowi/plugin-renderer-katex';
const MERMAID_PLUGIN = '@crowi/plugin-renderer-mermaid';

/** English + Japanese "Enlarge diagram" (`page.diagram_zoom`) — i18n-tolerant literal-key regex, same pattern as `attachments.spec.ts`'s `DOWNLOAD_PATTERN`. */
const ZOOM_BUTTON_PATTERN = /^(Enlarge diagram|図を拡大)$/;

/** Recursively collect every `html`-typed mdast node's `value` string — the raw HTML fragment each renderer plugin actually produced, concatenated for substring assertions. */
function collectHtmlValues(node: unknown, out: string[] = []): string[] {
  if (!node || typeof node !== 'object') return out;
  const record = node as { type?: unknown; value?: unknown; children?: unknown[] };
  if (record.type === 'html' && typeof record.value === 'string') out.push(record.value);
  if (Array.isArray(record.children)) {
    for (const child of record.children) collectHtmlValues(child, out);
  }
  return out;
}

test('KaTeX / Mermaid: real activation → save render → cache → serialized AST (API), stylesheet CORS + ready-diagram interaction (browser)', async ({
  adminPage,
  userAPage,
}) => {
  // A forked Mermaid render-worker pool cold start, on top of normal page
  // save/navigation — well beyond the config-level 60s default.
  test.setTimeout(120_000);

  await test.step('both optional renderer plugins are loaded', async () => {
    const loaded = await listLoadedPluginNamesViaApi(adminPage.context());
    expect(loaded).toEqual(expect.arrayContaining([KATEX_PLUGIN, MERMAID_PLUGIN]));
  });

  const token = `e2erenderer${Date.now()}`;
  const pagePath = `/e2e/renderer-plugins/${token}`;
  const body = [
    '# Renderer plugins',
    '',
    `Inline math: $x^2 + y^2 = z^2$ (${token})`,
    '',
    '```mermaid',
    'flowchart TD',
    '  A --> B',
    '```',
    '',
    '```js',
    `const ${token}Shiki = 1;`,
    '```',
    '',
  ].join('\n');

  const pageId = await test.step('save a page mixing both renderer sources', () => createPageViaApi(userAPage.context(), { path: pagePath, body }));

  await test.step('the serialized AST carries real KaTeX / Mermaid output, Mermaid carrying the new ready presentation contract', async () => {
    const ast = await getPageRenderedAst(userAPage.context(), pageId);
    const htmlFragments = collectHtmlValues(ast);

    expect(htmlFragments.join('\n')).toContain('class="katex"');

    const mermaidFragment = htmlFragments.find((f) => f.includes('mermaid-embed'));
    expect(mermaidFragment).toBeDefined();
    expect(mermaidFragment).toContain('data-crowi-renderer-presentation="diagram"');
    expect(mermaidFragment).toContain('data-crowi-renderer-state="ready"');
    expect(mermaidFragment).toContain('src="data:image/svg+xml;base64,');
  });

  const cacheFetchedAtAfterSave =
    await test.step('PluginRenderCache carries exactly one row for Mermaid (KaTeX has none — a synchronous node renderer, no embed/code-block cache entry)', async () => {
      expect(await countPluginRenderCacheRows(pageId, MERMAID_PLUGIN)).toBe(1);

      const mermaid = await getPluginRenderCacheFetchedAt(pageId, MERMAID_PLUGIN);
      if (!mermaid) throw new Error('PluginRenderCache row is missing a fetchedAt right after save');
      return { mermaid };
    });

  await test.step('forcing the stored AST stale and re-reading re-runs the SAME cache-backed dispatch, proving a genuine cache HIT (bit-identical fetchedAt, no duplicate row) rather than a silent re-render', async () => {
    // Corrupts `rendererVersion` directly via MongoDB — the same
    // "revision predates this pipeline version" shape
    // `computeRevisionRenderArtifactsAsync` already falls back for — so
    // the next GET treats the stored AST as stale and re-runs
    // `runRender(mode: 'read', pageId, ...)` through the SAME
    // `PluginRenderCache`-backed dispatch a save uses (`pipeline.ts`'s
    // `dispatch.pageId` branch). A plain GET never fires
    // `pageEvent('update', ...)`, so — unlike re-saving the page — this
    // replay never races the render-cache invalidation listener
    // (`packages/api/src/events/render-cache.ts`).
    await forceStaleRendererVersion(pageId);

    const ast = await getPageRenderedAst(userAPage.context(), pageId);
    // Functionally correct: the replayed read still serves the ready
    // diagram contract — from the reused cache entry, not a fresh render.
    expect(collectHtmlValues(ast).join('\n')).toContain('data-crowi-renderer-state="ready"');

    // No duplicate row — a necessary but not sufficient check: a miss
    // that re-renders would ALSO upsert onto this exact row (identical
    // 4-tuple cache key), so this alone cannot tell hit from miss. The
    // fetchedAt comparison below is the actual discriminating proof.
    expect(await countPluginRenderCacheRows(pageId, MERMAID_PLUGIN)).toBe(1);

    // `persistRenderResult` always stamps a fresh `fetchedAt = new
    // Date()` when it writes (miss/expired-then-reblocked). A genuine
    // cache HIT returns the entry as-is and never calls it — so an
    // UNCHANGED `fetchedAt` can only mean the plugin's real render() was
    // skipped this second time.
    const mermaidFetchedAt = await getPluginRenderCacheFetchedAt(pageId, MERMAID_PLUGIN);
    expect(mermaidFetchedAt?.getTime()).toBe(cacheFetchedAtAfterSave.mermaid.getTime());
  });

  await test.step('browser: KaTeX self-serves its CSS + a referenced font from the API origin, both with CORS for the web origin, and the stylesheet actually applies to the rendered math', async () => {
    await userAPage.goto(pagePath);

    const linkLocator = userAPage.locator('head link[data-crowi-renderer-stylesheet]');
    await expect(linkLocator).toHaveCount(1);
    const href = await linkLocator.getAttribute('href');
    if (!href) throw new Error('renderer stylesheet <link> has no href');
    expect(href.startsWith(`${E2E_API_URL}/api/plugins/${KATEX_PLUGIN}/`)).toBe(true);

    const cssResponse = await fetch(href, { headers: { Origin: E2E_WEB_URL } });
    expect(cssResponse.status).toBe(200);
    expect(cssResponse.headers.get('content-type')).toContain('text/css');
    expect(cssResponse.headers.get('access-control-allow-origin')).toBe(E2E_WEB_URL);

    const cssText = await cssResponse.text();
    const fontMatch = cssText.match(/url\((fonts\/[^)]+\.woff2)\)/);
    if (!fontMatch) throw new Error('KaTeX CSS did not reference a .woff2 font — cannot verify the font route');
    const fontUrl = new URL(fontMatch[1], href).toString();
    expect(fontUrl.startsWith(`${E2E_API_URL}/api/plugins/${KATEX_PLUGIN}/fonts/`)).toBe(true);

    const fontResponse = await fetch(fontUrl, { headers: { Origin: E2E_WEB_URL } });
    expect(fontResponse.status).toBe(200);
    expect(fontResponse.headers.get('content-type')).toBe('font/woff2');
    expect(fontResponse.headers.get('access-control-allow-origin')).toBe(E2E_WEB_URL);

    // The HTTP-level checks above only prove the API SERVED the CSS — not
    // that the BROWSER actually fetched, parsed, and applied it (codex
    // review finding). `.sheet` is non-null once the browser has
    // successfully parsed the response as a real stylesheet (a
    // cross-origin `<link>` requires `Content-Type: text/css` — already
    // asserted above — or the browser refuses to process it at all).
    await expect.poll(() => linkLocator.evaluate((el: HTMLLinkElement) => el.sheet !== null), { timeout: 15_000 }).toBe(true);

    // Structural/visual proof the stylesheet's rules actually took effect:
    // KaTeX's own bundled CSS defines `.katex { font: normal 1.21em
    // KaTeX_Main, ... }` — without it applied, the rendered math span
    // would resolve to whatever font this page's OWN stylesheet gives a
    // bare `<span>`, never "KaTeX_Main".
    const mathLocator = userAPage.locator('.katex').first();
    await expect(mathLocator).toBeVisible();
    await expect.poll(() => mathLocator.evaluate((el) => getComputedStyle(el).fontFamily), { timeout: 15_000 }).toContain('KaTeX_Main');
  });

  await test.step('browser: strict sanitizing keeps the generated Shiki colors and characters', async () => {
    const codeBlock = userAPage.locator('pre', { hasText: `${token}Shiki` }).first();
    await expect(codeBlock).toBeVisible();
    await expect(codeBlock.locator('span[style*="--shiki-light"]').first()).toBeAttached();
  });

  await test.step('browser: the Mermaid diagram renders ready and opens the click-to-enlarge dialog', async () => {
    const zoomButtons = userAPage.getByRole('button', { name: ZOOM_BUTTON_PATTERN });
    await expect(zoomButtons).toHaveCount(1);
    await zoomButtons.first().click();
    await expect(userAPage.getByRole('dialog')).toBeVisible();
  });
});

/**
 * RFC-0026 §13 P-1 / B-2 / P-2 — the body policy must not move KaTeX ink or
 * break Mermaid images.
 *
 * The baseline is the producer's own, unsanitised KaTeX HTML (read back
 * from the stored AST) drawn on an isolated test surface (`setContent` in a
 * separate page, never the application) with the same KaTeX stylesheet,
 * font and column width as the real paragraph. Each formula's boxes are
 * measured relative to their paragraph (inline) or their own root
 * (display) and must match the sanitised page within 1 CSS px.
 */
test('KaTeX geometry matches the unsanitised producer output; display math is contained; Mermaid images load in both themes', async ({ userAPage }) => {
  test.setTimeout(120_000);
  const token = `e2egeometry${Date.now()}`;
  const pagePath = `/e2e/renderer-plugins/${token}`;
  const inlineFormulas = [
    String.raw`\frac{a_1}{\sqrt{x^2+1}}`,
    'a+b+c+d+e+f+g+h+i+j+k+l+m+n+o+p+q+r+s+t+u+v+w+x+y+z+a+b+c+d+e+f+g+h+i+j+k+l+m+n+o+p+q+r+s+t+u+v+w+x+y+z',
    String.raw`\rlap{x} \mathrlap{y} \llap{z} \mathllap{w}`,
    String.raw`\color{red}{x} \fcolorbox{red}{blue}{w} \cancel{y} \pmb{x}`,
    String.raw`\text{日本語テキスト} + \hat{a} \widehat{abc}`,
  ];
  const displayFormulas = [
    String.raw`\sum_{i=0}^{n} i^2 = \frac{n(n+1)(2n+1)}{6}`,
    `\\left( ${Array.from({ length: 60 }, (_, i) => `\\frac{a_{${i}}}{b_{${i}}}`).join(' + ')} \\right)`,
    String.raw`\xrightarrow[below]{above} \overbrace{a+b}^{n}`,
  ];
  const body = [
    '# Geometry',
    ...inlineFormulas.map((tex, i) => `Formula ${i}: $${tex}$ trailing words for the line.`),
    ...displayFormulas.map((tex) => `$$\n${tex}\n$$`),
    '```mermaid\nflowchart TD\n  A --> B\n```',
  ].join('\n\n');
  const pageId = await createPageViaApi(userAPage.context(), { path: pagePath, body });
  const producerHtml = collectHtmlValues(await getPageRenderedAst(userAPage.context(), pageId)).filter((v) => v.includes('katex'));
  expect(producerHtml).toHaveLength(inlineFormulas.length + displayFormulas.length);

  await userAPage.setViewportSize({ width: 1280, height: 900 });
  await userAPage.goto(pagePath);
  const boundary = userAPage.locator('[data-crowi-content-boundary="document"]');
  await expect(boundary.locator('.katex').first()).toBeVisible();
  await userAPage.evaluate(() => document.fonts.ready.then(() => undefined));
  type Box = { x: number; y: number; w: number; h: number };

  const actual = await boundary.evaluate((root) => {
    const measure = (p: Element) => {
      const origin = p.getBoundingClientRect();
      return Array.from(p.querySelectorAll('.katex .katex-base')).map((el) => {
        const r = el.getBoundingClientRect();
        return { x: r.left - origin.left, y: r.top - origin.top, w: r.width, h: r.height };
      });
    };
    const inline = Array.from(root.querySelectorAll('.katex-inline')).map((span) => {
      const p = span.closest('p') as HTMLElement;
      const cs = getComputedStyle(p);
      return {
        boxes: measure(p),
        lead: (p.firstChild?.textContent ?? '').toString(),
        tail: (span.nextSibling?.textContent ?? '').toString(),
        style: {
          width: `${p.clientWidth}px`,
          font: cs.font,
          lineHeight: cs.lineHeight,
          letterSpacing: cs.letterSpacing,
          wordSpacing: cs.wordSpacing,
          overflowWrap: cs.overflowWrap,
          whiteSpace: cs.whiteSpace,
        },
        // A new scrollport would be an overflow other than `visible` on
        // the paragraph or anything between it and the formula.
        scrolls: [p, ...Array.from(p.querySelectorAll('.katex-inline, .katex-inline > .katex'))].some((el) => {
          const style = getComputedStyle(el);
          return style.overflowX !== 'visible' || style.overflowY !== 'visible';
        }),
      };
    });
    const display = Array.from(root.querySelectorAll('.crowi-content-boundary .katex-display')).map((wrapper) => {
      const katexRoot = wrapper.querySelector('.katex') as HTMLElement;
      const origin = katexRoot.getBoundingClientRect();
      const w = wrapper as HTMLElement;
      return {
        boxes: Array.from(katexRoot.querySelectorAll('.katex-base')).map((el) => {
          const r = el.getBoundingClientRect();
          return { x: r.left - origin.left, y: r.top - origin.top, w: r.width, h: r.height };
        }),
        overflowX: getComputedStyle(w).overflowX,
        contain: getComputedStyle(w).contain,
        scrollable: w.scrollWidth > w.clientWidth,
        width: w.clientWidth,
        // Vertical ink stays within the wrapper (no clipped sub/superscripts).
        verticalInkInside: w.scrollHeight <= w.clientHeight + 1,
      };
    });
    return { inline, display };
  });
  expect(actual.inline).toHaveLength(inlineFormulas.length);
  expect(actual.display).toHaveLength(displayFormulas.length);

  // Baseline: the producer's unsanitised HTML on a test-only surface the
  // test itself appends to this document, off-screen and outside the
  // application root, so it uses exactly the stylesheets and web fonts the
  // page has loaded. Nothing in the application renders it.
  const inlineProducer = producerHtml.filter((v) => v.startsWith('<span class="katex-inline">'));
  const displayProducer = producerHtml.filter((v) => v.startsWith('<div class="katex-block">'));
  const paragraphs = actual.inline
    .map((m, i) => {
      const s = m.style;
      const style = `margin:0 0 2em 0;width:${s.width};font:${s.font};line-height:${s.lineHeight};letter-spacing:${s.letterSpacing};word-spacing:${s.wordSpacing};overflow-wrap:${s.overflowWrap};white-space:${s.whiteSpace}`;
      return `<p class="probe" style="${escapeAttribute(style)}">${escapeText(m.lead)}${inlineProducer[i]}${escapeText(m.tail)}</p>`;
    })
    .join('');
  const displays = displayProducer
    .map(
      (html, i) =>
        `<div class="display-probe" style="${escapeAttribute(`width:${actual.display[i].width}px;font:${actual.inline[0].style.font}`)}">${html}</div>`,
    )
    .join('');
  const baseline = await userAPage.evaluate((surfaceHtml) => {
    const surface = document.createElement('div');
    surface.setAttribute('data-e2e-baseline-surface', '');
    surface.style.cssText = 'position:absolute;left:-30000px;top:0;';
    surface.innerHTML = surfaceHtml;
    document.body.appendChild(surface);
    const measure = (p: Element) => {
      const origin = p.getBoundingClientRect();
      return Array.from(p.querySelectorAll('.katex .katex-base')).map((el) => {
        const r = el.getBoundingClientRect();
        return { x: r.left - origin.left, y: r.top - origin.top, w: r.width, h: r.height };
      });
    };
    const result = {
      inline: Array.from(surface.querySelectorAll('p.probe')).map((p) => measure(p)),
      display: Array.from(surface.querySelectorAll('.display-probe')).map((d) => {
        const katexRoot = d.querySelector('.katex') as HTMLElement;
        const origin = katexRoot.getBoundingClientRect();
        return Array.from(katexRoot.querySelectorAll('.katex-base')).map((el) => {
          const r = el.getBoundingClientRect();
          return { x: r.left - origin.left, y: r.top - origin.top, w: r.width, h: r.height };
        });
      }),
    };
    surface.remove();
    return result;
  }, `${paragraphs}${displays}`);

  {
    const close = (a: Box[], b: Box[]) =>
      a.length === b.length &&
      a.every((box, i) => Math.abs(box.x - b[i].x) <= 1 && Math.abs(box.y - b[i].y) <= 1 && Math.abs(box.w - b[i].w) <= 1 && Math.abs(box.h - b[i].h) <= 1);
    // Two empty measurements would compare equal, so an outdated selector
    // must fail here rather than pass every geometry check.
    for (const m of [...actual.inline, ...actual.display]) expect(m.boxes.length).toBeGreaterThan(0);
    actual.inline.forEach((m, i) => {
      expect(
        close(m.boxes, baseline.inline[i]),
        `inline formula ${i}: ${JSON.stringify({ actual: m.boxes.slice(0, 4), baseline: baseline.inline[i].slice(0, 4), style: m.style })}`,
      ).toBe(true);
      expect(m.scrolls, `inline formula ${i} paragraph scrollport`).toBe(false);
    });
    // The long inline formula still breaks between bases (it is not one atomic box).
    expect(new Set(actual.inline[1].boxes.map((b) => Math.round(b.y))).size).toBeGreaterThan(1);
    actual.display.forEach((m, i) => {
      expect(
        close(m.boxes, baseline.display[i]),
        `display formula ${i}: ${JSON.stringify({ actual: m.boxes.slice(0, 4), baseline: baseline.display[i].slice(0, 4) })}`,
      ).toBe(true);
      expect(m.overflowX).toBe('auto');
      expect(m.contain).toContain('paint');
      expect(m.verticalInkInside, `display formula ${i} vertical ink`).toBe(true);
    });
    // The very wide display formula scrolls inside its own box.
    expect(actual.display[1].scrollable).toBe(true);
  }

  for (const scheme of ['light', 'dark'] as const) {
    await userAPage.emulateMedia({ colorScheme: scheme });
    await userAPage.reload();
    // The ready diagram's markers sit on its zoom wrapper; the image is inside it (lazy-loaded, so scrolled to).
    const image = userAPage.locator('[data-crowi-content-boundary="document"] .mermaid-embed img');
    await image.scrollIntoViewIfNeeded({ timeout: 30_000 });
    await expect(image).toBeVisible();
    await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBeGreaterThan(0);
    await userAPage.getByRole('button', { name: ZOOM_BUTTON_PATTERN }).click();
    await expect(userAPage.locator('[role="dialog"] [data-crowi-content-boundary="expanded"] img')).toBeVisible();
    await userAPage.keyboard.press('Escape');
  }
  await userAPage.emulateMedia({ colorScheme: null });
});

function escapeAttribute(text: string): string {
  return escapeText(text).replace(/"/g, '&quot;');
}

function escapeText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
