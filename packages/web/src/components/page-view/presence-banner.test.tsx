import type { PresenceViewer } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { overwriteGetLocale } from '@paraglide/runtime.js';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import en from '../../../messages/en.json';
import ja from '../../../messages/ja.json';
import { matchMediaImpl } from '@/lib/test-utils/mocks';
import type { PresenceStatus, UsePresenceResult } from '@/lib/use-presence';
import { PresenceBanner } from './presence-banner';

function viewer(userId: string, overrides: Partial<PresenceViewer> = {}): PresenceViewer {
  return {
    userId,
    username: userId,
    displayName: `User ${userId}`,
    avatarUrl: null,
    isEditing: false,
    joinedAt: 1_000,
    ...overrides,
  };
}

function makePresence(
  viewers: PresenceViewer[],
  selfUserId: string | null,
  status: PresenceStatus = 'connected',
  hasViewersForConnection = true,
): UsePresenceResult {
  return { viewers, selfUserId, status, pageUpdatedSeq: { current: 0 }, hasViewersForConnection };
}

afterEach(() => {
  cleanup();
});

// ---------------------------------------------------------------------------
// PresenceBanner — default density (mobile) and compact
// ---------------------------------------------------------------------------

/** Fires the track's own filtered `transitionend` (element + property). */
function fireTrackTransitionEnd() {
  fireEvent.transitionEnd(screen.getByTestId('presence-banner-slot'), { propertyName: 'grid-template-rows' });
}

function trackClassName() {
  return screen.getByTestId('presence-banner-slot').className;
}

function cardButton() {
  return screen.queryByRole('button', { name: /viewing now|閲覧中/ });
}

/** Advances the fake clock inside `act()` — a bare `vi.advanceTimersByTime`
 * fires the `setTimeout` callback (and any `setLifecycle` it calls)
 * outside React's batching, so the resulting DOM update is not guaranteed
 * to have flushed by the time the next assertion runs. */
function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

/** Makes `useMediaQuery('(prefers-reduced-motion: reduce)')` report a match,
 * so the card takes its synchronous no-animation path. */
function mockReducedMotion() {
  return vi.spyOn(window, 'matchMedia').mockImplementation(matchMediaImpl((query) => query.includes('prefers-reduced-motion')));
}

/** Flow height the mocked card slot reports while expanded. */
const SLOT_HEIGHT = 88;

/**
 * jsdom reports an all-zero rect for every element, so the card's
 * measure-before/measure-after scroll compensation would always see a
 * zero delta. Give the slot a real geometry: `SLOT_HEIGHT` while its
 * track carries the expanded (`grid-rows-[1fr]`) class, 0 while
 * collapsed, anchored at `slotTop` px from the viewport top. Returns the
 * `window.scrollBy` spy the compensation is expected to call.
 *
 * `nativeAnchoring` models a Blink/Gecko engine that already adjusted the
 * scroll offset for the height change (WebKit — iOS Safari — does not):
 * the slot's bottom edge, i.e. the flow position of the body below it,
 * stays put and its top edge moves instead.
 */
function mockSlotGeometry(slotTop: number, { nativeAnchoring = false }: { nativeAnchoring?: boolean } = {}) {
  const scrollBy = vi.spyOn(window, 'scrollBy').mockImplementation(() => {});
  const emptyRect = { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function getRect(this: Element): DOMRect {
    const el = this as HTMLElement;
    if (el.dataset?.testid !== 'presence-banner-slot') return emptyRect;
    const height = el.className.includes('grid-rows-[1fr]') ? SLOT_HEIGHT : 0;
    const top = nativeAnchoring ? slotTop - height : slotTop;
    return { ...emptyRect, top, bottom: top + height, height, y: top } as DOMRect;
  });
  return scrollBy;
}

