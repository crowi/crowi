'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { BODY_LINK_CLASSNAME } from '@/lib/body-link-classname';
import { usePreview } from '@/lib/use-preview';
import { useHtmlSanitizationPolicy } from '@/lib/use-html-sanitization-policy';
import { canonicalizeLegacyAttachmentUrl } from '@/lib/attachment-url';
import {
  getFigureLayoutClassName,
  getImageDisplayStyle,
  hasFigureMarker,
  mergeImageClassName,
  mergeImageStyle,
  stripImageDisplayTransportProps,
} from './image-display';
import { authorFigureClassTokens, classNameTokens, LI_CLASSNAME, mergeListClassName, OL_CLASSNAME, UL_CLASSNAME } from './list-classnames';
import { ATTACHMENT_MEDIA_ELEMENT } from './attachment-media-tag';
import { EMBEDDED_ARTIFACT_PARAGRAPH } from './embedded-artifact-paragraph';
import { type RenderMdastResult, renderMdastToReactResult } from './render-mdast';
import { Button } from '@/components/ui/button';
import { RendererPresentation, isDiagramPresentationReady, pickRendererPresentationAttrs } from '@/components/page-view/renderer-presentation';
import * as m from '@paraglide/messages.js';
import { replaceLinkCardPreviewPlaceholders } from './link-card-preview-placeholder';
import { AttachmentMediaPreviewLabel } from '@/components/page-view/attachment-media-embed';
import { PageContentBoundary } from '@/components/page-view/page-content-boundary';
import { EmbeddedArtifactProvider, useEmbeddedArtifactParagraph } from '@/components/page-view/embedded-artifact-frame';

const DEBOUNCE_MS = 250;

interface MarkdownPreviewProps {
  source: string;
  className?: string;
  /**
   * When `false`, the debounced preview fetch is suppressed. Pass
   * `false` for the inactive tab on narrow viewports so the hidden
   * pane doesn't cost a server roundtrip per keystroke. Defaults to
   * `true` (wide / always-visible case).
   */
  active?: boolean;
  /**
   * feature-renderer-plugin-boundary Phase 3 — gates the
   * `@[card](url)` -> static-placeholder substitution below on the
   * `link-card` app-info capability. An explicit caller-supplied prop
   * (not an internal `useAppInfo()` call) so this component stays
   * testable without a `QueryClientProvider` in scope, mirroring the
   * rest of this component's plain-props shape. Defaults to `true`
   * (the caller hasn't resolved the capability yet, or doesn't care) —
   * same optimistic default-on the toggle itself uses.
   */
  linkCardEnabled?: boolean;
  /**
   * The saved page being edited. With it, embedded artifact links show their frames; without it (nothing saved
   * yet, so nothing attached) they stay links.
   */
  embeddedArtifactPage?: { pageId: string; pagePath: string };
}

function isExternalHref(href: string | undefined): boolean {
  return href?.startsWith('http://') === true || href?.startsWith('https://') === true;
}

/**
 * Live preview pane fed by the same renderer pipeline as the show
 * page — `POST /api/pages/preview` returns mdast that we run
 * through `renderMdastToReactResult` with `sectionWrap: false` (no URL
 * hash / no copy-link affordance for preview).
 *
 * Debounce: 250ms via `useEffect` + `setTimeout`. We trigger the
 * mutation after the timer fires; the cleanup function cancels the
 * pending timer if `source` changes before it fires, so a fast typist
 * only triggers one request per pause instead of one per keystroke.
 * The 250ms threshold is the same one the legacy v1 editor used.
 *
 * Render strategy: store the latest successful `renderedAst` in
 * component state so we keep showing the previous preview while a
 * new request is in flight. Otherwise the pane would flash empty
 * between keystrokes.
 */
