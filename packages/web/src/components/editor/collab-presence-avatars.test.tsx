import type { PresenceViewer } from '@crowi/api-contract';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { CollabPresenceAvatars } from './collab-presence-avatars';

const viewer = (userId: string, displayName: string): PresenceViewer => ({
  userId,
  username: displayName.toLowerCase(),
  displayName,
  avatarUrl: null,
  isEditing: false,
  joinedAt: 0,
});

const shownNames = (container: HTMLElement) => [...container.querySelectorAll('[title]')].map((el) => el.getAttribute('title'));

describe('CollabPresenceAvatars', () => {
  it('presence viewers not in awareness are shown once', () => {
    const awareness = new Awareness(new Y.Doc());
    awareness.getStates().set(awareness.clientID + 1, { user: { id: 'u-alice', name: 'Alice', color: '#112233' } });
    const viewers = [viewer('u-me', 'Me'), viewer('u-alice', 'Alice'), viewer('u-bob', 'Bob'), viewer('u-bob', 'Bob')];

    const { container } = render(<CollabPresenceAvatars awareness={awareness} localClientId={awareness.clientID} viewers={viewers} selfUserId="u-me" />);

    expect(shownNames(container)).toEqual(['Alice', 'Bob']);
    expect(screen.queryByTitle('Me')).toBeNull();
    awareness.destroy();
  });

  it('shows viewers when no peer publishes awareness, and nothing when only self is present', () => {
    const only = render(<CollabPresenceAvatars awareness={null} localClientId={null} viewers={[viewer('u-bob', 'Bob')]} selfUserId="u-me" />);
    expect(shownNames(only.container)).toEqual(['Bob']);
    only.unmount();

    const alone = render(<CollabPresenceAvatars awareness={null} localClientId={null} viewers={[viewer('u-me', 'Me')]} selfUserId="u-me" />);
    expect(alone.container.firstChild).toBeNull();
  });
});