describe('PresenceBanner', () => {
  // The two presence shapes every lifecycle test toggles between: the
  // self-only state that collapses the card away, and the "someone else is
  // here too" state that expands it.
  const selfOnly = makePresence([viewer('me')], 'me');
  const withOther = makePresence([viewer('me'), viewer('alice')], 'me');

  beforeEach(() => {
    vi.useFakeTimers();
    overwriteGetLocale(() => 'ja');
  });

  afterEach(() => {
    act(() => {
      vi.runOnlyPendingTimers();
    });
    vi.useRealTimers();
    vi.restoreAllMocks();
    cleanup();
  });

  describe('default variant', () => {
    it('self-only collapse: does not render the card button when the only viewer is self', () => {
      render(<PresenceBanner presence={selfOnly} />);
      expect(cardButton()).toBeNull();
    });

    it('shows the card with 2 viewers (self + 1 other)', () => {
      render(<PresenceBanner presence={withOther} />);
      expect(cardButton()).toBeTruthy();
      expect(screen.getByText('2 人が現在閲覧中')).toBeTruthy();
    });

    it('shows the natural-language count for 4+ viewers, self included', () => {
      const viewers = ['me', 'a', 'b', 'c'].map((id) => viewer(id));
      render(<PresenceBanner presence={makePresence(viewers, 'me')} />);
      expect(screen.getByText('4 人が現在閲覧中')).toBeTruthy();
    });

    it('caps avatars at 3 and folds the rest into a non-interactive +N badge', () => {
      const viewers = ['me', 'a', 'b', 'c', 'd'].map((id) => viewer(id));
      render(<PresenceBanner presence={makePresence(viewers, 'me')} />);
      // +2 overflow (5 viewers - 3 shown). Decorative — no button/role.
      expect(screen.getByText('+2')).toBeTruthy();
    });

    it('renders the editing badge for a viewer with the editor open', () => {
      render(<PresenceBanner presence={makePresence([viewer('me'), viewer('alice', { isEditing: true })], 'me')} />);
      // The avatar stack is `aria-hidden` (spec: decorative — the button's
      // own accessible name is the only thing that must be announced), so
      // the badge must be looked up with `hidden: true` to opt back into
      // the aria-hidden subtree rather than asserting it is reachable via
      // the normal accessibility tree.
      const badges = screen.getAllByRole('img', { name: /.+/, hidden: true });
      expect(badges.some((b) => /User alice/.test(b.getAttribute('aria-label') ?? ''))).toBe(true);
    });

    it('renders the ja count text by default and the en count text under the en locale', () => {
      const { unmount } = render(<PresenceBanner presence={withOther} />);
      expect(screen.getByText('2 人が現在閲覧中')).toBeTruthy();
      unmount();

      overwriteGetLocale(() => 'en');
      render(<PresenceBanner presence={withOther} />);
      expect(screen.getByText('2 viewing now')).toBeTruthy();
    });

    it('shows Live (color + text) when connected and this connection has received a viewers frame', () => {
      render(<PresenceBanner presence={makePresence([viewer('me'), viewer('alice')], 'me', 'connected', true)} />);
      expect(screen.getByText('Live')).toBeTruthy();
    });

    it('shows neutral "Reconnecting…" text (not Live) while reconnecting, keeping the last known viewers', () => {
      render(<PresenceBanner presence={makePresence([viewer('me'), viewer('alice')], 'me', 'reconnecting', false)} />);
      expect(cardButton()).toBeTruthy();
      expect(screen.getByText('再接続中…')).toBeTruthy();
      expect(screen.queryByText('Live')).toBeNull();
    });

    it('shows neutral "Reconnecting…" text while connecting (retry attempt) too', () => {
      render(<PresenceBanner presence={makePresence([viewer('me'), viewer('alice')], 'me', 'connecting', false)} />);
      expect(cardButton()).toBeTruthy();
      expect(screen.getByText('再接続中…')).toBeTruthy();
    });

    it('collapses (exits) on a terminal error, even with other viewers present', () => {
      const { rerender } = render(<PresenceBanner presence={makePresence([viewer('me'), viewer('alice')], 'me', 'connected', true)} />);
      expect(cardButton()).toBeTruthy();

      rerender(<PresenceBanner presence={makePresence([viewer('me'), viewer('alice')], 'me', 'error', false)} />);
      // Exit is animated (not instant) — advance past the fallback window.
      advance(300);
      expect(cardButton()).toBeNull();
    });

    it('opens the viewer Sheet on tap, listing every current viewer', () => {
      render(<PresenceBanner presence={withOther} />);
      const button = cardButton();
      if (!button) throw new Error('expected the card button to render');
      fireEvent.click(button);
      const dialog = screen.getByRole('dialog');
      expect(within(dialog).getByText('User alice')).toBeTruthy();
    });

    it('AC: false->true before the 200ms exit completes does not unmount the still-visible card (generation guard)', () => {
      const { rerender } = render(<PresenceBanner presence={withOther} />);
      expect(cardButton()).toBeTruthy();

      // Self-only — exit starts (mounted stays true, visible flips false).
      rerender(<PresenceBanner presence={selfOnly} />);
      expect(cardButton()).toBeTruthy(); // still mounted mid-exit
      expect(trackClassName()).toContain('grid-rows-[0fr]');

      // Another viewer re-joins before the exit transition would ever
      // settle (no timer advanced, no transitionend fired) — must stay
      // mounted and flip back to the expanded track size.
      rerender(<PresenceBanner presence={withOther} />);
      expect(cardButton()).toBeTruthy();
      expect(trackClassName()).toContain('grid-rows-[1fr]');

      // No stray unmount even once the ORIGINAL fallback window would
      // have elapsed.
      advance(300);
      expect(cardButton()).toBeTruthy();
    });

    it('filters transitionend by property — an unrelated property on the track does not complete the exit', () => {
      const { rerender } = render(<PresenceBanner presence={withOther} />);
      rerender(<PresenceBanner presence={selfOnly} />);
      expect(cardButton()).toBeTruthy();

      fireEvent.transitionEnd(screen.getByTestId('presence-banner-slot'), { propertyName: 'opacity' });
      expect(cardButton()).toBeTruthy(); // not unmounted by the wrong property

      // The fallback timer was not cleared by the filtered event, so the
      // exit still completes once it elapses.
      advance(300);
      expect(cardButton()).toBeNull();
    });

    it('filters transitionend by target — a bubbled transitionend from a descendant does not complete the exit', () => {
      const { rerender } = render(<PresenceBanner presence={withOther} />);
      rerender(<PresenceBanner presence={selfOnly} />);
      const button = cardButton();
      if (!button) throw new Error('expected the card button to still be mounted mid-exit');

      fireEvent.transitionEnd(button, { propertyName: 'grid-template-rows' });
      expect(cardButton()).toBeTruthy(); // target mismatch — no-op

      advance(300);
      expect(cardButton()).toBeNull();
    });

    it('completes the exit immediately on the correctly filtered transitionend, without waiting for the fallback timer', () => {
      const { rerender } = render(<PresenceBanner presence={withOther} />);
      rerender(<PresenceBanner presence={selfOnly} />);
      expect(cardButton()).toBeTruthy();

      fireTrackTransitionEnd();
      expect(cardButton()).toBeNull();
    });

    it('a fallback timer completes the exit when transitionend never fires', () => {
      const { rerender } = render(<PresenceBanner presence={withOther} />);
      rerender(<PresenceBanner presence={selfOnly} />);
      expect(cardButton()).toBeTruthy();

      advance(279);
      expect(cardButton()).toBeTruthy();
      advance(1);
      expect(cardButton()).toBeNull();
    });

    it('JS-detected reduced motion unmounts synchronously on exit, without a timer or transitionend', () => {
      const matchMediaSpy = mockReducedMotion();

      const { rerender } = render(<PresenceBanner presence={withOther} />);
      expect(cardButton()).toBeTruthy();

      rerender(<PresenceBanner presence={selfOnly} />);
      // No `vi.advanceTimersByTime` — reduced motion must unmount
      // synchronously, in the same render pass as the visibility flip.
      expect(cardButton()).toBeNull();

      matchMediaSpy.mockRestore();
    });
  });

  // The reading position the AC protects is in the BODY, which is always
  // below this slot — so the compensation must run whenever the slot's
  // height change displaces on-screen body content, INCLUDING while the
  // card itself is visible. (The earlier implementation skipped any
  // viewport-intersecting slot, which let the paragraph a reader was on
  // jump by the slot height whenever the card was partly on screen.)
  describe('default variant — reading-position compensation', () => {
    it('scrolls by the slot delta when the card enters while the reader has scrolled past it', () => {
      const scrollBy = mockSlotGeometry(-400);
      const { rerender } = render(<PresenceBanner presence={selfOnly} />);

      rerender(<PresenceBanner presence={withOther} />);
      fireTrackTransitionEnd();

      expect(scrollBy).toHaveBeenCalledWith(0, SLOT_HEIGHT);
    });

    it('scrolls back by the slot delta when the card exits', () => {
      const scrollBy = mockSlotGeometry(-400);
      const { rerender } = render(<PresenceBanner presence={withOther} />);

      rerender(<PresenceBanner presence={selfOnly} />);
      fireTrackTransitionEnd();

      expect(scrollBy).toHaveBeenCalledWith(0, -SLOT_HEIGHT);
    });

    it('compensates even when the card is only PARTLY scrolled out of view', () => {
      const scrollBy = mockSlotGeometry(-20);
      const { rerender } = render(<PresenceBanner presence={selfOnly} />);

      rerender(<PresenceBanner presence={withOther} />);
      fireTrackTransitionEnd();

      expect(scrollBy).toHaveBeenCalledWith(0, SLOT_HEIGHT);
    });

    it('compensates when the card is fully visible but body content below it is on screen', () => {
      const scrollBy = mockSlotGeometry(120);
      const { rerender } = render(<PresenceBanner presence={selfOnly} />);

      rerender(<PresenceBanner presence={withOther} />);
      fireTrackTransitionEnd();

      expect(scrollBy).toHaveBeenCalledWith(0, SLOT_HEIGHT);
    });

    it('does not scroll when the slot starts below the fold — nothing on screen moves', () => {
      // jsdom's default `window.innerHeight` is 768.
      const scrollBy = mockSlotGeometry(window.innerHeight + 40);
      const { rerender } = render(<PresenceBanner presence={selfOnly} />);

      rerender(<PresenceBanner presence={withOther} />);
      fireTrackTransitionEnd();

      expect(scrollBy).not.toHaveBeenCalled();
    });

    it('does not double-compensate when the engine already scroll-anchored the change', () => {
      const scrollBy = mockSlotGeometry(-400, { nativeAnchoring: true });
      const { rerender } = render(<PresenceBanner presence={selfOnly} />);

      rerender(<PresenceBanner presence={withOther} />);
      fireTrackTransitionEnd();

      expect(scrollBy).not.toHaveBeenCalled();
    });

    it('compensates via the fallback timer when transitionend never fires', () => {
      const scrollBy = mockSlotGeometry(-400);
      const { rerender } = render(<PresenceBanner presence={selfOnly} />);

      rerender(<PresenceBanner presence={withOther} />);
      advance(300);

      expect(scrollBy).toHaveBeenCalledWith(0, SLOT_HEIGHT);
    });

    it('does not compensate under reduced motion (the unmount is synchronous — no transition to correct)', () => {
      const scrollBy = mockSlotGeometry(-400);
      mockReducedMotion();

      const { rerender } = render(<PresenceBanner presence={withOther} />);
      rerender(<PresenceBanner presence={selfOnly} />);
      advance(300);

      expect(scrollBy).not.toHaveBeenCalled();
    });
  });

  describe('compact variant', () => {
    it('renders nothing when self-only', () => {
      const { container } = render(<PresenceBanner presence={selfOnly} variant="compact" />);
      expect(container.firstChild).toBeNull();
    });

    it('shows a Live · N trigger when connected and Live-eligible', () => {
      render(<PresenceBanner presence={makePresence([viewer('me'), viewer('alice')], 'me', 'connected', true)} variant="compact" />);
      expect(screen.getByText('Live')).toBeTruthy();
      expect(screen.getByText('2')).toBeTruthy();
    });

    it('shows a neutral N trigger (no Live text) while reconnecting', () => {
      render(<PresenceBanner presence={makePresence([viewer('me'), viewer('alice')], 'me', 'reconnecting', false)} variant="compact" />);
      expect(screen.queryByText('Live')).toBeNull();
      expect(screen.getByText('2')).toBeTruthy();
    });

    it('opens the viewer Sheet on tap', () => {
      render(<PresenceBanner presence={withOther} variant="compact" />);
      fireEvent.click(screen.getByRole('button'));
      const dialog = screen.getByRole('dialog');
      expect(within(dialog).getByText('User alice')).toBeTruthy();
    });
  });
});

