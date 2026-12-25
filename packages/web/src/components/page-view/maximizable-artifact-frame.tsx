'use client';

/**
 * A running artifact's frame with its maximize control, shared by the artifact page and by artifacts embedded in a
 * Markdown body: the outer iframe, the held-link confirmation and the sandbox notice.
 *
 * Maximizing restyles this same block into a viewport-filling overlay instead of moving the iframe into a dialog:
 * moving an iframe reloads it, which would drop whatever the reader did inside the artifact and, once the one-minute
 * signed URL has expired, fail to load at all. For the same reason the iframe keeps its place in the element tree in
 * every state here.
 */
import { ARTIFACT_ESCAPE_MESSAGE_TYPE } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { Fullscreen, Maximize2, Minimize2 } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArtifactNavigateConfirm, isFromArtifact, useArtifactFrameBridge } from '@/components/page-view/artifact-frame-bridge';
import { usePageContentOverlay } from '@/components/page-view/page-content-boundary';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

/**
 * How long the place in the page keeps its height after restoring. The artifact measures itself again at its inline
 * width only then, and a page that got shorter in the meantime would lose the reader's scroll position.
 */
const RESTORE_SETTLE_MS = 500;

function isForwardedEscape(data: unknown): boolean {
  return typeof data === 'object' && data !== null && (data as { type?: unknown }).type === ARTIFACT_ESCAPE_MESSAGE_TYPE;
}

export function ArtifactFrameTitle({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="min-w-0 flex-1">
      <div title={title} className="line-clamp-2 text-sm font-semibold wrap-anywhere text-foreground">
        {title}
      </div>
      {children}
    </div>
  );
}

interface MaximizableArtifactFrameProps {
  /**
   * `page`: the artifact is the page. `embedded`: it sits inside a Markdown body, whose containment traps
   * `position: fixed`, so its overlay goes to the browser's top layer.
   */
  variant: 'page' | 'embedded';
  src: string;
  title: string;
  iframeTitle: string;
  pagePath: string;
  /** Changes with every document loaded into the frame; a change replaces the iframe and nothing around it. */
  documentKey?: number;
  /** Controls shown beside the maximize button in every state. */
  actions?: ReactNode;
}

/**
 * Inline, the frame is sized to the artifact's content height once the artifact reports it (delivery appends a frame
 * bridge to every served artifact); until then — or if it never does — it keeps a fixed height and the artifact
 * scrolls inside it.
 */
