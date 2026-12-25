'use client';

import { memo, useCallback, useRef, useState } from 'react';
import { Maximize2 } from 'lucide-react';
import * as m from '@paraglide/messages.js';
import { mergeListClassName } from '@/components/editor/list-classnames';
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { PageContentBoundary, usePageContentOverlay } from '@/components/page-view/page-content-boundary';

type ChildrenProps = { children?: React.ReactNode; className?: unknown };

/**
 * Page-view `table` override: wraps a rendered `<table>` so it can be
 * expanded into a near-fullscreen Radix `Dialog` on top of the existing
 * horizontal-scroll wrapper (the `overflow-x-auto` div below). Modeled on
 * `RendererPresentation` (`renderer-presentation.tsx`) — a `memo`'d component
 * that owns its own `open` state — but the table itself is mounted in exactly
 * ONE place at a time (never cloned): inline while closed
 * (`{!open && table}`), inside the Dialog while open (`{open && table}`).
 * This "single mount" design is what keeps `id`/`url(#id)` references
 * inside the table subtree intact and makes any id-stripping /
 * subtree-rewriting machinery unnecessary.
 *
 * Table *identity* (guarding against an open dialog silently showing a
 * DIFFERENT logical table after a re-render swaps `hast-util-to-jsx-runtime`
 * positional keys) is NOT handled here — the page-view caller
 * (`page-content.tsx`) adds a whole-container `key={revisionId}` so a new
 * revision remounts the whole subtree and discards any stale `open` state.
 */
export const MarkdownTableFullscreen = memo(function MarkdownTableFullscreen({ children, className, ...props }: ChildrenProps) {
  const [open, setOpen] = useState(false);
  // Preserve the inline scroll wrapper's rendered height while the table is
  // hoisted into the Dialog, so removing the table from that wrapper doesn't
  // collapse it to 0px and shift surrounding layout / scroll position.
  const scrollRef = useRef<HTMLDivElement>(null);
  const [minHeight, setMinHeight] = useState<number | undefined>(undefined);
  // One-shot handoff of the inline scrollport's scrollLeft to the Dialog
  // scroll container (set in handleOpen, consumed+cleared by the dialog
  // container's callback ref below — `null` = nothing pending).
  const pendingDialogScrollLeft = useRef<number | null>(null);

  // Opening an application dialog (permission panel, confirmation, …)
  // closes this enlarged body content first; see `usePageContentOverlay`.
  const closeFromApplication = useCallback(() => {
    setOpen(false);
    setMinHeight(undefined);
  }, []);
  const { onCloseAutoFocus } = usePageContentOverlay(open, closeFromApplication);

  const table = (
    <table className={mergeListClassName('w-full border-collapse text-sm', className)} {...props}>
      {children}
    </table>
  );

  const handleOpen = (event: React.MouseEvent<HTMLButtonElement>) => {
    // Measure BEFORE opening — layout is still stable at this point.
    setMinHeight(scrollRef.current?.offsetHeight);
    // Carry the user's horizontal scroll position into the Dialog: on a
    // wide table the user expands to see MORE of the region they were
    // already looking at — resetting them to column 1 would discard that
    // context. Captured here (pre-open, scrollport still live), applied
    // once by the dialog scroll container's callback ref below, then
    // cleared so later re-renders never clobber in-dialog scrolling.
    pendingDialogScrollLeft.current = scrollRef.current?.scrollLeft ?? 0;
    // `preventDefault()` + `stopPropagation()` do DOUBLE duty:
    // (1) The open mechanism itself: the child onClick runs BEFORE Radix's
    //     Slot-side composed onClick, and that composed handler SKIPS
    //     `onOpenToggle` once `event.defaultPrevented` is set, making our
    //     `setOpen(true)` the single, deterministic open path.
    // (2) The ancestor-anchor click race: a table wrapped by `<a href>` /
    //     Next `<Link>` (or `<button>`/`<label>`) STILL renders this trigger
    //     — we no longer detect/suppress interactive ancestors (documented
    //     known limitation) — so a click would otherwise also fire native
    //     navigation / the ancestor's onClick. `preventDefault()` cancels the
    //     native navigation and `stopPropagation()` blocks the ancestor
    //     listener, so the click only opens the dialog. (The residual
    //     nested-interactive-markup a11y impurity is part of that documented
    //     limitation.)
    // On an ordinary table with no interactive ancestor both calls are
    // effectively no-ops (a `type="button"` has no default action and there
    // is no ancestor listener), so applying them unconditionally is safe.
    event.preventDefault();
    event.stopPropagation();
    setOpen(true);
  };

  return (
    <div className="group/table relative my-6">
      {/* Toolbar row: OUTSIDE the scrollport, present regardless of
          open/close. The table's own `hidden` / `aria-hidden` /
          `contenteditable` never reach here — the body policy removes them. */}
      <div className="flex justify-end">
        <Dialog
          open={open}
          onOpenChange={(next) => {
            setOpen(next);
            if (!next) setMinHeight(undefined);
          }}
        >
          <DialogTrigger asChild>
            <button
              type="button"
              onClick={handleOpen}
              aria-label={m['page.table_fullscreen_open']()}
              className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-border/60 bg-background/80 text-muted-foreground opacity-40 backdrop-blur transition-opacity hover:text-foreground hover:opacity-100 focus-visible:opacity-100 group-hover/table:opacity-100 pointer-coarse:opacity-100"
            >
              <Maximize2 className="h-4 w-4" aria-hidden="true" />
            </button>
          </DialogTrigger>
          {/* `aria-describedby={undefined}` suppresses Radix's always-set
                dangling describedby reference (no DialogDescription rendered) —
                mirrors `live-presence-row.tsx:147`. */}
          <DialogContent
            layer="content"
            aria-describedby={undefined}
            onCloseAutoFocus={onCloseAutoFocus}
            className="flex w-full max-w-[calc(100vw-2rem)] max-h-[calc(100dvh-4rem)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[calc(100vw-4rem)]"
          >
            <DialogTitle className="sr-only">{m['page.table_fullscreen_open']()}</DialogTitle>
            {/* Reserved strip for DialogContent's built-in close button
                  (`absolute top-4 right-4`): it sits above the body boundary,
                  never inside it, so no scrolled table cell can cover it. */}
            <div className="h-10 shrink-0" aria-hidden="true" />
            <PageContentBoundary kind="expanded">
              {/* The callback ref applies the carried-over scrollLeft exactly
                    once per open (inline arrow = new identity per render =
                    React re-invokes it, so the consume-and-clear guard is what
                    prevents later renders from clobbering the user's in-dialog
                    scrolling). */}
              <div
                ref={(el) => {
                  if (el && pendingDialogScrollLeft.current != null) {
                    el.scrollLeft = pendingDialogScrollLeft.current;
                    pendingDialogScrollLeft.current = null;
                  }
                }}
                className="crowi-prose min-h-0 flex-1 overflow-auto px-4 pb-4"
              >
                {open && table}
              </div>
            </PageContentBoundary>
          </DialogContent>
        </Dialog>
      </div>
      {/* Inline table: only mounted while the dialog is CLOSED. The measured
          `minHeight` keeps this wrapper from collapsing to 0px while the
          table lives in the Dialog. */}
      <div ref={scrollRef} className="overflow-x-auto" style={open ? { minHeight } : undefined}>
        {!open && table}
      </div>
    </div>
  );
});