// ---------------------------------------------------------------------------
// PresenceBanner — slim density (desktop) and what both densities share
// ---------------------------------------------------------------------------

/** `count` viewers, the first being self; the ids in `editing` have the editor open. */
function crowd(count: number, editing: number[] = []) {
  return Array.from({ length: count }, (_, i) => viewer(i === 0 ? 'me' : `v${i}`, { isEditing: editing.includes(i) }));
}

function presenceOf(count: number, editing: number[] = [], status: PresenceStatus = 'connected', hasFrame = true) {
  return makePresence(crowd(count, editing), 'me', status, hasFrame);
}

function slimRoot() {
  return screen.getByTestId('presence-banner-slim');
}

function slimButton() {
  return within(slimRoot()).getByRole('button');
}

function expectClasses(element: Element | null | undefined, ...classes: string[]) {
  expect(element).toBeTruthy();
  for (const name of classes) expect(element?.classList.contains(name), name).toBe(true);
}

function avatarsIn(root: HTMLElement) {
  return root.querySelectorAll('[data-slot="avatar"]');
}

function dotGroups() {
  return screen.queryAllByTestId('presence-editing-dots');
}

/** Elements named by the pencil badge's message (fallback avatar art also has `role="img"`). */
function pencilBadges() {
  return screen.queryAllByLabelText(/is editing$|は編集中です$/);
}

