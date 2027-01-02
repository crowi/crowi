import * as m from '@paraglide/messages.js';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// `usePreview` itself is covered by `use-preview.test.ts`; mocked here so
// this file controls exactly when each call's promise settles.
const { mutateAsync } = vi.hoisted(() => ({ mutateAsync: vi.fn() }));
vi.mock('@/lib/use-preview', () => ({ usePreview: () => ({ mutateAsync }) }));

type Snapshot = { policy: 'strict' | 'relaxed'; iframeOrigins?: { webOrigin: string; apiOrigin: string; artifactOrigin: string | null } };
const { policyRef } = vi.hoisted(() => ({ policyRef: { value: { policy: 'strict' } as Snapshot, calls: [] as unknown[][], pending: false } }));
vi.mock('@/lib/use-html-sanitization-policy', () => ({
  useHtmlSanitizationPolicy: (...args: unknown[]) => {
    policyRef.calls.push(args);
    return { snapshot: policyRef.value, status: policyRef.pending ? 'pending' : policyRef.value.policy };
  },
}));

// Only an embedded artifact frame reads these.
const { mintEmbedded } = vi.hoisted(() => ({ mintEmbedded: vi.fn() }));
const { useAttachment } = vi.hoisted(() => ({ useAttachment: vi.fn() }));
vi.mock('@/lib/use-attachments', () => ({ useAttachment }));
vi.mock('@/lib/use-app-info', () => ({
  useAppInfo: () => ({ data: { artifactDelivery: { enabled: true, origin: 'https://artifacts.example' } }, isError: false }),
}));
vi.mock('@/lib/use-artifact-url', () => ({ useMintEmbeddedArtifactUrl: () => ({ mutateAsync: mintEmbedded, reset: vi.fn() }) }));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ push: vi.fn() }),
}));

import { MarkdownPreview } from './markdown-preview';

const DEBOUNCE_MS = 250;

beforeEach(() => {
  vi.useFakeTimers();
  mutateAsync.mockReset();
  policyRef.value = { policy: 'strict' };
  policyRef.calls.length = 0;
  policyRef.pending = false;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/**
 * feature-plugin-renderer-mermaid spec §7 item 8/12 — proves
 * `MarkdownPreview.tsx` needs NO change for the `use-preview.ts`
 * AbortController wiring: its existing `stale` cleanup flag already
 * ignores a superseded request's rejection (an aborted fetch rejects the
 * SAME way a network failure would) instead of surfacing the "Preview
 * failed" error state.
 */
describe('MarkdownPreview — stale-guard on a superseded (aborted) preview request', () => {
  it('does not show the error state when a request superseded by a `source` change later rejects with an AbortError', async () => {
    let rejectFirst: ((reason?: unknown) => void) | undefined;
    const firstCall = new Promise<unknown>((_resolve, reject) => {
      rejectFirst = reject;
    });
    mutateAsync.mockReturnValueOnce(firstCall);
    mutateAsync.mockReturnValueOnce(new Promise(() => {})); // second call never settles in this test

    const { rerender } = render(<MarkdownPreview source="first" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });
    expect(mutateAsync).toHaveBeenCalledTimes(1);
    expect(mutateAsync).toHaveBeenNthCalledWith(1, 'first');

    // `source` changes before the first request settles — React runs the
    // effect cleanup (sets `stale = true` on the FIRST effect's closure)
    // synchronously as part of this re-render, exactly as
    // `use-preview.ts`'s own AbortController fires around the same time.
    rerender(<MarkdownPreview source="second" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });
    expect(mutateAsync).toHaveBeenCalledTimes(2);
    expect(mutateAsync).toHaveBeenNthCalledWith(2, 'second');

    // The superseded (first) request now rejects — as an aborted preview
    // fetch would (`use-preview.ts`'s AbortController.abort()).
    await act(async () => {
      rejectFirst?.(new DOMException('The operation was aborted.', 'AbortError'));
      await firstCall.catch(() => undefined);
    });

    // No "Preview failed" text — the stale flag's early-return in
    // `.catch()` swallowed it before `setErrored(true)` could run.
    expect(screen.queryByText(m['edit.preview_failed']())).not.toBeInTheDocument();
  });
});

/**
 * feature-plugin-renderer-mermaid Phase 3 (spec §9) — the editor preview
 * pane reuses the exact same `isDiagramEmbed`/`DiagramEmbed` wrapper as
 * the show page (`page-content.test.tsx` covers the page-view side of
 * this same invariant), so a `previewPolicy:'server-render'` diagram
 * code-fence gets click-to-enlarge parity while still being edited.
 */
