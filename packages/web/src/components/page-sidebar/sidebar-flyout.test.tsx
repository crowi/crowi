import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { matchMediaImpl } from '@/lib/test-utils/mocks';
import { SidebarFlyoutProvider, SidebarFlyoutTrigger } from './sidebar-flyout';

// The provider itself no longer reads the pathname; this keeps the modules in
// the panel's import graph from reaching for the App Router runtime.
vi.mock('next/navigation', () => ({ usePathname: () => '/some/page' }));
vi.mock('@/lib/use-feeds', () => ({ useSidebarFeeds: () => ({ data: undefined }) }));
vi.mock('@/lib/use-feed-read', () => ({ useFeedUnreadCounts: () => ({ data: undefined }) }));

// The panel's contents are covered by their own tests; this file is about
// the open/close machine, so both are stubbed down to markers.
vi.mock('./sidebar-body', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./sidebar-body')>()),
  SidebarBody: ({ path }: { path: string }) => <div data-testid="sidebar-body">{path}</div>,
}));

const openButton = () => screen.getByRole('button', { name: 'サイドバーを開く' });
const openButtons = () => screen.queryAllByRole('button', { name: 'サイドバーを開く' });
const panel = () => screen.queryByRole('dialog');
const panels = () => screen.queryAllByRole('dialog');

/** The shape every call site has: a provider somewhere above, triggers inside. */
function flyout(path = '/some/page', triggerCount = 1) {
  return (
    <SidebarFlyoutProvider path={path} enabled>
      {Array.from({ length: triggerCount }, (_, i) => (
        <SidebarFlyoutTrigger key={i} />
      ))}
    </SidebarFlyoutProvider>
  );
}

// Flipped mid-test to play the viewport widening past the rail breakpoint;
// `matchMediaImpl` re-asks on every read, so the change is picked up.
const rail = { matches: false };

