'use client';

import {
  ARTIFACT_ESCAPE_MESSAGE_TYPE,
  ARTIFACT_HEIGHT_MESSAGE_TYPE,
  ARTIFACT_STATE_REQUEST_MESSAGE_TYPE,
  ARTIFACT_STATE_RESTORE_MESSAGE_TYPE,
  type ArtifactNavigateMessage,
  ArtifactNavigateMessageSchema,
  type ArtifactStateMessage,
  ArtifactStateMessageSchema,
  type PageWithRevision,
} from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { Fullscreen, Maximize2, Minimize2, X } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { type ArtifactNavigationTarget, resolveArtifactNavigation } from '@/lib/artifact-navigation';
import { pageDisplayName } from '@/lib/page-path';
import { isParentInputQuiet } from '@/lib/parent-input-clock';
import { env } from '@/lib/runtime-env';
import { useAppInfo } from '@/lib/use-app-info';
import { ArtifactUrlUnavailableFailure, useMintArtifactUrl } from '@/lib/use-artifact-url';
import { cn } from '@/lib/utils';
import { isHeadNewer, pageUserDisplayName } from './live-sync-reconcile';

interface ArtifactViewProps {
  page: PageWithRevision;
}

/**
 * `unknown` covers both "app info hasn't resolved yet" and "app info failed
 * to load" — both must prevent auto-run (fail-closed: running before
 * `enabled === true` is confirmed would let a brief loading flash mint on a
 * server where delivery is actually disabled). `idle` is only ever the
 * render just before auto-run; a server without delivery reads `disabled`.
 */
type ArtifactRunState = 'unknown' | 'disabled' | 'idle' | 'minting' | 'running' | 'failed';

type ArtifactPhase = Exclude<ArtifactRunState, 'unknown' | 'disabled'>;

type FailureReason = 'delivery-disabled' | 'origin-mismatch' | 'generic';

/** How long an artifact gets to answer a state message before the swap goes on without it. */
export const ARTIFACT_STATE_TIMEOUT_MS = 500;
/** The new frame's answer once loaded; the old content is on screen meanwhile. */
export const ARTIFACT_HANDSHAKE_TIMEOUT_MS = 2_000;
export const ARTIFACT_LOAD_TIMEOUT_MS = 30_000;

export const ARTIFACT_UPDATE_NOTICE_MS = 6_000;

/** One minted delivery URL, with what the notice needs to announce it. */
interface ArtifactContent {
  url: string;
  revision: Pick<PageWithRevision['revision'], '_id' | 'createdAt'>;
  editorName: string;
}

/** A frame on screen, or loading behind the one on screen. */
interface ArtifactFrame extends ArtifactContent {
  src: string;
  /** Where the reader was in the frame this one replaces. */
  position: { x: number; y: number } | null;
  loaded: boolean;
}

function toFrame(content: ArtifactContent, state: ArtifactStateMessage | null): ArtifactFrame {
  return {
    ...content,
    src: `/_artifact-frame?src=${encodeURIComponent(`${content.url}${state?.hash ?? ''}`)}`,
    position: state && { x: state.x, y: state.y },
    loaded: false,
  };
}

function normalizeOrigin(origin: string): string | null {
  try {
    return new URL(origin).origin;
  } catch {
    return null;
  }
}

/**
 * The placeholder's fixed failure copy for a given reason. `canRetry` is
 * false only for the STATIC origin-mismatch case (a config self-
 * consistency check that fails before any run was ever attempted — see the
 * `configMismatch` call site — there is no "attempt" to retry). Every other
 * case, including a DYNAMIC origin-mismatch discovered after an actual mint
 * response, gets the ordinary "reason + retry" treatment.
 */
function FailureAlert({ reason, canRetry, onRetry }: { reason: FailureReason; canRetry: boolean; onRetry: () => void }) {
  const [title, body] =
    reason === 'delivery-disabled'
      ? [m['page.artifact.delivery_unavailable_title'](), m['page.artifact.delivery_unavailable_body']()]
      : reason === 'origin-mismatch'
        ? [m['page.artifact.origin_mismatch_title'](), m['page.artifact.origin_mismatch_body']()]
        : [m['page.artifact.mint_failed_title'](), m['page.artifact.mint_failed_body']()];
  return (
    <Alert variant="destructive">
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>
        <p>{body}</p>
        {canRetry && (
          <Button variant="outline" size="sm" onClick={onRetry}>
            {m['page.artifact.retry_button']()}
          </Button>
        )}
      </AlertDescription>
    </Alert>
  );
}