export function MaximizableArtifactFrame({ variant, src, title, iframeTitle, pagePath, documentKey, actions }: MaximizableArtifactFrameProps) {
  const embedded = variant === 'embedded';
  const placeRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const { height, pending, confirmPending, dismissPending } = useArtifactFrameBridge(frameRef, pagePath, documentKey);
  const [maximized, setMaximized] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [heldHeight, setHeldHeight] = useState<number | null>(null);

  // iPhone Safari cannot put an arbitrary element into full screen; there the overlay is as far as it goes.
  const fullscreenAvailable = !embedded && typeof document !== 'undefined' && document.fullscreenEnabled === true;
  // Without the top layer an embedded frame could only cover the body's own box.
  const maximizeAvailable = !embedded || (typeof HTMLElement !== 'undefined' && 'showPopover' in HTMLElement.prototype);

  // A popover is rendered outside every ancestor's containment, transform, clipping and stacking while its element
  // stays where it is. In a layout effect, so the attribute and the overlay styles reach the screen together.
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!maximized || !embedded || !container) return;
    container.setAttribute('popover', 'manual');
    container.showPopover();
    return () => container.removeAttribute('popover');
  }, [maximized, embedded]);

  useEffect(() => {
    const onFullscreenChange = () => setFullscreen(document.fullscreenElement === containerRef.current);
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, []);

  useEffect(() => {
    if (!maximized) return;
    const root = document.documentElement;
    const previousOverflow = root.style.overflow;
    root.style.overflow = 'hidden';
    // Escape in full screen belongs to the browser, which leaves full screen
    // first; the overlay closes on the next one. Focus goes back to the
    // control that opened the overlay: on an Escape pressed inside the
    // artifact it would otherwise stay in the frame, and on one pressed on
    // the full screen control it would be dropped when that control unmounts.
    const restoreFromEscape = () => {
      if (document.fullscreenElement != null) return;
      setMaximized(false);
      toggleRef.current?.focus({ preventScroll: true });
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') restoreFromEscape();
    };
    // Keys pressed inside the artifact never reach this page; the artifact
    // forwards the Escapes it leaves unhandled instead.
    const onMessage = (event: MessageEvent) => {
      if (isFromArtifact(frameRef.current, event) && isForwardedEscape(event.data)) restoreFromEscape();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('message', onMessage);
    return () => {
      root.style.overflow = previousOverflow;
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('message', onMessage);
    };
  }, [maximized]);

  useEffect(() => {
    if (maximized || heldHeight === null) return;
    const timer = setTimeout(() => setHeldHeight(null), RESTORE_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [maximized, heldHeight]);

  // The top layer covers the application's own dialogs, so one that opens has to close the overlay.
  const close = useCallback(() => setMaximized(false), []);
  usePageContentOverlay(embedded && maximized, close);

  const toggleMaximized = () => {
    if (fullscreen) void document.exitFullscreen();
    if (!maximized) setHeldHeight(placeRef.current?.getBoundingClientRect().height ?? null);
    setMaximized(!maximized);
  };

  const toggleFullscreen = () => {
    if (fullscreen) void document.exitFullscreen();
    // A refused request (the browser's own policy) leaves the overlay as it is.
    else void containerRef.current?.requestFullscreen().catch(() => undefined);
  };

  return (
    <div ref={placeRef} style={heldHeight === null ? undefined : maximized ? { height: heldHeight } : { minHeight: heldHeight }}>
      <div
        ref={containerRef}
        role={maximized ? 'dialog' : undefined}
        aria-modal={maximized || undefined}
        aria-label={maximized ? title : undefined}
        // The size, margin, padding and border utilities undo the browser's own popover styles.
        className={cn(
          maximized
            ? 'fixed inset-0 z-50 m-0 flex h-auto w-auto flex-col overflow-hidden border-0 bg-background p-0 text-foreground'
            : !embedded && 'space-y-2',
        )}
        data-testid="artifact-running"
      >
        {/* Tab past the last control wraps to the first and back, so focus
            cannot reach the page hidden behind the overlay. The frame's own
            content is cross-origin, so its keystrokes never reach a handler
            here; these stops catch focus as it leaves the frame instead. */}
        {maximized && <span tabIndex={0} data-testid="artifact-focus-start" onFocus={() => frameRef.current?.focus()} />}
        <div
          className={cn(
            'flex',
            maximized
              ? 'shrink-0 items-center justify-end gap-1 border-b px-4 py-2'
              : embedded
                ? 'flex-wrap items-start gap-x-3 gap-y-1 border-b px-3 py-2'
                : 'items-center justify-end gap-1',
          )}
        >
          {maximized ? (
            // Not a heading element: inside a Markdown body it would take the body's heading styles.
            <div role="heading" aria-level={2} className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">
              {title}
            </div>
          ) : (
            embedded && (
              <ArtifactFrameTitle title={title}>
                <EmbeddedSandboxNotice />
              </ArtifactFrameTitle>
            )
          )}
          <div className="flex shrink-0 gap-1">
            {actions}
            {maximized && fullscreenAvailable && (
              <Button type="button" variant="ghost" size="sm" onClick={toggleFullscreen} className="text-muted-foreground hover:text-foreground">
                <Fullscreen className="mr-1 h-4 w-4" />
                {fullscreen ? m['page.artifact.exit_fullscreen']() : m['page.artifact.enter_fullscreen']()}
              </Button>
            )}
            {maximizeAvailable && (
              <Button ref={toggleRef} type="button" variant="ghost" size="sm" onClick={toggleMaximized} className="text-muted-foreground hover:text-foreground">
                {maximized ? <Minimize2 className="mr-1 h-4 w-4" /> : <Maximize2 className="mr-1 h-4 w-4" />}
                {maximized ? m['page.artifact.restore']() : m['page.artifact.maximize']()}
              </Button>
            )}
          </div>
        </div>
        {/* Maximized, the frame takes exactly the height under the title bar
            and the notice follows it inside one scroll region: a footer held at
            the bottom of the screen ate a large share of a phone's height for as
            long as the overlay stayed open. */}
        <div className={cn(maximized ? 'min-h-0 flex-1 overflow-y-auto' : !embedded && 'space-y-2')}>
          <iframe
            key={documentKey}
            ref={frameRef}
            src={src}
            title={iframeTitle}
            className={cn(
              'w-full',
              embedded && 'block border-0',
              maximized ? 'block h-full' : height === null && (embedded ? 'h-80' : 'h-[70vh] min-h-[480px]'),
            )}
            style={maximized || height === null ? undefined : { height }}
          />
          {pending && (
            <ArtifactNavigateConfirm
              pending={pending}
              onConfirm={confirmPending}
              onDismiss={dismissPending}
              className={maximized ? 'mx-4 mt-2' : embedded ? 'm-2' : undefined}
            />
          )}
          {(maximized || !embedded) && (
            <div className={cn('text-sm text-muted-foreground', maximized && 'border-t px-4 py-2')}>
              <div>{m['page.artifact.sandbox_notice_generated']()}</div>
              <div>{m['page.artifact.sandbox_notice_input_note']()}</div>
            </div>
          )}
        </div>
        {maximized && <span tabIndex={0} data-testid="artifact-focus-end" onFocus={() => toggleRef.current?.focus()} />}
      </div>
    </div>
  );
}

/** The sandbox notice as an embedded frame's header shows it, before and while the artifact runs. */
export function EmbeddedSandboxNotice() {
  return (
    <div className="text-xs text-muted-foreground">
      {m['page.artifact.sandbox_notice_generated']()} {m['page.artifact.sandbox_notice_input_note']()}
    </div>
  );
}
