'use client';

import { type CollabLiveActor, type CollabLiveEdit, CollabLiveEditSchema, CollabLiveReadSchema } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { Bot } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { toast } from 'sonner';
import type * as Y from 'yjs';
import { UserAvatar } from '@/components/user-avatar';
import { userColor } from '@/lib/collab-user-color';
import type { StatelessListener } from '@/lib/use-collab-document';

/**
 * One toast for every write: the next write dismisses it and shows its own. A write reusing the id of a toast that is
 * closing on its own would be dropped with it, so each write takes a fresh id with this prefix.
 */
export const LIVE_EDIT_TOAST_ID = 'crowi-live-edit';
export const LIVE_EDIT_TOAST_MS = 12_000;
/** A tool stays among the people on the page this long after its last read or write. */
export const LIVE_TOOL_PRESENCE_MS = 3 * 60_000;

/** Which of the two editor panes a reveal goes to: the one on screen when the button is pressed. */
export type LiveEditPane = 'wide' | 'narrow';

/** A change to show in the editors; a new object for every write and every press of "show changes". */
export interface LiveEditRequest {
  change: CollabLiveEdit;
  label: string;
  /** The pane to scroll, `null` for none. */
  revealIn: LiveEditPane | null;
}

export interface LiveToolPresence {
  key: string;
  actor: CollabLiveActor;
  label: string;
  kind: 'read' | 'edit';
}

/** How the editor names who wrote: a person, their named tool, or their unnamed tool. */
export function liveActorLabel(actor: CollabLiveActor): string {
  const user = actor.user.name || actor.user.username;
  if (actor.via === 'web') return user;
  return actor.toolName === null ? m['collab.live_actor_external_tool']({ user }) : m['collab.live_actor_tool']({ user, tool: actor.toolName });
}

const changedMessage = (actor: string, count: number): string =>
  count === 1 ? m['collab.live_edit_changed_one']({ actor }) : m['collab.live_edit_changed_other']({ actor, count: String(count) });

/** Whether an editor pane is on screen, read by the toast's button at render and by the reveal at the press. */
function createVisibleStore() {
  let current: LiveEditPane | null = null;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    set(next: LiveEditPane | null) {
      if (next === current) return;
      current = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
type VisibleStore = ReturnType<typeof createVisibleStore>;

function LiveEditRevealButton({ store, onReveal }: { store: VisibleStore; onReveal: () => void }) {
  const visible = useSyncExternalStore(store.subscribe, store.get, () => null);
  if (visible === null) return null;
  return (
    <button type="button" data-button="true" data-action="true" onClick={onReveal}>
      {m['collab.live_edit_show']()}
    </button>
  );
}

export interface UseLiveEditActivityOptions {
  yText: Y.Text | null;
  subscribeStateless: (listener: StatelessListener) => () => void;
  /** The editor pane on screen now; `null` when neither is (the narrow layout showing the preview). */
  visiblePane: LiveEditPane | null;
}

/**
 * Receives the notices of writes and reads from outside the editor, once for the page: tells the user with a toast,
 * keeps the tools that wrote or read among the people on the page for a few minutes, and hands the change to both
 * editor panes. Everything tied to a document is dropped when the document is replaced.
 */
export function useLiveEditActivity({ yText, subscribeStateless, visiblePane }: UseLiveEditActivityOptions): {
  request: LiveEditRequest | null;
  tools: LiveToolPresence[];
} {
  const [shown, setShown] = useState<(LiveEditRequest & { yText: Y.Text }) | null>(null);
  const [presence, setPresence] = useState<Array<LiveToolPresence & { until: number }>>([]);
  const store = useMemo(() => createVisibleStore(), []);
  useEffect(() => store.set(visiblePane), [store, visiblePane]);
  const latestRef = useRef<{ change: CollabLiveEdit; label: string; yText: Y.Text } | null>(null);
  const toastRef = useRef<{ id: string | null; count: number }>({ id: null, count: 0 });

  const reveal = useCallback(() => {
    const latest = latestRef.current;
    if (!latest) return;
    setShown({ ...latest, revealIn: store.get() });
  }, [store]);

  useEffect(() => {
    if (!yText) return;
    const shownToast = toastRef.current;
    const remember = (actor: CollabLiveActor, label: string, kind: LiveToolPresence['kind']) => {
      if (actor.via === 'web') return;
      const key = `${actor.user.id}\u0000${actor.toolName ?? ''}`;
      const until = Date.now() + LIVE_TOOL_PRESENCE_MS;
      setPresence((current) => [...current.filter((entry) => entry.key !== key), { key, actor, label, kind, until }]);
    };
    const unsubscribe = subscribeStateless((payload) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(payload);
      } catch {
        return;
      }
      const edit = CollabLiveEditSchema.safeParse(parsed);
      if (edit.success) {
        const change = edit.data;
        const label = liveActorLabel(change.actor);
        latestRef.current = { change, label, yText };
        setShown({ change, label, yText, revealIn: null });
        if (shownToast.id !== null) toast.dismiss(shownToast.id);
        shownToast.count += 1;
        shownToast.id = `${LIVE_EDIT_TOAST_ID}-${shownToast.count}`;
        toast(changedMessage(label, change.total), {
          id: shownToast.id,
          duration: LIVE_EDIT_TOAST_MS,
          action: <LiveEditRevealButton store={store} onReveal={reveal} />,
        });
        remember(change.actor, label, 'edit');
        return;
      }
      const read = CollabLiveReadSchema.safeParse(parsed);
      if (read.success) remember(read.data.actor, liveActorLabel(read.data.actor), 'read');
    });
    return () => {
      unsubscribe();
      // A replaced document drops its notice: its positions and its button point into text that is gone.
      latestRef.current = null;
      if (shownToast.id !== null) toast.dismiss(shownToast.id);
      shownToast.id = null;
    };
  }, [yText, subscribeStateless, store, reveal]);

  // One timer, for the entry that leaves first.
  useEffect(() => {
    if (presence.length === 0) return;
    const next = Math.min(...presence.map((entry) => entry.until));
    const timer = setTimeout(
      () => {
        const now = Date.now();
        setPresence((current) => current.filter((entry) => entry.until > now));
      },
      Math.max(0, next - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [presence]);

  const request = shown && shown.yText === yText ? shown : null;
  const tools = useMemo(() => presence.map(({ key, actor, label, kind }) => ({ key, actor, label, kind })), [presence]);
  return { request, tools };
}

/** A tool among the people on the page: its user's avatar with a bot mark, never merged with the user as a person. */
export function LiveActorAvatar({ tool }: { tool: LiveToolPresence }) {
  const { user } = tool.actor;
  const description = tool.kind === 'read' ? m['collab.live_presence_read']({ actor: tool.label }) : m['collab.live_presence_edited']({ actor: tool.label });
  return (
    <div className="relative inline-flex" title={description} aria-label={description} role="img">
      <span className="inline-flex rounded-full" style={{ boxShadow: `0 0 0 2px ${userColor(user.id).color}` }}>
        <UserAvatar user={{ username: user.username, name: user.name, image: user.image }} size="sm" />
      </span>
      <span
        aria-hidden="true"
        className="bg-background text-foreground absolute -bottom-1 -right-1 flex size-3.5 items-center justify-center rounded-full shadow-sm"
      >
        <Bot className="size-2.5" />
      </span>
    </div>
  );
}
