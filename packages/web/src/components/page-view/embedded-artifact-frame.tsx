'use client';

/**
 * An HTML artifact embedded in a Markdown body: a paragraph holding only the attachment link with the artifact
 * fragment is shown as a sandboxed frame at that position. The body stays ordinary Markdown, so this detection is
 * the only thing that turns it into a frame.
 *
 * The frame sits inside the page content boundary, whose paint containment traps `position: fixed`; "open" therefore
 * uses the Fullscreen API (or just grows the frame), never an overlay, and never moves the iframe — moving it reloads
 * it, and its signed URL lives only a minute.
 */
import { parseEmbeddedArtifactHref } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { Maximize2, Minimize2, RotateCw } from 'lucide-react';
import {
  Children,
  createContext,
  isValidElement,
  type ReactElement,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { ArtifactNavigateConfirm, normalizeOrigin, useArtifactFrameBridge } from '@/components/page-view/artifact-frame-bridge';
import { usePageContentOverlay } from '@/components/page-view/page-content-boundary';
import { Button } from '@/components/ui/button';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { useAppInfo } from '@/lib/use-app-info';
import { useMintEmbeddedArtifactUrl } from '@/lib/use-artifact-url';
import { cn } from '@/lib/utils';

/** How many frames one page view starts by itself; the rest wait for the reader. */
export const EMBEDDED_ARTIFACT_AUTO_MOUNT_LIMIT = 8;

/** A frame starts once it is this close to the viewport. */
const PRELOAD_MARGIN = '300px';

interface EmbeddedArtifactContextValue {
  pageId: string;
  pagePath: string;
  /**
   * Ids of the frame instances running because they started by themselves. A set, not a counter, so claiming twice
   * (a repeated effect) never counts twice.
   */
  autoMounts: Set<string>;
}

const EmbeddedArtifactContext = createContext<EmbeddedArtifactContextValue | null>(null);

export function EmbeddedArtifactProvider({ pageId, pagePath, children }: { pageId: string; pagePath: string; children: ReactNode }) {
  const [autoMounts] = useState(() => new Set<string>());
  const value = useMemo(() => ({ pageId, pagePath, autoMounts }), [pageId, pagePath, autoMounts]);
  return <EmbeddedArtifactContext.Provider value={value}>{children}</EmbeddedArtifactContext.Provider>;
}

/** `null` where bodies are rendered without a saved page to attach to; the link then stays a link. */
function useEmbeddedArtifactContext(): EmbeddedArtifactContextValue | null {
  return useContext(EmbeddedArtifactContext);
}

function textContent(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (isValidElement<{ children?: ReactNode; alt?: unknown }>(node)) {
    return typeof node.props.alt === 'string' ? node.props.alt : textContent(node.props.children);
  }
  return '';
}

/** Matches a paragraph whose only content (whitespace aside) is one embedded artifact link. */
export function matchEmbeddedArtifactParagraph(children: ReactNode): { attachmentId: string; title: string } | null {
  const nodes = Children.toArray(children).filter((node) => !(typeof node === 'string' && node.trim() === ''));
  if (nodes.length !== 1) return null;
  const [link] = nodes;
  if (!isValidElement<{ href?: unknown; children?: ReactNode }>(link) || typeof link.props.href !== 'string') return null;
  const parsed = parseEmbeddedArtifactHref(link.props.href);
  if (!parsed) return null;
  return { attachmentId: parsed.attachmentId, title: textContent(link.props.children).trim() || m['page.artifact.embedded_default_title']() };
}

/**
 * The frame to show in place of a body paragraph, or `null` to render the paragraph as usual. Keyed by attachment id
 * because the body's own keys are positional: without it a paragraph that now names a different attachment would
 * keep showing the previous one.
 */
export function useEmbeddedArtifactParagraph(children: ReactNode): ReactElement | null {
  const context = useEmbeddedArtifactContext();
  const match = context ? matchEmbeddedArtifactParagraph(children) : null;
  return match ? <EmbeddedArtifactBlock key={match.attachmentId} attachmentId={match.attachmentId} title={match.title} /> : null;
}

function FrameHeader({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-start gap-x-3 gap-y-1 border-b px-3 py-2">
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-semibold text-foreground">{title}</div>
        <div className="text-xs text-muted-foreground">
          {m['page.artifact.sandbox_notice_generated']()} {m['page.artifact.sandbox_notice_input_note']()}
        </div>
      </div>
      {children && <div className="flex shrink-0 gap-1">{children}</div>}
    </div>
  );
}

function RunningFrame({ src, title, pagePath, onReload }: { src: string; title: string; pagePath: string; onReload: () => void }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const { height, pending, confirmPending, dismissPending } = useArtifactFrameBridge(frameRef, pagePath);
  const [fullscreen, setFullscreen] = useState(false);
  // Where an element cannot go full screen (iPhone Safari), opening grows the frame in place instead.
  const [expanded, setExpanded] = useState(false);
  const open = fullscreen || expanded;

  useEffect(() => {
    const onFullscreenChange = () => setFullscreen(containerRef.current !== null && document.fullscreenElement === containerRef.current);
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, []);

  const close = useCallback(() => {
    if (containerRef.current !== null && document.fullscreenElement === containerRef.current) void document.exitFullscreen();
    setExpanded(false);
  }, []);
  usePageContentOverlay(open, close);

  const enlarge = () => {
    if (document.fullscreenEnabled !== true) setExpanded(true);
    else void containerRef.current?.requestFullscreen().catch(() => setExpanded(true));
  };

  return (
    <div ref={containerRef} className={cn(fullscreen && 'flex h-full flex-col bg-background')}>
      <FrameHeader title={title}>
        <Button type="button" variant="ghost" size="sm" onClick={onReload} className="text-muted-foreground hover:text-foreground">
          <RotateCw className="mr-1 h-4 w-4" />
          {m['page.artifact.reload']()}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={open ? close : enlarge} className="text-muted-foreground hover:text-foreground">
          {open ? <Minimize2 className="mr-1 h-4 w-4" /> : <Maximize2 className="mr-1 h-4 w-4" />}
          {open ? m['page.artifact.restore']() : m['page.artifact.embedded_open']()}
        </Button>
      </FrameHeader>
      <iframe
        ref={frameRef}
        src={`/_artifact-frame?src=${encodeURIComponent(src)}`}
        title={title}
        className={cn('block w-full border-0', fullscreen ? 'min-h-0 flex-1' : !expanded && height === null && 'h-80')}
        style={fullscreen ? undefined : expanded ? { height: 'calc(100dvh - 6rem)' } : height === null ? undefined : { height }}
      />
      {pending && <ArtifactNavigateConfirm pending={pending} onConfirm={confirmPending} onDismiss={dismissPending} className="m-2" />}
    </div>
  );
}

type Phase = { kind: 'waiting' } | { kind: 'held' } | { kind: 'minting' } | { kind: 'running'; url: string; epoch: number } | { kind: 'failed' };

/**
 * One embedded artifact. `waiting` until it comes near the viewport; then it mints and runs, unless the page already
 * runs its limit, in which case it is `held` until the reader asks. Every failure looks the same.
 */
export function EmbeddedArtifactBlock({ attachmentId, title }: { attachmentId: string; title: string }) {
  const context = useEmbeddedArtifactContext();
  if (!context) throw new Error('EmbeddedArtifactBlock needs an EmbeddedArtifactProvider');
  const { pageId, pagePath, autoMounts } = context;
  const instanceId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const appInfo = useAppInfo();
  const delivery = appInfo.data?.artifactDelivery;
  const deliveryEnabled = delivery?.enabled === true;
  const deliveryOrigin = delivery?.origin ?? null;
  // Known to be unavailable, as opposed to not known yet. A failed refetch keeps the last answer.
  const unavailable = delivery ? !delivery.enabled : appInfo.isError;
  const { mutateAsync, reset } = useMintEmbeddedArtifactUrl();

  const [phase, setPhase] = useState<Phase>({ kind: 'waiting' });
  const [near, setNear] = useState(false);
  const startedRef = useRef(false);
  const holdsAutoSlotRef = useRef(false);
  // A mint response applies only if no newer mint was started since.
  const epochRef = useRef(0);

  useEffect(() => {
    // Restores the slot when React replays effects on a mounted frame.
    if (holdsAutoSlotRef.current) autoMounts.add(instanceId);
    return () => {
      autoMounts.delete(instanceId);
    };
  }, [autoMounts, instanceId]);

  useEffect(() => {
    const element = containerRef.current;
    if (typeof IntersectionObserver === 'undefined' || !element) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- No way to observe proximity here, so start at once.
      setNear(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        setNear(true);
        observer.disconnect();
      },
      { rootMargin: PRELOAD_MARGIN },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const run = useCallback(async () => {
    epochRef.current += 1;
    const epoch = epochRef.current;
    setPhase({ kind: 'minting' });
    const fail = () => {
      holdsAutoSlotRef.current = false;
      autoMounts.delete(instanceId);
      setPhase({ kind: 'failed' });
    };
    try {
      const { url } = await mutateAsync({ pageId, attachmentId });
      if (epochRef.current !== epoch) return;
      const origin = normalizeOrigin(url);
      if (origin === null || deliveryOrigin === null || origin !== normalizeOrigin(deliveryOrigin)) {
        // Drops the rejected URL and its token from the mutation cache.
        reset();
        fail();
        return;
      }
      setPhase({ kind: 'running', url, epoch });
    } catch {
      if (epochRef.current === epoch) fail();
    }
  }, [mutateAsync, reset, pageId, attachmentId, deliveryOrigin, autoMounts, instanceId]);

  useEffect(() => {
    if (!near || !deliveryEnabled || startedRef.current) return;
    startedRef.current = true;
    if (autoMounts.size < EMBEDDED_ARTIFACT_AUTO_MOUNT_LIMIT) {
      holdsAutoSlotRef.current = true;
      autoMounts.add(instanceId);
      // eslint-disable-next-line react-hooks/set-state-in-effect -- Starting the mint is the external work this effect exists for.
      void run();
    } else {
      setPhase({ kind: 'held' });
    }
  }, [near, deliveryEnabled, autoMounts, instanceId, run]);

  const failed = unavailable || phase.kind === 'failed';

  return (
    <div ref={containerRef} className="my-4 overflow-hidden rounded-lg border" data-testid="embedded-artifact">
      {failed ? (
        <div className="space-y-1 px-4 py-3 text-sm">
          <p className="font-medium text-foreground">{m['page.artifact.embedded_unavailable_title']()}</p>
          <p className="text-muted-foreground">{m['page.artifact.embedded_unavailable_body']()}</p>
          <a href={`/api/attachments/${attachmentId}`} className="text-primary break-all underline underline-offset-[3px]">
            {title}
          </a>
        </div>
      ) : phase.kind === 'running' ? (
        <RunningFrame key={phase.epoch} src={phase.url} title={title} pagePath={pagePath} onReload={() => void run()} />
      ) : (
        <>
          <FrameHeader title={title} />
          {phase.kind === 'held' ? (
            <div className="flex h-32 flex-col items-center justify-center gap-2 px-4 text-center text-sm text-muted-foreground">
              <p>{m['page.artifact.embedded_held_body']()}</p>
              <Button type="button" variant="outline" size="sm" onClick={() => void run()}>
                {m['page.artifact.embedded_show']()}
              </Button>
            </div>
          ) : (
            <div className="flex h-80 items-center justify-center">
              {phase.kind === 'minting' && <LoadingSpinner message={m['page.artifact.preparing']()} className="py-0" />}
            </div>
          )}
        </>
      )}
    </div>
  );
}
