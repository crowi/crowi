import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { PropsWithChildren } from 'react';
import { createElement } from 'react';
import type { PageWithRevision } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { renderMdastToReactNode } from '@/components/editor/render-mdast';
import { previewComponents } from '@/components/editor/markdown-preview';
import { producerHtmlFixtures } from '@/components/editor/__fixtures__/page-html';
import { PageContent } from './page-content';

const expandTableLabel = m['page.table_fullscreen_open']();

// The inline modal's `useAttachment` fetch should never need to fire in
// these render-interception tests, but mock the client defensively.
// `useAttachment` reads `apiClient.attachments` for the audio / video embeds.
// `apiOrigin` is also stubbed: `canonicalizeLegacyAttachmentUrl()`
// (attachment-url.ts, applied ahead of attachment detection in
// `page-content.tsx`) reads it via `selfOrigin()` for its self-host-absolute
// branch — an empty string here means only `window.location.origin` (jsdom's
// default) is treated as self-host, same as production with no
// NEXT_PUBLIC_API_URL configured.
const { getMeta } = vi.hoisted(() => ({ getMeta: vi.fn() }));
vi.mock('@/lib/api-client', () => ({
  apiClient: { attachment: { getAttachmentMeta: vi.fn() }, attachments: { ':id': { meta: { $get: getMeta } } } },
  apiOrigin: () => '',
}));

const { policyRef } = vi.hoisted(() => ({
  policyRef: {
    keys: [] as string[],
    pending: false,
    value: { policy: 'strict' } as { policy: 'strict' | 'relaxed'; iframeOrigins?: { webOrigin: string; apiOrigin: string; artifactOrigin: string | null } },
  },
}));
vi.mock('@/lib/use-html-sanitization-policy', () => ({
  useHtmlSanitizationPolicy: (...args: unknown[]) => {
    policyRef.keys.push(args[0] as string);
    return { snapshot: policyRef.value, status: policyRef.pending ? 'pending' : policyRef.value.policy };
  },
}));

// Only an embedded artifact frame reads these; without delivery info a frame stays waiting.
const { appInfoRef, mintEmbedded } = vi.hoisted(() => ({
  appInfoRef: { value: { data: undefined as unknown, isError: false } },
  mintEmbedded: vi.fn(),
}));
vi.mock('@/lib/use-app-info', () => ({ useAppInfo: () => appInfoRef.value }));
vi.mock('@/lib/use-artifact-url', () => ({ useMintEmbeddedArtifactUrl: () => ({ mutateAsync: mintEmbedded, reset: vi.fn() }) }));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ push: vi.fn() }),
}));

const HEX = 'b'.repeat(24);

/** Build a mdast root whose single paragraph holds one link node. */
function pageWithLink(href: string, text: string): PageWithRevision {
  const renderedAst = {
    type: 'root',
    children: [
      {
        type: 'paragraph',
        children: [{ type: 'link', url: href, children: [{ type: 'text', value: text }] }],
      },
    ],
  };
  return {
    revision: { _id: 'rev-1', body: `[${text}](${href})`, renderedAst },
  } as unknown as PageWithRevision;
}

/** Build a mdast root whose single paragraph holds one image node. */
function pageWithImage(src: string, alt: string): PageWithRevision {
  const renderedAst = {
    type: 'root',
    children: [
      {
        type: 'paragraph',
        children: [{ type: 'image', url: src, alt }],
      },
    ],
  };
  return {
    revision: { _id: 'rev-2', body: `![${alt}](${src})`, renderedAst },
  } as unknown as PageWithRevision;
}

function renderPage(page: PageWithRevision) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
  return render(<PageContent page={page} />, { wrapper });
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  policyRef.value = { policy: 'strict' };
  policyRef.keys.length = 0;
  policyRef.pending = false;
});

describe('PageContent — attachment render interception', () => {
  it('renders an attachment link so a plain left-click is intercepted (no full-page navigation)', () => {
    renderPage(pageWithLink(`/api/attachments/${HEX}`, 'spec'));
    const link = screen.getByRole('link', { name: 'spec' });
    expect(link.getAttribute('href')).toBe(`/api/attachments/${HEX}`);
    // The interception attaches an onClick that calls preventDefault for a
    // plain left-click — observable via the cancelled event.
    const clickEvent = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    link.dispatchEvent(clickEvent);
    expect(clickEvent.defaultPrevented).toBe(true);
  });

  it('intercepts a legacy /files/<id> attachment link too', () => {
    renderPage(pageWithLink(`/files/${HEX}`, 'legacy'));
    const link = screen.getByRole('link', { name: 'legacy' });
    const clickEvent = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    link.dispatchEvent(clickEvent);
    expect(clickEvent.defaultPrevented).toBe(true);
  });

  it('leaves a normal internal page link as a plain (non-intercepted) link', () => {
    renderPage(pageWithLink('/docs/getting-started', 'docs'));
    const link = screen.getByRole('link', { name: 'docs' });
    const clickEvent = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    link.dispatchEvent(clickEvent);
    // A normal link routes through Next.js / browser navigation — the
    // attachment interception does not run, so the event is not cancelled.
    expect(clickEvent.defaultPrevented).toBe(false);
  });

  it('intercepts an embedded attachment image while still rendering the <img>', () => {
    renderPage(pageWithImage(`/api/attachments/${HEX}`, 'a chart'));
    const img = screen.getByRole('img', { name: 'a chart' });
    expect(img.getAttribute('src')).toBe(`/api/attachments/${HEX}`);
    const clickEvent = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    img.dispatchEvent(clickEvent);
    expect(clickEvent.defaultPrevented).toBe(true);
  });

  it('leaves a normal embedded image untouched (no click interception)', () => {
    renderPage(pageWithImage('https://example.com/pic.png', 'external pic'));
    const img = screen.getByRole('img', { name: 'external pic' });
    const clickEvent = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    img.dispatchEvent(clickEvent);
    expect(clickEvent.defaultPrevented).toBe(false);
  });
});

// feature-api-v2-path-removal Phase 3 §5.3 — canonicalizeLegacyAttachmentUrl()
// is applied ahead of extractAttachmentId() in both the `a:` and `img:`
// overrides, so a persisted legacy `/api/v2/attachments/...` reference
// renders as the canonical `/api/attachments/...` in EVERY branch —
// including the by-key fallback `<img src>` branch that extractAttachmentId()
// itself can never detect.
describe('PageContent — legacy attachment URL canonicalization (feature-api-v2-path-removal Phase 3)', () => {
  it('renders a legacy /api/v2/attachments/<id> link as the canonical /api/attachments/<id> href, still intercepted', () => {
    renderPage(pageWithLink(`/api/v2/attachments/${HEX}`, 'legacy link'));
    const link = screen.getByRole('link', { name: 'legacy link' });
    expect(link.getAttribute('href')).toBe(`/api/attachments/${HEX}`);
    const clickEvent = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    link.dispatchEvent(clickEvent);
    expect(clickEvent.defaultPrevented).toBe(true);
  });

  it('renders a legacy /api/v2/attachments/<id>/original image src as canonical, preserving the /original suffix', () => {
    renderPage(pageWithImage(`/api/v2/attachments/${HEX}/original`, 'legacy original'));
    const img = screen.getByRole('img', { name: 'legacy original' });
    expect(img.getAttribute('src')).toBe(`/api/attachments/${HEX}/original`);
  });

  it('canonicalizes a legacy by-key image src in the fallback <img> branch (extractAttachmentId cannot detect a by-key URL)', () => {
    renderPage(pageWithImage('/api/v2/attachments/by-key/user%2Favatar.png', 'by-key pic'));
    const img = screen.getByRole('img', { name: 'by-key pic' });
    expect(img.getAttribute('src')).toBe('/api/attachments/by-key/user%2Favatar.png');
  });

  it('leaves a v1 /files/<id> image src unchanged (permanent redirect resolves it, out of scope for the helper)', () => {
    renderPage(pageWithImage(`/files/${HEX}`, 'v1 legacy'));
    const img = screen.getByRole('img', { name: 'v1 legacy' });
    expect(img.getAttribute('src')).toBe(`/files/${HEX}`);
  });

  it('leaves an other-host absolute legacy URL unchanged (negative test)', () => {
    const url = `https://other-crowi.example/api/v2/attachments/${HEX}`;
    renderPage(pageWithImage(url, 'other host'));
    const img = screen.getByRole('img', { name: 'other host' });
    expect(img.getAttribute('src')).toBe(url);
  });
});

describe('PageContent — internal <Link> routing for %20/+/<...> space-page destinations (feature-page-link-space-paths Phase 1)', () => {
  // `toInternalHref` (lib/internal-href.ts) only checks `href.startsWith('/')` —
  // it never inspects/rewrites the string, so any of the three supported
  // notations for a space-containing destination (`%20`-encoded, the v1 `+`
  // convention, or an already-real-space destination as remark-parse
  // resolves `<...>` angle-bracket links to) route through the same
  // internal-<Link> branch as an ordinary page link. This pins that down so
  // a future refactor of `toInternalHref` can't silently special-case one
  // notation and leave another falling through to the external/full-reload
  // `<a>` branch (which stamps `target="_blank"`/`rel=noopener` — used here
  // as the observable difference between the two branches).
  it.each([
    ['%20-encoded', '/survey/a%20b', '/survey/a%20b'],
    ['+-joined (v1 legacy convention)', '/survey/a+b', '/survey/a+b'],
    // Next's `<Link>` percent-encodes the href it's given before writing the
    // DOM `<a href>` attribute (`resolveHref`) — a raw space becomes `%20`
    // in the rendered anchor even though `toInternalHref` passed the mdast
    // `url` through untouched. `%20`/`+` above are already valid URL
    // characters, so this re-encoding is a no-op for them.
    ['already-resolved real-space (angle-bracket)', '/survey/a b', '/survey/a%20b'],
  ])('renders a %s destination as an internal Next <Link>, not an external/full-reload anchor', (_label, href, expectedRenderedHref) => {
    renderPage(pageWithLink(href, 'survey'));
    const link = screen.getByRole('link', { name: 'survey' });
    expect(link.getAttribute('href')).toBe(expectedRenderedHref);
    expect(link.getAttribute('target')).toBeNull();
    expect(link.getAttribute('rel')).toBeNull();
  });
});