/**
 * Past this the frame stops growing and scrolls inside instead. The height
 * comes from code the artifact's author controls, so it needs some bound.
 */
const MAX_ARTIFACT_FRAME_HEIGHT = 100_000;

/**
 * The artifact runs on an opaque origin (its `event.origin` is "null"), so
 * the sender is recognised by window identity instead: the one frame inside
 * `/_artifact-frame`, which `frame` loads.
 */
function isFromArtifact(frame: HTMLIFrameElement | null, event: Pick<MessageEvent, 'source'>): boolean {
  const artifactWindow = frame?.contentWindow?.frames[0];
  if (!artifactWindow) return false;
  return event.source === artifactWindow;
}

/**
 * Posts a state message into the artifact and resolves with its answer, or
 * with null when none that passes the schema arrives in time (or `signal`
 * aborts the wait).
 */
function askArtifact(frame: HTMLIFrameElement | null, message: object, timeout: number, signal: AbortSignal): Promise<ArtifactStateMessage | null> {
  const artifactWindow = frame?.contentWindow?.frames[0];
  if (!artifactWindow) return Promise.resolve(null);
  return new Promise((resolve) => {
    const settle = (state: ArtifactStateMessage | null) => {
      clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      signal.removeEventListener('abort', onAbort);
      resolve(state);
    };
    const onAbort = () => settle(null);
    const onMessage = (event: MessageEvent) => {
      if (event.source !== artifactWindow) return;
      const state = ArtifactStateMessageSchema.safeParse(event.data);
      if (state.success) settle(state.data);
    };
    const timer = setTimeout(onAbort, timeout);
    window.addEventListener('message', onMessage);
    signal.addEventListener('abort', onAbort);
    // The artifact's origin is opaque, so there is no origin to name.
    artifactWindow.postMessage(message, '*');
  });
}