describe('PresenceBanner — densities', () => {
  beforeEach(() => {
    overwriteGetLocale(() => 'ja');
  });

  it('keeps the default density: 48px button, 3 avatars, 24px +N and no editing count', () => {
    render(<PresenceBanner presence={presenceOf(5, [1])} />);
    const button = screen.getByRole('button', { name: /閲覧中/ });
    expectClasses(button, 'min-h-12', 'px-4', 'py-2.5', 'rounded-xl');
    expectClasses(button.firstElementChild, '-space-x-2');
    expect(avatarsIn(button)).toHaveLength(3);
    expectClasses(avatarsIn(button)[0], 'h-6', 'w-6');
    expectClasses(screen.getByText('+2'), 'h-6', 'w-6');
    expect(screen.queryByText(/が編集中/)).toBeNull();
    expect(pencilBadges()).not.toHaveLength(0);
    expect(dotGroups()).toHaveLength(0);
  });

  it('draws the slim density: 24px button, 18px avatars, tight overlap, 12 inline and 13px text', () => {
    render(<PresenceBanner presence={presenceOf(14, [1])} density="slim" />);
    const button = slimButton();
    expectClasses(button, 'h-6', 'py-0.5', 'rounded-[8px]');
    expect(button.classList.contains('min-h-[30px]')).toBe(false);
    expect(button.classList.contains('rounded-lg')).toBe(false);
    expectClasses(button.firstElementChild, '-space-x-[3px]');

    const avatars = avatarsIn(button);
    expect(avatars).toHaveLength(12);
    for (const avatar of avatars) {
      expectClasses(avatar, 'h-[18px]', 'w-[18px]');
      expectClasses(avatar.parentElement?.parentElement, 'flex');
    }
    const more = screen.getByText('+2');
    expectClasses(more, 'h-[18px]', 'min-w-[18px]');
    expect(more.classList.contains('w-[18px]')).toBe(false);

    for (const text of ['14 人が現在閲覧中', 'Live', '・1 人が編集中']) {
      expectClasses(screen.getByText(text), 'text-[13px]', 'leading-[18px]');
    }
  });

  it('lets +N grow with the number of digits', () => {
    render(<PresenceBanner presence={presenceOf(112)} density="slim" />);
    const more = screen.getByText('+100');
    expectClasses(more, 'min-w-[18px]');
    expect(more.classList.contains('w-[18px]')).toBe(false);
  });

  it('reserves its height while alone and draws the button only with others, without a slot or divider', () => {
    const { rerender } = render(<PresenceBanner presence={presenceOf(1)} density="slim" />);
    expectClasses(slimRoot(), 'min-h-6');
    expect(within(slimRoot()).queryByRole('button')).toBeNull();
    expect(screen.queryByTestId('presence-banner-slot')).toBeNull();

    rerender(<PresenceBanner presence={presenceOf(2)} density="slim" />);
    expect(slimButton()).toBeTruthy();
    expect(screen.queryByTestId('presence-banner-slot')).toBeNull();
    expect(screen.queryByTestId('presence-banner-divider')).toBeNull();
  });

  it('keeps the default slot root collapsed into the parent spacing and hidden from md', () => {
    render(<PresenceBanner presence={presenceOf(2)} />);
    expectClasses(screen.getByTestId('presence-banner-slot'), 'mt-0!', 'md:hidden');
  });
});