describe('PageContent — fragment/query stay separated from the internal href for every notation (feature-page-link-space-paths Phase 1)', () => {
  // No code change here: `toInternalHref` and Next's `<Link>` pass the
  // mdast link node's `url` straight through as the rendered anchor's
  // `href` attribute, untouched. What actually separates the pathname from
  // a `#fragment`/`?query` suffix on click is the browser's own URL
  // parsing (reproduced here via `new URL(...)`, exactly what the browser
  // does when resolving an `<a href>` on navigation) — this holds
  // regardless of notation, and regardless of whether `linkDetector.search`
  // manages to find a matching backlink for that same destination (see
  // link-detector.test.ts's separate, sometimes-negative fragment/query
  // contract for backlinks — an orthogonal concern from this navigation
  // invariant).
  it.each([
    ['%20-encoded, #fragment', '/survey/a%20b#section', '/survey/a%20b#section', '/survey/a%20b', '#section', ''],
    ['+-joined, #fragment', '/survey/a+b#section', '/survey/a+b#section', '/survey/a+b', '#section', ''],
    // Next's `<Link>` percent-encodes a raw space in the href it renders
    // (see the sibling describe block above) — the DOM anchor's href gets
    // `%20`, but pathname/hash still split out correctly.
    ['already-resolved real-space, #fragment', '/survey/a b#section', '/survey/a%20b#section', '/survey/a%20b', '#section', ''],
    ['+-joined, ?query', '/survey/a+b?x=1', '/survey/a+b?x=1', '/survey/a+b', '', '?x=1'],
    ['%20-encoded, ?query', '/survey/a%20b?x=1', '/survey/a%20b?x=1', '/survey/a%20b', '', '?x=1'],
  ])('splits a %s destination into the correct pathname/hash/search on click-through navigation', (_label, href, expectedRenderedHref, expectedPathname, expectedHash, expectedSearch) => {
    renderPage(pageWithLink(href, 'survey'));
    const link = screen.getByRole('link', { name: 'survey' });
    const renderedHref = link.getAttribute('href');
    expect(renderedHref).toBe(expectedRenderedHref);
    const parsed = new URL(renderedHref!, 'http://localhost');
    expect(parsed.pathname).toBe(expectedPathname);
    expect(parsed.hash).toBe(expectedHash);
    expect(parsed.search).toBe(expectedSearch);
  });
});

/** Build a page whose revision's `renderedAst` is exactly `renderedAst`. `body` is a non-empty placeholder — `PageContent` renders from `renderedAst` but gates the empty-body message on `body` itself. `id` defaults to a fixed value; pass a distinct one to simulate a new revision landing (see the revision-identity-reset tests below). */
function pageWithAst(renderedAst: unknown, id = 'rev-3'): PageWithRevision {
  return {
    revision: { _id: id, body: 'placeholder', renderedAst },
  } as unknown as PageWithRevision;
}

describe('PageContent — RFC-0015 image display attributes (AC-B1, AC-B3, AC-X1)', () => {
  it('is byte-identical for a plain image with no attribute block — no style, no wrapping figure (AC-X1)', () => {
    renderPage(pageWithImage('https://example.com/pic.png', 'plain pic'));
    const img = screen.getByRole('img', { name: 'plain pic' });
    expect(img.getAttribute('style')).toBeNull();
    expect(screen.queryByRole('figure')).toBeNull();
  });

  it('leaves a diagram PNG-fallback embed path unaffected — no display-attribute processing runs before the isDiagramEmbed early return (AC-X3)', () => {
    const renderedAst = {
      type: 'root',
      children: [
        {
          type: 'html',
          data: { g: 1 },
          value: '<img class="diagram-embed fake-diagram-embed" alt="diagram" src="/diagram/render/x.png" data-crowi-image-width="60%">',
        },
      ],
    };
    renderPage(pageWithAst(renderedAst));
    const img = screen.getByRole('img', { name: 'diagram' }) as HTMLImageElement;
    // The diagram-embed branch returns its own hard-coded `<img>` before any
    // display-attribute code runs — no style, class is the plain
    // responsive utility set, not a display-attribute-derived one.
    expect(img.getAttribute('style')).toBeNull();
    expect(img.className).toBe('max-w-full h-auto');
  });

  it('applies a validated width as inline style on a plain (non-attachment, non-standalone) image and never leaks the transport attribute', () => {
    const renderedAst = {
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [
            { type: 'image', url: 'https://example.com/pic.png', alt: 'sized pic', data: { hProperties: { 'data-crowi-image-width': '60%' } } },
            { type: 'text', value: ' trailing text' },
          ],
        },
      ],
    };
    renderPage(pageWithAst(renderedAst));
    const img = screen.getByRole('img', { name: 'sized pic' }) as HTMLImageElement;
    expect(img.style.width).toBe('60%');
    expect(img.getAttribute('data-crowi-image-width')).toBeNull();
  });

  it('drops an author <img> class/style but still applies the base classes and the validated display width (AC-B3)', () => {
    const renderedAst = {
      type: 'root',
      children: [
        {
          type: 'html',
          value:
            '<img src="/x.png" alt="raw img" class="crowi-link-card-image user-class" style="border-style: solid; border-color: red; margin: -99px" data-crowi-image-width="60%">',
        },
      ],
    };
    renderPage(pageWithAst(renderedAst));
    const img = screen.getByRole('img', { name: 'raw img' }) as HTMLImageElement;
    expect(img.className.split(' ')).toEqual(expect.arrayContaining(['max-w-full', 'h-auto', 'rounded-lg', 'my-6']));
    expect(img.className.split(' ')).not.toContain('user-class');
    expect(img.style.border).toBe('');
    expect(img.style.width).toBe('60%');
    expect(img.getAttribute('data-crowi-image-width')).toBeNull();
  });

  it('applies the same class/style handling on the preview path (parity with the page-view case above, AC-B3/AC-B6)', () => {
    const renderedAst = {
      type: 'root',
      children: [
        {
          type: 'html',
          value:
            '<img src="/x.png" alt="raw img" class="crowi-link-card-image user-class" style="border-style: solid; border-color: red; margin: -99px" data-crowi-image-width="60%">',
        },
      ],
    };
    const previewNode = renderMdastToReactNode(renderedAst, {
      sectionWrap: false,
      components: previewComponents as unknown as Parameters<typeof renderMdastToReactNode>[1]['components'],
    });
    render(<>{previewNode}</>);
    const img = screen.getByRole('img', { name: 'raw img' }) as HTMLImageElement;
    expect(img.className.split(' ')).toEqual(expect.arrayContaining(['max-w-full', 'h-auto', 'rounded-lg', 'my-6']));
    expect(img.className.split(' ')).not.toContain('user-class');
    expect(img.style.border).toBe('');
    expect(img.style.width).toBe('60%');
  });
});

describe('PageContent — standalone attachment figure: layer split, no double-application (AC-B5)', () => {
  it('puts align/float on the figure and width on the inner attachment img, preserving cursor + click interception', () => {
    const renderedAst = {
      type: 'root',
      children: [
        {
          type: 'paragraph',
          data: { hName: 'figure', hProperties: { className: 'crowi-figure', 'data-crowi-image-float': 'right' } },
          children: [
            {
              type: 'image',
              url: `/api/attachments/${HEX}`,
              alt: 'a chart',
              data: { hProperties: { 'data-crowi-image-width': '40%' } },
            },
          ],
        },
      ],
    };
    renderPage(pageWithAst(renderedAst));

    const figure = screen.getByRole('figure');
    expect(figure.className).toBe('crowi-figure crowi-image-float-right');
    expect(figure.getAttribute('style')).toBeNull();
    expect(figure.getAttribute('data-crowi-image-width')).toBeNull();

    const img = screen.getByRole('img', { name: 'a chart' }) as HTMLImageElement;
    expect(img.getAttribute('src')).toBe(`/api/attachments/${HEX}`);
    expect(img.style.width).toBe('40%');
    // Width never leaks onto the figure, float never leaks onto the img —
    // each display prop is applied by exactly one layer.
    expect(img.style.getPropertyValue('float')).toBe('');

    // `cursor: zoom-in` + modal click-interception survive the merge
    // (§D11 merge contract) — the attachment routing still applies to
    // the inner img even though it's wrapped in a synthesized figure.
    expect(img.style.cursor).toBe('zoom-in');
    const clickEvent = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    img.dispatchEvent(clickEvent);
    expect(clickEvent.defaultPrevented).toBe(true);
  });
});