export function MarkdownPreview({ source, className, active = true, linkCardEnabled = true, embeddedArtifactPage }: MarkdownPreviewProps) {
  const previewMutation = usePreview();
  const [renderedAst, setRenderedAst] = useState<unknown>(null);
  const [errored, setErrored] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  // The editor remounts per edited page, so mount + pathname is one displayed
  // view; keystrokes never re-fetch. Fetching starts when the pane is first active.
  const { snapshot: sanitization, status: sanitizationStatus } = useHtmlSanitizationPolicy(usePathname() ?? '', active);

  useEffect(() => {
    // Inactive tab: skip the fetch entirely. Hidden panes still keep
    // their last AST so they're ready when the user switches back.
    if (!active) return;

    // Empty body short-circuits: no need to hit the server for the
    // empty AST, and the "Preview" placeholder below covers it.
    if (source === '') {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- Clears the preview when the body is empty.
      setRenderedAst(null);
      setErrored(false);
      return;
    }

    // Stale-response guard: if `source` changes (or the effect tears
    // down) while a mutation is in flight, the late `.then` must not
    // overwrite the newer state. The cleanup flips `stale` so the
    // late callback bails out.
    let stale = false;
    const id = window.setTimeout(() => {
      previewMutation
        .mutateAsync(source)
        .then((ast) => {
          if (stale) return;
          setRenderedAst(ast);
          setErrored(false);
        })
        .catch(() => {
          if (stale) return;
          setErrored(true);
        });
    }, DEBOUNCE_MS);

    return () => {
      stale = true;
      window.clearTimeout(id);
    };
    // `previewMutation` identity changes per render; depending on it
    // would defeat the debounce. We intentionally only watch `source`
    // and `active`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, active, retryNonce]);

  const renderResult: RenderMdastResult = useMemo(() => {
    // feature-renderer-plugin-boundary Phase 3 — when the link-card
    // capability is off, skip the placeholder substitution entirely so
    // a disabled toggle also suppresses the editor-side `@[card](url)`
    // -> static-placeholder conversion (spec §6.3); the raw
    // `@[card](url)` markdown source renders through unchanged, same as
    // any other unrecognised embed tag.
    const astForRender = linkCardEnabled ? replaceLinkCardPreviewPlaceholders(renderedAst, m['edit.link_card_preview_pending']()) : renderedAst;
    // Author HTML is restricted by the shared sanitizer under the policy the
    // instance setting selects for this displayed view.
    return renderMdastToReactResult(astForRender, {
      sectionWrap: false,
      policy: sanitization.policy,
      iframeOrigins: sanitization.iframeOrigins,
      components: previewComponents as unknown as Parameters<typeof renderMdastToReactResult>[1]['components'],
    });
  }, [renderedAst, linkCardEnabled, sanitization]);

  if (source === '') {
    return <div className={className ?? 'text-muted-foreground'}>{m['edit.preview_placeholder']()}</div>;
  }

  if (renderResult.status === 'failed') {
    // The body could not be turned into a safe tree. Say so (an empty pane
    // would look like "nothing to preview") and let the author re-run the
    // preview after editing.
    return (
      <div role="alert" className={className ?? 'text-destructive text-sm space-y-2'}>
        <p>{m['edit.preview_render_failed']()}</p>
        <Button type="button" variant="outline" size="sm" onClick={() => setRetryNonce((n) => n + 1)}>
          {m['edit.preview_retry']()}
        </Button>
      </div>
    );
  }

  if (renderResult.status === 'missing') {
    // No successful preview yet: a failure shows only its message, and
    // the first render after a non-empty source change keeps the pane
    // calm rather than flashing a loading spinner mid-typing.
    if (errored) return <div className={className ?? 'text-destructive text-sm'}>{m['edit.preview_failed']()}</div>;
    return <div className={className ?? 'text-muted-foreground'}>{m['edit.preview_placeholder']()}</div>;
  }

  // The last successful preview stays visible (through the same policy as
  // every other render) next to the failure message, so a transient
  // network error does not blank the pane. The boundary class is applied
  // whatever `className` the caller passes.
  return (
    <>
      {errored && (
        <p role="status" className="text-destructive text-sm">
          {m['edit.preview_failed']()}
        </p>
      )}
      <PageContentBoundary kind="preview" className={className ?? 'crowi-prose min-w-0'} sanitizationStatus={sanitizationStatus}>
        {embeddedArtifactPage ? <EmbeddedArtifactProvider {...embeddedArtifactPage}>{renderResult.node}</EmbeddedArtifactProvider> : renderResult.node}
      </PageContentBoundary>
    </>
  );
}

// Preview-specific component overrides. We intentionally omit the show
// page's `<section>` wrapper + `<HeadingAnchor>` button — neither is
// useful in a 2-column preview pane (no URL hash to react to, no copy-
// link affordance needed for unsaved drafts).
type ChildrenProps = { children?: React.ReactNode; className?: unknown };

const PREVIEW_HEADINGS = {
  h1: 'text-3xl font-bold tracking-tight mt-10 mb-4 first:mt-0 leading-tight',
  h2: 'text-2xl font-semibold tracking-tight mt-8 mb-3 first:mt-0 leading-snug',
  h3: 'text-xl font-semibold mt-6 mb-2 first:mt-0 leading-snug',
  h4: 'text-lg font-semibold mt-5 mb-2 first:mt-0',
  h5: 'text-base font-semibold mt-4 mb-2 first:mt-0',
  h6: 'text-sm font-semibold uppercase tracking-wide mt-4 mb-2 first:mt-0',
} as const;

type HeadingTag = keyof typeof PREVIEW_HEADINGS;

function makePreviewHeading(Tag: HeadingTag) {
  const Heading = ({ children, className, ...props }: ChildrenProps) => (
    <Tag className={mergeListClassName(PREVIEW_HEADINGS[Tag], className)} {...props}>
      {children}
    </Tag>
  );
  Heading.displayName = `PreviewHeading(${Tag})`;
  return Heading;
}

type PreviewParagraphProps = ChildrenProps & { 'data-source-line'?: string | number };

function PreviewArtifactParagraph({ attachmentId, children, ...props }: PreviewParagraphProps & { attachmentId: string }) {
  const embedded = useEmbeddedArtifactParagraph(attachmentId, children);
  // Scroll sync anchors on the source line, so the frame that replaces the paragraph has to keep it.
  if (embedded) return <div data-source-line={props['data-source-line']}>{embedded}</div>;
  return <PreviewParagraph {...props}>{children}</PreviewParagraph>;
}

function PreviewParagraph({ children, className, ...props }: PreviewParagraphProps) {
  return (
    <p className={mergeListClassName('my-4 leading-[1.7] text-foreground/90', className)} {...props}>
      {children}
    </p>
  );
}

// Exported so tests can render this exact component map through
// `renderMdastToReactNode` directly (e.g. the page-view↔preview parity
// assertion in `page-content.test.tsx`, AC-B6) without going through
// the network-backed `MarkdownPreview` component itself.
export const previewComponents = {
  h1: makePreviewHeading('h1'),
  h2: makePreviewHeading('h2'),
  h3: makePreviewHeading('h3'),
  h4: makePreviewHeading('h4'),
  h5: makePreviewHeading('h5'),
  h6: makePreviewHeading('h6'),
  a: ({ href: rawHref, children, className, ...props }: { href?: string; children?: React.ReactNode; className?: unknown }) => {
    // Canonicalize a persisted legacy `/api/v2/attachments/...` href before
    // it reaches the DOM (spec §5.3, view/preview parity with
    // `page-content.tsx`'s `a:` override) — a no-op for every other href.
    const href = canonicalizeLegacyAttachmentUrl(rawHref);
    if (href === undefined) {
      return (
        <a className={classNameTokens(className).join(' ') || undefined} {...props}>
          {children}
        </a>
      );
    }
    const external = isExternalHref(href);
    return (
      <a
        href={href}
        className={mergeListClassName(BODY_LINK_CLASSNAME, className)}
        target={external ? '_blank' : undefined}
        rel={external ? 'noopener noreferrer' : undefined}
        {...props}
      >
        {children}
      </a>
    );
  },
  code: ({ className, children, ...props }: { className?: string; children?: React.ReactNode }) => {
    // Inline code only — block code arrives as raw shiki <pre> HTML
    // and skips this component entirely. A `language-` class marks a
    // fence; any other class is an author class on an inline span (the
    // sanitizer reserves `language-` for generated code).
    if (className?.split(/\s+/).some((token) => token.startsWith('language-'))) {
      return (
        <code className={className} {...props}>
          {children}
        </code>
      );
    }
    return (
      <code className={mergeListClassName('text-foreground font-mono text-[0.95em] before:content-none after:content-none', className)} {...props}>
        {children}
      </code>
    );
  },
  pre: ({ children, ...props }: { children?: React.ReactNode }) => (
    <pre
      className="bg-muted border border-border/60 rounded-xl px-4 py-3 my-6 text-[0.875rem] leading-relaxed font-mono overflow-x-auto max-w-full min-w-0"
      {...props}
    >
      {children}
    </pre>
  ),
  blockquote: ({ children, className, ...props }: ChildrenProps) => (
    <blockquote className={mergeListClassName('border-l-2 border-foreground/25 pl-4 my-6 text-foreground/75 [&>p]:my-2', className)} {...props}>
      {children}
    </blockquote>
  ),
  table: ({ children, className, ...props }: ChildrenProps) => (
    <div className="my-6 overflow-x-auto">
      <table className={mergeListClassName('w-full border-collapse text-sm', className)} {...props}>
        {children}
      </table>
    </div>
  ),
  thead: ({ children, className, ...props }: ChildrenProps) => (
    <thead className={mergeListClassName('border-b border-foreground/15', className)} {...props}>
      {children}
    </thead>
  ),
  tbody: ({ children, className, ...props }: ChildrenProps) => (
    <tbody className={mergeListClassName('[&>tr]:border-b [&>tr]:border-foreground/10 [&>tr:last-child]:border-0', className)} {...props}>
      {children}
    </tbody>
  ),
  th: ({ children, className, ...props }: ChildrenProps) => (
    <th className={mergeListClassName('px-3 py-2 text-left font-semibold text-foreground/80 align-top', className)} {...props}>
      {children}
    </th>
  ),
  td: ({ children, className, ...props }: ChildrenProps) => (
    <td className={mergeListClassName('px-3 py-2 align-top', className)} {...props}>
      {children}
    </td>
  ),
  // See `page-content.tsx` — `className` is merged (not spread) so the
  // GFM task-list markers survive into the Tailwind `[&.…]` variants.
  ul: ({ children, className, ...props }: ChildrenProps & { className?: unknown }) => (
    <ul className={mergeListClassName(UL_CLASSNAME, className)} {...props}>
      {children}
    </ul>
  ),
  ol: ({ children, className, ...props }: ChildrenProps & { className?: unknown }) => (
    <ol className={mergeListClassName(OL_CLASSNAME, className)} {...props}>
      {children}
    </ol>
  ),
  li: ({ children, className, ...props }: ChildrenProps & { className?: unknown }) => (
    <li className={mergeListClassName(LI_CLASSNAME, className)} {...props}>
      {children}
    </li>
  ),
  // GFM task-list checkbox — controlled + non-interactive, see
  // `page-content.tsx` for the React warning this resolves.
  input: ({ type, checked, ...props }: { type?: string; checked?: unknown; [key: string]: unknown }) =>
    type === 'checkbox' ? <input type="checkbox" checked={Boolean(checked)} readOnly {...props} /> : null,
  img: ({
    src,
    alt,
    className,
    style: rawStyle,
    ...rest
  }: {
    src?: string | Blob;
    alt?: string;
    className?: unknown;
    style?: React.CSSProperties;
    [key: string]: unknown;
  }) => {
    const rawSrcString = typeof src === 'string' ? src : undefined;
    // Canonicalize a persisted legacy `/api/v2/attachments/...` src before it
    // reaches the DOM (spec §5.3, view/preview parity with
    // `page-content.tsx`'s `img:` override) — a no-op for every other src.
    const srcString = canonicalizeLegacyAttachmentUrl(rawSrcString);
    // Server-rendered "ready diagram" presentation (an optional renderer
    // plugin's PNG-fallback or `<img>`-success output — the generic
    // `data-crowi-renderer-presentation`/`-state` contract with legacy
    // `.diagram-embed` dual-accept, see `isDiagramPresentationReady`) —
    // wrap for cap-to-width + click-to-enlarge, matching the show page.
    if (isDiagramPresentationReady(className, rest)) {
      // Forward a renderer-declared intrinsic `width`/`height` (never
      // dropped by the destructure above — it lands in `rest`) — mirrors
      // `page-content.tsx`'s `img:` override so the editor preview and
      // the saved page don't diverge on the same 0×0-collapse fix.
      const width = typeof rest.width === 'string' || typeof rest.width === 'number' ? rest.width : undefined;
      const height = typeof rest.height === 'string' || typeof rest.height === 'number' ? rest.height : undefined;
      return (
        <RendererPresentation className={typeof className === 'string' ? className : undefined} presentationAttrs={pickRendererPresentationAttrs(rest)}>
          {/* biome-ignore lint/performance/noImgElement: rich-text rendered as plain markdown */}
          <img src={srcString} alt={alt || ''} className="max-w-full h-auto" loading="lazy" referrerPolicy="no-referrer" width={width} height={height} />
        </RendererPresentation>
      );
    }
    // RFC-0015 image display attributes — same img-layer helper as the
    // show page (`page-content.tsx`), so preview↔page-view parity
    // holds for the same input (AC-B6). An unrelated raw `<img>`'s own
    // `class`/`style` is MERGED (never replaced) with the base utility
    // classes / re-validated display style (AC-B3) — same
    // `mergeImageClassName`/`mergeImageStyle` helpers as the show page.
    const imgClassName = mergeImageClassName('max-w-full h-auto rounded-lg my-6', className);
    const displayStyle = getImageDisplayStyle(rest);
    const mergedStyle = mergeImageStyle(rawStyle, displayStyle);
    const restProps = stripImageDisplayTransportProps(rest);
    return (
      // biome-ignore lint/performance/noImgElement: rich-text rendered as plain markdown
      <img src={srcString} alt={alt || ''} className={imgClassName} loading="lazy" style={mergedStyle} {...restProps} referrerPolicy="no-referrer" />
    );
  },
  // RFC-0015 image display attributes — see `page-content.tsx`'s
  // `figure` override for the forged-marker-safe rationale (identical
  // logic here for preview↔page-view parity, AC-B6). The marker-less
  // branch passes every prop (including `style`) through ordinarily —
  // `style` is only dropped on the marker-bearing branch.
  figure: ({ className, children, ...props }: ChildrenProps & { className?: unknown }) => {
    if (!hasFigureMarker(className)) {
      return (
        <figure className={typeof className === 'string' ? className : undefined} {...props}>
          {children}
        </figure>
      );
    }
    // Marker-bearing branch: same composition as `page-content.tsx`.
    const restRaw = { ...(props as Record<string, unknown>) };
    const layoutClass = getFigureLayoutClassName(restRaw);
    const restProps = stripImageDisplayTransportProps(restRaw);
    const extraTokens = authorFigureClassTokens(className);
    return (
      <figure className={mergeListClassName(layoutClass ? `crowi-figure ${layoutClass}` : 'crowi-figure', extraTokens)} {...restProps}>
        {children}
      </figure>
    );
  },
  // "Ready diagram" presentation whose root is a `<div>` (an optional
  // renderer plugin's inline-SVG output) — same zoom wrapper as the show
  // page. An error placeholder can also be a `<div>` but
  // `isDiagramPresentationReady` excludes it (state="error" / legacy
  // no-marker), so it falls through to the plain-div branch below; other
  // raw-HTML <div>s render plainly too.
  div: ({ className, children, ...props }: ChildrenProps & { className?: unknown }) => {
    if (isDiagramPresentationReady(className, props)) {
      return (
        <RendererPresentation className={typeof className === 'string' ? className : undefined} presentationAttrs={pickRendererPresentationAttrs(props)}>
          {children}
        </RendererPresentation>
      );
    }
    return (
      <div className={typeof className === 'string' ? className : undefined} {...props}>
        {children}
      </div>
    );
  },
  hr: ({ className, ...props }: { className?: unknown }) => <hr className={mergeListClassName('my-10 border-foreground/10', className)} {...props} />,
  p: PreviewParagraph,
  [EMBEDDED_ARTIFACT_PARAGRAPH]: PreviewArtifactParagraph,
  [ATTACHMENT_MEDIA_ELEMENT]: AttachmentMediaPreviewLabel,
  strong: ({ children, className, ...props }: ChildrenProps) => (
    <strong className={mergeListClassName('font-semibold text-foreground', className)} {...props}>
      {children}
    </strong>
  ),
};
