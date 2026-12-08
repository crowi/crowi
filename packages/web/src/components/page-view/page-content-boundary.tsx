'use client';

import { createContext, type ReactNode, type Ref, useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import type { HtmlSanitizationStatus } from '@/lib/use-html-sanitization-policy';
import { cn } from '@/lib/utils';

/**
 * The page body's isolation boundary (RFC-0026 §13 B-1 … B-4).
 *
 * `PageContentBoundary` is the one box every rendered body sits in: the
 * show page, history, trash, portal and user pages (through
 * `PageContent`), the editor preview, and an enlarged table or diagram.
 * Its CSS (`.crowi-content-boundary` in `globals.css`) clips paint and
 * creates its own stacking context, so nothing the body draws can reach
 * outside the box and cover the application's own controls. Application
 * controls are never rendered inside it.
 *
 * The overlay registry lets the application close a body-derived dialog
 * (table fullscreen, diagram lightbox) the moment an application dialog,
 * sheet or confirmation opens, so an old focus trap from the body never
 * outlives the application UI that replaced it.
 */

export type PageContentBoundaryKind = 'document' | 'preview' | 'expanded';

export const CONTENT_BOUNDARY_CLASS = 'crowi-content-boundary';

interface PageContentBoundaryProps {
  children: ReactNode;
  className?: string;
  kind: PageContentBoundaryKind;
  ref?: Ref<HTMLDivElement>;
  /** Exposed on the box so a browser test can tell a settled strict body from one still waiting. */
  sanitizationStatus?: HtmlSanitizationStatus;
}

export function PageContentBoundary({ children, className, kind, ref, sanitizationStatus }: PageContentBoundaryProps) {
  return (
    <div ref={ref} className={cn(CONTENT_BOUNDARY_CLASS, className)} data-crowi-content-boundary={kind} data-crowi-html-sanitization={sanitizationStatus}>
      {children}
    </div>
  );
}

/**
 * Find a body element by id, searching only inside a rendered page body —
 * `scope`, or the page's document boundary. A document-wide id lookup
 * could return an application element that happens to share the id; this
 * one cannot.
 */
export function findPageContentElementById(id: string, scope?: ParentNode | null): HTMLElement | null {
  if (typeof document === 'undefined' || id === '') return null;
  const root = scope ?? document.querySelector(`[data-crowi-content-boundary="document"]`);
  if (!root) return null;
  try {
    return root.querySelector<HTMLElement>(`[id="${id.replace(/["\\]/g, '\\$&')}"]`);
  } catch {
    // An id that cannot be written as a selector (a newline, for one) is
    // not one the body policy lets through.
    return null;
  }
}

export type PageContentOverlayCloseReason = 'application-open';

interface OverlayEntry {
  close: (reason: PageContentOverlayCloseReason) => void;
}

interface OverlayRegistry {
  register: (entry: OverlayEntry) => () => void;
  closeAll: (reason: PageContentOverlayCloseReason) => void;
}

const PageContentOverlayContext = createContext<OverlayRegistry | null>(null);

/**
 * Placed once in the authenticated app shell, above both the body and the
 * application controls. Entries are registered per mounted dialog
 * instance (never by any id string from the body) and removed on unmount.
 */
export function PageContentOverlayProvider({ children }: { children: ReactNode }) {
  const entriesRef = useRef(new Set<OverlayEntry>());
  const registry = useMemo<OverlayRegistry>(
    () => ({
      register: (entry) => {
        entriesRef.current.add(entry);
        return () => {
          entriesRef.current.delete(entry);
        };
      },
      closeAll: (reason) => {
        for (const entry of Array.from(entriesRef.current)) entry.close(reason);
      },
    }),
    [],
  );
  return <PageContentOverlayContext.Provider value={registry}>{children}</PageContentOverlayContext.Provider>;
}

/**
 * Returns a function that closes every open body-derived overlay. A no-op
 * where no provider is mounted (public and admin screens), so the generic
 * dialog primitives carry no dependency on the authenticated shell.
 */
export function useClosePageContentOverlays(): (reason?: PageContentOverlayCloseReason) => void {
  const registry = useContext(PageContentOverlayContext);
  return useCallback((reason: PageContentOverlayCloseReason = 'application-open') => registry?.closeAll(reason), [registry]);
}

/**
 * For a body-derived dialog: registers `close` while `open` is true. When
 * the application closes it to open its own UI, the returned
 * `onCloseAutoFocus` stops Radix from moving focus back to the trigger
 * inside the body, which would pull focus away from the application
 * dialog that just opened. A close by the user keeps the normal focus
 * return.
 */
export function usePageContentOverlay(open: boolean, close: () => void): { onCloseAutoFocus: (event: Event) => void } {
  const registry = useContext(PageContentOverlayContext);
  const closeRef = useRef(close);
  const closedByApplicationRef = useRef(false);

  useEffect(() => {
    closeRef.current = close;
  }, [close]);

  useEffect(() => {
    if (!open || !registry) return;
    closedByApplicationRef.current = false;
    return registry.register({
      close: (reason) => {
        closedByApplicationRef.current = reason === 'application-open';
        closeRef.current();
      },
    });
  }, [open, registry]);

  const onCloseAutoFocus = useCallback((event: Event) => {
    if (!closedByApplicationRef.current) return;
    closedByApplicationRef.current = false;
    event.preventDefault();
  }, []);

  return { onCloseAutoFocus };
}