describe('PageContent — page-view / preview parity for the same data-crowi-image-* input (AC-B6)', () => {
  it('renders the same figure className + img style as the preview path (excluding page-view-only cursor/modal)', () => {
    const renderedAst = {
      type: 'root',
      children: [
        {
          type: 'paragraph',
          data: { hName: 'figure', hProperties: { className: 'crowi-figure', 'data-crowi-image-align': 'center' } },
          children: [{ type: 'image', url: 'https://example.com/pic.png', alt: 'parity pic', data: { hProperties: { 'data-crowi-image-height': '240px' } } }],
        },
      ],
    };

    renderPage(pageWithAst(renderedAst));
    const pageFigure = screen.getByRole('figure');
    const pageImg = screen.getByRole('img', { name: 'parity pic' }) as HTMLImageElement;
    const pageResult = { figureClassName: pageFigure.className, imgWidth: pageImg.style.width, imgHeight: pageImg.style.height };
    cleanup();

    const previewNode = renderMdastToReactNode(renderedAst, {
      sectionWrap: false,
      components: previewComponents as unknown as Parameters<typeof renderMdastToReactNode>[1]['components'],
    });
    render(<>{previewNode}</>);
    const previewFigure = screen.getByRole('figure');
    const previewImg = screen.getByRole('img', { name: 'parity pic' }) as HTMLImageElement;

    expect(previewFigure.className).toBe(pageResult.figureClassName);
    expect(previewImg.style.width).toBe(pageResult.imgWidth);
    expect(previewImg.style.height).toBe(pageResult.imgHeight);
    // Preview never routes through InlineAttachmentLink — no cursor style.
    expect(previewImg.style.cursor).toBe('');
  });
});

describe('PageContent — forged-marker-safe figure gating (AC-B4)', () => {
  it('drops the marker class, extra class, style and a malformed align from an author figure (nothing of it reaches the DOM)', () => {
    const renderedAst = {
      type: 'root',
      children: [
        {
          type: 'html',
          value:
            '<figure class="crowi-figure evil-class" style="position:fixed;top:0;left:0" data-crowi-image-align="center;--x:url(evil)"><img src="/evil.png" alt="forged"></figure>',
        },
      ],
    };
    renderPage(pageWithAst(renderedAst));

    const figure = screen.getByRole('figure');
    expect(figure.className).toBe('');
    expect(figure.getAttribute('style')).toBeNull();
    expect(figure.getAttribute('data-crowi-image-align')).toBeNull();
    expect(screen.getByRole('img', { name: 'forged' })).toBeTruthy();
  });

  it('a figure whose only child is an image with a validated align gets the fixed marker and layout class', () => {
    const renderedAst = {
      type: 'root',
      children: [{ type: 'html', value: '<figure class="evil"><img src="/x.png" alt="pic" data-crowi-image-align="center"></figure>' }],
    };
    renderPage(pageWithAst(renderedAst));
    const figure = screen.getByRole('figure');
    expect(figure.className).toBe('crowi-figure crowi-image-align-center');
  });

  it('an author figure class never reaches the DOM', () => {
    const renderedAst = {
      type: 'root',
      children: [{ type: 'html', value: '<figure class="user-class"><img src="/x.png" alt="pic"><figcaption>Caption</figcaption></figure>' }],
    };
    renderPage(pageWithAst(renderedAst));
    const figure = screen.getByRole('figure');
    expect(figure.className).toBe('');
    expect(screen.getByText('Caption')).toBeTruthy();
  });

  it('drops an inline style on an author figure', () => {
    const renderedAst = {
      type: 'root',
      children: [{ type: 'html', value: '<figure style="border-style: solid; border-color: red; position: fixed"><img src="/x.png" alt="pic"></figure>' }],
    };
    renderPage(pageWithAst(renderedAst));
    const figure = screen.getByRole('figure');
    expect(figure.getAttribute('style')).toBeNull();
  });
});

describe('PageContent — height override + max-width invariant (AC-B7)', () => {
  it('sets a valid height as inline style (which wins over the h-auto utility class in the CSS cascade) while keeping max-w-full for responsiveness', () => {
    const renderedAst = {
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [
            { type: 'image', url: 'https://example.com/pic.png', alt: 'tall pic', data: { hProperties: { 'data-crowi-image-height': '240px' } } },
            { type: 'text', value: ' trailing text' },
          ],
        },
      ],
    };
    renderPage(pageWithAst(renderedAst));
    const img = screen.getByRole('img', { name: 'tall pic' }) as HTMLImageElement;
    expect(img.style.height).toBe('240px');
    expect(img.className).toContain('max-w-full');
  });

  it('keeps no inline height (h-auto governs) when no valid height attribute is present', () => {
    renderPage(pageWithImage('https://example.com/pic.png', 'auto height pic'));
    const img = screen.getByRole('img', { name: 'auto height pic' }) as HTMLImageElement;
    expect(img.style.height).toBe('');
    expect(img.className).toContain('h-auto');
    expect(img.className).toContain('max-w-full');
  });
});

const LONG_TOKEN = 'apps/api/src/schema/migrations/2026-07-08-add-auth-token-family-columns.sql';

/** A minimal GFM table mdast: a header row (becomes `<thead><tr><th>`) plus one body row (`<tbody><tr><td>`), matching how `mdast-util-to-hast`'s `table` handler shapes GFM `|...|` tables (see `mdast-util-to-hast/lib/handlers/table.js`). `cellValue` seeds the first body cell so a long-token regression is easy to assert on. */
function gfmTableAst(cellValue: string) {
  return {
    type: 'root',
    children: [
      {
        type: 'table',
        children: [
          {
            type: 'tableRow',
            children: [
              { type: 'tableCell', children: [{ type: 'text', value: 'Path' }] },
              { type: 'tableCell', children: [{ type: 'text', value: 'Note' }] },
            ],
          },
          {
            type: 'tableRow',
            children: [
              { type: 'tableCell', children: [{ type: 'text', value: cellValue }] },
              { type: 'tableCell', children: [{ type: 'text', value: 'migration file' }] },
            ],
          },
        ],
      },
    ],
  };
}

/** Render `renderedAst` through the preview path the same way `MarkdownPreview` wraps its output in production — inside a `.crowi-prose` container (see `MarkdownPreview.tsx`'s default `className ?? 'crowi-prose min-w-0'`) — so `.crowi-prose th`/`.crowi-prose td` scoping is exercised the same way it is at runtime, not left unscoped like the bare `renderMdastToReactNode` calls above (which don't need `.crowi-prose` for their own assertions). */
function renderPreviewInCrowiProse(renderedAst: unknown) {
  const previewNode = renderMdastToReactNode(renderedAst, {
    sectionWrap: false,
    components: previewComponents as unknown as Parameters<typeof renderMdastToReactNode>[1]['components'],
  });
  return render(<div className="crowi-prose min-w-0">{previewNode}</div>);
}

