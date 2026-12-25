'use client';

import { useEffect, useRef, useState } from 'react';
import { type TocEntryResponse, stripKnownHtmlTags } from '@crowi/api-contract';
import { isReservedChromeId } from '@crowi/api-contract/html-sanitizer';
import * as m from '@paraglide/messages.js';
import { cn } from '@/lib/utils';
import { findPageContentElementById } from '@/components/page-view/page-content-boundary';

interface PageTocProps {
  toc: TocEntryResponse[];
  /** Active heading id from `useTocScrollSpy`, lifted to the page so the
   *  rail and the header `PageTocMenu` share a single scroll-spy. */
  activeId: string | null;
}

// Pixel offset above which a heading is considered "passed". Aligned with
// the headings' Tailwind `scroll-mt-24` (= 6rem = 96px) so anchor jumps
// land where the highlight switches.
const SCROLL_SPY_OFFSET_PX = 96;

/**
 * Scroll-spy for the TOC: caches each heading's offsetTop on mount +
 * resize and compares against `window.scrollY` per scroll frame, so the
 * steady-state cost is one number compare per heading.
 * `getBoundingClientRect` reads (which force layout) only run on the
 * resize / mount path. Lifted to a hook so the right-rail `PageToc` and
 * the header `PageTocMenu` can share ONE spy (the page computes it once
 * and passes `activeId` down) instead of each running its own listener.
 */
export function useTocScrollSpy(toc: TocEntryResponse[]): string | null {
  const [activeId, setActiveId] = useState<string | null>(null);
  const activeIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (toc.length < 2) return;

    type Cached = { id: string; top: number };
    let offsets: Cached[] = [];
    let rafId: number | null = null;
    // Heading offsets only need re-reading after a layout change, not per scroll.
    let needsMeasure = false;

    // Document coordinates from the bounding rect: the body boundary's
    // layout containment makes it the headings' offsetParent, so
    // `offsetTop` would be relative to the body box, not the page.
    // Anchors are looked up inside the page body only, and anchors in the
    // reserved generated-id range never exist there (the body policy drops
    // them), so they are not looked up at all.
    const measure = () => {
      offsets = toc
        .map((entry) => {
          if (isReservedChromeId(entry.anchorId)) return null;
          const el = findPageContentElementById(entry.anchorId);
          return el ? { id: entry.anchorId, top: el.getBoundingClientRect().top + window.scrollY } : null;
        })
        .filter((x): x is Cached => x !== null)
        .sort((a, b) => a.top - b.top);
    };

    const compute = () => {
      if (offsets.length === 0) return;

      const scrollY = window.scrollY + SCROLL_SPY_OFFSET_PX;
      let current: string = offsets[0].id;
      for (const h of offsets) {
        if (h.top <= scrollY) current = h.id;
        else break;
      }

      if (current !== activeIdRef.current) {
        activeIdRef.current = current;
        setActiveId(current);
      }
    };

    // scroll, resize and column-width changes all land here, so a burst of
    // them costs one frame (and at most one re-measure).
    const flush = () => {
      rafId = null;
      if (needsMeasure) {
        needsMeasure = false;
        measure();
      }
      compute();
    };
    const schedule = (remeasure: boolean) => {
      if (remeasure) needsMeasure = true;
      if (rafId === null) rafId = requestAnimationFrame(flush);
    };
    const onScroll = () => schedule(false);
    const onResize = () => schedule(true);

    measure();
    compute();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onResize);

    // Switching the reading width moves headings without any window resize;
    // watch the column the headings live in and re-measure on a width change
    // only (a height-only change is the body growing, not headings moving).
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      const firstHeading = offsets.length > 0 ? findPageContentElementById(offsets[0].id) : null;
      const column = firstHeading?.closest('[data-reading-content]');
      if (column) {
        let lastWidth: number | null = null;
        observer = new ResizeObserver((entries) => {
          const width = entries[entries.length - 1]?.contentRect.width;
          if (width === undefined || width === lastWidth) return;
          lastWidth = width;
          schedule(true);
        });
        observer.observe(column);
      }
    }

    return () => {
      observer?.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onResize);
    };
  }, [toc]);

  return activeId;
}

/**
 * Presentational TOC list. Shared by the right-rail `PageToc` and the
 * header `PageTocMenu` so both render identical entries / indentation /
 * active highlight. `onNavigate` lets the menu close its popover when an
 * entry is clicked.
 */
export function TocList({ toc, activeId, onNavigate }: { toc: TocEntryResponse[]; activeId: string | null; onNavigate?: () => void }) {
  // Indent normalization: shallowest heading sits flush at indent 0
  // even when the page only uses h2/h3 (h1 is rendered separately).
  const minLevel = toc.reduce((min, e) => Math.min(min, e.level), 6);

  return (
    <ul className="space-y-0.5 text-sm border-l border-border/60">
      {toc.map((entry) => {
        const indent = Math.max(0, entry.level - minLevel);
        const isActive = activeId === entry.anchorId;
        // `entry.text` is the RAW heading text (inline HTML included, as
        // authored / stored). Strip the known HTML tags out at display time
        // using the SAME helper the server slugs `anchorId` from, so the
        // visible label is clean while `href`/scroll-spy keep using the
        // server-generated `anchorId` (never re-slugged here).
        const label = stripKnownHtmlTags(entry.text);
        // A reserved-range anchor has no body target (the body policy
        // drops it), so it is listed without a link rather than pointing
        // a hash at an application element.
        if (isReservedChromeId(entry.anchorId)) {
          return (
            <li key={entry.anchorId}>
              <span
                className="-ml-px block truncate border-l border-transparent py-1 pr-2 leading-snug text-muted-foreground"
                style={{ paddingLeft: `${indent * 0.75 + 0.75}rem` }}
                title={label}
              >
                {label}
              </span>
            </li>
          );
        }
        return (
          <li key={entry.anchorId}>
            <a
              href={`#${entry.anchorId}`}
              onClick={onNavigate}
              className={cn(
                'block py-1 pr-2 transition-colors leading-snug truncate',
                '-ml-px border-l',
                isActive
                  ? 'border-primary text-foreground font-medium'
                  : 'border-transparent text-muted-foreground hover:text-foreground hover:border-foreground/40',
              )}
              style={{ paddingLeft: `${indent * 0.75 + 0.75}rem` }}
              title={label}
            >
              {label}
            </a>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Right-rail TOC. Rendered as an `<aside>` inside the page-view's
 * centered `[spacer | content | toc]` flex (see `PageView`); the rail
 * column owns the responsive show/hide (visible from the 1280px
 * breakpoint up) AND the sticky positioning, so this component only owns
 * the scrollable list. Scrolling lives here rather than on the sticky
 * wrapper so a heading-heavy page scrolls its entries while the rail's
 * actions below stay pinned. Returns null below 2 entries — a
 * single-heading page has nothing worth a rail.
 */
export function PageToc({ toc, activeId }: PageTocProps) {
  if (toc.length < 2) return null;

  return (
    <aside aria-label={m['page.toc_heading']()} className="min-h-0 overflow-y-auto">
      <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wide mb-3">{m['page.toc_heading']()}</div>
      <TocList toc={toc} activeId={activeId} />
    </aside>
  );
}