describe('MarkdownPreview — diagram embed gets the same DiagramEmbed wrapper as the show page', () => {
  it('wraps a diagram success <img> (class="diagram-embed fake-diagram-embed") with the click-to-enlarge affordance', async () => {
    const ast = {
      type: 'root',
      children: [
        {
          type: 'html',
          data: { g: 1 },
          value:
            '<div data-source-line="1"><img class="diagram-embed fake-diagram-embed" alt="Diagram (flowchart)" src="data:image/svg+xml;base64,PHN2Zy8+"></div>',
        },
      ],
    };
    mutateAsync.mockResolvedValueOnce(ast);

    render(<MarkdownPreview source="```diagram\nflowchart TD\n  A --> B\n```" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });

    expect(screen.getByRole('img', { name: 'Diagram (flowchart)' })).toBeTruthy();
    expect(screen.getByRole('button', { name: m['page.diagram_zoom']() })).toBeTruthy();
  });

  it('does NOT wrap a diagram error placeholder (presentation="diagram" state="error") — renders the status text with no zoom button', async () => {
    const ast = {
      type: 'root',
      children: [
        {
          type: 'html',
          data: { g: 1 },
          value: '<div class="fake-diagram-embed fake-diagram-error" role="status"><span>Diagram could not be rendered</span></div>',
        },
      ],
    };
    mutateAsync.mockResolvedValueOnce(ast);

    render(<MarkdownPreview source="```diagram\nnot a real diagram\n```" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });

    expect(screen.getByRole('status').textContent).toContain('Diagram could not be rendered');
    expect(screen.queryByRole('button', { name: m['page.diagram_zoom']() })).toBeNull();
  });

  it("forwards a diagram success <img>'s explicit width/height attributes (regression: dropped here even after page-content.tsx's parallel fix, causing a preview/page-render 0×0 divergence)", async () => {
    const ast = {
      type: 'root',
      children: [
        {
          type: 'html',
          data: { g: 1 },
          value:
            '<div data-source-line="1"><img class="diagram-embed fake-diagram-embed" alt="Diagram (flowchart)" src="data:image/svg+xml;base64,PHN2Zy8+" width="141" height="245"></div>',
        },
      ],
    };
    mutateAsync.mockResolvedValueOnce(ast);

    render(<MarkdownPreview source="```diagram\nflowchart TD\n  A --> B\n```" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });

    const img = screen.getByRole('img', { name: 'Diagram (flowchart)' }) as HTMLImageElement;
    expect(img.getAttribute('width')).toBe('141');
    expect(img.getAttribute('height')).toBe('245');
  });
});

describe('MarkdownPreview — link-card placeholder', () => {
  it('renders a card tag as a non-clickable card without fetching its metadata', async () => {
    const url = 'https://almoha.slack.com/archives/C0154CS303Z/p1784556099049899';
    mutateAsync.mockResolvedValueOnce({
      type: 'root',
      children: [
        {
          type: 'paragraph',
          data: { hProperties: { 'data-source-line': 1 } },
          children: [
            { type: 'text', value: '@' },
            { type: 'link', url, children: [{ type: 'text', value: 'card' }] },
          ],
        },
      ],
    });

    render(<MarkdownPreview source={`@[card](${url})`} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });

    expect(screen.getByText(url)).toBeTruthy();
    expect(screen.getByText(m['edit.link_card_preview_pending']())).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
    expect(document.querySelector('.crowi-link-card-preview-surface')).toBeTruthy();
  });

  it("renders a card tag as a non-clickable card even mid-sentence (not just when it is the paragraph's sole content)", async () => {
    // `applyLinkCardConversion` (link-card-affordance-extension.ts) only
    // replaces the bare-URL span it found, so converting a URL that isn't
    // alone on its own line leaves the card tag as one triple among
    // several paragraph children — repro for the case the placeholder
    // matcher used to miss (it required the paragraph's ONLY children to
    // be the triple), which fell through to a real clickable link.
    const url = 'https://example.com/doc';
    mutateAsync.mockResolvedValueOnce({
      type: 'root',
      children: [
        {
          type: 'paragraph',
          data: { hProperties: { 'data-source-line': 1 } },
          children: [
            { type: 'text', value: 'See ' },
            { type: 'text', value: '@' },
            { type: 'link', url, children: [{ type: 'text', value: 'card' }] },
            { type: 'text', value: ' for details.' },
          ],
        },
      ],
    });

    render(<MarkdownPreview source={`See @[card](${url}) for details.`} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });

    // Checked via the single paragraph's own textContent (not
    // `screen.getByText(/^See\s*$/)` in isolation): a bare-text-node match
    // only works if "See " sits alone in its own element, which is exactly
    // the pre-fix bug repro'd below — a block-level placeholder tag
    // (`<figure>`/`<div>`) implicitly closes an open `<p>` per HTML5's
    // tree-construction rules and does NOT reopen one afterward, so "See "
    // and "for details." would land in two SEPARATE `<p>` elements instead
    // of staying together in the one true source paragraph.
    const paragraphs = document.querySelectorAll('p');
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0].textContent).toContain('See');
    expect(paragraphs[0].textContent).toMatch(/for details\.$/);
    expect(screen.getByText(url)).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
    expect(document.querySelector('.crowi-link-card-preview-surface')).toBeTruthy();
  });

  it('converts a card tag nested inside emphasis (e.g. `**@[card](url)**`), not just a paragraph-direct triple', async () => {
    // `@[tag](url)` is documented as general Markdown syntax any user can
    // type directly (not only via the affordance's own conversion action,
    // which never nests it), so `**@[card](url)**` is a reachable source a
    // user can hand-type. Left unconverted, the (text, link, text) triple
    // stays a real `link` node and renders as a clickable link in preview.
    const url = 'https://example.com/doc';
    mutateAsync.mockResolvedValueOnce({
      type: 'root',
      children: [
        {
          type: 'paragraph',
          data: { hProperties: { 'data-source-line': 1 } },
          children: [
            {
              type: 'strong',
              children: [
                { type: 'text', value: '@' },
                { type: 'link', url, children: [{ type: 'text', value: 'card' }] },
              ],
            },
          ],
        },
      ],
    });

    render(<MarkdownPreview source={`**@[card](${url})**`} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });

    expect(screen.getByText(url)).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
    expect(document.querySelector('.crowi-link-card-preview-surface')).toBeTruthy();
  });
});

