import type { PresenceViewer } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { PresenceStatus, UsePresenceResult } from '@/lib/use-presence';
import { LivePresenceRow, PresenceViewerList } from './live-presence-row';

// `LivePresenceRow` now takes the `usePresence` result as a prop (hoisted
// to the parent so the expanded + compact rows share one WebSocket), so
// the test feeds it presence values directly — no hook mock required.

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

describe('LivePresenceRow', () => {
  // The row wrapper always renders (it reserves a fixed height to avoid
  // layout shift); only its *content* is conditional.
  // live-presence-row is a layout-reservation div with no accessible role;
  // getByTestId is used to reach it for childElementCount checks.
  it('reserves the row but shows no content when the only viewer is the current user', () => {
    render(<LivePresenceRow presence={makePresence([viewer('me')], 'me')} />);
    expect(screen.getByTestId('live-presence-row').childElementCount).toBe(0);
  });

  it('reserves the row but shows no content when there are no viewers at all', () => {
    render(<LivePresenceRow presence={makePresence([], 'me')} />);
    expect(screen.getByTestId('live-presence-row').childElementCount).toBe(0);
  });

  it('reserves the row but shows no content when the presence WebSocket is in error state', () => {
    // Even with other viewers present, an error status hides the
    // content so the rest of the page degrades gracefully.
    render(<LivePresenceRow presence={makePresence([viewer('me'), viewer('alice')], 'me', 'error')} />);
    expect(screen.getByTestId('live-presence-row').childElementCount).toBe(0);
  });

  it('renders content in the row when another viewer is present', () => {
    render(<LivePresenceRow presence={makePresence([viewer('me'), viewer('alice')], 'me')} />);
    expect(screen.getByTestId('live-presence-row').childElementCount).toBeGreaterThan(0);
  });

  it('renders the editing badge for a viewer with the editor open', () => {
    render(<LivePresenceRow presence={makePresence([viewer('me'), viewer('alice', { isEditing: true })], 'me')} />);
    // The ✏️ corner badge carries role="img" and an aria-label with the editing
    // user's display name. BoringAvatar SVGs also have role="img" but carry no
    // accessible name, so filtering by name=/.+/ isolates the editing badges.
    const badges = screen.getAllByRole('img', { name: /.+/ });
    expect(badges.length).toBeGreaterThan(0);
    expect(badges.some((b) => /User alice/.test(b.getAttribute('aria-label') ?? ''))).toBe(true);
  });

  it('renders no editing badge when nobody is editing', () => {
    render(<LivePresenceRow presence={makePresence([viewer('me'), viewer('alice')], 'me')} />);
    // Editing badges are the only role="img" elements with an accessible name;
    // BoringAvatar SVGs have role="img" but no aria-label. When nobody edits,
    // no named img role element exists.
    expect(screen.queryAllByRole('img', { name: /.+/ })).toHaveLength(0);
  });

  it('folds surplus viewers into a [+N] overflow button', () => {
    // 5 inline avatars max → 8 viewers leaves 3 in overflow.
    const viewers = ['me', 'a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => viewer(id));
    render(<LivePresenceRow presence={makePresence(viewers, 'me')} />);
    // The overflow trigger is labelled with the hidden count.
    expect(screen.getByText('+3')).toBeTruthy();
  });

  it('does not render a [+N] button when viewers fit inline', () => {
    const viewers = ['me', 'a', 'b'].map((id) => viewer(id));
    render(<LivePresenceRow presence={makePresence(viewers, 'me')} />);
    expect(screen.queryByText(/^\+\d+$/)).toBeNull();
  });
});

describe('LivePresenceRow — compact bar strip', () => {
  const editors = [viewer('me'), viewer('alice', { isEditing: true })];

  it('reserves the compact height and draws no label', () => {
    render(<LivePresenceRow presence={makePresence(editors, 'me')} />);
    const row = screen.getByTestId('live-presence-row');
    for (const name of ['min-h-6', 'md:min-h-5']) expect(row.classList.contains(name)).toBe(true);
    expect(row.classList.contains('min-h-7')).toBe(false);
    expect(within(row).queryByText(/閲覧中|Viewing/)).toBeNull();
  });

  it('opens the [+N] popover with the folded viewers', () => {
    const viewers = ['me', 'a', 'b', 'c', 'd', 'e'].map((id) => viewer(id));
    render(<LivePresenceRow presence={makePresence(viewers, 'me')} />);
    fireEvent.click(screen.getByText('+1'));
    expect(screen.getByText('User e')).toBeTruthy();
  });

  it.each([
    ['row', <LivePresenceRow key="row" presence={makePresence(editors, 'me')} />],
    ['viewer list', <PresenceViewerList key="list" viewers={editors} selfUserId="me" />],
  ])('%s: keeps 24px avatars with the pencil badge and no dots', (_label, ui) => {
    const { container } = render(ui);
    for (const avatar of container.querySelectorAll('[data-slot="avatar"]')) {
      for (const name of ['h-6', 'w-6']) expect(avatar.classList.contains(name)).toBe(true);
    }
    expect(screen.getAllByRole('img', { name: /User alice/ }).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('presence-editing-dots')).toBeNull();
  });

  it('writes the editing label on the viewer list row', () => {
    render(<PresenceViewerList viewers={editors} selfUserId="me" />);
    expect(screen.getByText(m['page.presence_editing']())).toBeTruthy();
  });

  it.each([
    ['row', <LivePresenceRow key="row" presence={makePresence(editors, 'me')} />],
    ['viewer list', <PresenceViewerList key="list" viewers={editors} selfUserId="me" />],
  ])('%s: the avatar is a tooltip trigger naming the viewer', async (_label, ui) => {
    const { container } = render(ui);
    const trigger = container.querySelectorAll('[data-slot="avatar"]')[1].parentElement as HTMLElement;
    expect(trigger.getAttribute('data-state')).toBe('closed');
    fireEvent.focus(trigger);
    expect((await screen.findByRole('tooltip')).textContent).toContain('User alice');
  });
});
