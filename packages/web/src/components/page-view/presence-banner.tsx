'use client';

import { Eye } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import * as m from '@paraglide/messages.js';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { applyVisibility, completeExit, createExitLifecycleState, type ExitLifecycleState } from '@/lib/presence-card-exit';
import { applyScrollCompensation, computeScrollCompensation, measureSlot, shouldCompensate, type SlotMeasurement } from '@/lib/preserve-scroll-anchor';
import { useForceCloseable } from '@/lib/use-force-closeable';
import { useMediaQuery } from '@/lib/use-media-query';
import { hasOtherViewers, type UsePresenceResult } from '@/lib/use-presence';
import { cn } from '@/lib/utils';
import { PresenceAvatarVisual, PresenceViewerList } from './live-presence-row';

/**
 * The live-presence banner of a page: who else is here, how fresh that is,
 * and a tap target that opens the viewer `Sheet`.
 *
 *   - `default` variant, `default` density — the mobile (< 768px) banner,
 *     placed after `MetaChipRow` in the expanded header. A ≥48px button
 *     with up to {@link MAX_DEFAULT_AVATARS} decorative avatars + `+N`, a
 *     self-inclusive count and a Live/Reconnecting indicator that is never
 *     color-only. Self-only collapses the whole slot (banner + divider +
 *     the margin the parent's `space-y-5` would add) through an animated
 *     `grid-template-rows` track, with an exit-lifecycle generation guard, a
 *     filtered `transitionend`, a generation-tagged fallback timer and a
 *     synchronous path for `prefers-reduced-motion` (`presence-card-exit.ts`).
 *     Off-screen enter/exit is compensated with `window.scrollBy`
 *     (`preserve-scroll-anchor.ts`).
 *   - `default` variant, `slim` density — the desktop (`md`+) banner, placed
 *     in the pre-title row. A fixed 24px button inside a root that reserves
 *     the same height while nobody else is here, so it appears and
 *     disappears in place without moving the page: no animation and no
 *     scroll compensation. Editing viewers carry blinking dots and the
 *     count of editors follows the viewer count.
 *   - `compact` variant — the short `Live · N` / neutral trigger inside the
 *     mobile sticky bar, mounted fresh whenever the bar appears.
 */

/** Inline avatars before overflow folds into a non-interactive `+N` badge. */
const MAX_DEFAULT_AVATARS = 3;
const MAX_SLIM_AVATARS = 12;

/** Matches the `duration-200` CSS class on the animated track below. */
const EXIT_TRANSITION_MS = 200;
/** Safety margin over the CSS duration for the fallback timer / settle
 * timer, in case `transitionend` never fires (backgrounded tab, an
 * ancestor going `display: none` mid-transition, etc). */
const EXIT_FALLBACK_MS = EXIT_TRANSITION_MS + 80;

/** SSR snapshot is `false` (assume motion is fine) — `useMediaQuery`
 * corrects it on hydration if the user's OS preference says otherwise. */
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

export type PresenceBannerVariant = 'default' | 'compact';
export type PresenceBannerDensity = 'default' | 'slim';

interface PresenceBannerProps {
  presence: UsePresenceResult;
  /** @default 'default' */
  variant?: PresenceBannerVariant;
  /**
   * `default` variant only, and fixed for the life of an instance.
   *
   * @default 'default'
   */
  density?: PresenceBannerDensity;
  /**
   * Force-closes the viewer Sheet while
   * `true`; see `useForceCloseable` for why a Portal-rendered overlay
   * needs this even though `PageHeader`'s placeholder already goes
   * `inert`. Meaningful for the `default` variant only: the `compact`
   * instance remounts fresh every time the sticky bar appears, so it
   * never carries stale open state across a transition.
   */
  forceClose?: boolean;
  /**
   * `default` density only — fires whenever the self-only collapse
   * enter/exit CSS transition starts (`true`) or settles (`false`), so
   * `PageHeader` can freeze `useStickyHeader`'s compact threshold to the
   * transition-start `H` for the duration (the animating slot is itself
   * part of the expanded header's flow height).
   */
  onTransitionStateChange?: (transitioning: boolean) => void;
}