describe('MarkdownPreview — linkCardEnabled=false gates the placeholder substitution (feature-renderer-plugin-boundary Phase 3 spec §6.3)', () => {
  it('defaults to enabled: an omitted linkCardEnabled prop still converts the card tag to the placeholder', async () => {
    const url = 'https://example.com/doc';
    mutateAsync.mockResolvedValueOnce({
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [
            { type: 'text', value: '@' },
            { type: 'link', url, children: [{ type: 'text', value: 'card' }] },
          ],
        },
      ],
    });

    render(<MarkdownPreview source={`@[card](${url})`} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });

    expect(document.querySelector('.crowi-link-card-preview-surface')).toBeTruthy();
  });

  it('disabled: the card tag is NOT converted to the static placeholder — it renders as an ordinary clickable link, same as any other unrecognised embed tag', async () => {
    const url = 'https://example.com/doc';
    mutateAsync.mockResolvedValueOnce({
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [
            { type: 'text', value: '@' },
            { type: 'link', url, children: [{ type: 'text', value: 'card' }] },
          ],
        },
      ],
    });

    render(<MarkdownPreview source={`@[card](${url})`} linkCardEnabled={false} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });

    expect(document.querySelector('.crowi-link-card-preview-surface')).toBeNull();
    expect(screen.queryByText(m['edit.link_card_preview_pending']())).toBeNull();
    // The `@` prefix + a real anchor to the card's url survive unconverted.
    const link = screen.getByRole('link', { name: 'card' });
    expect(link.getAttribute('href')).toBe(url);
  });
});

// feature-api-v2-path-removal Phase 3 §5.3 — the `img:`/`a:` overrides pass
// `src`/`href` through `canonicalizeLegacyAttachmentUrl()` before handing it
// to the DOM. Without this, a page whose body still embeds a legacy
// `/api/v2/attachments/<id>` reference would show a broken image ONLY in
// split preview (page-content.test.tsx's parallel describe block covers the
// show-page side) — this is what AC calls view/preview parity.
describe('MarkdownPreview — legacy attachment URL canonicalization (feature-api-v2-path-removal Phase 3, view/preview parity)', () => {
  const HEX = 'c'.repeat(24);

  it('renders a legacy /api/v2/attachments/<id> image src as the canonical /api/attachments/<id>', async () => {
    mutateAsync.mockResolvedValueOnce({
      type: 'root',
      children: [{ type: 'paragraph', children: [{ type: 'image', url: `/api/v2/attachments/${HEX}`, alt: 'legacy pic' }] }],
    });

    render(<MarkdownPreview source={`![legacy pic](/api/v2/attachments/${HEX})`} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });

    const img = screen.getByRole('img', { name: 'legacy pic' });
    // Same canonical value `page-content.tsx` renders for the identical
    // input (page-content.test.tsx's "legacy attachment URL
    // canonicalization" describe block) — view/preview parity.
    expect(img.getAttribute('src')).toBe(`/api/attachments/${HEX}`);
  });

  it('renders a legacy /api/v2/attachments/<id> link href as the canonical /api/attachments/<id>', async () => {
    mutateAsync.mockResolvedValueOnce({
      type: 'root',
      children: [{ type: 'paragraph', children: [{ type: 'link', url: `/api/v2/attachments/${HEX}`, children: [{ type: 'text', value: 'legacy link' }] }] }],
    });

    render(<MarkdownPreview source={`[legacy link](/api/v2/attachments/${HEX})`} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });

    const link = screen.getByRole('link', { name: 'legacy link' });
    expect(link.getAttribute('href')).toBe(`/api/attachments/${HEX}`);
  });
});