beforeEach(() => {
  rail.matches = false;
  vi.spyOn(window, 'matchMedia').mockImplementation(matchMediaImpl(() => rail.matches));
  // The hover grace window is the only timer here, and every test drives it
  // with synchronous `fireEvent` / `rerender` — no `findBy` / `waitFor` that
  // a faked clock would stall.
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

/** Advance past the grace window; the timer's setState needs an act() flush. */
const settleHover = () => act(() => vi.advanceTimersByTime(500));

describe('SidebarFlyout', () => {
  it('opens on click and closes on a second click', () => {
    render(flyout());

    expect(panel()).toBeNull();
    fireEvent.click(openButton());
    expect(panel()).not.toBeNull();
    expect(screen.getByTestId('sidebar-body')).toHaveTextContent('/some/page');

    fireEvent.click(openButton());
    expect(panel()).toBeNull();
  });

  it('stays closed when the trigger merely appears under a pointer that never moved', () => {
    // Dismissing the full-screen mobile search reveals this trigger under the
    // cursor that just pressed its back button — `pointerenter` fires there
    // with no movement at all, and opening on it hands the reader a panel
    // they did not ask for.
    render(flyout());

    fireEvent.pointerEnter(openButton(), { pointerType: 'mouse' });
    fireEvent.pointerOver(openButton(), { pointerType: 'mouse' });
    expect(panel()).toBeNull();
  });

  it('opens when a mouse moves onto the trigger and retracts once the pointer leaves', () => {
    render(flyout());

    fireEvent.pointerMove(openButton(), { pointerType: 'mouse' });
    expect(panel()).not.toBeNull();

    fireEvent.pointerLeave(openButton(), { pointerType: 'mouse' });
    // Still open during the grace window — the pointer may be crossing the
    // gap towards the panel.
    expect(panel()).not.toBeNull();
    settleHover();
    expect(panel()).toBeNull();
  });

  it('keeps a hover-opened panel that the pointer moved into', () => {
    render(flyout());

    fireEvent.pointerMove(openButton(), { pointerType: 'mouse' });
    fireEvent.pointerLeave(openButton(), { pointerType: 'mouse' });
    fireEvent.pointerEnter(screen.getByRole('dialog'), { pointerType: 'mouse' });

    settleHover();
    expect(panel()).not.toBeNull();
  });

  it('does not open on touch, where the tap that follows would close it again', () => {
    render(flyout());

    fireEvent.pointerMove(openButton(), { pointerType: 'touch' });
    expect(panel()).toBeNull();

    // The tap itself still opens it.
    fireEvent.click(openButton());
    expect(panel()).not.toBeNull();
  });

  it('pins a hover-opened panel when the trigger is clicked, rather than toggling it shut', () => {
    render(flyout());

    fireEvent.pointerMove(openButton(), { pointerType: 'mouse' });
    fireEvent.click(openButton());
    expect(panel()).not.toBeNull();

    // Pinned means the pointer leaving no longer retracts it.
    fireEvent.pointerLeave(openButton(), { pointerType: 'mouse' });
    settleHover();
    expect(panel()).not.toBeNull();
  });

  it('closes on Escape', () => {
    render(flyout());

    fireEvent.click(openButton());
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(panel()).toBeNull();
  });

  it('stays open over each page a navigation lands on, following it with the tree', () => {
    // Following a link in the panel is navigating with it: the page behind
    // changes and the panel keeps its place, not just for the first hop.
    const { rerender } = render(flyout());
    fireEvent.click(openButton());

    for (const next of ['/some/other-page', '/some/third-page']) {
      rerender(flyout(next));
      expect(panel()).not.toBeNull();
      expect(screen.getByTestId('sidebar-body')).toHaveTextContent(next);
    }
  });

  it('stays open when a route change moves focus to the main landmark', () => {
    // `useRouteFocus` focuses the shell's `<main>` after every navigation.
    // That is outside this non-modal panel, which would otherwise dismiss on
    // it. The landmark is recognised by element identity through the ref.
    const mainRef = { current: null as HTMLElement | null };
    render(
      <SidebarFlyoutProvider path="/some/page" enabled mainRef={mainRef}>
        <SidebarFlyoutTrigger />
        <main ref={(el) => void (mainRef.current = el)} tabIndex={-1} data-testid="main" />
      </SidebarFlyoutProvider>,
    );
    fireEvent.click(openButton());

    act(() => screen.getByTestId('main').focus());
    expect(panel()).not.toBeNull();
  });

  // RFC-0026 §13 C-1: a body element that merely carries the landmark's old
  // fixed id is not the landmark — focus moving there dismisses the panel.
  it('closes when focus moves to a body element carrying a lookalike landmark id', () => {
    const mainRef = { current: null as HTMLElement | null };
    render(
      <SidebarFlyoutProvider path="/some/page" enabled mainRef={mainRef}>
        <SidebarFlyoutTrigger />
        <h2 id="main-content" tabIndex={-1} data-testid="lookalike">
          body heading
        </h2>
        <main ref={(el) => void (mainRef.current = el)} tabIndex={-1} />
      </SidebarFlyoutProvider>,
    );
    fireEvent.click(openButton());

    act(() => screen.getByTestId('lookalike').focus());
    expect(panel()).toBeNull();
  });

  it('still closes when focus moves somewhere else outside it', () => {
    render(
      <>
        {flyout()}
        <button type="button">elsewhere</button>
      </>,
    );
    fireEvent.click(openButton());

    act(() => screen.getByRole('button', { name: 'elsewhere' }).focus());
    expect(panel()).toBeNull();
  });

  it('does not come back open after passing through a route with no sidebar', () => {
    const { rerender } = render(flyout());
    fireEvent.click(openButton());

    rerender(
      <SidebarFlyoutProvider path="/_edit" enabled={false}>
        <SidebarFlyoutTrigger />
      </SidebarFlyoutProvider>,
    );
    rerender(flyout());
    expect(panel()).toBeNull();
  });

  it('closes when the viewport widens far enough for the rail to take over', () => {
    const { rerender } = render(flyout());

    fireEvent.click(openButton());
    expect(panel()).not.toBeNull();

    rail.matches = true;
    rerender(flyout());
    expect(panel()).toBeNull();
  });

  it('shows nothing on a route the provider disables', () => {
    render(
      <SidebarFlyoutProvider path="/some/page" enabled={false}>
        <SidebarFlyoutTrigger />
      </SidebarFlyoutProvider>,
    );

    expect(openButtons()).toHaveLength(0);
  });

  it('gives two triggers one shared panel rather than one each', () => {
    // The app header and the compact page header both carry a trigger, and
    // both are mounted while scrolled. Two panels would stack pixel-for-
    // pixel, so dismissing the visible one would leave the other behind.
    render(flyout('/some/page', 2));

    const [headerTrigger, compactTrigger] = openButtons();
    fireEvent.click(headerTrigger);
    expect(panels()).toHaveLength(1);

    // The second trigger reports the same state and closes what the first
    // opened — an outside-pointerdown on a trigger must not fight its click.
    expect(compactTrigger.getAttribute('aria-expanded')).toBe('true');
    fireEvent.pointerDown(compactTrigger);
    fireEvent.click(compactTrigger);
    expect(panels()).toHaveLength(0);
  });
});
