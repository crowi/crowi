'use client';

/**
 * The parent side of a running artifact frame, shared by the artifact page and by artifacts embedded in a Markdown
 * body: recognising the frame's messages, sizing it to the reported height, and following its page links.
 */
import { ARTIFACT_BLOCKED_MESSAGE_TYPE, ARTIFACT_HEIGHT_MESSAGE_TYPE, type ArtifactNavigateMessage, ArtifactNavigateMessageSchema } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { useRouter } from 'next/navigation';
import { type Ref, type RefObject, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { type ArtifactNavigationTarget, resolveArtifactNavigation } from '@/lib/artifact-navigation';
import { isParentInputQuiet } from '@/lib/parent-input-clock';
import { cn } from '@/lib/utils';

export function normalizeOrigin(origin: string): string | null {
  try {
    return new URL(origin).origin;
  } catch {
    return null;
  }
}

/**
 * Past this the frame stops growing and scrolls inside instead. The height
 * comes from code the artifact's author controls, so it needs some bound.
 */
export const MAX_ARTIFACT_FRAME_HEIGHT = 100_000;

/**
 * The artifact runs on an opaque origin (its `event.origin` is "null"), so
 * the sender is recognised by window identity instead: the one frame inside
 * `/_artifact-frame`, which `frame` loads.
 */
export function isFromArtifact(frame: HTMLIFrameElement | null, event: Pick<MessageEvent, 'source'>): boolean {
  const artifactWindow = frame?.contentWindow?.frames[0];
  if (!artifactWindow) return false;
  return event.source === artifactWindow;
}

function isBlockedReport(data: unknown): boolean {
  return typeof data === 'object' && data !== null && (data as { type?: unknown }).type === ARTIFACT_BLOCKED_MESSAGE_TYPE;
}

function readReportedHeight(data: unknown): number | null {
  if (typeof data !== 'object' || data === null) return null;
  const { type, height } = data as { type?: unknown; height?: unknown };
  if (type !== ARTIFACT_HEIGHT_MESSAGE_TYPE || typeof height !== 'number' || !Number.isFinite(height) || height <= 0) return null;
  return Math.min(Math.ceil(height), MAX_ARTIFACT_FRAME_HEIGHT);
}

/**
 * Whether the reader is acting inside this artifact's frame right now. The
 * artifact's document cannot be observed from here, so this relies on two
 * parent-side facts: a transient user activation is live, and the document's
 * focus sits on the outer frame element. Either alone is not enough — an
 * arrival click or typing in a comment box leaves an activation behind, and
 * a frame that merely loaded has no focus.
 */
function isReaderActingInFrame(frame: HTMLIFrameElement | null): boolean {
  if (!frame) return false;
  if (typeof navigator === 'undefined' || navigator.userActivation?.isActive !== true) return false;
  return document.hasFocus() && document.activeElement === frame;
}

type Disposition = ArtifactNavigateMessage['disposition'];

interface PendingNavigation {
  target: ArtifactNavigationTarget;
  disposition: Disposition;
}

/**
 * Follows a resolved wiki link. The target was produced by the resolver, but
 * the same-origin, query-free shape is checked again right here because this
 * is the one place a URL leaves for the router or a new tab.
 */
function followArtifactLink(target: ArtifactNavigationTarget, disposition: Disposition, push: (href: string) => void): void {
  const url = new URL(target.href, window.location.origin);
  if (url.origin !== window.location.origin || url.search !== '') return;
  try {
    if (disposition === 'new-tab') window.open(url.href, '_blank', 'noopener');
    else push(target.href);
  } catch {
    // A refused popup or a failed route change is not reported back to the artifact.
  }
}

/**
 * Listens to the artifact inside `frameRef`. `height` is the content height it
 * last reported; `pending` is a link the reader may not have activated inside
 * the artifact (see `isParentInputQuiet`), held until the reader confirms it.
 * Links resolve against `pagePath`, the page showing the frame. A caller that replaces the iframe passes a new
 * `documentKey` with it: a link held for the old document is dropped, the height stays until the new one reports.
 * `blocked` is whether the document's policy refused something it tried to do.
 * `incomingRef` names a hidden frame loading behind the one on screen: of what it says, only its height and `blocked`
 * are kept, for when it is the one in `frameRef`.
 */
export function useArtifactFrameBridge(
  frameRef: RefObject<HTMLIFrameElement | null>,
  pagePath: string,
  documentKey?: number | string,
  incomingRef?: RefObject<HTMLIFrameElement | null>,
) {
  const router = useRouter();
  const [height, setHeight] = useState<number | null>(null);
  const [pending, setPending] = useState<PendingNavigation | null>(null);
  const [blocked, setBlocked] = useState(false);
  // The artifact reports each once, so the hidden frame's are kept until that frame is the one on screen.
  const incomingReportRef = useRef<{ source: MessageEventSource | null; height: number | null; blocked: boolean } | null>(null);

  // Registered in a layout effect so that, when the page path changes while the
  // frame stays mounted, the old listener is gone and the new one (reading the
  // new path) is in place within the same commit. Every check and the
  // navigation itself run synchronously inside the handler: nothing may sit
  // between the activation / focus check and the action it authorises.
  useLayoutEffect(() => {
    const navigate = (data: unknown) => {
      const message = ArtifactNavigateMessageSchema.safeParse(data);
      if (!message.success) return;
      const target = resolveArtifactNavigation(pagePath, message.data.href);
      if (!target) return;
      if (!isReaderActingInFrame(frameRef.current)) return;
      if (isParentInputQuiet()) followArtifactLink(target, message.data.disposition, (href) => router.push(href));
      else setPending({ target, disposition: message.data.disposition });
    };
    const onMessage = (event: MessageEvent) => {
      const reported = readReportedHeight(event.data);
      const reportsBlocked = isBlockedReport(event.data);
      if (isFromArtifact(frameRef.current, event)) {
        if (reported !== null) setHeight(reported);
        else if (reportsBlocked) setBlocked(true);
        else navigate(event.data);
      } else if ((reported !== null || reportsBlocked) && incomingRef && isFromArtifact(incomingRef.current, event)) {
        const previous = incomingReportRef.current?.source === event.source ? incomingReportRef.current : null;
        incomingReportRef.current = {
          source: event.source,
          height: reported ?? previous?.height ?? null,
          blocked: reportsBlocked || previous?.blocked === true,
        };
      }
    };
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      // A held link belongs to the document and the path this listener read.
      setPending(null);
    };
  }, [frameRef, incomingRef, pagePath, router, documentKey]);

  useLayoutEffect(() => {
    const report = incomingReportRef.current;
    const current = report && isFromArtifact(frameRef.current, report) ? report : null;
    if (current && current.height !== null) setHeight(current.height);
    setBlocked(current?.blocked === true);
    incomingReportRef.current = null;
  }, [frameRef, documentKey]);

  const confirmPending = () => {
    if (!pending) return;
    followArtifactLink(pending.target, pending.disposition, (href) => router.push(href));
    setPending(null);
  };
  const dismissPending = () => setPending(null);

  return { height, blocked, pending, confirmPending, dismissPending };
}

/** The card asking the reader to confirm a held artifact link. */
export function ArtifactNavigateConfirm({
  pending,
  onConfirm,
  onDismiss,
  className,
  ref,
}: {
  pending: PendingNavigation;
  onConfirm: () => void;
  onDismiss: () => void;
  className?: string;
  ref?: Ref<HTMLDivElement>;
}) {
  return (
    <div
      ref={ref}
      role="group"
      aria-label={m['page.artifact.navigate_confirm_label']()}
      className={cn('flex flex-wrap items-center gap-2 rounded-md border bg-muted/50 px-3 py-2 text-sm', className)}
      data-testid="artifact-navigate-confirm"
    >
      <span className="text-muted-foreground">{m['page.artifact.navigate_confirm_label']()}</span>
      <span className="min-w-0 flex-1 break-all font-medium text-foreground">{pending.target.pagePath}</span>
      <Button size="sm" onClick={onConfirm}>
        {pending.disposition === 'new-tab' ? m['page.artifact.navigate_confirm_open_new_tab']() : m['page.artifact.navigate_confirm_open']()}
      </Button>
      <Button variant="ghost" size="sm" onClick={onDismiss}>
        {m['page.artifact.navigate_confirm_dismiss']()}
      </Button>
    </div>
  );
}