describe('PageContent — GFM table DOM parity: page view vs. editor preview (mobile table-scroll fix)', () => {
  it('renders the overflow-x-auto wrapper > table > th/td structure, inside .crowi-prose, on the page-view path', () => {
    renderPage(pageWithAst(gfmTableAst(LONG_TOKEN)));

    const table = screen.getByRole('table');
    const wrapper = table.parentElement as HTMLElement;
    expect(wrapper.className).toContain('overflow-x-auto');
    expect(wrapper.closest('.crowi-prose')).not.toBeNull();

    const headerCells = screen.getAllByRole('columnheader');
    expect(headerCells).toHaveLength(2);
    expect(headerCells.every((el) => el.tagName === 'TH')).toBe(true);

    const dataCells = screen.getAllByRole('cell');
    expect(dataCells).toHaveLength(2);
    expect(dataCells.every((el) => el.tagName === 'TD')).toBe(true);
    expect(dataCells[0].textContent).toBe(LONG_TOKEN);
  });

  it('wraps the page-view table in the fullscreen affordance (outer relative/group-table wrapper + toolbar expand button), outside the overflow-x-auto scrollport', () => {
    renderPage(pageWithAst(gfmTableAst(LONG_TOKEN)));

    const table = screen.getByRole('table');
    // The immediate wrapper is unchanged: still the overflow-x-auto
    // scrollport directly around <table>.
    const scrollWrapper = table.parentElement as HTMLElement;
    expect(scrollWrapper.className).toBe('overflow-x-auto');

    // A NEW outer wrapper carries the fullscreen chrome — relative +
    // named group for the hover-reveal button, and the always-mounted
    // toolbar row containing the expand trigger.
    const outerWrapper = scrollWrapper.parentElement as HTMLElement;
    expect(outerWrapper.className).toContain('relative');
    expect(outerWrapper.className).toContain('group/table');

    const expandButton = screen.getByRole('button', { name: expandTableLabel });
    expect(outerWrapper.contains(expandButton)).toBe(true);
    // The trigger lives OUTSIDE the scrollable wrapper (its own toolbar
    // row), never overlapping cell content.
    expect(scrollWrapper.contains(expandButton)).toBe(false);
  });

  it('renders the identical cell structure/content for the same GFM table on the editor-preview path (parity with page view) — the fullscreen chrome itself is page-view-only', () => {
    const ast = gfmTableAst(LONG_TOKEN);

    renderPage(pageWithAst(ast));
    const pageResult = {
      headerTagNames: screen.getAllByRole('columnheader').map((el) => el.tagName),
      cellTagNames: screen.getAllByRole('cell').map((el) => el.tagName),
      cellText: screen.getAllByRole('cell').map((el) => el.textContent),
    };
    // The immediate scroll wrapper keeps its historical `overflow-x-auto`
    // class list unchanged; the fullscreen chrome is layered OUTSIDE it in
    // a new wrapper rather than modifying it (see
    // `markdown-table-fullscreen.tsx`).
    const pageTable = screen.getByRole('table');
    expect((pageTable.parentElement as HTMLElement).className).toBe('overflow-x-auto');
    cleanup();

    renderPreviewInCrowiProse(ast);
    const previewTable = screen.getByRole('table');
    const previewWrapper = previewTable.parentElement as HTMLElement;

    // Cell-level rendering (tags + text) stays byte-identical across the
    // two surfaces — this feature does not touch thead/tbody/th/td.
    expect(screen.getAllByRole('columnheader').map((el) => el.tagName)).toEqual(pageResult.headerTagNames);
    expect(screen.getAllByRole('cell').map((el) => el.tagName)).toEqual(pageResult.cellTagNames);
    expect(screen.getAllByRole('cell').map((el) => el.textContent)).toEqual(pageResult.cellText);
    // The editor preview keeps its untouched original wrapper (still
    // "my-6 overflow-x-auto" directly around <table>) and has NO fullscreen
    // affordance — `MarkdownPreview.tsx`'s `table` override is zero-diff.
    expect(previewWrapper.className).toBe('my-6 overflow-x-auto');
    expect(previewWrapper.closest('.crowi-prose')).not.toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('PageContent — raw HTML <table> keeps its tag structure + .crowi-prose scope and drops conflicting class attributes', () => {
  it('preserves table/th/td tags and .crowi-prose scope for a raw HTML table carrying conflicting whitespace/wrap utility classes, without those classes', () => {
    // table/thead/tbody/tr/th/td are on the strict allow-list, so this raw
    // HTML block survives as real elements (its `class` attributes do not).
    const renderedAst = {
      type: 'root',
      children: [
        {
          type: 'html',
          value:
            `<table class="foo"><thead><tr><th class="whitespace-normal">Path</th></tr></thead>` +
            `<tbody><tr><td class="whitespace-normal break-all">${LONG_TOKEN}</td></tr></tbody></table>`,
        },
      ],
    };
    renderPage(pageWithAst(renderedAst));

    const table = screen.getByRole('table');
    expect(table.tagName).toBe('TABLE');
    expect(table.closest('.crowi-prose')).not.toBeNull();

    const th = screen.getByRole('columnheader');
    expect(th.tagName).toBe('TH');
    // The author's `class` is removed by the sanitizer, so the component's
    // own classes decide the look.
    expect(th.className).not.toContain('whitespace-normal');

    const td = screen.getByRole('cell');
    expect(td.tagName).toBe('TD');
    expect(td.className).not.toContain('break-all');
    expect(td.textContent).toBe(LONG_TOKEN);

    // Fullscreen affordance is transparent to GFM vs. raw HTML — a raw
    // table gets the same expand button + Dialog behaviour.
    const expandButton = screen.getByRole('button', { name: expandTableLabel });
    fireEvent.click(expandButton);

    // Single mount: the table moved into the Radix Dialog portal
    // (document.body), never duplicated — `getByRole('table')` still
    // resolves to exactly one element.
    const dialogTable = screen.getByRole('table');
    expect(document.body.contains(dialogTable)).toBe(true);
    expect(dialogTable.closest('[role="dialog"]')).not.toBeNull();
    expect(screen.getByRole('cell').textContent).toBe(LONG_TOKEN);
  });
});

describe('PageContent — editor preview has no fullscreen affordance (page-view-only scope, negative test)', () => {
  it('renders no expand trigger for a GFM table on the editor-preview path', () => {
    renderPreviewInCrowiProse(gfmTableAst(LONG_TOKEN));
    expect(screen.getByRole('table')).toBeTruthy();
    // Role-independent: a broken implementation that propagates
    // `aria-hidden` instead of not rendering the trigger would still leave
    // a `<button>` node in the DOM even though `queryByRole` excludes it.
    expect(document.body.querySelector('button')).toBeNull();
  });

  it('renders no expand trigger for a raw HTML table on the editor-preview path', () => {
    const renderedAst = {
      type: 'root',
      children: [{ type: 'html', value: '<table class="foo"><tbody><tr><td>x</td></tr></tbody></table>' }],
    };
    renderPreviewInCrowiProse(renderedAst);
    expect(screen.getByRole('table')).toBeTruthy();
    expect(document.body.querySelector('button')).toBeNull();
  });
});

describe('PageContent — author hidden / aria-hidden / contenteditable on a raw <table> never reach the component', () => {
  const cases: Array<[string, string]> = [
    ['hidden', '<table hidden><tbody><tr><td>x</td></tr></tbody></table>'],
    ['hidden="until-found"', '<table hidden="until-found"><tbody><tr><td>x</td></tr></tbody></table>'],
    ['aria-hidden="true"', '<table aria-hidden="true"><tbody><tr><td>x</td></tr></tbody></table>'],
    ['aria-hidden="TRUE"', '<table aria-hidden="TRUE"><tbody><tr><td>x</td></tr></tbody></table>'],
    ['contenteditable', '<table contenteditable><tbody><tr><td>x</td></tr></tbody></table>'],
    ['contenteditable="TRUE"', '<table contenteditable="TRUE"><tbody><tr><td>x</td></tr></tbody></table>'],
    ['contenteditable="PLAINTEXT-ONLY"', '<table contenteditable="PLAINTEXT-ONLY"><tbody><tr><td>x</td></tr></tbody></table>'],
  ];

  it.each(cases)('drops the attribute of <table %s>, leaving an ordinary visible table with the expand affordance', (_label, html) => {
    const { container } = renderPage(pageWithAst({ type: 'root', children: [{ type: 'html', value: html }] }));
    const table = container.querySelector('table') as HTMLTableElement;
    expect(table.hasAttribute('hidden')).toBe(false);
    expect(table.hasAttribute('aria-hidden')).toBe(false);
    expect(table.hasAttribute('contenteditable')).toBe(false);
    expect(container.querySelector('button')).not.toBeNull();
  });
});

describe('PageContent — form/interactive content does NOT suppress the fullscreen affordance (regression guard, documented known limitation)', () => {
  it('still shows the expand trigger for a table with a live <input> in a cell', () => {
    const renderedAst = {
      type: 'root',
      children: [{ type: 'html', value: '<table><tbody><tr><td><input type="text" value="draft"></td></tr></tbody></table>' }],
    };
    renderPage(pageWithAst(renderedAst));
    expect(screen.getByRole('button', { name: expandTableLabel })).toBeTruthy();
  });

  it('still shows the expand trigger for a GFM table wrapped in a raw HTML <a href> anchor, and the trigger click opens the dialog instead of navigating', () => {
    const renderedAst = {
      type: 'root',
      children: [
        { type: 'html', value: '<a href="https://example.com/elsewhere">' },
        gfmTableAst('anchored cell').children[0],
        { type: 'html', value: '</a>' },
      ],
    };
    renderPage(pageWithAst(renderedAst));

    const link = screen.getByRole('link');
    expect(link.getAttribute('href')).toBe('https://example.com/elsewhere');
    const expandButton = screen.getByRole('button', { name: expandTableLabel });
    expect(link.contains(expandButton)).toBe(true);

    // `fireEvent.click` returns the underlying `dispatchEvent` result:
    // `false` means the event was cancelled (`preventDefault()` was
    // called) — `handleOpen`'s `preventDefault`/`stopPropagation` stop the
    // ancestor <a>'s native navigation and any ancestor listener, so the
    // click only opens the dialog (「アンカー内トリガーのクリック競合」).
    const notCancelled = fireEvent.click(expandButton);
    expect(notCancelled).toBe(false);
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
  });
});

describe('PageContent — expand button click interaction shows the table content inside the Dialog portal', () => {
  it('opens the Dialog on click and renders the same cell content inside document.body', () => {
    renderPage(pageWithAst(gfmTableAst('interaction cell')));
    fireEvent.click(screen.getByRole('button', { name: expandTableLabel }));

    // The Dialog mounts into a portal on document.body — query there
    // (mirrors the pattern in attachment-detail-modal.test.tsx).
    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.textContent).toContain('interaction cell');
  });
});

describe('PageContent — single-mount id safety for raw HTML elements carrying an id', () => {
  it('keeps exactly one element with a given heading id in the document, both closed and after opening the dialog', () => {
    const renderedAst = {
      type: 'root',
      children: [{ type: 'html', value: '<table><tbody><tr><td><h4 id="pricing">42</h4></td></tr></tbody></table>' }],
    };
    renderPage(pageWithAst(renderedAst));
    expect(document.querySelectorAll('#pricing')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: expandTableLabel }));
    expect(document.querySelectorAll('#pricing')).toHaveLength(1);
  });
});

describe('PageContent — inline SVG url(#id) references survive the fullscreen Dialog (no subtree id-stripping)', () => {
  it('keeps the gradient id and the fill="url(#id)" reference intact after opening the dialog', () => {
    const svg =
      '<svg><defs><linearGradient id="g"><stop offset="0%" stop-color="red"></stop></linearGradient></defs>' +
      '<rect fill="url(#g)" width="10" height="10"></rect></svg>';
    const renderedAst = {
      type: 'root',
      // A producer-generated table (author SVG is not on the allow-list).
      children: [{ type: 'html', data: { g: 1 }, value: `<table><tbody><tr><td>${svg}</td></tr></tbody></table>` }],
    };
    renderPage(pageWithAst(renderedAst));
    expect(document.querySelector('rect')?.getAttribute('fill')).toBe('url(#g)');
    expect(document.querySelectorAll('[id="g"]')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: expandTableLabel }));
    expect(document.querySelector('rect')?.getAttribute('fill')).toBe('url(#g)');
    expect(document.querySelectorAll('[id="g"]')).toHaveLength(1);
  });
});

