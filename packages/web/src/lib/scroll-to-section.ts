/**
 * RFC-0005 Phase 3 — smooth-scroll a page section into view and move
 * keyboard focus to its heading, so the comment / backlink meta-chips
 * behave as proper a11y navigation shortcuts (not just visual scrolls).
 *
 * The heading is focused with a transient `tabIndex={-1}` (programmatic
 * focus only — the element does not enter the tab order permanently),
 * and `preventScroll` lets the smooth `scrollIntoView` own the motion.
 *
 * Targets are application headings registered by ref
 * ({@link registerScrollTarget}), never looked up by document id: a page
 * body can contain a heading with any id, including these, and an
 * application shortcut must still land on the application's heading.
 */
/**
 * Keys of the in-page sections the meta-chips and notification links jump
 * to. They double as the URL hash alias (`/page#comments-heading`), which
 * stays stable for links already shared; the DOM ids of the headings
 * themselves are generated per instance.
 */
export const SCROLL_TARGETS = {
  COMMENTS: 'comments-heading',
  BACKLINKS: 'backlinks-heading',
} as const;

const registeredTargets = new Map<string, HTMLElement>();

/**
 * Register the application heading for `key`. Returns the cleanup, which
 * removes the entry only while it still points at this element, so a newer
 * registration under the same key is never removed by an older unmount.
 */
export function registerScrollTarget(key: string, element: HTMLElement): () => void {
  if (typeof window === 'undefined') return () => {};
  registeredTargets.set(key, element);
  return () => {
    if (registeredTargets.get(key) === element) registeredTargets.delete(key);
  };
}

/**
 * A ref callback that registers its element under `key` while mounted
 * (React 19 runs the returned cleanup on detach). Create it once per
 * component (`useMemo` / module scope) so React does not re-run it on
 * every render.
 */
export function scrollTargetRef(key: string): (element: HTMLElement | null) => (() => void) | undefined {
  return (element) => (element ? registerScrollTarget(key, element) : undefined);
}

function registeredTarget(key: string): HTMLElement | null {
  const element = registeredTargets.get(key);
  return element?.isConnected ? element : null;
}

/** True for a hash alias that names an application section rather than a body heading. */
export function isScrollTargetKey(value: string): boolean {
  return (Object.values(SCROLL_TARGETS) as string[]).includes(value);
}

export function scrollToSection(key: string): void {
  if (typeof document === 'undefined') return;

  const heading = registeredTarget(key);
  if (!heading) return;

  heading.scrollIntoView({ behavior: 'smooth', block: 'start' });

  // Make the heading programmatically focusable without adding it to the
  // tab order. Cleared on blur so repeated jumps stay idempotent.
  if (!heading.hasAttribute('tabindex')) {
    heading.setAttribute('tabindex', '-1');
    heading.addEventListener(
      'blur',
      () => {
        heading.removeAttribute('tabindex');
      },
      { once: true },
    );
  }
  heading.focus({ preventScroll: true });
}

/**
 * Like `scrollToSection`, but designed for the
 * "I just clicked a deep link, the target may not have rendered yet,
 * and even once it does the page is still reflowing as async sections
 * (comments, attachments, image dimensions) finish loading" case.
 *
 * 1. Try once immediately — covers the warm case where the heading is
 *    already in the DOM.
 * 2. Watch the document with a MutationObserver and re-call
 *    `scrollToSection` on every mutation, so the viewport stays
 *    anchored as the page grows under it.
 * 3. Bail out as soon as the user scrolls (wheel / touch / keyboard)
 *    so we never fight their intent.
 * 4. Otherwise self-disarm after `timeoutMs` (default 5s).
 *
 * Unlike the `useSyncExternalStore` + `hashchange` path that
 * `page-content` uses, this helper does not depend on the URL hash
 * changing — so it works for `router.push`-into-the-same-hash
 * navigations where `hashchange` never fires.
 */
export function scrollToSectionWhenReady(key: string, timeoutMs: number = 5_000): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;

  let disposed = false;
  let observer: MutationObserver | null = null;
  let settleTimeout: number | null = null;
  let safetyTimeout: number | null = null;
  // Track the heading's absolute Y so we only re-issue `scrollIntoView`
  // when the target actually moved. `html { scroll-behavior: smooth }`
  // (Tailwind `scroll-smooth`) silently upgrades every scroll call to
  // a smooth animation, and re-issuing on each mutation cancels the
  // in-flight animation and restarts it from 0 — so a chatty mutation
  // stream pins the viewport near the top.
  let lastTargetTop = Number.NaN;

  const tryScroll = () => {
    if (disposed) return;
    const target = registeredTarget(key);
    if (!target) return;
    const top = Math.round(target.getBoundingClientRect().top + window.scrollY);
    if (top === lastTargetTop) return;
    lastTargetTop = top;
    scrollToSection(key);
  };

  const stop = () => {
    if (disposed) return;
    disposed = true;
    observer?.disconnect();
    observer = null;
    if (settleTimeout !== null) window.clearTimeout(settleTimeout);
    settleTimeout = null;
    if (safetyTimeout !== null) window.clearTimeout(safetyTimeout);
    safetyTimeout = null;
  };

  // Refresh the settle timer on every mutation. 500ms of quiet ⇒ the
  // page has stopped reflowing. We intentionally do NOT listen for
  // wheel / touch / keydown — the browser already cancels an in-flight
  // smooth scroll when the user scrolls, and external listeners both
  // misfire on Trackpad inertia events that fire alongside the click
  // (killing the scroll before it ever starts) and add no behaviour
  // the browser doesn't already provide.
  const scheduleSettle = () => {
    if (settleTimeout !== null) window.clearTimeout(settleTimeout);
    settleTimeout = window.setTimeout(stop, 500);
  };

  tryScroll();
  scheduleSettle();

  observer = new MutationObserver(() => {
    tryScroll();
    scheduleSettle();
  });
  observer.observe(document.body, { childList: true, subtree: true });

  safetyTimeout = window.setTimeout(stop, timeoutMs);
}