export function PresenceBanner({ presence, variant = 'default', density = 'default', forceClose = false, onTransitionStateChange }: PresenceBannerProps) {
  const { viewers, selfUserId, status, hasViewersForConnection } = presence;

  // The card exits (or never shows) both when nobody else is here AND
  // when the connection has terminally errored — an auto-retry in
  // progress (`'connecting'` / `'reconnecting'`) keeps showing the last
  // known viewers in a neutral state instead (spec §"接続状態と可視性").
  const hasOthers = hasOtherViewers({ status, viewers, selfUserId });
  // `connected` alone only proves the transport handshake finished — the
  // green `Live` state also needs a viewers frame on THIS connection.
  const isLive = status === 'connected' && hasViewersForConnection;
  const statusLabel = isLive ? m['page.presence_banner_live']() : m['page.presence_banner_reconnecting']();
  const countText = m['page.presence_banner_viewing_now']({ count: viewers.length });
  const ariaLabel = m['page.presence_banner_aria']({ count: viewers.length, status: statusLabel });

  const isSlim = variant === 'default' && density === 'slim';
  // Editing flags are only shown while they are current.
  const editingCount = isSlim && isLive ? viewers.filter((v) => v.isEditing).length : 0;
  const bannerAriaLabel =
    editingCount > 0 ? m['page.presence_banner_aria_editing']({ count: viewers.length, editing: editingCount, status: statusLabel }) : ariaLabel;

  const visibleAvatars = viewers.slice(0, isSlim ? MAX_SLIM_AVATARS : MAX_DEFAULT_AVATARS);
  const overflowCount = viewers.length - visibleAvatars.length;

  // The slim instance stays mounted while nobody else is here, so an open
  // list has to be closed then or it would reopen with the next viewer.
  const [sheetOpen, setSheetOpen] = useForceCloseable(forceClose || (isSlim && !hasOthers));

  // The sheet body is identical for both variants — only the trigger
  // differs — so it is built once here and slotted into either branch.
  const viewerSheetContent = (
    <SheetContent side="bottom" aria-describedby={undefined}>
      <SheetHeader>
        <SheetTitle>{m['page.presence_sheet_title']()}</SheetTitle>
      </SheetHeader>
      <div className="max-h-[60vh] overflow-y-auto">
        <PresenceViewerList viewers={viewers} selfUserId={selfUserId} />
      </div>
    </SheetContent>
  );

  const reducedMotion = useMediaQuery(REDUCED_MOTION_QUERY);

  // --- exit-lifecycle + scroll-anchor state (default density only; kept
  // hooked up unconditionally — see rules-of-hooks — but inert for
  // `compact` and `slim`, which never render the animated track). ---
  const [lifecycle, setLifecycleState] = useState<ExitLifecycleState>(() => createExitLifecycleState(hasOthers));
  // Mirrors `lifecycle` for synchronous reads from callbacks/effects
  // (timers, the transitionend handler) — written ONLY inside
  // `setLifecycle` below (never during render, which `react-hooks/refs`
  // forbids), in lockstep with the `setLifecycleState` call, so it never
  // drifts from the rendered state.
  const lifecycleRef = useRef<ExitLifecycleState>(lifecycle);
  const setLifecycle = useCallback((next: ExitLifecycleState) => {
    lifecycleRef.current = next;
    setLifecycleState(next);
  }, []);

  const trackRef = useRef<HTMLDivElement>(null);
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const enterTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const beforeMeasurementRef = useRef<SlotMeasurement | null>(null);
  const prevHasOthersRef = useRef(hasOthers);

  const onTransitionStateChangeRef = useRef(onTransitionStateChange);
  useEffect(() => {
    onTransitionStateChangeRef.current = onTransitionStateChange;
  });
  const notifyTransitioning = useCallback((value: boolean) => {
    onTransitionStateChangeRef.current?.(value);
  }, []);

  const settleScrollCompensation = useCallback(() => {
    const el = trackRef.current;
    const before = beforeMeasurementRef.current;
    beforeMeasurementRef.current = null;
    if (!el || !before || typeof window === 'undefined') return;
    const after = measureSlot(el);
    const delta = computeScrollCompensation(before, after);
    // The slot's top edge does not move (nothing above it changes), so the
    // pre-transition `top` is the geometry the whole transition happened
    // under — no second `getBoundingClientRect` needed here.
    if (shouldCompensate(before.top, delta, window.innerHeight)) {
      applyScrollCompensation(delta);
    }
  }, []);

  // The two things that must happen exactly once at the end of every
  // transition path (fallback timer, enter timer, and the real
  // `transitionend`) — settle the scroll compensation and tell the
  // consumer the transition is over.
  const settleTransition = useCallback(() => {
    settleScrollCompensation();
    notifyTransitioning(false);
  }, [settleScrollCompensation, notifyTransitioning]);

  const clearPendingTimers = useCallback(() => {
    if (fallbackTimerRef.current !== null) {
      clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = null;
    }
    if (enterTimerRef.current !== null) {
      clearTimeout(enterTimerRef.current);
      enterTimerRef.current = null;
    }
  }, []);

  // React to `hasOthers` flips (self-only collapse toggling, or a
  // terminal `error` forcing an exit).
  useEffect(() => {
    if (isSlim) return;
    if (prevHasOthersRef.current === hasOthers) return;
    prevHasOthersRef.current = hasOthers;

    clearPendingTimers();

    const { state, scheduleFallback } = applyVisibility(lifecycleRef.current, hasOthers, reducedMotion);
    setLifecycle(state);

    if (reducedMotion) {
      // Synchronous — no CSS transition plays, nothing to settle later,
      // and no scroll compensation (spec explicitly excludes reduced
      // motion from the compensation path) — skip the measurement below
      // entirely rather than taking it and immediately discarding it.
      notifyTransitioning(false);
      return;
    }

    if (trackRef.current) {
      // t=0 of this transition — before any animation frame has run, so
      // this equals the pre-transition (settled) height. See
      // `preserve-scroll-anchor.ts`'s module doc.
      beforeMeasurementRef.current = measureSlot(trackRef.current);
    }
    notifyTransitioning(true);
    if (scheduleFallback !== null) {
      // Exiting — generation-tagged fallback, the safety net behind the
      // filtered `transitionend` handler below.
      const generation = scheduleFallback;
      fallbackTimerRef.current = setTimeout(() => {
        fallbackTimerRef.current = null;
        setLifecycle(completeExit(lifecycleRef.current, generation));
        settleTransition();
      }, EXIT_FALLBACK_MS);
    } else {
      // Entering — no unmount risk, so no generation guard is needed; a
      // plain timer (backed up by the same `transitionend` handler) is
      // enough to settle the scroll compensation and clear the freeze.
      enterTimerRef.current = setTimeout(() => {
        enterTimerRef.current = null;
        settleTransition();
      }, EXIT_FALLBACK_MS);
    }
  }, [isSlim, hasOthers, reducedMotion, clearPendingTimers, notifyTransitioning, settleTransition, setLifecycle]);

  // Unmount (page navigation) — cancel any pending timer; never settles
  // scroll compensation from here (spec: unmount is not compensated).
  useEffect(() => {
    return () => {
      clearPendingTimers();
    };
  }, [clearPendingTimers]);

  const handleTrackTransitionEnd = useCallback(
    (event: React.TransitionEvent<HTMLDivElement>) => {
      // Filtered: only the track's OWN `grid-template-rows` transition —
      // a bubbled transitionend from a descendant, or an unrelated
      // property, must never drive lifecycle/scroll-compensation logic.
      if (event.target !== trackRef.current || event.propertyName !== 'grid-template-rows') return;
      const wasExiting = fallbackTimerRef.current !== null;
      clearPendingTimers();
      if (wasExiting) {
        setLifecycle(completeExit(lifecycleRef.current, lifecycleRef.current.generation));
      }
      settleTransition();
    },
    [clearPendingTimers, settleTransition, setLifecycle],
  );

  if (variant === 'compact') {
    if (!hasOthers) return null;
    return (
      <Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
        <SheetTrigger
          className="inline-flex h-6 items-center gap-1.5 rounded-full bg-muted px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/70"
          aria-label={ariaLabel}
        >
          <span aria-hidden="true" className={cn('h-1.5 w-1.5 shrink-0 rounded-full', isLive ? 'bg-crowi-success' : 'bg-muted-foreground/50')} />
          {isLive && <span className="font-semibold text-crowi-success">{m['page.presence_banner_live']()}</span>}
          <span aria-hidden="true">·</span>
          <Eye className="h-3.5 w-3.5" aria-hidden="true" />
          {viewers.length}
        </SheetTrigger>
        {viewerSheetContent}
      </Sheet>
    );
  }

  const slimTextClass = isSlim && 'text-[13px] leading-[18px]';
  const banner = (
    <Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
      <SheetTrigger asChild>
        <button
          type="button"
          aria-label={bannerAriaLabel}
          className={cn(
            'flex w-full items-center border border-border bg-secondary text-left text-foreground transition-colors hover:bg-secondary/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
            isSlim ? 'h-6 gap-2 rounded-[8px] px-3 py-0.5' : 'min-h-12 gap-3 rounded-xl px-4 py-2.5',
          )}
        >
          <span className={cn('flex shrink-0 items-center', isSlim ? '-space-x-[3px]' : '-space-x-2')} aria-hidden="true">
            {visibleAvatars.map((viewer) => (
              // `flex` leaves no line box under the avatar, which would stretch the ring and push the avatar upwards.
              <span key={viewer.userId} className={cn('flex rounded-full ring-secondary', isSlim ? 'ring-1' : 'ring-2')}>
                <PresenceAvatarVisual
                  viewer={isSlim && !isLive ? { ...viewer, isEditing: false } : viewer}
                  avatarSize={isSlim ? '2xs' : 'sm'}
                  indicator={isSlim ? 'dots' : 'pencil'}
                />
              </span>
            ))}
            {overflowCount > 0 && (
              <span
                className={cn(
                  'flex items-center justify-center rounded-full bg-muted text-[10px] font-medium text-muted-foreground ring-secondary',
                  isSlim ? 'h-[18px] min-w-[18px] px-1 ring-1' : 'h-6 w-6 ring-2',
                )}
              >
                +{overflowCount}
              </span>
            )}
          </span>
          {isSlim ? (
            <span className="flex min-w-0 flex-1 items-center gap-1">
              <span className={cn('min-w-0 truncate font-medium', slimTextClass)}>{countText}</span>
              {editingCount > 0 && (
                <span className={cn('shrink-0 whitespace-nowrap font-medium text-primary', slimTextClass)}>
                  {m['page.presence_banner_editing_count']({ count: editingCount })}
                </span>
              )}
            </span>
          ) : (
            <span className="min-w-0 flex-1 truncate text-sm font-medium">{countText}</span>
          )}
          <span className={cn('flex shrink-0 items-center gap-1.5 font-medium', isSlim ? slimTextClass : 'text-xs')}>
            <span aria-hidden="true" className={cn('h-2 w-2 rounded-full', isLive ? 'bg-crowi-success' : 'bg-muted-foreground/50')} />
            <span className={cn(isLive ? 'text-crowi-success' : 'text-muted-foreground', slimTextClass)}>{statusLabel}</span>
          </span>
        </button>
      </SheetTrigger>
      {viewerSheetContent}
    </Sheet>
  );

  if (isSlim) {
    // The root is drawn even when alone: it reserves the banner's height in the pre-title row.
    return (
      <div className="flex min-h-6 items-center" data-testid="presence-banner-slim">
        {hasOthers && banner}
      </div>
    );
  }

  return (
    <div
      ref={trackRef}
      data-testid="presence-banner-slot"
      // `mt-0!` cancels the parent `space-y-5`'s automatic top margin for
      // this child — that margin is moved INSIDE the track (the `pt-5`
      // below) so it animates as part of the same clipped track instead
      // of appearing/disappearing as a sudden 20px jump.
      className={cn(
        'mt-0! grid md:hidden transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none',
        lifecycle.visible ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]',
      )}
      onTransitionEnd={handleTrackTransitionEnd}
    >
      <div className="min-h-0 overflow-hidden">
        {lifecycle.mounted && (
          <div className="pt-5">
            {banner}
            <div className="mt-5 border-t border-border" data-testid="presence-banner-divider" />
          </div>
        )}
      </div>
    </div>
  );
}