describe('PresenceBanner — slim editing indicator', () => {
  beforeEach(() => {
    overwriteGetLocale(() => 'ja');
  });

  it('marks an editing viewer with three dots on the top edge instead of the pencil', () => {
    render(<PresenceBanner presence={presenceOf(2, [1])} density="slim" />);
    const [group, ...rest] = dotGroups();
    expect(rest).toHaveLength(0);
    expect(group.getAttribute('aria-hidden')).toBe('true');
    expectClasses(group, 'absolute', 'top-0', 'left-1/2', '-translate-x-1/2', 'z-10', 'gap-0.5');
    const dots = Array.from(group.children);
    expect(dots).toHaveLength(3);
    for (const [index, delay] of ['[animation-delay:0s]', '[animation-delay:0.16s]', '[animation-delay:0.32s]'].entries()) {
      expectClasses(dots[index], 'h-[3px]', 'w-[3px]', 'ring-1', 'ring-secondary', delay);
      expectClasses(dots[index], 'animate-[crowi-presence-dot_1.3s_ease-in-out_infinite]', 'motion-reduce:animate-none', 'motion-reduce:opacity-100');
    }
    // 3 dots of 3px and 2 gaps of 2px must fit within diameter minus overlap (18 - 3).
    expect(dots.length * 3 + (dots.length - 1) * 2).toBeLessThanOrEqual(15);
    expect(pencilBadges()).toHaveLength(0);
  });

  it('draws dots on both of two adjacent editing viewers, each above the avatars', () => {
    render(<PresenceBanner presence={presenceOf(3, [1, 2])} density="slim" />);
    expect(dotGroups()).toHaveLength(2);
    for (const group of dotGroups()) expectClasses(group, 'z-10');
  });

  it('draws no dots in the default density', () => {
    render(<PresenceBanner presence={presenceOf(2, [1])} />);
    expect(dotGroups()).toHaveLength(0);
  });

  it('puts the editing count right after the viewer count, without truncating it', () => {
    render(<PresenceBanner presence={presenceOf(3, [1, 2])} density="slim" />);
    const count = screen.getByText('3 人が現在閲覧中');
    const editing = screen.getByText('・2 人が編集中');
    expectClasses(editing, 'text-primary', 'shrink-0', 'whitespace-nowrap');
    expectClasses(count, 'min-w-0', 'truncate');
    expect(count.classList.contains('text-primary')).toBe(false);
    expect(count.nextElementSibling).toBe(editing);
    expectClasses(count.parentElement, 'flex', 'min-w-0', 'flex-1');
  });

  it('omits the editing count when nobody edits, and in the default density', () => {
    const { rerender } = render(<PresenceBanner presence={presenceOf(3)} density="slim" />);
    expect(screen.queryByText(/が編集中/)).toBeNull();

    rerender(<PresenceBanner presence={presenceOf(3, [1, 2])} />);
    expect(screen.queryByText(/が編集中/)).toBeNull();
  });

  it('words the editing count in English under the en locale', () => {
    overwriteGetLocale(() => 'en');
    render(<PresenceBanner presence={presenceOf(3, [1, 2])} density="slim" />);
    expect(screen.getByText('· 2 editing')).toBeTruthy();
  });

  it.each([
    ['ja', '3 人が現在閲覧中、うち 1 人が編集中、Live。閲覧者一覧を開く。', '3 人が現在閲覧中、Live。閲覧者一覧を開く。'],
    ['en', '3 viewing now, 1 editing, Live. Open viewer list.', '3 viewing now, Live. Open viewer list.'],
  ] as const)('%s: only the slim button names the number of editors', (locale, withEditing, plain) => {
    overwriteGetLocale(() => locale);
    const { rerender } = render(<PresenceBanner presence={presenceOf(3, [1])} density="slim" />);
    expect(slimButton()).toHaveAccessibleName(withEditing);

    rerender(<PresenceBanner presence={presenceOf(3, [1])} />);
    expect(screen.getByRole('button')).toHaveAccessibleName(plain);

    rerender(<PresenceBanner presence={presenceOf(3, [1])} variant="compact" />);
    expect(screen.getByRole('button')).toHaveAccessibleName(plain);
  });

  it.each([
    ['reconnecting', 'reconnecting', false],
    ['connected without a viewers frame yet', 'connected', false],
  ] as const)('hides the dots, the count and the named editors while %s', (_label, status, hasFrame) => {
    const { rerender } = render(<PresenceBanner presence={presenceOf(3, [1], status, hasFrame)} density="slim" />);
    expect(dotGroups()).toHaveLength(0);
    expect(screen.queryByText(/が編集中/)).toBeNull();
    expect(slimButton()).toHaveAccessibleName('3 人が現在閲覧中、再接続中…。閲覧者一覧を開く。');

    rerender(<PresenceBanner presence={presenceOf(3, [1])} density="slim" />);
    expect(dotGroups()).toHaveLength(1);
    expect(screen.getByText('・1 人が編集中')).toBeTruthy();
  });
});

