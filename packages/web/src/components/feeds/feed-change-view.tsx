'use client';

/**
 * The feed reader's view of what changed in a page since it was read: the change bar and the page body drawn from one
 * synthetic tree. Loaded by the reading screen only.
 */
import type { PageChangeViewResponse } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { UnfoldVertical } from 'lucide-react';
import { type ComponentProps, createContext, type ReactNode, type RefObject, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { changeViewRenderer } from '@/components/editor/change-view-nodes';
import { EmbeddedArtifactsDisabled } from '@/components/page-view/embedded-artifact-frame';
import { PageBody, type PageBodyRenderStatus } from '@/components/page-view/page-body';
import { Button } from '@/components/ui/button';
import { formatDistanceToNow } from '@/lib/date-utils';
import { buildChangeDisplay, buildChangeTree, type ChangeDisplayMode } from '@/lib/feed-change';
import { cn } from '@/lib/utils';

/** Which `[data-ch]` to go to: the one after the focused one, else the first one below the top bar, else the first. */
export function nextChangeIndex(current: number, count: number, firstBelow: number | null): number {
  if (current >= 0) return (current + 1) % count;
  return firstBelow !== null ? firstBelow : 0;
}

/** Scrolls the reader pane to the next change and focuses it; `false` when there is none. */
export function focusNextChange(pane: HTMLElement | null): boolean {
  if (!pane) return false;
  const changes = Array.from(pane.querySelectorAll<HTMLElement>('[data-ch]'));
  if (changes.length === 0) return false;
  const bar = (pane.querySelector<HTMLElement>('[data-reader-topbar]')?.offsetHeight ?? 0) + 20;
  const below = (element: HTMLElement) => element.getBoundingClientRect().top - pane.getBoundingClientRect().top - bar;
  const atEnd = pane.scrollTop + pane.clientHeight >= pane.scrollHeight - 4;
  const firstBelow = atEnd ? -1 : changes.findIndex((change) => below(change) > 4);
  const target =
    changes[
      nextChangeIndex(
        changes.findIndex((change) => change === document.activeElement),
        changes.length,
        firstBelow < 0 ? null : firstBelow,
      )
    ];
  pane.scrollTop += below(target);
  target.focus({ preventScroll: true });
  return true;
}

export function ChangeUnavailableNote() {
  return <p className="mb-4 text-xs text-muted-foreground">{m['feeds.change.unavailable']()}</p>;
}

const ExpandFoldContext = createContext<(id: string) => void>(() => {});

const KIND_LABEL = {
  added: () => m['feeds.change.kind_added'](),
  changed: () => m['feeds.change.kind_changed'](),
  deleted: () => m['feeds.change.kind_deleted'](),
};

/** Content that is no longer on the page: struck through, and its artifacts stay links. */
function Removed({ children }: { children: ReactNode }) {
  return (
    <EmbeddedArtifactsDisabled>
      <del className="block text-muted-foreground line-through decoration-crowi-danger [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_*]:text-muted-foreground">
        {children}
      </del>
    </EmbeddedArtifactsDisabled>
  );
}

function ChangeBlock({ kind, children }: { kind: keyof typeof KIND_LABEL; children?: ReactNode }) {
  let content = children;
  if (kind === 'deleted') {
    content = children ? <Removed>{children}</Removed> : <p className="my-0 text-xs text-muted-foreground">{m['feeds.change.deleted_placeholder']()}</p>;
  }
  return (
    <div
      data-ch=""
      tabIndex={-1}
      className={cn(
        'relative my-4 min-w-0 outline-none [&>.sr-only+*]:mt-0 [&>*:last-child]:mb-0',
        "before:absolute before:top-0.5 before:bottom-0.5 before:-left-3 before:border-l-[3px] before:content-[''] focus-visible:before:border-l-[6px] min-[46rem]:before:-left-4",
        kind === 'deleted' ? 'before:border-crowi-danger' : 'before:border-crowi-success',
        kind === 'added' && 'mt-7',
      )}
    >
      <span className="sr-only">{`${KIND_LABEL[kind]()}: `}</span>
      {content}
    </div>
  );
}

function ChangePart({ side, children }: { side: 'old' | 'new'; children?: ReactNode }) {
  return (
    <div className="my-3 min-w-0 [&>*:last-child]:mb-0">
      <p className="my-0 text-xs font-medium text-muted-foreground">{side === 'old' ? m['feeds.change.side_before']() : m['feeds.change.side_after']()}</p>
      {side === 'old' ? <Removed>{children}</Removed> : children}
    </div>
  );
}

function ChangeFold({ index }: { index: number }) {
  const expand = useContext(ExpandFoldContext);
  return (
    <button
      type="button"
      onClick={() => expand(String(index))}
      className="my-[18px] flex w-full cursor-pointer items-center gap-2 py-1.5 text-[13px] text-muted-foreground hover:text-foreground"
    >
      {/* Elements, not pseudo-elements: the CSS every screen loads is budgeted, and these classes already exist. */}
      <span className="flex-1 border-t border-dashed" aria-hidden />
      <UnfoldVertical className="size-3.5 shrink-0" aria-hidden />
      {m['feeds.change.fold.show']()}
      <span className="flex-1 border-t border-dashed" aria-hidden />
    </button>
  );
}

/** A module constant: a new map on every render would remount the body and lose focus and open state. */
const CHANGE_COMPONENTS: Record<string, unknown> = {
  'crowi-change-block': ChangeBlock,
  'crowi-change-part': ChangePart,
  'crowi-change-fold': ChangeFold,
  'crowi-change-placeholder': () => <span className="my-4 block text-xs text-muted-foreground">{m['feeds.change.old_diagram']()}</span>,
  ins: ({ children }: { children?: ReactNode }) => (
    <ins className="rounded-[2px] bg-crowi-success/10 px-0.5 py-px underline decoration-crowi-success decoration-2 underline-offset-4">{children}</ins>
  ),
  del: ({ children }: { children?: ReactNode }) => (
    <EmbeddedArtifactsDisabled>
      <del className="mr-[3px] text-muted-foreground line-through decoration-crowi-danger">{children}</del>
    </EmbeddedArtifactsDisabled>
  ),
};

const SEGMENT =
  'cursor-pointer rounded px-[11px] py-1 font-medium text-muted-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm';

export type FeedChangeViewProps = Omit<ComponentProps<typeof PageBody>, 'tree' | 'components' | 'changeView'> & {
  change: PageChangeViewResponse;
  /** When the page was last read before this visit, if it is known. */
  readAt: string | null;
  paneRef: RefObject<HTMLDivElement | null>;
  /** Whether the change bar is on screen. */
  onBarChange?: (shown: boolean) => void;
};

/** Give it a `key` of the revision: the chosen mode and the opened parts belong to one revision. */
export function FeedChangeView({ change, readAt, paneRef, onBarChange, onRenderStatus, ...bodyProps }: FeedChangeViewProps) {
  const [viewMode, setViewMode] = useState<ChangeDisplayMode>('changes_only');
  const [expandedFolds, setExpandedFolds] = useState<ReadonlySet<string>>(() => new Set());
  const [broken, setBroken] = useState(false);

  const tree = useMemo(() => buildChangeTree({ viewMode, blocks: change.blocks, expandedFolds }), [change, viewMode, expandedFolds]);
  const { changeCount } = useMemo(() => buildChangeDisplay({ viewMode: 'full', blocks: change.blocks, expandedFolds: new Set() }), [change]);
  const fallback = broken || changeCount === 0;

  useEffect(() => {
    onBarChange?.(!fallback);
    return () => onBarChange?.(false);
  }, [fallback, onBarChange]);

  const handleStatus = useCallback(
    (status: PageBodyRenderStatus) => {
      if (status === 'failed' || status === 'missing') setBroken(true);
      else onRenderStatus?.(status);
    },
    [onRenderStatus],
  );
  const expand = useCallback(
    (id: string) => {
      setExpandedFolds((previous) => new Set(previous).add(id));
      // The pressed button goes away; the pane keeps the reader's keys working.
      paneRef.current?.focus({ preventScroll: true });
    },
    [paneRef],
  );
  const show = (mode: ChangeDisplayMode) => {
    setViewMode(mode);
    if (paneRef.current) paneRef.current.scrollTop = 0;
  };

  if (fallback) {
    return (
      <>
        <ChangeUnavailableNote />
        <PageBody {...bodyProps} onRenderStatus={onRenderStatus} />
      </>
    );
  }

  return (
    <div className="min-w-0 [&_.crowi-prose>:first-child]:!mt-0 [&_.crowi-prose>section:first-child>:first-child]:!mt-0">
      <div className="mb-6 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border bg-muted py-2 pr-2 pl-3.5 text-[13px]">
        <span className="mr-auto grid min-w-0">
          <b className="font-semibold">{m['feeds.change.bar.count']({ count: changeCount })}</b>
          {readAt && <span className="text-xs text-muted-foreground">{m['feeds.change.bar.since']({ time: formatDistanceToNow(readAt) })}</span>}
        </span>
        <div role="group" aria-label={m['feeds.change.bar.mode_label']()} className="flex gap-0.5 rounded-md bg-border/60 p-[3px]">
          <button type="button" className={SEGMENT} aria-pressed={viewMode === 'changes_only'} onClick={() => show('changes_only')}>
            {m['feeds.change.bar.changes_only']()}
          </button>
          <button type="button" className={SEGMENT} aria-pressed={viewMode === 'full'} onClick={() => show('full')}>
            {m['feeds.change.bar.full']()}
          </button>
        </div>
        {viewMode === 'full' && (
          <Button type="button" variant="ghost" size="sm" className="h-9 gap-1.5 px-3 min-[46rem]:h-8" onClick={() => focusNextChange(paneRef.current)}>
            {m['feeds.change.bar.next']()}
            <kbd className="hidden rounded border border-current px-[5px] font-mono text-xs opacity-75 min-[46rem]:inline">c</kbd>
          </Button>
        )}
      </div>
      <ExpandFoldContext.Provider value={expand}>
        <PageBody {...bodyProps} tree={tree} components={CHANGE_COMPONENTS} changeView={changeViewRenderer} onRenderStatus={handleStatus} />
      </ExpandFoldContext.Provider>
    </div>
  );
}