const txt = (value: string) => ({ type: 'text', value });
const para = (...children: unknown[]) => ({ type: 'paragraph', children });

async function showPreview(ast: unknown, props: { source?: string } = {}) {
  mutateAsync.mockResolvedValueOnce(ast);
  const result = render(<MarkdownPreview source={props.source ?? 'x'} />);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
  });
  return result;
}

describe('MarkdownPreview — preview-strict', () => {
  it('applies the same strict author-HTML rules as the page (event handlers, style and class are removed)', async () => {
    const { container } = await showPreview({
      type: 'root',
      children: [
        { type: 'html', value: '<div class="evil" style="position:fixed" onclick="x()">t</div><script>window.__pwn = 1</script><iframe src="//e/"></iframe>' },
      ],
    });
    const div = container.querySelector('.crowi-prose > div') as HTMLElement;
    expect(div.textContent).toBe('t');
    expect(div.getAttribute('class')).toBeNull();
    expect(div.getAttribute('style')).toBeNull();
    expect(div.getAttribute('onclick')).toBeNull();
    expect(container.querySelector('script, iframe')).toBeNull();
  });

  it('shows a typed card preview with its url and message as text, with the fixed classes', async () => {
    const url = 'https://example.test/<script>alert(1)</script>';
    mutateAsync.mockResolvedValueOnce({
      type: 'root',
      children: [para(txt('@'), { type: 'link', url, children: [txt('card')] })],
    });
    render(<MarkdownPreview source="@[card](u)" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });
    expect(document.querySelector('.crowi-link-card-title')?.textContent).toContain('<script>');
    expect(document.querySelector('script')).toBeNull();
    expect(document.querySelector('.crowi-link-card-preview-message')?.textContent).toBe(m['edit.link_card_preview_pending']());
  });

  it('keeps the emoji role/aria-label for generated emoji and drops them from an author span', async () => {
    await showPreview({
      type: 'root',
      children: [
        para({ type: 'text', value: '😄', data: { hName: 'span', hProperties: { role: 'img', ariaLabel: 'smile emoji' }, hChildren: [txt('😄')] } }),
        { type: 'html', value: '<span role="img" aria-label="forged">x</span>' },
      ],
    });
    expect(screen.getByRole('img', { name: 'smile emoji' })).toBeTruthy();
    expect(screen.queryByRole('img', { name: 'forged' })).toBeNull();
  });
});

describe('MarkdownPreview — owned-affordances-preview', () => {
  it('keeps footnote ref/backref/section/label attributes (no tabIndex on the ref) and the preview component map', async () => {
    const { container } = await showPreview({
      type: 'root',
      children: [
        para(txt('claim'), { type: 'footnoteReference', identifier: '1', label: '1' }),
        { type: 'footnoteDefinition', identifier: '1', children: [para(txt('note'))] },
      ],
    });
    const ref = container.querySelector('a[data-footnote-ref]') as HTMLAnchorElement;
    expect(ref.getAttribute('href')).toBe('#user-content-fn-1');
    expect(ref.getAttribute('aria-describedby')).toBe('footnote-label');
    expect(ref.hasAttribute('tabindex')).toBe(false);
    expect(container.querySelector('a[data-footnote-backref]')?.getAttribute('aria-label')).toBe('Back to reference 1');
    expect(container.querySelector('section[data-footnotes]')).not.toBeNull();
    expect(container.querySelector('h2#footnote-label')?.className).toContain('sr-only');
  });

  it('keeps wikilink/figure classes only on pipeline output, not on author class/data', async () => {
    const { container } = await showPreview({
      type: 'root',
      children: [
        {
          type: 'html',
          value:
            '<a class="wikilink-broken" href="#">forged</a><figure class="crowi-figure" data-crowi-image-align="center"><img src="/a.png" alt="a"></figure>',
        },
        para({ type: 'link', url: '#', title: null, children: [txt('real')], data: { hProperties: { className: 'wikilink-broken' } } }),
      ],
    });
    const forged = screen.getByText('forged');
    const real = screen.getByText('real');
    expect(real.className).toContain('wikilink-broken');
    expect(forged.className).not.toContain('wikilink-broken');
    expect(container.querySelector('figure')?.className ?? '').not.toContain('crowi-image-align');
  });

  it('keeps ordinary links and raster data images, and shows alt text for a rejected image', async () => {
    const { container } = await showPreview({
      type: 'root',
      children: [
        {
          type: 'html',
          value:
            '<a href="tel:+1">call</a> <a href="javascript:alert(1)">bad</a> <img src="data:image/png;base64,iVBORw0KGgo=" alt="pixel"> <img src="data:image/svg+xml;base64,AAAA" alt="svg alt">',
        },
      ],
    });
    expect(screen.getByText('call').getAttribute('href')).toBe('tel:+1');
    expect(screen.getByText('bad').hasAttribute('href')).toBe(false);
    expect(screen.getByRole('img', { name: 'pixel' })).toBeTruthy();
    expect(container.textContent).toContain('svg alt');
  });
});