describe('PresenceBanner — viewer list', () => {
  beforeEach(() => {
    overwriteGetLocale(() => 'ja');
  });

  it.each(['default', 'slim'] as const)('%s: opens a sheet capped at 20 viewers plus the remainder', (density) => {
    render(<PresenceBanner presence={presenceOf(25)} density={density} />);
    fireEvent.click(screen.getByRole('button', { name: /閲覧中/ }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getAllByRole('listitem')).toHaveLength(20);
    expect(within(dialog).getByText(m['page.presence_overflow']({ count: 5 }))).toBeTruthy();
  });

  /** Open the list, have everyone else leave, then let someone new join. */
  function reopensAfterEveryoneLeft(props: { variant?: 'compact'; density?: 'slim' }) {
    const { rerender, unmount } = render(<PresenceBanner presence={presenceOf(2)} {...props} />);
    fireEvent.click(screen.getByRole('button', { name: /閲覧中/ }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    rerender(<PresenceBanner presence={presenceOf(1)} {...props} />);
    rerender(<PresenceBanner presence={makePresence([viewer('me'), viewer('carol')], 'me')} {...props} />);
    const reopened = screen.queryByRole('dialog') !== null;
    unmount();
    return reopened;
  }

  it('slim: stays closed when a new viewer arrives after the others left', () => {
    expect(reopensAfterEveryoneLeft({ density: 'slim' })).toBe(false);
  });

  it('compact ignores density when it comes to closing the list', () => {
    expect(reopensAfterEveryoneLeft({ variant: 'compact', density: 'slim' })).toBe(reopensAfterEveryoneLeft({ variant: 'compact' }));
  });
});

describe('PresenceBanner — slim appears and disappears in place', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    overwriteGetLocale(() => 'ja');
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([false, true])('never animates, notifies or scrolls (reduced motion: %s)', (reducedMotion) => {
    if (reducedMotion) mockReducedMotion();
    const scrollBy = mockSlotGeometry(-400);
    const onTransitionStateChange = vi.fn();
    const banner = (count: number) => <PresenceBanner presence={presenceOf(count)} density="slim" onTransitionStateChange={onTransitionStateChange} />;

    const { rerender } = render(banner(1));
    for (const count of [2, 1]) {
      rerender(banner(count));
      expect(within(slimRoot()).queryByRole('button') !== null).toBe(count > 1);
      expect(vi.getTimerCount()).toBe(0);
    }
    advance(500);
    expect(onTransitionStateChange).not.toHaveBeenCalled();
    expect(scrollBy).not.toHaveBeenCalled();
  });
});

describe('PresenceBanner — messages', () => {
  const OLD_PREFIX = ['page.presence', 'card_'].join('_');
  const KEYS = ['viewing_now', 'live', 'reconnecting', 'aria', 'editing_count', 'aria_editing'].map((suffix) => `page.presence_banner_${suffix}`);

  it.each([
    ['ja', ja, '2 人が現在閲覧中', '再接続中…'],
    ['en', en, '2 viewing now', 'Reconnecting…'],
  ] as const)('%s: has the renamed and new keys, and no old ones', (locale, messages, count, reconnecting) => {
    for (const key of KEYS) expect((messages as Record<string, string>)[key], key).toBeTruthy();
    expect(Object.keys(messages).filter((key) => key.startsWith(OLD_PREFIX))).toEqual([]);

    overwriteGetLocale(() => locale);
    const { rerender } = render(<PresenceBanner presence={presenceOf(2)} />);
    expect(screen.getByText(count)).toBeTruthy();
    expect(screen.getByText('Live')).toBeTruthy();
    rerender(<PresenceBanner presence={presenceOf(2, [], 'reconnecting', false)} />);
    expect(screen.getByText(reconnecting)).toBeTruthy();
  });
});
