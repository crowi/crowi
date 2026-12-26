import type { CollabLiveActor, CollabLiveEdit } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { act, cleanup, fireEvent, render, renderHook } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import type { StatelessListener } from '@/lib/use-collab-document';
import { CollabPresenceAvatars } from './collab-presence-avatars';
import { LIVE_EDIT_TOAST_ID, LIVE_EDIT_TOAST_MS, LIVE_TOOL_PRESENCE_MS, type LiveEditPane, useLiveEditActivity } from './live-edit-activity';

const { toast } = vi.hoisted(() => {
  const fn = Object.assign(vi.fn(), { dismiss: vi.fn() });
  return { toast: fn };
});
vi.mock('sonner', () => ({ toast }));

const alice: CollabLiveActor = { user: { id: 'u-alice', username: 'alice', name: 'Alice', image: null }, toolName: 'Claude Code', via: 'pat' };
const edit = (total: number, actor = alice): CollabLiveEdit => ({
  kind: 'crowi:live-edit',
  actor,
  spans: [{ start: { item: { client: 1, clock: total } }, end: null }],
  last: null,
  total,
});

function setup(visiblePane: LiveEditPane | null = 'wide') {
  const listeners = new Set<StatelessListener>();
  const subscribeStateless = (listener: StatelessListener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const send = (message: unknown) => act(() => listeners.forEach((listener) => listener(JSON.stringify(message))));
  const first = new Y.Doc().getText('content');
  const hook = renderHook((props: { yText: Y.Text; visiblePane: LiveEditPane | null }) => useLiveEditActivity({ ...props, subscribeStateless }), {
    initialProps: { yText: first, visiblePane },
  });
  /** The "show changes" button of the last toast, rendered as the toaster would. */
  const revealButton = () => {
    const options = toast.mock.calls.at(-1)?.[1] as { action: ReactElement };
    return render(options.action).container.querySelector('button');
  };
  return { hook, send, first, revealButton };
}

describe('useLiveEditActivity', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('tells who changed how many places, once, without scrolling', () => {
    const { hook, send } = setup();
    send(edit(3));
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast.mock.calls[0][0]).toBe(
      m['collab.live_edit_changed_other']({ actor: m['collab.live_actor_tool']({ user: 'Alice', tool: 'Claude Code' }), count: '3' }),
    );
    expect(toast.mock.calls[0][1]).toMatchObject({ id: expect.stringMatching(new RegExp(`^${LIVE_EDIT_TOAST_ID}-`)), duration: LIVE_EDIT_TOAST_MS });
    expect(hook.result.current.request).toMatchObject({ change: edit(3), revealIn: null });

    send(edit(1, { ...alice, toolName: null, via: 'oauth' }));
    expect(toast.mock.calls[1][0]).toBe(m['collab.live_edit_changed_one']({ actor: m['collab.live_actor_external_tool']({ user: 'Alice' }) }));
    send(edit(1, { ...alice, via: 'web' }));
    expect(toast.mock.calls[2][0]).toBe(m['collab.live_edit_changed_one']({ actor: 'Alice' }));
  });

  it('replaces the toast with the next write, and its button goes to the latest change in the pane on screen', () => {
    const { hook, send, revealButton } = setup('narrow');
    send(edit(2));
    send(edit(5));
    // A fresh id each time: reusing the id of a toast that is closing on its own would lose the new one with it.
    const [firstId, secondId] = toast.mock.calls.map(([, options]) => (options as { id: string }).id);
    expect(secondId).not.toBe(firstId);
    expect(toast.dismiss).toHaveBeenCalledWith(firstId);
    expect(toast.dismiss).not.toHaveBeenCalledWith(secondId);

    const button = revealButton();
    expect(button?.textContent).toBe(m['collab.live_edit_show']());
    act(() => {
      fireEvent.click(button as HTMLButtonElement);
    });
    expect(hook.result.current.request).toMatchObject({ change: edit(5), revealIn: 'narrow' });
  });

  it('offers no button while the preview is on screen instead of an editor', () => {
    const { hook, send, first, revealButton } = setup('wide');
    send(edit(2));
    hook.rerender({ yText: first, visiblePane: null });
    expect(revealButton()).toBeNull();
  });

  it('drops the change and the toast when the document is replaced', () => {
    const { hook, send } = setup();
    send(edit(2));
    expect(hook.result.current.request).not.toBeNull();
    const shownId = (toast.mock.calls.at(-1)?.[1] as { id: string }).id;
    hook.rerender({ yText: new Y.Doc().getText('content'), visiblePane: 'wide' });
    expect(hook.result.current.request).toBeNull();
    expect(toast.dismiss).toHaveBeenCalledWith(shownId);
  });

  it('ignores messages it does not know', () => {
    const { hook, send } = setup();
    send({ kind: 'crowi:live-edit', actor: alice });
    send({ kind: 'crowi:something-else' });
    expect(toast).not.toHaveBeenCalled();
    expect(hook.result.current.tools).toEqual([]);
  });

  describe('the tools among the people on the page', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    it('keeps a tool that read or wrote for 3 minutes after its last notice, once per user and tool', () => {
      const { hook, send } = setup();
      send({ kind: 'crowi:live-read', actor: alice });
      expect(toast).not.toHaveBeenCalled();
      expect(hook.result.current.tools).toEqual([expect.objectContaining({ kind: 'read', actor: alice })]);

      act(() => vi.advanceTimersByTime(LIVE_TOOL_PRESENCE_MS - 1_000));
      send(edit(1));
      send(edit(1, { ...alice, user: { ...alice.user, id: 'u-bob', name: 'Bob' } }));
      send(edit(1, { ...alice, via: 'web' }));
      expect(hook.result.current.tools.map((tool) => [tool.actor.user.id, tool.kind])).toEqual([
        ['u-alice', 'edit'],
        ['u-bob', 'edit'],
      ]);

      act(() => vi.advanceTimersByTime(LIVE_TOOL_PRESENCE_MS - 1));
      expect(hook.result.current.tools).toHaveLength(2);
      act(() => vi.advanceTimersByTime(1));
      expect(hook.result.current.tools).toEqual([]);
    });

    it('shows a tool apart from its user, even with nobody else on the page', () => {
      const { hook, send } = setup();
      send({ kind: 'crowi:live-read', actor: alice });
      const { container } = render(<CollabPresenceAvatars awareness={null} localClientId={null} tools={hook.result.current.tools} />);
      const label = m['collab.live_presence_read']({ actor: m['collab.live_actor_tool']({ user: 'Alice', tool: 'Claude Code' }) });
      expect(container.querySelector(`[aria-label="${label}"]`)).not.toBeNull();

      const withPerson = render(
        <CollabPresenceAvatars
          awareness={null}
          localClientId={null}
          viewers={[{ userId: 'u-alice', username: 'alice', displayName: 'Alice', avatarUrl: null } as never]}
          tools={hook.result.current.tools}
        />,
      );
      expect(withPerson.container.querySelector('[aria-label="Alice"]')).not.toBeNull();
      expect(withPerson.container.querySelector(`[aria-label="${label}"]`)).not.toBeNull();
    });
  });
});