describe('MarkdownPreview — preview-render-failure', () => {
  const cyclic = () => {
    const ast: { type: string; children: unknown[] } = { type: 'root', children: [] };
    ast.children.push(ast);
    return ast;
  };

  it('shows an explicit failure (not the empty placeholder) for a non-empty source, and recovers once the source renders', async () => {
    mutateAsync.mockResolvedValueOnce(cyclic());
    const { rerender } = render(<MarkdownPreview source="bad" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });
    expect(screen.getByRole('alert').textContent).toContain(m['edit.preview_render_failed']());
    expect(screen.queryByText(m['edit.preview_placeholder']())).toBeNull();

    mutateAsync.mockResolvedValueOnce({ type: 'root', children: [para(txt('fixed'))] });
    rerender(<MarkdownPreview source="good" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('fixed')).toBeTruthy();
  });

  it('lets the author re-run the preview from the failure notice', async () => {
    mutateAsync.mockResolvedValueOnce(cyclic());
    render(<MarkdownPreview source="bad" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });
    mutateAsync.mockResolvedValueOnce({ type: 'root', children: [para(txt('again'))] });
    await act(async () => {
      screen.getByRole('button', { name: m['edit.preview_retry']() }).click();
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });
    expect(screen.getByText('again')).toBeTruthy();
  });
});

describe('MarkdownPreview — preview-policy', () => {
  const origins = { webOrigin: 'https://wiki.example', apiOrigin: 'https://wiki.example', artifactOrigin: null };
  const htmlAst = (value: string) => ({ type: 'root', children: [{ type: 'html', value }] });
  const mountWith = async (ast: unknown, ui = <MarkdownPreview source="x" />) => {
    mutateAsync.mockResolvedValue(ast);
    const result = render(ui);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });
    return result;
  };

  it('passes the active flag to the policy hook, so an inactive pane starts no fetch', async () => {
    render(<MarkdownPreview source="x" active={false} />);
    expect(policyRef.calls.at(-1)?.[1]).toBe(false);
    cleanup();
    render(<MarkdownPreview source="x" />);
    expect(policyRef.calls.at(-1)?.[1]).toBe(true);
  });

  it('re-renders the same AST under a changed policy snapshot without another preview request', async () => {
    const { container, rerender } = await mountWith(
      htmlAst('<div class="deco" style="color:red">x</div><iframe src="https://www.youtube.com/embed/a"></iframe>'),
    );
    expect(container.querySelector('.deco')).toBeNull();
    expect(container.querySelector('iframe')).toBeNull();

    policyRef.value = { policy: 'relaxed', iframeOrigins: origins };
    rerender(<MarkdownPreview source="x" />);
    expect((container.querySelector('.deco') as HTMLElement).style.color).toBe('red');
    expect(container.querySelector('iframe')?.getAttribute('src')).toBe('https://www.youtube.com/embed/a');
    expect(mutateAsync).toHaveBeenCalledTimes(1);

    policyRef.value = { policy: 'strict' };
    rerender(<MarkdownPreview source="x" />);
    expect(container.querySelector('.deco')).toBeNull();
  });

  it('marks the preview with the view status', async () => {
    policyRef.pending = true;
    const { container, rerender } = await mountWith(htmlAst('<p>x</p>'));
    const status = () => container.querySelector('[data-crowi-content-boundary="preview"]')?.getAttribute('data-crowi-html-sanitization');
    expect(status()).toBe('pending');

    policyRef.pending = false;
    policyRef.value = { policy: 'relaxed' };
    rerender(<MarkdownPreview source="x" />);
    expect(status()).toBe('relaxed');
  });

  it('rejects an iframe on the web origin even when relaxed', async () => {
    policyRef.value = { policy: 'relaxed', iframeOrigins: origins };
    const { container } = await mountWith(htmlAst('<iframe src="https://wiki.example/admin/security"></iframe>'));
    expect(container.querySelector('iframe')).toBeNull();
  });

  it('keeps fixed classes beside author classes on table, cells, heading, inline code and a link', async () => {
    policyRef.value = { policy: 'relaxed' };
    const { container } = await mountWith(
      htmlAst(
        '<table class="author-table"><tbody><tr><td class="author-cell">a</td></tr></tbody></table><h2 class="author-h" style="color:red">T</h2><p><code class="c1">c</code> <a href="https://example.com/" class="a1">l</a></p>',
      ),
    );
    expect((container.querySelector('table') as HTMLElement).className).toBe('w-full border-collapse text-sm author-table');
    expect((container.querySelector('td') as HTMLElement).className).toBe('px-3 py-2 align-top author-cell');
    const h2 = container.querySelector('h2') as HTMLElement;
    expect(h2.classList.contains('author-h')).toBe(true);
    expect(h2.classList.contains('text-2xl')).toBe(true);
    expect(h2.style.color).toBe('red');
    const code = container.querySelector('code') as HTMLElement;
    expect(code.classList.contains('c1')).toBe(true);
    expect(code.classList.contains('font-mono')).toBe(true);
    const a = container.querySelector('a') as HTMLElement;
    expect(a.classList.contains('a1')).toBe(true);
    expect(a.classList.contains('text-primary')).toBe(true);
  });

  it('merges an author image style with the validated display style (display wins)', async () => {
    policyRef.value = { policy: 'relaxed' };
    await mountWith(htmlAst('<img src="/x.png" alt="pic" style="border:1px solid red;width:5px" data-crowi-image-width="40px">'));
    const img = screen.getByRole('img', { name: 'pic' }) as HTMLElement;
    expect(img.style.border).toBe('1px solid red');
    expect(img.style.width).toBe('40px');
  });
});