describe('PageContent — multiple tables on one page are independent', () => {
  it('opening one table dialog does not affect another table on the same page', () => {
    const renderedAst = {
      type: 'root',
      children: [
        { type: 'html', value: '<table><tbody><tr><td>Table1Cell</td></tr></tbody></table>' },
        { type: 'html', value: '<table><tbody><tr><td>Table2Cell</td></tr></tbody></table>' },
      ],
    };
    renderPage(pageWithAst(renderedAst));
    const buttons = screen.getAllByRole('button', { name: expandTableLabel });
    expect(buttons).toHaveLength(2);

    fireEvent.click(buttons[0]);

    // The second table's inline content is untouched...
    expect(screen.getByText('Table2Cell')).toBeTruthy();
    // ...and only the first table's content is inside the open dialog.
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain('Table1Cell');
    expect(dialog?.textContent).not.toContain('Table2Cell');
  });
});

describe('PageContent — revision change resets table dialog identity (fiber-swap / stale-content guard)', () => {
  it('closes an open table dialog when the page revision changes, via the whole-container key={revisionId}', () => {
    const renderedAst = { type: 'root', children: [{ type: 'html', value: '<table><tbody><tr><td>cell</td></tr></tbody></table>' }] };
    const { rerender } = renderPage(pageWithAst(renderedAst, 'rev-a'));

    fireEvent.click(screen.getByRole('button', { name: expandTableLabel }));
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();

    // A new revision lands (same table content, different `_id`) — the
    // whole-container `key={revisionId}` forces a full remount, discarding
    // any stale `open` state instead of risking a positional-key fiber
    // swap onto a different logical table.
    rerender(<PageContent page={pageWithAst(renderedAst, 'rev-b')} />);
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  });
});

describe('PageContent — diagram embeds reuse the shared DiagramEmbed wrapper (feature-plugin-renderer-mermaid Phase 3, spec §9)', () => {
  const zoomLabel = m['page.diagram_zoom']();

  it('wraps a diagram success <img> (class="diagram-embed fake-diagram-embed") with the click-to-enlarge affordance', () => {
    const renderedAst = {
      type: 'root',
      children: [
        {
          type: 'html',
          data: { g: 1 },
          value: '<img class="diagram-embed fake-diagram-embed" alt="Diagram (flowchart)" src="data:image/svg+xml;base64,PHN2Zy8+">',
        },
      ],
    };
    renderPage(pageWithAst(renderedAst));

    const img = screen.getByRole('img', { name: 'Diagram (flowchart)' }) as HTMLImageElement;
    // alt is present, non-empty, and exactly the fixed/closed-enum literal
    // a diagram renderer plugin emits (spec §9's adversarial invariant —
    // alt is never derived from the diagram source text — is exercised
    // with adversarial payloads at the plugin layer, e.g.
    // `@crowi/plugin-renderer-mermaid`'s `index.test.ts`; this re-checks
    // the Web layer preserves that literal as-is rather than mangling or
    // blanking it).
    expect(img.alt).toBe('Diagram (flowchart)');

    expect(screen.getByRole('button', { name: zoomLabel })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: zoomLabel }));
    const dialog = screen.getByRole('dialog');
    expect(dialog.querySelector('img[alt="Diagram (flowchart)"]')).not.toBeNull();
  });

  it("forwards a diagram success <img>'s explicit width/height attributes (regression: a renderer-declared intrinsic size — e.g. Mermaid's SVG has a percentage width with no absolute height — was silently dropped here, collapsing the image to 0×0 inside the inline-block wrapper even though the server-emitted HTML carried it correctly)", () => {
    const renderedAst = {
      type: 'root',
      children: [
        {
          type: 'html',
          data: { g: 1 },
          value: '<img class="diagram-embed fake-diagram-embed" alt="Diagram (flowchart)" src="data:image/svg+xml;base64,PHN2Zy8+" width="141" height="245">',
        },
      ],
    };
    renderPage(pageWithAst(renderedAst));

    const img = screen.getByRole('img', { name: 'Diagram (flowchart)' }) as HTMLImageElement;
    expect(img.getAttribute('width')).toBe('141');
    expect(img.getAttribute('height')).toBe('245');
  });

  it('does NOT wrap a diagram error placeholder (presentation="diagram" state="error") — status text, no zoom button, no dialog', () => {
    const renderedAst = {
      type: 'root',
      children: [
        {
          type: 'html',
          data: { g: 1 },
          value: '<div class="fake-diagram-embed fake-diagram-error" role="status"><span>Diagram could not be rendered</span></div>',
        },
      ],
    };
    renderPage(pageWithAst(renderedAst));

    expect(screen.getByRole('status').textContent).toContain('Diagram could not be rendered');
    expect(screen.queryByRole('button', { name: zoomLabel })).toBeNull();
  });

  it('a role="status" outside the producer error shapes is dropped (RFC-0026 §13 H-5)', () => {
    renderPage(pageWithAst({ type: 'root', children: [{ type: 'html', value: '<div class="fake-diagram-error" role="status">x</div>' }] }));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('wraps a different diagram producer\'s SVG success <div> (class="diagram-embed other-fake-diagram-embed") with the same wrapper', () => {
    const renderedAst = {
      type: 'root',
      children: [
        { type: 'html', data: { g: 1 }, value: '<div class="diagram-embed other-fake-diagram-embed"><svg><rect width="10" height="10"/></svg></div>' },
      ],
    };
    renderPage(pageWithAst(renderedAst));

    expect(screen.getByRole('button', { name: zoomLabel })).toBeTruthy();
    expect(document.querySelector('svg rect')).not.toBeNull();
  });
});

/**
 * Strict HTML boundary × the real PageContent component map
 * (feature-html-sanitizer-web): the sanitizer's output must still wake the
 * page's own affordances for what the renderer produced, and only for that.
 */
const txt = (value: string) => ({ type: 'text', value });
const para = (...children: unknown[]) => ({ type: 'paragraph', children });
const heading = (depth: number, id: string, value: string) => ({ type: 'heading', depth, data: { hProperties: { id } }, children: [txt(value)] });
const authorHtml = (value: string) => ({ type: 'html', value });
const footnoteAst = () => [
  para(txt('claim'), { type: 'footnoteReference', identifier: '1', label: '1' }),
  { type: 'footnoteDefinition', identifier: '1', children: [para(txt('The note.'))] },
];

describe('PageContent — owned-affordances-page', () => {
  it('keeps footnote ref/backref/section/label attributes and gives the ref no tabIndex', () => {
    const { container } = renderPage(pageWithAst({ type: 'root', children: footnoteAst() }));
    const ref = container.querySelector('a[data-footnote-ref]') as HTMLAnchorElement;
    expect(ref.getAttribute('href')).toBe('#user-content-fn-1');
    expect(ref.id).toBe('user-content-fnref-1');
    expect(ref.getAttribute('aria-describedby')).toBe('footnote-label');
    expect(ref.hasAttribute('tabindex')).toBe(false);
    const back = container.querySelector('a[data-footnote-backref]') as HTMLAnchorElement;
    expect(back.getAttribute('href')).toBe('#user-content-fnref-1');
    expect(back.getAttribute('aria-label')).toBe('Back to reference 1');
    expect(container.querySelector('#footnote-label')?.className).toContain('sr-only');
    expect(container.querySelector('section[data-footnotes]')).not.toBeNull();
  });

  it('renders emoji with their role/aria-label, task lists, source lines, alerts and frontmatter from the pipeline', () => {
    const ast = {
      type: 'root',
      children: [
        { type: 'crowiFrontmatter', entries: [{ key: 'id', value: 'foo' }] },
        {
          type: 'paragraph',
          data: { hProperties: { 'data-source-line': 3 } },
          children: [{ type: 'text', value: '😄', data: { hName: 'span', hProperties: { role: 'img', ariaLabel: 'smile emoji' }, hChildren: [txt('😄')] } }],
        },
        { type: 'list', ordered: false, spread: false, children: [{ type: 'listItem', spread: false, checked: true, children: [para(txt('done'))] }] },
        {
          type: 'crowiAlert',
          variant: 'tip',
          data: { hProperties: { 'data-source-line': '8' } },
          children: [para(txt('[!TIP]'), { type: 'break' }, txt('body'))],
        },
      ],
    };
    const { container } = renderPage(pageWithAst(ast));
    expect(screen.getByRole('img', { name: 'smile emoji' })).toBeTruthy();
    expect(container.querySelector('p[data-source-line="3"]')).not.toBeNull();
    expect(container.querySelector('ul.contains-task-list li.task-list-item input[type="checkbox"]')).not.toBeNull();
    expect(container.querySelector('aside.crowi-alert-tip[data-source-line="8"]') ?? container.querySelector('aside.crowi-alert')).not.toBeNull();
    expect(container.querySelector('dl.crowi-frontmatter')).not.toBeNull();
  });

  it('lets an author-written span/figure/mention/wikilink class or role wake nothing', () => {
    const { container } = renderPage(
      pageWithAst({
        type: 'root',
        children: [
          authorHtml('<span role="img" aria-label="forged">e</span>'),
          authorHtml('<a class="mention" href="/user/forged">@forged</a>'),
          authorHtml('<a class="wikilink-broken" href="#">broken</a>'),
          authorHtml('<figure class="crowi-figure"><img src="/p.png" alt="plain"></figure>'),
        ],
      }),
    );
    expect(screen.queryByRole('img', { name: 'forged' })).toBeNull();
    const mention = screen.getByRole('link', { name: '@forged' });
    expect(mention.className).not.toContain('font-medium');
    const wiki = screen.getByText('broken');
    expect(wiki.className).not.toContain('cursor-help');
    expect(container.querySelector('figure')?.className).toBe('');
  });

  it('keeps ordinary links, raster data images and shows alt text for a rejected image', () => {
    const { container } = renderPage(
      pageWithAst({
        type: 'root',
        children: [
          authorHtml('<a href="tel:+81312345678">call</a> <a href="slack://open">slack</a> <a href="javascript:alert(1)">bad</a>'),
          authorHtml('<img src="data:image/png;base64,iVBORw0KGgo=" alt="pixel"> <img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" alt="svg alt">'),
        ],
      }),
    );
    expect(screen.getByText('call').closest('a')?.getAttribute('href')).toBe('tel:+81312345678');
    expect(screen.getByText('slack').closest('a')?.getAttribute('href')).toBe('slack://open');
    expect(screen.getByText('bad').closest('a')?.hasAttribute('href')).toBe(false);
    expect(screen.getByRole('img', { name: 'pixel' })).toBeTruthy();
    expect(container.textContent).toContain('svg alt');
    expect(container.querySelectorAll('img')).toHaveLength(1);
  });
});