function isForwardedEscape(data: unknown): boolean {
  return typeof data === 'object' && data !== null && (data as { type?: unknown }).type === ARTIFACT_ESCAPE_MESSAGE_TYPE;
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

const NOTICE_CLASS =
  'pointer-events-auto flex w-fit max-w-full items-center gap-2 rounded-md border bg-popover px-3 py-2 text-sm text-popover-foreground shadow-lg transition-[opacity,translate] duration-200 ease-out starting:translate-y-2 starting:opacity-0 motion-reduce:transition-none';

/**
 * A running artifact: the outer iframe, the sandbox notice under it, and the
 * maximise control. Inline, the frame is sized to the artifact's content
 * height once the artifact reports it (delivery appends a frame bridge to
 * every served artifact); until then — or if it never does — it keeps a
 * fixed viewport-relative height and the artifact scrolls inside it.
 *
 * Maximising restyles this same block into a viewport-filling overlay
 * instead of moving the iframe into a dialog: moving an iframe reloads it,
 * which would drop whatever the reader did inside the artifact and, once the
 * one-minute signed URL has expired, fail to load at all.
 *
 * A newer `content` loads in a second, hidden frame that takes over once it
 * has loaded, so this block (and with it the overlay and full screen) stays.
 * Only the frame on screen is listened to.
 */
function RunningArtifact({
  content,
  stale,
  title,
  pagePath,
  updateFailed,
  onFrameFailed,
  onRetry,
}: {
  content: ArtifactContent;
  /** The page has moved past `content`; the mint for the newer revision is not done. */
  stale: boolean;
  title: string;
  pagePath: string;
  updateFailed: boolean;
  /** The frame for `content` never showed a working artifact. */
  onFrameFailed: () => void;
  onRetry: () => void;
}) {
  const router = useRouter();
  const containerRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const incomingRef = useRef<HTMLIFrameElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const [height, setHeight] = useState<number | null>(null);
  const [maximized, setMaximized] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const maximizedRef = useRef(false);

  const [shown, setShown] = useState(() => toFrame(content, null));
  const [incoming, setIncoming] = useState<ArtifactFrame | null>(null);
  // A superseded frame goes, signed URL and all, in the commit that supersedes it.
  if (incoming && (stale || incoming.url !== content.url)) setIncoming(null);
  // What the hidden frame reported: the bridge says it once, so it is kept
  // until that frame is the one on screen.
  const incomingHeightRef = useRef<{ source: MessageEventSource | null; height: number } | null>(null);
  const refocusRef = useRef(false);

  // A link the reader may not have activated inside the artifact (see
  // `isParentInputQuiet`), held until the reader confirms it.
  const [pending, setPending] = useState<PendingNavigation | null>(null);
  const [notice, setNotice] = useState<{ editorName: string; focused: boolean } | null>(null);
  const pendingRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (content.url === shown.url) return;
    const abort = new AbortController();
    void askArtifact(frameRef.current, { type: ARTIFACT_STATE_REQUEST_MESSAGE_TYPE }, ARTIFACT_STATE_TIMEOUT_MS, abort.signal).then((state) => {
      if (!abort.signal.aborted) setIncoming(toFrame(content, state));
    });
    return () => abort.abort();
  }, [content, shown.url]);

  const takeOver = useEffectEvent((frame: ArtifactFrame) => {
    refocusRef.current = document.activeElement === frameRef.current || pendingRef.current?.contains(document.activeElement) === true;
    // A held link was resolved against the content being replaced.
    setPending(null);
    if (maximizedRef.current && isHeadNewer(shown.revision, frame.revision)) {
      setNotice((previous) => ({ editorName: frame.editorName, focused: previous?.focused ?? false }));
    }
    setShown(frame);
    setIncoming(null);
  });

  const giveUp = useEffectEvent(() => {
    setIncoming(null);
    onFrameFailed();
  });

  // The hidden frame takes over only once the artifact in it answers: a frame
  // also fires `load` for an error response, which must not replace a working
  // artifact. A newer frame (or unmounting) aborts the wait for this one.
  useEffect(() => {
    if (!incoming) return;
    if (!incoming.loaded) {
      const deadline = setTimeout(giveUp, ARTIFACT_LOAD_TIMEOUT_MS);
      return () => clearTimeout(deadline);
    }
    const abort = new AbortController();
    const message = incoming.position ? { type: ARTIFACT_STATE_RESTORE_MESSAGE_TYPE, ...incoming.position } : { type: ARTIFACT_STATE_REQUEST_MESSAGE_TYPE };
    const element = incomingRef.current;
    void askArtifact(element, message, ARTIFACT_HANDSHAKE_TIMEOUT_MS, abort.signal).then((state) => {
      // The commit that supersedes a frame removes it, and can be ahead of
      // this effect's cleanup.
      if (abort.signal.aborted || !element?.isConnected) return;
      if (state) takeOver(incoming);
      else giveUp();
    });
    return () => abort.abort();
  }, [incoming]);

  useLayoutEffect(() => {
    if (refocusRef.current) frameRef.current?.focus();
    refocusRef.current = false;
    const reported = incomingHeightRef.current;
    if (reported && isFromArtifact(frameRef.current, reported)) setHeight(reported.height);
    incomingHeightRef.current = null;
  }, [shown.url]);

  useEffect(() => {
    if (!notice || notice.focused) return;
    const timer = setTimeout(() => setNotice(null), ARTIFACT_UPDATE_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);

  const dismissNotice = () => {
    setNotice(null);
    frameRef.current?.focus();
  };

  // iPhone Safari cannot put an arbitrary element into full screen; there the
  // overlay is as far as it goes.
  const fullscreenAvailable = typeof document !== 'undefined' && document.fullscreenEnabled === true;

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
      if (isFromArtifact(frameRef.current, event)) {
        if (reported !== null) setHeight(reported);
        else navigate(event.data);
      } else if (reported !== null && isFromArtifact(incomingRef.current, event)) {
        incomingHeightRef.current = { source: event.source, height: reported };
      }
    };
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      // A held link was resolved against the path this listener read.
      setPending(null);
    };
  }, [pagePath, router]);

  const confirmPending = () => {
    if (!pending) return;
    followArtifactLink(pending.target, pending.disposition, (href) => router.push(href));
    setPending(null);
  };

  useEffect(() => {
    const onFullscreenChange = () => setFullscreen(document.fullscreenElement === containerRef.current);
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, []);

  useEffect(() => {
    if (!maximized) return;
    maximizedRef.current = true;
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
      toggleRef.current?.focus();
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
      maximizedRef.current = false;
      setNotice(null);
      root.style.overflow = previousOverflow;
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('message', onMessage);
    };
  }, [maximized]);

  const toggleMaximized = () => {
    if (fullscreen) void document.exitFullscreen();
    setMaximized(!maximized);
  };

  const toggleFullscreen = () => {
    if (fullscreen) void document.exitFullscreen();
    // A refused request (the browser's own policy) leaves the overlay as it is.
    else void containerRef.current?.requestFullscreen().catch(() => undefined);
  };

  return (
    <div
      ref={containerRef}
      role={maximized ? 'dialog' : undefined}
      aria-modal={maximized || undefined}
      aria-label={maximized ? title : undefined}
      // `m-0`: the page body spaces its children with margins, and an
      // inherited margin would leave a strip of the page showing.
      className={cn(maximized ? 'fixed inset-0 z-50 m-0 flex flex-col bg-background' : 'space-y-2')}
      data-testid="artifact-running"
    >
      {/* Tab past the last control wraps to the first and back, so focus
          cannot reach the page hidden behind the overlay. The frame's own
          content is cross-origin, so its keystrokes never reach a handler
          here; these stops catch focus as it leaves the frame instead. */}
      {maximized && <span tabIndex={0} data-testid="artifact-focus-start" onFocus={() => frameRef.current?.focus()} />}
      <div className={cn('flex items-center justify-end gap-1', maximized && 'shrink-0 border-b px-4 py-2')}>
        {maximized && <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">{title}</h2>}
        {maximized && fullscreenAvailable && (
          <Button variant="ghost" size="sm" onClick={toggleFullscreen} className="text-muted-foreground hover:text-foreground">
            <Fullscreen className="mr-1 h-4 w-4" />
            {fullscreen ? m['page.artifact.exit_fullscreen']() : m['page.artifact.enter_fullscreen']()}
          </Button>
        )}
        <Button ref={toggleRef} variant="ghost" size="sm" onClick={toggleMaximized} className="text-muted-foreground hover:text-foreground">
          {maximized ? <Minimize2 className="mr-1 h-4 w-4" /> : <Maximize2 className="mr-1 h-4 w-4" />}
          {maximized ? m['page.artifact.restore']() : m['page.artifact.maximize']()}
        </Button>
      </div>
      {/* Maximized, the frame takes exactly the height under the title bar
          and the notice follows it inside one scroll region: a footer held at
          the bottom of the screen ate a large share of a phone's height for as
          long as the overlay stayed open. */}
      <div className={cn('relative', maximized ? 'min-h-0 flex-1 overflow-y-auto' : 'space-y-2')}>
        {/* Keyed by URL so that the frame taking over keeps its DOM node: a
            moved iframe reloads. */}
        {[shown, incoming].map((frame) => {
          if (!frame) return null;
          const hidden = frame !== shown;
          return (
            <iframe
              key={frame.url}
              ref={hidden ? incomingRef : frameRef}
              data-frame={hidden ? 'incoming' : 'current'}
              src={frame.src}
              title={m['page.artifact.iframe_title']()}
              aria-hidden={hidden || undefined}
              tabIndex={hidden ? -1 : undefined}
              onLoad={hidden ? () => setIncoming((current) => current && { ...current, loaded: true }) : undefined}
              // The hidden frame gets the height a freshly opened page has, so
              // a viewport-sized artifact does not grow with every update.
              className={cn(
                'w-full',
                maximized ? 'block h-full' : (hidden || height === null) && 'h-[70vh] min-h-[480px]',
                hidden && 'invisible absolute inset-x-0 top-0',
              )}
              style={hidden || maximized || height === null ? undefined : { height }}
            />
          );
        })}
        {pending && (
          <div
            ref={pendingRef}
            role="group"
            aria-label={m['page.artifact.navigate_confirm_label']()}
            className={cn('flex flex-wrap items-center gap-2 rounded-md border bg-muted/50 px-3 py-2 text-sm', maximized && 'mx-4 mt-2')}
            data-testid="artifact-navigate-confirm"
          >
            <span className="text-muted-foreground">{m['page.artifact.navigate_confirm_label']()}</span>
            <span className="min-w-0 flex-1 break-all font-medium text-foreground">{pending.target.pagePath}</span>
            <Button size="sm" onClick={confirmPending}>
              {pending.disposition === 'new-tab' ? m['page.artifact.navigate_confirm_open_new_tab']() : m['page.artifact.navigate_confirm_open']()}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setPending(null)}>
              {m['page.artifact.navigate_confirm_dismiss']()}
            </Button>
          </div>
        )}
        <div className={cn('text-sm text-muted-foreground', maximized && 'border-t px-4 py-2')}>
          <p>{m['page.artifact.sandbox_notice_generated']()}</p>
          <p>{m['page.artifact.sandbox_notice_input_note']()}</p>
        </div>
      </div>
      {/* Inside the container, the only part of the page full screen shows.
          Present before it has anything to say, so that it is announced. */}
      <div
        role="status"
        className={cn(
          maximized
            ? 'pointer-events-none absolute right-4 bottom-[max(1rem,env(safe-area-inset-bottom))] left-4 flex flex-col items-end gap-2'
            : 'empty:hidden',
        )}
      >
        {notice && maximized && (
          <div
            className={NOTICE_CLASS}
            onFocus={() => setNotice((current) => current && { ...current, focused: true })}
            onBlur={() => setNotice((current) => current && { ...current, focused: false })}
            data-testid="artifact-update-notice"
          >
            <span className="min-w-0 break-words">{m['page.live_sync_updated_by']({ name: notice.editorName })}</span>
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7 shrink-0"
              aria-label={m['page.live_sync_dismiss']()}
              title={m['page.live_sync_dismiss']()}
              onClick={dismissNotice}
            >
              <X className="h-4 w-4" />
            </Button>
          </div>
        )}
        {updateFailed && (
          <div className={NOTICE_CLASS}>
            <span className="min-w-0 break-words">{m['page.artifact.update_failed']()}</span>
            <Button
              variant="outline"
              size="sm"
              className="shrink-0"
              onClick={() => {
                frameRef.current?.focus();
                onRetry();
              }}
            >
              {m['page.artifact.retry_button']()}
            </Button>
          </div>
        )}
      </div>
      {maximized && <span tabIndex={0} data-testid="artifact-focus-end" onFocus={() => toggleRef.current?.focus()} />}
    </div>
  );
}