/** Resolve the debounced preview request with `ast` and let React commit. */
async function showPreviewOf(source: string, ast: unknown, props: { className?: string } = {}) {
  mutateAsync.mockResolvedValueOnce(ast);
  const view = render(<MarkdownPreview source={source} {...props} />);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
  });
  return view;
}

/**
 * RFC-0026 §13 — the preview runs the same body policy and boundary as the
 * saved page: an author cannot use the preview pane to run code or dress up
 * as editor chrome while typing.
 */
describe('MarkdownPreview — body policy and boundary (RFC-0026 §13)', () => {
  it('renders hostile raw HTML inert inside the preview boundary', async () => {
    const { container } = await showPreviewOf('x', {
      type: 'root',
      children: [
        {
          type: 'html',
          value:
            '<script>window.__pwned=1</script><form action="/api/pages/grant"><button>権限を変更</button></form><img src=x onerror="window.__pwned=1"><div style="position:fixed;inset:0;z-index:9999" class="fixed inset-0">cover</div><p id="_r_3_" autofocus tabindex="1">p</p>',
        },
      ],
    });
    const boundary = container.querySelector('[data-crowi-content-boundary="preview"]') as HTMLElement;
    expect(boundary).not.toBeNull();
    expect(boundary.classList.contains('crowi-content-boundary')).toBe(true);
    expect(container.querySelector('script, form, button')).toBeNull();
    expect(container.querySelector('[onerror], [autofocus], [tabindex], #_r_3_')).toBeNull();
    const cover = screen.getByText('cover');
    expect(cover.getAttribute('style')).toBeNull();
    expect(cover.className).toBe('');
  });

  it('keeps the boundary class when the caller overrides className', async () => {
    const { container } = await showPreviewOf(
      'x',
      { type: 'root', children: [{ type: 'paragraph', children: [{ type: 'text', value: 'hi' }] }] },
      { className: 'custom-pane' },
    );
    const boundary = container.querySelector('[data-crowi-content-boundary="preview"]') as HTMLElement;
    expect(boundary.className.split(' ')).toEqual(expect.arrayContaining(['crowi-content-boundary', 'custom-pane']));
  });
});

describe('MarkdownPreview — request failure display (RFC-0026 §13 H-1)', () => {
  it('a failure after a successful preview keeps the last safe preview and shows the failure message beside it', async () => {
    mutateAsync.mockResolvedValueOnce({ type: 'root', children: [{ type: 'paragraph', children: [{ type: 'text', value: 'first body' }] }] });
    mutateAsync.mockRejectedValueOnce(new Error('network'));
    const { rerender } = render(<MarkdownPreview source="first" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });
    expect(screen.getByText('first body')).toBeTruthy();

    rerender(<MarkdownPreview source="second" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });
    expect(screen.getByText('first body')).toBeTruthy();
    expect(screen.getByText(m['edit.preview_failed']())).toBeTruthy();
  });

  it('a first failure with no earlier preview shows only the failure message', async () => {
    mutateAsync.mockRejectedValueOnce(new Error('network'));
    const { container } = render(<MarkdownPreview source="first" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });
    expect(screen.getByText(m['edit.preview_failed']())).toBeTruthy();
    expect(container.querySelector('[data-crowi-content-boundary]')).toBeNull();
  });

  it('an empty source goes back to the placeholder', async () => {
    const { rerender } = await showPreviewOf('x', { type: 'root', children: [{ type: 'paragraph', children: [{ type: 'text', value: 'body' }] }] });
    rerender(<MarkdownPreview source="" />);
    expect(screen.getByText(m['edit.preview_placeholder']())).toBeTruthy();
    expect(screen.queryByText('body')).toBeNull();
  });

  it('a late success or failure from a superseded request changes nothing', async () => {
    let resolveFirst: ((value: unknown) => void) | undefined;
    let rejectSecond: ((reason?: unknown) => void) | undefined;
    mutateAsync.mockReturnValueOnce(new Promise((resolve) => (resolveFirst = resolve)));
    mutateAsync.mockReturnValueOnce(new Promise((_resolve, reject) => (rejectSecond = reject)));
    mutateAsync.mockResolvedValueOnce({ type: 'root', children: [{ type: 'paragraph', children: [{ type: 'text', value: 'third body' }] }] });

    const { rerender } = render(<MarkdownPreview source="first" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });
    rerender(<MarkdownPreview source="second" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });
    rerender(<MarkdownPreview source="third" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });
    expect(screen.getByText('third body')).toBeTruthy();

    await act(async () => {
      resolveFirst?.({ type: 'root', children: [{ type: 'html', value: '<p>first body<script>x()</script></p>' }] });
      rejectSecond?.(new Error('late'));
    });
    expect(screen.getByText('third body')).toBeTruthy();
    expect(screen.queryByText('first body')).toBeNull();
    expect(screen.queryByText(m['edit.preview_failed']())).toBeNull();
  });
});