describe('PageContent — incoming-hash and malformed-hash-snapshot', () => {
  let scrolled: string[] = [];

  beforeEach(() => {
    scrolled = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.id);
    };
    window.history.replaceState(null, '', '/');
  });

  afterEach(() => {
    window.history.replaceState(null, '', '/');
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });

  const setHash = (hash: string) => window.history.replaceState(null, '', `/${hash}`);
  const fireHashChange = () => act(() => void window.dispatchEvent(new HashChangeEvent('hashchange')));

  it('scrolls to a retained author id and to a generated heading id, and highlights only the generated section', () => {
    setHash('#faq');
    const { container, unmount } = renderPage(
      pageWithAst({ type: 'root', children: [authorHtml('<span id="faq">answer</span>'), heading(2, 'setup', 'Setup')] }),
    );
    expect(scrolled).toContain('faq');
    expect(container.querySelector('section.is-target')).toBeNull();
    unmount();

    setHash('#setup');
    const second = renderPage(pageWithAst({ type: 'root', children: [authorHtml('<span id="faq">answer</span>'), heading(2, 'setup', 'Setup')] }));
    expect(scrolled).toContain('setup');
    expect(second.container.querySelector('section.is-target')?.getAttribute('data-section-id')).toBe('setup');
  });

  it('a colliding author id is dropped so the generated heading is the target', () => {
    setHash('#setup');
    const { container } = renderPage(pageWithAst({ type: 'root', children: [authorHtml('<span id="setup">imposter</span>'), heading(2, 'setup', 'Setup')] }));
    expect(container.querySelectorAll('#setup')).toHaveLength(1);
    expect(container.querySelector('#setup')?.tagName).toBe('H2');
  });

  it('a raw author heading scrolls by its id but is not a section', () => {
    setHash('#raw-h');
    const { container } = renderPage(pageWithAst({ type: 'root', children: [authorHtml('<h2 id="raw-h">raw</h2>')] }));
    expect(scrolled).toContain('raw-h');
    expect(container.querySelector('section[data-section-id]')).toBeNull();
    expect(container.querySelector('section.is-target')).toBeNull();
  });

  it.each(['#%', '#%E0%A4%A'])('does not crash on the malformed hash %s at first render or on hashchange', (hash) => {
    setHash(hash);
    const { container } = renderPage(pageWithAst({ type: 'root', children: [para(txt('body text')), heading(2, 'setup', 'Setup')] }));
    expect(container.textContent).toContain('body text');
    expect(scrolled).toHaveLength(0);

    setHash('#setup');
    fireHashChange();
    expect(scrolled).toContain('setup');
    setHash(hash);
    fireHashChange();
    expect(container.textContent).toContain('body text');
    expect(container.querySelector('section')).not.toBeNull();
  });

  it.each([
    ['text after the card', [{ type: 'html', data: { g: 1 }, value: '<div class="crowi-link-card">CARD</div>' }, txt(' Setup')]],
    ['the card alone', [{ type: 'html', data: { g: 1 }, value: '<div class="crowi-link-card">CARD</div>' }]],
  ])('keeps an id-bearing heading, its section target and source line when a card is in the heading (%s)', (_label, children) => {
    setHash('#setup');
    const { container } = renderPage(
      pageWithAst({
        type: 'root',
        children: [{ type: 'heading', depth: 2, data: { hProperties: { id: 'setup', 'data-source-line': 4 } }, children }, para(txt('after'))],
      }),
    );
    const target = container.querySelector('h2#setup') as HTMLElement;
    expect(target).not.toBeNull();
    expect(target.getAttribute('data-source-line')).toBe('4');
    expect(container.querySelector('.crowi-link-card')?.textContent).toBe('CARD');
    expect(scrolled).toContain('setup');
    expect(container.querySelector('section.is-target')?.getAttribute('data-section-id')).toBe('setup');
  });

  it('scrolls to a literal-% author id for the matching malformed hash and keeps an encoded id working', () => {
    setHash('#%');
    renderPage(pageWithAst({ type: 'root', children: [authorHtml('<span id="%">pct</span>')] }));
    expect(scrolled).toContain('%');
    cleanup();
    scrolled = [];
    setHash('#%E3%81%82');
    renderPage(pageWithAst({ type: 'root', children: [heading(2, 'あ', 'A')] }));
    expect(scrolled).toContain('あ');
  });
});

