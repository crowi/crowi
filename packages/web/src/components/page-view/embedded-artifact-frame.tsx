'use client';

/**
 * An HTML artifact embedded in a Markdown body: a paragraph holding only the attachment link with the artifact
 * fragment (recognised by `embedded-artifact-paragraph.ts`) is shown as a sandboxed frame at that position.
 *
 * The running frame and its maximize control are shared with the artifact page (`maximizable-artifact-frame.tsx`).
 */
import * as m from '@paraglide/messages.js';
import { RotateCw } from 'lucide-react';
import { createContext, isValidElement, type ReactElement, type ReactNode, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { normalizeOrigin, useArtifactFrameBridge } from '@/components/page-view/artifact-frame-bridge';
import {
  ArtifactFrameShell,
  ArtifactFrameTitle,
  artifactFrameSize,
  EmbeddedSandboxNotice,
  useArtifactMaximize,
} from '@/components/page-view/maximizable-artifact-frame';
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

/** Keeps embedded artifacts below as plain links: nothing mounts and no automatic start is used up. */
export function EmbeddedArtifactsDisabled({ children }: { children: ReactNode }) {
  return <EmbeddedArtifactContext.Provider value={null}>{children}</EmbeddedArtifactContext.Provider>;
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

/**
 * The frame to show in place of a paragraph that embeds `attachmentId`, or `null` to render the paragraph as usual.
 * Keyed by attachment id because the body's own keys are positional: without it a paragraph that now names a different
 * attachment would keep showing the previous one.
 */
export function useEmbeddedArtifactParagraph(attachmentId: string, children: ReactNode): ReactElement | null {
  const context = useEmbeddedArtifactContext();
  if (!context) return null;
  const title = textContent(children).trim() || m['page.artifact.embedded_default_title']();
  return <EmbeddedArtifactBlock key={attachmentId} attachmentId={attachmentId} title={title} />;
}

interface RunningFrameProps {
  src: string;
  /** Changes with every document loaded into the frame. */
  epoch: number;
  reloading: boolean;
  title: string;
  pagePath: string;
  onReload: () => void;
}

/** Outlives a reload, which replaces only the iframe: removing the rest would close the overlay and drop the height. */
function RunningFrame({ src, epoch, reloading, title, pagePath, onReload }: RunningFrameProps) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const bridge = useArtifactFrameBridge(frameRef, pagePath, epoch);
  const overlay = useArtifactMaximize('embedded', frameRef);
  const { className, style } = artifactFrameSize('embedded', overlay.maximized, bridge.height);
  return (
    <ArtifactFrameShell
      overlay={overlay}
      bridge={bridge}
      frameRef={frameRef}
      title={title}
      actions={
        <Button type="button" variant="ghost" size="sm" disabled={reloading} onClick={onReload} className="text-muted-foreground hover:text-foreground">
          <RotateCw className="mr-1 h-4 w-4" />
          {m['page.artifact.reload']()}
        </Button>
      }
    >
      <iframe
        key={epoch}
        ref={frameRef}
        src={`/_artifact-frame?src=${encodeURIComponent(src)}`}
        title={title}
        className={cn('block border-0', className)}
        style={style}
      />
    </ArtifactFrameShell>
  );
}

type Phase =
  | { kind: 'waiting' }
  | { kind: 'held' }
  | { kind: 'minting' }
  | { kind: 'running'; url: string; epoch: number; reloading: boolean }
  | { kind: 'failed' };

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
    setPhase((current) => (current.kind === 'running' ? { ...current, reloading: true } : { kind: 'minting' }));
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
      setPhase({ kind: 'running', url, epoch, reloading: false });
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
        <RunningFrame src={phase.url} epoch={phase.epoch} reloading={phase.reloading} title={title} pagePath={pagePath} onReload={() => void run()} />
      ) : (
        <>
          <div className="border-b px-3 py-2">
            <ArtifactFrameTitle title={title}>
              <EmbeddedSandboxNotice />
            </ArtifactFrameTitle>
          </div>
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