/**
 * The page-body renderer for an HTML artifact Revision. Mints and runs
 * automatically once artifact delivery is confirmed enabled for the
 * displayed revision (see the auto-run effect below) — `PageView` is the
 * only caller, and it chooses this component over `PageContent` purely from
 * the displayed Revision's `contentType`.
 *
 * Renders an OUTER iframe pointed at `/_artifact-frame`, an unsandboxed
 * same-origin document whose own (sandboxed) inner iframe carries the
 * signed artifact URL — see that route's module doc for why the split
 * exists. This component's own iframe carries neither `sandbox` nor
 * `referrerPolicy`: sandboxing it would make it opaque-origin and break the
 * `frame-ancestors` match the inner artifact response requires.
 */
export function ArtifactView({ page }: ArtifactViewProps) {
  const revisionId = page.revision._id;
  const appInfoQuery = useAppInfo();
  const mintMutation = useMintArtifactUrl();

  // Bumped on every mint attempt and page / revision change — a mint
  // response is only ever applied if the epoch it was issued under is still
  // current. This is strictly stronger than comparing `revisionId`: an A →
  // B → A revision round-trip leaves the revision id unchanged but must
  // still discard a stale in-flight response.
  // Only ever read/written from an effect or an event handler, never during
  // render itself (refs are not safe to touch mid-render). The
  // revision-change bump lives in its own effect (below, ref-only, no
  // `setState`) precisely so it stays out of the render-time state
  // adjustment underneath, which must stay ref-free for the same reason.
  //
  // Known residual ordering gap: the epoch bump below lands in a layout
  // effect, which runs synchronously in the SAME commit as the render-time
  // state adjustment underneath — but only once React actually
  // re-renders this component for the new `revisionId` prop. If a stale
  // mint's microtask resolved in a window BEFORE that re-render is
  // scheduled (rather than after, as it always is for this component's
  // real caller, whose revision swaps commit synchronously with no yield),
  // it would read the not-yet-bumped epoch and escape the fence. A future
  // caller that updates `page` from an async callback with an `await`
  // before the prop change should re-examine this.
  const epochRef = useRef(0);
  // Both are bound once in `MutationObserver`'s constructor, so they stay
  // referentially stable while the object `useMutation` returns does not.
  const resetMint = mintMutation.reset;
  const mintArtifactUrl = mintMutation.mutateAsync;
  useLayoutEffect(() => {
    epochRef.current += 1;
    // A URL/token minted for another revision must not stay reachable from
    // TanStack Query's MutationCache. `reset()` detaches this component's
    // observer from the mutation, and paired with `useMintArtifactUrl`'s
    // `gcTime: 0` that makes it eligible for removal from the cache
    // immediately rather than lingering for the default 5-minute gcTime.
    // `resetMint` is `MutationObserver#reset`, bound once in its
    // constructor, so it is referentially stable across renders and this
    // effect only actually fires on a page or revision change (or mount,
    // where it is a harmless no-op).
    resetMint();
  }, [page._id, revisionId, resetMint]);

  const [phase, setPhase] = useState<ArtifactPhase>('idle');
  const [content, setContent] = useState<ArtifactContent | null>(null);
  const [failureReason, setFailureReason] = useState<FailureReason>('generic');
  const [updateFailed, setUpdateFailed] = useState(false);

  const appInfoData = appInfoQuery.data;
  const enabledKnown = !appInfoQuery.isLoading && !appInfoQuery.isError && appInfoData != null;
  const deliveryEnabled = appInfoData?.artifactDelivery.enabled ?? false;
  const deliveryOrigin = appInfoData?.artifactDelivery.origin ?? null;

  // A purely static self-consistency check between what THIS replica's api
  // reported and what THIS replica's own web env is configured with —
  // independent of any mint call, so a deployment with a mismatched pair
  // never even auto-attempts a run that could only fail. (A different web
  // replica being configured differently is not detectable here — the
  // `/_artifact-frame` route's own `src` check is what closes that gap.)
  const configuredWebOrigin = env('NEXT_PUBLIC_ARTIFACT_ORIGIN') ?? (typeof window !== 'undefined' ? window.location.origin : null);
  const configMismatch =
    enabledKnown &&
    deliveryEnabled &&
    deliveryOrigin !== null &&
    configuredWebOrigin !== null &&
    normalizeOrigin(deliveryOrigin) !== normalizeOrigin(configuredWebOrigin);

  const runnable = enabledKnown && deliveryEnabled && !configMismatch;

  // React's documented "adjust state during render when a prop changes"
  // pattern: comparing the prop against a STATE mirror (never a ref) is the
  // one construct the render phase is allowed to both read AND write,
  // which is what lets this reset land in the SAME commit as the change. A
  // running artifact stays on screen across a new revision of the same page;
  // everything else starts over.
  const [seen, setSeen] = useState({ pageId: page._id, revisionId });
  if (seen.pageId !== page._id || seen.revisionId !== revisionId) {
    setSeen({ pageId: page._id, revisionId });
    setUpdateFailed(false);
    if (seen.pageId !== page._id || phase !== 'running' || !runnable) {
      setPhase('idle');
      setContent(null);
    }
  }

  let effectiveState: ArtifactRunState = phase;
  if (!enabledKnown) effectiveState = 'unknown';
  else if (phase === 'idle' && configMismatch) effectiveState = 'failed';
  else if (phase === 'idle' && !deliveryEnabled) effectiveState = 'disabled';
  const effectiveReason: FailureReason = phase === 'failed' ? failureReason : 'origin-mismatch';

  const revisedAt = page.revision.createdAt;
  const editorName = pageUserDisplayName(page.lastUpdateUser);

  /** Mints for the displayed revision. Null when a later change has made the answer moot. */
  const mint = useCallback(async (): Promise<{ content: ArtifactContent } | { failure: FailureReason } | null> => {
    epochRef.current += 1;
    const epoch = epochRef.current;
    try {
      const data = await mintArtifactUrl({ pageId: page._id, revisionId });
      if (epochRef.current !== epoch) return null;
      const mintedOrigin = normalizeOrigin(data.url);
      if (mintedOrigin === null || mintedOrigin !== deliveryOrigin) {
        // The mutation still holds this URL/token in TanStack's
        // MutationCache even though it's never rendered — discard it the
        // same way the revision-change effect does, rather than leaving it
        // reachable until some later state change happens to reset the
        // mutation.
        resetMint();
        return { failure: 'origin-mismatch' };
      }
      return { content: { url: data.url, revision: { _id: revisionId, createdAt: revisedAt }, editorName } };
    } catch (error) {
      if (epochRef.current !== epoch) return null;
      return {
        failure: error instanceof ArtifactUrlUnavailableFailure && error.reason === 'ARTIFACT_DELIVERY_NOT_CONFIGURED' ? 'delivery-disabled' : 'generic',
      };
    }
  }, [mintArtifactUrl, resetMint, page._id, revisionId, revisedAt, editorName, deliveryOrigin]);

  // No `isPending` guard: the synchronous move to `minting` is what stops a
  // second call (the button that could fire it unmounts), and a pending
  // mint from the previous revision must not block this one's.
  const handleRun = useCallback(async () => {
    setPhase('minting');
    const result = await mint();
    if (!result) return;
    if ('failure' in result) {
      setFailureReason(result.failure);
      setPhase('failed');
      return;
    }
    setContent(result.content);
    setPhase('running');
  }, [mint]);

  // A newer revision under a running artifact: the old content stays until
  // the new URL is here, and stays for good if there is none.
  const handleUpdate = useCallback(async () => {
    const result = await mint();
    if (!result) return;
    if ('content' in result) {
      setContent(result.content);
      return;
    }
    resetMint();
    if (result.failure === 'delivery-disabled') {
      setContent(null);
      setFailureReason(result.failure);
      setPhase('failed');
    } else {
      setUpdateFailed(true);
    }
  }, [mint, resetMint]);

  // `idle` is left the moment `handleRun` starts, and only a page or revision
  // switch returns to it, so this fires once per revision.
  const shouldAutoRun = effectiveState === 'idle';
  useEffect(() => {
    if (shouldAutoRun) {
      // Starting an async mint is the external work this effect exists for;
      // the synchronous `setPhase('minting')` inside is its first step, not
      // state derived from props.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      void handleRun();
    }
  }, [shouldAutoRun, handleRun]);

  const stale = content !== null && content.revision._id !== revisionId;
  const shouldUpdate = effectiveState === 'running' && runnable && stale && !updateFailed;
  useEffect(() => {
    // Every `setState` in there follows the await on the mint.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (shouldUpdate) void handleUpdate();
  }, [shouldUpdate, handleUpdate]);

  if (effectiveState === 'running' && content) {
    return (
      <RunningArtifact
        key={page._id}
        content={content}
        stale={stale}
        title={pageDisplayName(page.path) || page.path}
        pagePath={page.path}
        updateFailed={updateFailed}
        onFrameFailed={() => setUpdateFailed(true)}
        onRetry={() => {
          setUpdateFailed(false);
          // A failed frame leaves `content` current, so nothing else would
          // mint the new URL it needs.
          if (!stale) void handleUpdate();
        }}
      />
    );
  }

  // Loading app info and minting both normally resolve within a few hundred
  // ms, so they get the same bare spinner the page itself uses while
  // loading — an explanatory box here would only flash before the frame
  // replaces it.
  if ((effectiveState === 'unknown' && !appInfoQuery.isError) || effectiveState === 'idle' || effectiveState === 'minting') {
    return <LoadingSpinner message={m['page.artifact.preparing']()} />;
  }

  return (
    <div className="space-y-4 rounded-lg border p-6 text-center">
      <h3 className="font-medium">{m['page.artifact.placeholder_title']()}</h3>
      <p className="text-sm text-muted-foreground">{m['page.artifact.placeholder_body']()}</p>
      {/* Fail-closed: a failed app-info fetch stays in `unknown` and offers
          only a way to check again, never a way to run. */}
      {effectiveState === 'unknown' && (
        <Button variant="outline" size="sm" onClick={() => appInfoQuery.refetch()}>
          {m['page.artifact.retry_button']()}
        </Button>
      )}
      {effectiveState === 'disabled' && (
        <Alert>
          <AlertTitle>{m['page.artifact.delivery_unavailable_title']()}</AlertTitle>
          <AlertDescription>{m['page.artifact.delivery_unavailable_body']()}</AlertDescription>
        </Alert>
      )}
      {effectiveState === 'failed' && <FailureAlert reason={effectiveReason} canRetry={phase === 'failed'} onRetry={handleRun} />}
    </div>
  );
}