describe('MarkdownPreview — an author <a> without a usable href reads as text', () => {
  it('drops the link styling like the page does', async () => {
    const { container } = await showPreview({
      type: 'root',
      children: [{ type: 'html', value: '<p><a href="javascript:alert(1)">dropped</a> <a href="https://example.com/">kept</a></p>' }],
    });
    const anchors = container.querySelectorAll('.crowi-prose a');
    expect(anchors[0]?.textContent).toBe('dropped');
    expect(anchors[0]?.hasAttribute('href')).toBe(false);
    expect(anchors[0]?.getAttribute('class')).toBeNull();
    expect(anchors[1]?.getAttribute('class')).toContain('text-primary');
  });
});

describe('MarkdownPreview — embedded artifacts', () => {
  const PAGE = { pageId: 'a'.repeat(24), pagePath: '/docs/host' };
  const A = '1'.repeat(24);
  const B = '2'.repeat(24);
  const text = (value: string) => ({ type: 'paragraph', children: [{ type: 'text', value }] });
  const embed = (id: string) => ({
    type: 'paragraph',
    children: [{ type: 'link', url: `/api/attachments/${id}#crowi-artifact`, children: [{ type: 'text', value: `Artifact ${id[0]}` }] }],
  });
  const root = (...children: unknown[]) => ({ type: 'root', children });
  const frameSources = () => Array.from(document.querySelectorAll('iframe'), (frame) => decodeURIComponent(frame.getAttribute('src') ?? ''));
  const settle = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });

  beforeEach(() => {
    mintEmbedded.mockReset();
    mintEmbedded.mockImplementation(async ({ attachmentId }: { attachmentId: string }) => ({
      url: `https://artifacts.example/${attachmentId}`,
      expiresAt: '',
    }));
  });

  it('shows a saved attachment as a frame when it knows the page being edited', async () => {
    mutateAsync.mockResolvedValueOnce(root(embed(A)));
    render(<MarkdownPreview source="a" embeddedArtifactPage={PAGE} />);
    await settle();
    expect(mintEmbedded).toHaveBeenCalledExactlyOnceWith({ pageId: PAGE.pageId, attachmentId: A });
    expect(frameSources()).toEqual([`/_artifact-frame?src=https://artifacts.example/${A}`]);
  });

  it('keeps the source line of the paragraph on the frame so scroll sync can anchor on it', async () => {
    mutateAsync.mockResolvedValueOnce(root({ ...embed(A), data: { hProperties: { 'data-source-line': 3 } } }));
    render(<MarkdownPreview source="a" embeddedArtifactPage={PAGE} />);
    await settle();
    expect(document.querySelector('[data-source-line="3"] iframe')).not.toBeNull();
  });

  it('keeps the ordinary link while there is no saved page', async () => {
    mutateAsync.mockResolvedValueOnce(root(embed(A)));
    render(<MarkdownPreview source="a" />);
    await settle();
    expect(screen.getByRole('link', { name: 'Artifact 1' })).toBeInTheDocument();
    expect(frameSources()).toEqual([]);
    expect(mintEmbedded).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: 'Artifact 1' }).parentElement?.outerHTML).toMatch(/^<p class="[^"]+"><a /);
  });

  it('keeps a running frame, and what was typed into it, when other content around it comes and goes', async () => {
    const bodies = [
      [embed(A)],
      [text('one'), embed(A), text('below')],
      [text('one'), text('two'), embed(A), text('below'), text('end')],
      [text('two'), embed(B), text('between'), embed(A), text('below')],
    ];
    for (const body of bodies) mutateAsync.mockResolvedValueOnce(root(...body));
    const { rerender } = render(<MarkdownPreview source="0" embeddedArtifactPage={PAGE} />);
    await settle();
    const running = () => Array.from(document.querySelectorAll('iframe')).find((candidate) => candidate.src.includes(A));
    const frame = running();
    // Moving an iframe within the document reloads it, which gives it a new window.
    const loaded = frame?.contentWindow;
    expect(loaded).toBeTruthy();
    for (const source of ['1', '2', '3']) {
      rerender(<MarkdownPreview source={source} embeddedArtifactPage={PAGE} />);
      await settle();
      expect(running()).toBe(frame);
      expect(frame?.contentWindow).toBe(loaded);
    }
    expect(screen.getByText('between')).toBeInTheDocument();
    expect(mintEmbedded).toHaveBeenCalledTimes(2);
  });

  it('keeps a frame inside a quote in place when an artifact or a paragraph is added around the quote', async () => {
    const quote = { type: 'blockquote', children: [text('quoted'), embed(A)] };
    const bodies = [
      [quote, text('below')],
      [text('one'), quote, text('below')],
      [embed(B), text('one'), quote, text('below'), embed(B)],
    ];
    for (const body of bodies) mutateAsync.mockResolvedValueOnce(root(...body));
    const { rerender } = render(<MarkdownPreview source="0" embeddedArtifactPage={PAGE} />);
    await settle();
    const frame = document.querySelector<HTMLIFrameElement>('blockquote iframe');
    const loaded = frame?.contentWindow;
    expect(loaded).toBeTruthy();
    for (const source of ['1', '2']) {
      rerender(<MarkdownPreview source={source} embeddedArtifactPage={PAGE} />);
      await settle();
      expect(document.querySelector('blockquote iframe')).toBe(frame);
      expect(frame?.contentWindow).toBe(loaded);
    }
  });

  it('mints again when a reference is rewritten and never shows the previous attachment in its place', async () => {
    mutateAsync.mockResolvedValueOnce(root(embed(A))).mockResolvedValueOnce(root(embed(B)));
    const { rerender } = render(<MarkdownPreview source="a" embeddedArtifactPage={PAGE} />);
    await settle();
    // The new mint is held back, so anything left of the old frame would show.
    mintEmbedded.mockReturnValueOnce(new Promise(() => {}));
    rerender(<MarkdownPreview source="b" embeddedArtifactPage={PAGE} />);
    await settle();
    expect(mintEmbedded).toHaveBeenLastCalledWith({ pageId: PAGE.pageId, attachmentId: B });
    expect(frameSources()).toEqual([]);
  });

  it('keeps each attachment in its own place when a paragraph above is removed', async () => {
    mutateAsync.mockResolvedValueOnce(root(text('intro'), embed(A), embed(B))).mockResolvedValueOnce(root(embed(A), embed(B)));
    const { rerender } = render(<MarkdownPreview source="a" embeddedArtifactPage={PAGE} />);
    await settle();
    rerender(<MarkdownPreview source="b" embeddedArtifactPage={PAGE} />);
    await settle();
    expect(frameSources()).toEqual([`/_artifact-frame?src=https://artifacts.example/${A}`, `/_artifact-frame?src=https://artifacts.example/${B}`]);
  });

  it('does not count a frame again when the preview re-renders', async () => {
    const ids = Array.from({ length: 8 }, (_, i) => String(i + 1).padStart(24, '0'));
    mutateAsync.mockImplementation(async () => root(...ids.map(embed)));
    const { rerender } = render(<MarkdownPreview source="0" embeddedArtifactPage={PAGE} />);
    await settle();
    for (const source of ['1', '2', '3']) {
      rerender(<MarkdownPreview source={source} embeddedArtifactPage={PAGE} />);
      await settle();
    }
    expect(frameSources()).toHaveLength(8);
    expect(mintEmbedded).toHaveBeenCalledTimes(8);
  });
});