describe('PageContent — render failure UI', () => {
  const cyclicPage = () => {
    const cyclic: { type: string; children: unknown[] } = { type: 'root', children: [] };
    cyclic.children.push(cyclic);
    return pageWithAst(cyclic);
  };

  it('shows a failure notice with a reload action instead of "Rendering…" or raw HTML', () => {
    renderPage(cyclicPage());
    expect(screen.getByRole('alert').textContent).toContain(m['page.render_failed_title']());
    expect(screen.getByRole('button', { name: m['page.render_failed_reload']() })).toBeTruthy();
    expect(screen.queryByText('Rendering…')).toBeNull();
    expect(screen.queryByRole('button', { name: m['page.action_edit']() })).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain(m['page.render_failed_body_readonly']());
  });

  it('offers the editor only when the caller passes an edit action', () => {
    const onEdit = vi.fn();
    const client = new QueryClient();
    const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
    render(<PageContent page={cyclicPage()} onEdit={onEdit} />, { wrapper });
    fireEvent.click(screen.getByRole('button', { name: m['page.action_edit']() }));
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert').textContent).toContain(m['page.render_failed_body_editable']());
  });

  it('keeps the loading placeholder when the AST has simply not arrived', () => {
    renderPage(pageWithAst(null));
    expect(screen.getByText('Rendering…')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('PageContent — page-policy-memo', () => {
  const origins = { webOrigin: 'https://wiki.example', apiOrigin: 'https://wiki.example', artifactOrigin: null };
  const html = (value: string) => pageWithAst({ type: 'root', children: [{ type: 'html', value }] });
  const mount = (page: PageWithRevision) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children);
    return render(<PageContent page={page} />, { wrapper });
  };

  it('re-renders the same revision/artifact key when only the policy snapshot changes', () => {
    const page = html('<div class="deco" style="color:red">x</div><iframe src="https://www.youtube.com/embed/a"></iframe>');
    const { container, rerender } = mount(page);
    expect(container.querySelector('.deco')).toBeNull();
    expect(container.querySelector('iframe')).toBeNull();

    policyRef.value = { policy: 'relaxed', iframeOrigins: origins };
    rerender(<PageContent page={page} />);
    const div = container.querySelector('.deco') as HTMLElement;
    expect(div.style.color).toBe('red');
    expect(container.querySelector('iframe')?.getAttribute('src')).toBe('https://www.youtube.com/embed/a');

    policyRef.value = { policy: 'strict' };
    rerender(<PageContent page={page} />);
    expect(container.querySelector('.deco')).toBeNull();
    expect(container.querySelector('iframe')).toBeNull();
  });

  it('marks the body with the view status, pending until the policy fetch settles', () => {
    const page = html('<p>x</p>');
    policyRef.pending = true;
    const { container, rerender } = mount(page);
    const status = () => container.querySelector('[data-crowi-content-boundary="document"]')?.getAttribute('data-crowi-html-sanitization');
    expect(status()).toBe('pending');

    policyRef.pending = false;
    rerender(<PageContent page={page} />);
    expect(status()).toBe('strict');
  });

  it('relaxed without origin information shows no iframe and an iframe on the web origin is rejected', () => {
    policyRef.value = { policy: 'relaxed' };
    const { container, unmount } = mount(html('<iframe src="https://www.youtube.com/embed/a"></iframe>'));
    expect(container.querySelector('iframe')).toBeNull();
    unmount();
    policyRef.value = { policy: 'relaxed', iframeOrigins: origins };
    const second = mount(html('<iframe src="https://wiki.example/admin/security"></iframe>'));
    expect(second.container.querySelector('iframe')).toBeNull();
  });

  it('keys the view by path, page id and explicit revision only (not the current revision id)', () => {
    mount({ _id: 'page-1', revision: { _id: 'rev-a', body: 'x', renderedAst: { type: 'root', children: [] } } } as unknown as PageWithRevision);
    const first = policyRef.keys.at(-1);
    cleanup();
    mount({ _id: 'page-1', revision: { _id: 'rev-b', body: 'x', renderedAst: { type: 'root', children: [] } } } as unknown as PageWithRevision);
    expect(policyRef.keys.at(-1)).toBe(first);
    cleanup();
    mount({ _id: 'page-2', revision: { _id: 'rev-a', body: 'x', renderedAst: { type: 'root', children: [] } } } as unknown as PageWithRevision);
    expect(policyRef.keys.at(-1)).not.toBe(first);
  });

  it('keeps the fixed table classes and the author class together', () => {
    policyRef.value = { policy: 'relaxed' };
    const { container } = mount(html('<table class="author-table"><tbody><tr><td class="author-cell">a</td></tr></tbody></table>'));
    const table = container.querySelector('table') as HTMLElement;
    expect(table.className).toBe('w-full border-collapse text-sm author-table');
    expect((container.querySelector('td') as HTMLElement).className).toBe('px-3 py-2 align-top author-cell');
  });

  it('keeps heading fixed classes beside an author class, with the anchor affordance', () => {
    policyRef.value = { policy: 'relaxed' };
    const { container } = mount(html('<h2 id="t" class="author-h" style="color:red">Title</h2>'));
    const h2 = container.querySelector('h2') as HTMLElement;
    for (const token of ['group/heading', 'relative', 'scroll-mt-24', 'author-h']) expect(h2.classList.contains(token)).toBe(true);
    expect(h2.style.color).toBe('red');
    expect(container.querySelector('h2 button')).not.toBeNull();
  });

  it('keeps class/style on p, inline code, blockquote, strong and a plain link', () => {
    policyRef.value = { policy: 'relaxed' };
    const { container } = mount(
      html(
        '<p class="p1" style="color:red">t</p><blockquote class="q1">q</blockquote><p><code class="c1">c</code> <strong class="s1">s</strong> <a href="https://example.com/" class="a1" style="color:blue">l</a></p>',
      ),
    );
    expect((container.querySelector('p') as HTMLElement).classList.contains('p1')).toBe(true);
    expect((container.querySelector('p') as HTMLElement).style.color).toBe('red');
    expect(container.querySelector('blockquote')?.classList.contains('q1')).toBe(true);
    const code = container.querySelector('code') as HTMLElement;
    expect(code.classList.contains('c1')).toBe(true);
    expect(code.classList.contains('bg-muted')).toBe(true);
    expect(container.querySelector('strong')?.classList.contains('s1')).toBe(true);
    const a = container.querySelector('a[href="https://example.com/"]') as HTMLElement;
    expect(a.classList.contains('a1')).toBe(true);
    expect(a.classList.contains('text-primary')).toBe(true);
    expect(a.style.color).toBe('blue');
  });

  it('forwards an author style to an attachment link and merges it into an attachment image, display style winning', () => {
    policyRef.value = { policy: 'relaxed' };
    const { container } = mount(
      html(
        `<a href="/api/attachments/${HEX}" class="al" style="color:green">file</a><img src="/api/attachments/${HEX}" alt="att" style="border:1px solid red;width:5px" data-crowi-image-width="40px">`,
      ),
    );
    const link = container.querySelector(`a[href="/api/attachments/${HEX}"]`) as HTMLElement;
    expect(link.style.color).toBe('green');
    expect(link.classList.contains('al')).toBe(true);
    const img = screen.getByRole('img', { name: 'att' }) as HTMLElement;
    expect(img.style.border).toBe('1px solid red');
    expect(img.style.width).toBe('40px');
    expect(img.style.cursor).toBe('zoom-in');
  });

  it('does not let an author class replace the fixed list classes', () => {
    policyRef.value = { policy: 'relaxed' };
    const { container } = mount(html('<ul class="my-list"><li class="my-item">i</li></ul>'));
    expect((container.querySelector('ul') as HTMLElement).className).toContain('list-disc');
    expect((container.querySelector('ul') as HTMLElement).className).toContain('my-list');
  });
});

/**
 * RFC-0026 §13 — every rendered body sits in the document boundary, keeps
 * the producer markers its component map relies on, and resolves hashes
 * only to body headings.
 */
describe('PageContent — body boundary and producer markers (RFC-0026 §13)', () => {
  it('B-1: renders the body inside the document boundary with the prose class, remounted per revision', () => {
    const { container, rerender } = renderPage(producerPage('P-7 core', 'rev-a'));
    const first = container.querySelector('[data-crowi-content-boundary="document"]') as HTMLElement;
    expect(first.className.split(' ')).toEqual(expect.arrayContaining(['crowi-content-boundary', 'crowi-prose']));
    rerender(<PageContent page={producerPage('P-7 core', 'rev-b')} />);
    const second = container.querySelector('[data-crowi-content-boundary="document"]');
    expect(second).not.toBe(first);
  });

  it('P-5: a mention becomes the mention component and a broken wikilink keeps its dimmed, non-navigating link', () => {
    const { container } = renderPage(producerPage('P-5 mention / wikilink'));
    // `MentionLink` renders plain `@alice` until the user lookup resolves.
    expect(screen.getByText('@alice').tagName).toBe('SPAN');
    const broken = screen.getByText('missing').closest('a') as HTMLAnchorElement;
    expect(broken.getAttribute('href')).toBe('#');
    expect(broken.className).toContain('decoration-dotted');
    expect(container.querySelector('a.mention')).toBeNull();
  });

  it('P-7: heading ids match the stored TOC anchors and the copy link hangs outside its heading only where the boundary has a gutter', () => {
    const fixture = producerHtmlFixtures['P-7 headings'];
    const { container } = renderPage(producerPage('P-7 headings'));
    for (const entry of fixture.toc ?? []) {
      const heading = container.querySelector(`[id="${CSS.escape(entry.anchorId)}"]`) as HTMLElement;
      expect(heading).not.toBeNull();
      expect(heading.closest('section')?.getAttribute('data-section-id')).toBe(entry.anchorId);
      const copy = heading.querySelector('button') as HTMLButtonElement;
      expect(copy).not.toBeNull();
      const tokens = copy.className.split(/\s+/);
      expect(tokens).toEqual(expect.arrayContaining(['lg:absolute', 'lg:-left-6']));
      expect(tokens.filter((t) => /^-left-|^absolute$/.test(t))).toEqual([]);
    }
  });

  it('P-8: the footnote label renders as a hidden heading with no copy link, and the reference and back reference link to each other', () => {
    const { container } = renderPage(producerPage('P-8 footnotes (multiple references)'));
    const label = container.querySelector('#footnote-label') as HTMLElement;
    expect(label.className).toBe('sr-only');
    expect(label.querySelector('button')).toBeNull();
    const refs = Array.from(container.querySelectorAll('a[data-footnote-ref]'));
    expect(refs.map((a) => a.id)).toEqual(['user-content-fnref-1', 'user-content-fnref-1-2', 'user-content-fnref-note']);
    for (const backref of Array.from(container.querySelectorAll('a[data-footnote-backref]'))) {
      const target = (backref.getAttribute('href') as string).slice(1);
      expect(container.querySelector(`[id="${target}"]`)).not.toBeNull();
    }
  });

  it('preview parity: the same producer input renders the same body markers through the preview component map', () => {
    const fixture = producerHtmlFixtures['P-8 footnotes (golden corpus)'];
    const { container } = renderPage(producerPage('P-8 footnotes (golden corpus)'));
    const previewNode = renderMdastToReactNode(fixture.ast, {
      sectionWrap: false,
      components: previewComponents as unknown as Parameters<typeof renderMdastToReactNode>[1]['components'],
    });
    const preview = render(<>{previewNode}</>);
    // Attribute selectors, not `#id`: the two renders share one document, and
    // jsdom resolves an `#id` selector document-wide first.
    for (const selector of ['a[data-footnote-ref]', '[id="footnote-label"].sr-only', 'li[id="user-content-fn-1"]', 'a[data-footnote-backref]']) {
      expect(container.querySelector(selector), selector).not.toBeNull();
      expect(preview.container.querySelector(selector), selector).not.toBeNull();
    }
  });

  it('hosts: history, trash, portal and user pages render bodies only through PageContent, and only the shared helper converts AST to React', () => {
    const root = path.resolve(__dirname, '../..');
    const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');
    for (const host of ['components/page-view/page-view.tsx', 'components/page-list/page-list.tsx', 'app/(auth)/user/[username]/page.tsx']) {
      expect(read(host)).toMatch(/<PageContent\b/);
    }
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== '__fixtures__') walk(full);
          continue;
        }
        if (!/\.(ts|tsx)$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) continue;
        const text = fs.readFileSync(full, 'utf8');
        if (/from 'hast-util-to-jsx-runtime'|from 'mdast-util-to-hast'/.test(text)) offenders.push(path.relative(root, full));
      }
    };
    walk(root);
    expect(offenders.sort()).toEqual(['components/editor/render-mdast.ts']);
  });
});