describe('MarkdownPreview — audio and video embeds', () => {
  const id = 'c'.repeat(24);
  const ast = {
    type: 'root',
    children: [
      {
        type: 'paragraph',
        data: { hProperties: { 'data-source-line': '3' } },
        children: [
          { type: 'text', value: '@' },
          { type: 'link', url: `/api/attachments/${id}`, children: [{ type: 'text', value: 'audio' }] },
        ],
      },
    ],
  };

  const renderPreview = async () => {
    mutateAsync.mockResolvedValueOnce(ast);
    const view = render(<MarkdownPreview source="@[audio](x)" />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
    });
    return view;
  };

  it('shows the file name and the note, never a player, keeping the source line', async () => {
    useAttachment.mockReturnValue({ data: { originalName: 'tone.wav', fileFormat: 'audio/wav' } });

    const { container } = await renderPreview();

    expect(screen.getByText('tone.wav')).toBeTruthy();
    expect(screen.getByText(m['edit.attachment_media_preview_pending']())).toBeTruthy();
    expect(container.querySelector('audio, video')).toBeNull();
    expect(container.querySelector('p')?.getAttribute('data-source-line')).toBe('3');
  });

  it('names the kind while the attachment is not readable', async () => {
    useAttachment.mockReturnValue({ data: undefined });

    await renderPreview();

    expect(screen.getByText(m['page.attachment_media_audio']())).toBeTruthy();
  });
});