describe('PageContent — URL hash resolution (RFC-0026 §13 H-5 / C-1)', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('a hash in the reserved generated-id range is never looked up', () => {
    const spy = vi.spyOn(document, 'getElementById');
    window.history.replaceState(null, '', '/page#_r_1_');
    renderPage(producerPage('P-7 headings'));
    expect(spy.mock.calls.some(([id]) => id === '_r_1_')).toBe(false);
  });

  it('a body heading with the hash id is the target; an application element with the same id is ignored', () => {
    const scrollIntoView = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scrollIntoView });
    const chrome = document.createElement('h2');
    chrome.id = 'constructor';
    document.body.prepend(chrome);
    window.history.replaceState(null, '', '/page#constructor');
    const { container } = renderPage(producerPage('P-7 headings'));
    const calls = scrollIntoView.mock.contexts as HTMLElement[];
    // The first element with that id in the document is the application's;
    // the lookup is scoped to the body, so the body heading is the target.
    const bodyHeading = container.querySelector('[data-crowi-content-boundary] [id="constructor"]');
    expect(bodyHeading).not.toBeNull();
    expect(calls).toContain(bodyHeading);
    expect(calls).not.toContain(chrome);
    chrome.remove();
  });

  it('an application section alias with no body heading of that name hands off to the registered section', async () => {
    vi.useFakeTimers();
    const { registerScrollTarget, SCROLL_TARGETS } = await import('@/lib/scroll-to-section');
    const heading = document.createElement('h2');
    const focus = vi.spyOn(heading, 'focus');
    Object.defineProperty(heading, 'scrollIntoView', { configurable: true, value: vi.fn() });
    document.body.appendChild(heading);
    const unregister = registerScrollTarget(SCROLL_TARGETS.COMMENTS, heading);
    window.history.replaceState(null, '', `/page#${SCROLL_TARGETS.COMMENTS}`);
    renderPage(producerPage('P-7 core'));
    expect(focus).toHaveBeenCalled();
    unregister();
    heading.remove();
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });
});

function producerPage(name: keyof typeof producerHtmlFixtures, id = 'rev-p'): PageWithRevision {
  return pageWithAst(producerHtmlFixtures[name].ast, id);
}

describe('PageContent — an author <a> without a usable href reads as text', () => {
  it('keeps the element and its anchor name but drops the link styling when the sanitizer removed the href', () => {
    renderPage(
      pageWithAst({
        type: 'root',
        children: [
          { type: 'html', value: '<p><a href="javascript:alert(1)">dropped</a> <a name="target">anchor</a> <a href="https://example.com/">kept</a></p>' },
        ],
      }),
    );
    const dropped = screen.getByText('dropped');
    expect(dropped.tagName).toBe('A');
    expect(dropped.hasAttribute('href')).toBe(false);
    expect(dropped.getAttribute('class')).toBeNull();
    const anchor = screen.getByText('anchor');
    expect(anchor.getAttribute('name')).toBe('target');
    expect(anchor.getAttribute('class')).toBeNull();
    expect(screen.getByRole('link', { name: 'kept' }).getAttribute('class')).toContain('text-primary');
  });

  it('keeps an empty href a styled link to the current page', () => {
    renderPage(pageWithLink('', 'self'));
    const self = screen.getByText('self');
    expect(self.getAttribute('href')).toBe('');
    expect(self.getAttribute('class')).toContain('text-primary');
  });
});

describe('PageContent — embedded artifacts', () => {
  const EMBED = `/api/attachments/${HEX}#crowi-artifact`;
  const ARTIFACT_ORIGIN = 'https://artifacts.example';
  const link = (url: string, value = 'Sales chart') => ({ type: 'link', url, children: [{ type: 'text', value }] });
  const paragraph = (...children: unknown[]) => ({ type: 'paragraph', children });
  const embeds = (container: HTMLElement) => container.querySelectorAll('[data-testid="embedded-artifact"]');

  afterEach(() => {
    appInfoRef.value = { data: undefined, isError: false };
  });

  it('shows a frame for a paragraph holding only the embed link, surrounding whitespace aside', () => {
    const { container } = renderPage(
      pageWithAst({ type: 'root', children: [paragraph(link(EMBED)), paragraph({ type: 'text', value: ' ' }, link(EMBED, 'Second'))] }),
    );
    expect(embeds(container)).toHaveLength(2);
    expect(embeds(container)[0].textContent).toContain('Sales chart');
    expect(container.querySelector(`a[href="${EMBED}"]`)).toBeNull();
  });

  it.each([
    ['text beside the link', paragraph({ type: 'text', value: 'See ' }, link(EMBED))],
    ['two links', paragraph(link(EMBED), link(EMBED))],
    ['no fragment', paragraph(link(`/api/attachments/${HEX}`))],
    ['another fragment', paragraph(link(`/api/attachments/${HEX}#other`))],
    ['the original download', paragraph(link(`/api/attachments/${HEX}/original#crowi-artifact`))],
    ['a query string', paragraph(link(`/api/attachments/${HEX}?v=1#crowi-artifact`))],
    ['a tight list item', { type: 'list', spread: false, children: [{ type: 'listItem', spread: false, children: [paragraph(link(EMBED))] }] }],
  ])('keeps an ordinary link for %s', (_label, node) => {
    const { container } = renderPage(pageWithAst({ type: 'root', children: [node] }));
    expect(embeds(container)).toHaveLength(0);
    expect(screen.getAllByRole('link').length).toBeGreaterThan(0);
  });

  it("rejects an author's iframe on the artifact origin next to an embed, leaving only the embed's own frame", async () => {
    appInfoRef.value = { data: { artifactDelivery: { enabled: true, origin: ARTIFACT_ORIGIN } }, isError: false };
    mintEmbedded.mockResolvedValue({ url: `${ARTIFACT_ORIGIN}/api/artifact/embedded?t=tok`, expiresAt: '' });
    policyRef.value = {
      policy: 'relaxed',
      iframeOrigins: { webOrigin: 'https://wiki.example', apiOrigin: 'https://wiki.example', artifactOrigin: ARTIFACT_ORIGIN },
    };
    const { container } = renderPage(
      pageWithAst({ type: 'root', children: [paragraph(link(EMBED)), { type: 'html', value: `<iframe src="${ARTIFACT_ORIGIN}/api/artifact/x"></iframe>` }] }),
    );
    await act(async () => {
      await Promise.resolve();
    });
    const frames = container.querySelectorAll('iframe');
    expect(frames).toHaveLength(1);
    expect(frames[0].getAttribute('src')).toMatch(/^\/_artifact-frame\?src=/);
  });
});

describe('PageContent — audio and video embeds', () => {
  const url = `/api/attachments/${HEX}`;
  const meta = { fileFormat: 'audio/wav', originalName: 'tone.wav', fileName: 'tone.wav', originalUrl: `${url}/original` };
  const link = (href = url, label = 'audio') => ({ type: 'link', url: href, children: [{ type: 'text', value: label }] });
  const text = (value: string) => ({ type: 'text', value });
  const paragraph = (...children: unknown[]) => ({ type: 'paragraph', children });

  const renderBody = (...children: unknown[]) => {
    getMeta.mockImplementation(async () => new Response(JSON.stringify(meta), { status: 200 }));
    const page = { revision: { _id: 'rev-media', body: 'x', renderedAst: { type: 'root', children } } } as unknown as PageWithRevision;
    return renderPage(page);
  };

  it.each<[string, unknown, number]>([
    ['mid-sentence', paragraph(text('before @'), link(), text(' after')), 1],
    ['inside emphasis', paragraph({ type: 'strong', children: [text('@'), link()] }), 1],
    ['in a list', { type: 'list', ordered: false, children: [{ type: 'listItem', children: [paragraph(text('@'), link())] }] }, 1],
    ['in a table cell', { type: 'table', children: [{ type: 'tableRow', children: [{ type: 'tableCell', children: [text('@'), link()] }] }] }, 1],
    ['twice in one paragraph', paragraph(text('@'), link(), text(' and @'), link(`${url}/original`, 'video')), 2],
  ])('shows a player %s, without the @', async (_where, block, players) => {
    const { container } = renderBody(block);

    await waitFor(() => expect(container.querySelectorAll('audio')).toHaveLength(players));
    expect(container.textContent).not.toContain('@');
    expect(container.querySelector('p div, p p')).toBeNull();
  });

  it('keeps the text around the embed', async () => {
    const { container } = renderBody(paragraph(text('before @'), link(), text(' after')));

    await waitFor(() => expect(container.querySelector('audio')).not.toBeNull());
    expect(container.querySelector('p')?.textContent).toMatch(/^before tone\.wav.* after$/);
  });

  it('leaves everything that does not match as it was', () => {
    const { container } = renderBody(
      paragraph(text('@'), link('https://example.com/a.mp3')),
      paragraph(text('@'), link(`http://localhost${url}`)),
      paragraph(text('@'), link(`${url}?x=1`)),
      paragraph(text('@'), link(`${url}#t`)),
      paragraph(text('no at '), link()),
      paragraph(text('@'), link(url, 'Audio')),
      paragraph(text('@'), { type: 'html', value: `<a href="${url}">` }, text('audio'), { type: 'html', value: '</a>' }),
      paragraph({ type: 'inlineCode', value: `@[audio](${url})` }),
      { type: 'code', value: `@[audio](${url})` },
    );

    expect(container.querySelectorAll('[data-testid="attachment-media"]')).toHaveLength(0);
    expect(container.querySelectorAll('a')).toHaveLength(7);
    expect(container.querySelectorAll('code')).toHaveLength(2);
    expect(getMeta).not.toHaveBeenCalled();
  });
});
