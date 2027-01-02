'use client';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CollabForceReloadMessageSchema } from '@crowi/api-contract';
import { HocuspocusProvider, WebSocketStatus } from '@hocuspocus/provider';
import type { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { installRemoteAwarenessSanitizer } from './collab-awareness-sanitize';
import { type CollabInboundGate, installCollabInboundGate, textWithHeld } from './collab-inbound-gate';
import { resolveWsUrl } from './resolve-ws-url';

/**
 * Resolve the WebSocket endpoint the HocuspocusProvider should connect to.
 * RFC-0003 Phase 8.5 (same-process attach). Delegates to the shared
 * `resolveWsUrl` so `/collab`, `/presence` and `/notifications` share one
 * resolution order:
 *
 *   1. `NEXT_PUBLIC_COLLAB_URL` override wins — operators fronting collab on a
 *      distinct host (e.g. `wss://collab.example.com`).
 *   2. `NEXT_PUBLIC_API_URL` when set — dev (api :4301) and Vercel / PaaS
 *      builds. Deliberately NOT `window.location`: in the dev split a
 *      location-derived URL hits the Next dev server (web :4302), whose
 *      HTTP-only `rewrites()` silently drops the WS `upgrade`.
 *   3. `window.location` — the same-origin `crowi/crowi-web` image default;
 *      the outer reverse proxy routes the `/collab` WS upgrade to the api.
 *
 * HocuspocusProvider connects to `url` verbatim and sends the document name
 * (= pageId) through the protocol after the handshake — it does NOT append the
 * name to the URL — so the browser dials the bare `ws[s]://<host>/collab`,
 * matching the path filter in `packages/api/src/collab/attach.ts` (which
 * accepts both `/collab` and `/collab/...`). A reverse-proxy matcher must
 * therefore include the bare `/collab`, not only `/collab/*`. See
 * `resolve-ws-url.ts` for details.
 */
function resolveCollabUrl(): string {
  return resolveWsUrl('collab');
}

function isForceReload(payload: string): boolean {
  try {
    return CollabForceReloadMessageSchema.safeParse(JSON.parse(payload)).success;
  } catch {
    return false;
  }
}

/**
 * Re-export of `y-protocols/awareness#Awareness` so that downstream
 * components don't need to depend on `y-protocols` directly. Hocuspocus
 * owns the actual awareness instance via `provider.awareness`; we just
 * surface it through the hook's return type.
 */
export type CollabAwareness = Awareness;

/**
 * Discrete connection state surfaced to React, normalised away from
 * Hocuspocus's stringly-typed `WebSocketStatus`. `'auth-failed'` is a
 * terminal state set when the server rejects the wsToken (= we do not
 * try to reconnect with the same token; the caller switches to
 * readonly until the next token refresh).
 */
export type CollabStatus = 'connecting' | 'connected' | 'disconnected' | 'auth-failed';

/**
 * Awareness `user` field shape published to remote peers. y-codemirror.next
 * renders the caret using `color` and the selection background using
 * `colorLight`; the optional `id` lets the same-paragraph indicator map
 * states back to the application's user model. Mirrors the format the
 * upstream `y-codemirror.next` demo uses (see
 * `y-codemirror.next/dist/src/y-remote-selections.js`).
 */
export interface CollabUserField {
  id?: string;
  /** Stable account identifier; seeds `UserAvatar`'s boring-avatar variant. */
  username?: string;
  name: string;
  /** Optional profile image URL — surfaced by `UserAvatar` when present. */
  image?: string | null;
  color: string;
  colorLight?: string;
}

/**
 * Why the server ended this session's editing: `'epoch-changed'` (close 4409 — a rename/trash/restore moved the Page
 * to a new lifecycle epoch), `'revoked'` (close 4403 — read or edit was lost), `'force-reload'` (the server's
 * `crowi:force-reload` message). The session stays readonly until a fresh token rebuilds the provider.
 */
export type CollabStopReason = 'epoch-changed' | 'revoked' | 'force-reload' | 'unavailable';

export interface BeforeDocumentDisposeInfo {
  /** This document saw a local edit (typing, a restore). */
  locallyEdited: boolean;
}

/**
 * Called synchronously with the text of a document that is about to be dropped by a forced exchange (a stop, or a
 * token reissue for the same page). Not called when the page changes or the editor unmounts. Returning `false` means
 * the text was not kept, so the teardown of the same document offers it again.
 */
export type BeforeDocumentDispose = (pageId: string, text: string, reason: CollabStopReason | 'token-swap', info: BeforeDocumentDisposeInfo) => boolean | void;

const STOP_CLOSE_CODES: Readonly<Record<number, CollabStopReason>> = { 4409: 'epoch-changed', 4403: 'revoked' };

interface UseCollabDocumentOptions {
  pageId: string | null | undefined;
  wsToken: string | null | undefined;
  /**
   * Sticky readonly bit from the wsToken response — `true` once the
   * 20-user editor cap is reached at issue time. Server-side Hocuspocus
   * also enforces this on `onAuthenticate`; we OR both into the
   * returned `readonly` value so the editor disables writes
   * defensively even if the server forgets to set the flag.
   */
  initialReadonly?: boolean;
  onBeforeDispose?: BeforeDocumentDispose;
  /**
   * Asked on every render while the current document holds local edits that no capture has kept: `true` keeps that
   * document on the token it already uses instead of exchanging it for a newly issued one, because its text would
   * have nowhere to be kept. Once it answers `false` again, the waiting token is used.
   */
  holdExchange?: (pageId: string) => boolean;
  /**
   * The server answered that there is no such page for this user. Once the connection is refused as well, no new token
   * will come to rebuild the session, so it is stopped as `'unavailable'`.
   */
  pageUnavailable?: boolean;
}

/**
 * Subscriber callback for the stateless multi-consumer fan-out. The
 * payload is the raw string Hocuspocus delivers — listeners run zod
 * `safeParse` against the per-message schemas (`CollabSaveOkSchema`,
 * `CollabSaveErrorSchema`, `CollabForceReloadMessageSchema`) to claim
 * the payload, and silently drop messages they don't recognise so
 * unrelated consumers can co-exist on the same channel.
 */
export type StatelessListener = (payload: string) => void;

interface UseCollabDocumentResult {
  ydoc: Y.Doc | null;
  yText: Y.Text | null;
  yUndoManager: Y.UndoManager | null;
  awareness: CollabAwareness | null;
  provider: HocuspocusProvider | null;
  /** Holds remote document changes while an editor composes (see `collabCompositionHold`). */
  inboundGate: CollabInboundGate | null;
  status: CollabStatus;
  /**
   * editor-preview-reliability §2 — `true` once the HocuspocusProvider
   * has completed the initial Yjs sync (SyncStep2 received, surfaced via
   * `provider.synced` / the `onSynced` callback). `status==='connected'`
   * only means the socket is open — it stands BEFORE the first sync, so
   * the editor must gate readiness and the Save guard on `synced`, not
   * `status`, to avoid editing/saving against an empty pre-sync doc
   * (lost-update + the empty-preview footgun). Resets to `false` on
   * provider rebuild (token refresh / page swap).
   */
  synced: boolean;
  /**
   * editor-preview-reliability H5 — sticky "has completed the initial sync
   * at least once during this provider's life". Unlike `synced` (which
   * tracks the live sync state and dips to `false` on a transient
   * disconnect so the Save guard blocks saving while offline), this stays
   * `true` across a brief reconnect. The editor uses it as its MOUNT gate
   * so a network blip no longer remounts CodeMirror / flips it readonly
   * mid-edit (losing cursor / scroll / IME / undo). Resets to `false` only
   * on provider rebuild (token refresh / page swap) and on `auth-failed`.
   */
  hasEverSynced: boolean;
  readonly: boolean;
  /** Set when the server ended editing for this session; cleared by the next provider (a fresh token). */
  stopped: CollabStopReason | null;
  /** The current document holds text no recovery capture has kept (see `useCollabDocument`). */
  uncapturedText: boolean;
  /**
   * Publish the local user identity to remote peers via
   * `awareness.setLocalStateField('user', ...)`. No-op until the
   * provider has been constructed; callers should fire this in a
   * `useEffect` keyed by `[awareness, user]` and pass `null` to clear.
   */
  setLocalAwareness: (user: CollabUserField | null) => void;
  /**
   * Subscribe to inbound stateless messages. The hook owns one
   * `onStateless` callback on the provider config; this fan-out lets
   * the Save flow and the force-reload dialog listen independently
   * without stomping on each other.
   *
   * Returns an unsubscribe function — mirror the standard pub-sub
   * shape so callers can drop the listener into `useEffect`'s cleanup
   * slot.
   */
  subscribeStateless: (listener: StatelessListener) => () => void;
  /**
   * Send a custom message to the server over Hocuspocus's stateless
   * channel. Used by `useCollabSave` to fire `crowi:save`. No-op
   * (returns `false`) when the provider isn't ready or the session is
   * readonly; callers should treat that as `'NOT_READY'` / `'READONLY'`.
   */
  sendStateless: (payload: string) => boolean;
}

/**
 * RFC-0003 Phase 7 — owns the `HocuspocusProvider` lifecycle for one
 * page-scoped collab session.
 *
 * Token refresh strategy: when `wsToken` changes (use-yjs-token
 * refetched ~30s before expiry), we destroy the provider and recreate
 * it. Hocuspocus 4.x has no runtime token-swap API; keeping the same
 * `Y.Doc` would preserve local edits in theory, but reconnect with a
 * fresh provider means the server replays any missing updates on
 * `onLoadDocument`, so we trade ~1 round-trip for code simplicity.
 *
 * Page navigation: when `pageId` changes the previous Y.Doc is
 * intentionally discarded — switching pages should always start from
 * the server's authoritative state to avoid bleeding stale cursors /
 * undo history across documents.
 *
 * Resilient to React Strict Mode double-invoke: the effect cleanup
 * tears down the provider before remount, so we never end up with two
 * live WebSockets pointing at the same document.
 *
 * Phase 8 additions:
 *   - `provider` is surfaced on the return so callers can fire
 *     `sendStateless()` for custom messages like `crowi:save`
 *   - `setLocalAwareness` is the typed entry point for publishing the
 *     authenticated user's name + color to remote peers
 *   - `subscribeStateless` fans the provider's single `onStateless`
 *     hook out to multiple listeners (Save flow + force-reload dialog)
 */
export function useCollabDocument(options: UseCollabDocumentOptions): UseCollabDocumentResult {
  const { pageId, wsToken: issuedToken, initialReadonly = false, onBeforeDispose, holdExchange, pageUnavailable = false } = options;
  const onBeforeDisposeRef = useRef(onBeforeDispose);
  useEffect(() => {
    onBeforeDisposeRef.current = onBeforeDispose;
  }, [onBeforeDispose]);
  // Layout effects run (and clean up) before the passive provider cleanup of the same commit, so the provider cleanup
  // can tell a token swap for the same page apart from a page change or an unmount.
  const latestPageIdRef = useRef(pageId);
  const unmountingRef = useRef(false);
  useLayoutEffect(() => {
    latestPageIdRef.current = pageId;
  }, [pageId]);
  useLayoutEffect(() => {
    unmountingRef.current = false;
    return () => {
      unmountingRef.current = true;
    };
  }, []);
  const [stopped, setStopped] = useState<CollabStopReason | null>(null);
  // The scope the server authenticated this provider with: a cap downgrade or a readonly token shows up here.
  const [authReadonly, setAuthReadonly] = useState(false);
  // The current document has local edits that no capture has kept yet (set from its transactions, cleared by a kept
  // capture and by a rebuild).
  const [unkeptEdits, setUnkeptEdits] = useState(false);
  // Whether the server acknowledged an edit is no guide here: the provider resets its unsynced counter on every socket
  // open and a failed authentication never clears it, and an acknowledged edit can still be lost when a rename moves
  // the page to a new generation while the socket is down. Every local edit counts until a capture keeps it.
  const uncapturedText = unkeptEdits;
  const wantsHold = pageId != null && (holdExchange?.(pageId) ?? false);
  const [tokenInUse, setTokenInUse] = useState<{ pageId: string | null | undefined; wsToken: string | null | undefined } | null>(null);
  const holding =
    uncapturedText && wantsHold && tokenInUse !== null && tokenInUse.pageId === pageId && tokenInUse.wsToken != null && tokenInUse.wsToken !== issuedToken;
  const wsToken = holding ? tokenInUse.wsToken : issuedToken;
  if (!holding && (tokenInUse === null || tokenInUse.pageId !== pageId || tokenInUse.wsToken !== issuedToken)) {
    // React's "adjust state while rendering" shape: the token in use is known in the same render a new one arrives,
    // before the provider effect could see it.
    setTokenInUse({ pageId, wsToken: issuedToken });
  }

  // Bundle the Yjs handles into one state slot so the mount effect
  // only fires `setSession` once when the provider is constructed (and
  // once with `null` on teardown). The bundled write satisfies the
  // `react-hooks/set-state-in-effect` rule: we update React state
  // exactly when an external resource (HocuspocusProvider) is created
  // or torn down — the classic "subscribe + publish" effect shape.
  interface SessionHandles {
    ydoc: Y.Doc;
    yText: Y.Text;
    yUndoManager: Y.UndoManager;
    awareness: CollabAwareness;
    provider: HocuspocusProvider;
    inboundGate: CollabInboundGate;
  }
  const [session, setSession] = useState<SessionHandles | null>(null);
  const [status, setStatus] = useState<CollabStatus>('connecting');
  // §2 — initial-sync gate. Distinct from `status`: the socket can be
  // `connected` for a beat before SyncStep2 lands, during which the doc
  // is still empty. Reset to `false` whenever the provider is rebuilt.
  const [synced, setSynced] = useState(false);
  // H5 — sticky "has synced at least once" mount gate. Set on the first
  // `onSynced(true)`; only reset on provider teardown / auth-failure, so a
  // transient disconnect/reconnect (which dips `synced`) doesn't remount
  // the editor.
  const [hasEverSynced, setHasEverSynced] = useState(false);

  // Stateless listener fan-out. `Set` instead of `Array` so unsubscribe
  // is O(1) and identical listeners can't double-register. The ref
  // outlives provider rebuilds (token refresh swaps providers but keeps
  // listeners), so callers don't need to re-subscribe on every cycle.
  const statelessListenersRef = useRef<Set<StatelessListener>>(new Set());

  // The capture of the current provider's document, for a stopped session that waits on a refused capture.
  const captureCurrentRef = useRef<((reason: CollabStopReason | 'token-swap') => void) | null>(null);
  // A stopped session cannot be edited further, so once a recovery slot frees, its refused text is kept at once:
  // waiting for the teardown would leave it unkept if no fresh token arrives.
  useEffect(() => {
    if (stopped && uncapturedText && !wantsHold) captureCurrentRef.current?.(stopped);
  }, [stopped, uncapturedText, wantsHold]);

  const stopCurrentRef = useRef<((reason: CollabStopReason) => void) | null>(null);
  useEffect(() => {
    if (pageUnavailable && status === 'auth-failed') stopCurrentRef.current?.('unavailable');
  }, [pageUnavailable, status]);

  useEffect(() => {
    if (!pageId || !wsToken) return;

    const url = resolveCollabUrl();
    const doc = new Y.Doc();
    const undoManager = new Y.UndoManager(doc.getText('content'));
    let captured = false;
    let locallyEdited = false;
    let unkept = false;
    const markUnkept = (value: boolean): void => {
      if (unkept === value) return;
      unkept = value;
      setUnkeptEdits(value);
    };
    const onAfterTransaction = (transaction: Y.Transaction): void => {
      if (!transaction.local) return;
      locallyEdited = true;
      markUnkept(true);
    };
    doc.on('afterTransaction', onAfterTransaction);
    let stoppedHere: CollabStopReason | null = null;
    // The text is taken from this provider's own document at the moment it is given up, never from whatever document
    // a later render holds.
    const capture = (reason: CollabStopReason | 'token-swap'): void => {
      if (captured) return;
      captured = true;
      try {
        // With the changes the gate still holds, or restoring the copy would undo them.
        const kept = onBeforeDisposeRef.current?.(pageId, textWithHeld(doc, gate), reason, { locallyEdited });
        if (kept === false) captured = false;
        else markUnkept(false);
      } catch (err) {
        console.error('[collab] before-dispose capture threw', err);
      }
    };
    let provider: HocuspocusProvider | null = null;
    let gate: CollabInboundGate | null = null;
    captureCurrentRef.current = capture;
    const stop = (reason: CollabStopReason): void => {
      if (stoppedHere) return;
      stoppedHere = reason;
      capture(reason);
      setStopped(reason);
      setSynced(false);
      // Do not reconnect with the token the server just refused; the session rebuilds on a fresh one.
      provider?.disconnect();
    };
    stopCurrentRef.current = stop;

    provider = new HocuspocusProvider({
      url,
      name: pageId,
      token: wsToken,
      document: doc,
      onAuthenticated: ({ scope }) => {
        setAuthReadonly(scope !== 'read-write');
      },
      onClose: ({ event }) => {
        const reason = STOP_CLOSE_CODES[event?.code ?? 0];
        if (reason) stop(reason);
      },
      onStatus: ({ status: wsStatus }) => {
        if (wsStatus === WebSocketStatus.Connecting) {
          gate?.drop();
          setStatus('connecting');
        } else if (wsStatus === WebSocketStatus.Connected) {
          setStatus('connected');
        } else if (wsStatus === WebSocketStatus.Disconnected) {
          gate?.suspend();
          // A dropped socket invalidates the sync gate — the doc may
          // diverge from the server while offline, so block edit/save
          // until the reconnect re-syncs (onSynced fires again).
          setSynced(false);
          setStatus('disconnected');
        }
      },
      onAuthenticationFailed: () => {
        // Token verify failed (expired / wrong secret / cross-page). We
        // don't reconnect on THIS provider — the next use-yjs-token refetch
        // (or the token-refresh notifier nudged by a silent access-token
        // refresh, plus the bounded backoff in `useCollabSession`) will hand
        // us a fresh token and the parent effect rebuilds the provider with
        // it. The live doc is no longer synced, so block edits/saves via
        // `synced`.
        //
        // D1b (round 3) — do NOT clear the sticky `hasEverSynced` mount gate
        // here. An auth-failure usually triggers a recovery (fresh token →
        // rebuild) that re-syncs within a couple of seconds, and clearing the
        // gate would flip the editor readonly + unmount CodeMirror mid-edit on
        // every routine near-expiry reconnect. We keep the editor MOUNTED
        // (the status toast shows "reconnecting…") while recovery is in
        // flight; the mount gate is only torn down when recovery is GENUINELY
        // TERMINAL — `useCollabSession` masks `hasEverSynced` to `false` once
        // `authRecoveryExhausted` is set (the budget is spent). A provider
        // rebuild on a fresh token resets `hasEverSynced` via the effect
        // cleanup anyway, so the unavoidable rebind-to-new-Y.Doc still happens
        // for a real failure — just not the spurious mid-recovery remount.
        gate?.suspend();
        setSynced(false);
        setStatus('auth-failed');
      },
      onSynced: ({ state }) => {
        // §2 — `state === true` once SyncStep2 has been applied and the
        // local doc reflects the server's authoritative content. Only
        // now is it safe to let the user edit / save. A disconnect that
        // re-syncs fires this again with `true`; we never flip it back
        // to `false` here (provider teardown / auth-failure resets it).
        setSynced(state);
        // H5 — latch the sticky mount gate on the first successful sync.
        if (state) setHasEverSynced(true);
      },
      onStateless: ({ payload }) => {
        if (isForceReload(payload)) stop('force-reload');
        // Fan-out to subscribers. We iterate over a snapshot (`[...set]`)
        // so a listener that unsubscribes itself during dispatch doesn't
        // mutate the live set under iteration.
        for (const listener of [...statelessListenersRef.current]) {
          try {
            listener(payload);
          } catch (err) {
            // Don't let one bad listener kill the others. Use console
            // here — no logger plumbing in this layer — and keep going.
            console.error('[collab] stateless listener threw', err);
          }
        }
      },
    });

    // `provider.awareness` is typed `Awareness | null` because the user
    // can opt out via `awareness: null` — we never do, so the runtime
    // value is always set. Non-null assertion at the type boundary.
    const live = provider;
    const inboundGate = installCollabInboundGate(live);
    gate = inboundGate;
    const awareness = live.awareness as CollabAwareness;
    // Before the session is published, so it runs ahead of the cursor renderer's own listener.
    const removeAwarenessSanitizer = installRemoteAwarenessSanitizer(awareness);

    // The session publish is the React-side notification that the
    // external Hocuspocus resource has been constructed. Ownership of
    // the Y.Doc + provider lifetime is exactly this effect — see
    // cleanup below.
    setSession({ ydoc: doc, yText: doc.getText('content'), yUndoManager: undoManager, awareness, provider: live, inboundGate });

    return () => {
      // A stopped document still waiting on a refused capture is offered under its stop reason.
      if (!unmountingRef.current && latestPageIdRef.current === pageId) capture(stoppedHere ?? 'token-swap');
      // Destroy order matters: undo manager holds a reference to the
      // Y.Text observer, so kill it first, then the provider (which
      // unhooks awareness + WebSocket), then the doc.
      doc.off('afterTransaction', onAfterTransaction);
      undoManager.destroy();
      removeAwarenessSanitizer();
      inboundGate.dispose();
      live.destroy();
      doc.destroy();
      setSession(null);
      setStatus('connecting');
      setSynced(false);
      setHasEverSynced(false);
      setStopped(null);
      setAuthReadonly(false);
      setUnkeptEdits(false);
      if (captureCurrentRef.current === capture) captureCurrentRef.current = null;
      if (stopCurrentRef.current === stop) stopCurrentRef.current = null;
    };
  }, [pageId, wsToken]);

  // Readonly OR layer: sticky bit from the wsToken response (Phase 6
  // server-side cap defence; the server precomputes it at token issue
  // time) OR the auth-failed terminal state.
  const readonly = initialReadonly || authReadonly || status === 'auth-failed' || stopped !== null;

  const setLocalAwareness = useCallback(
    (user: CollabUserField | null) => {
      const awareness = session?.awareness;
      if (!awareness) return;
      // `null` clears the field so a logged-out / unmounting consumer
      // can stop appearing in remote peers' awareness view.
      awareness.setLocalStateField('user', user);
    },
    [session],
  );

  const subscribeStateless = useCallback((listener: StatelessListener) => {
    statelessListenersRef.current.add(listener);
    return () => {
      statelessListenersRef.current.delete(listener);
    };
  }, []);

  const sendStateless = useCallback(
    (payload: string) => {
      const provider = session?.provider;
      if (!provider || readonly) return false;
      provider.sendStateless(payload);
      return true;
    },
    [session, readonly],
  );

  return {
    ydoc: session?.ydoc ?? null,
    yText: session?.yText ?? null,
    yUndoManager: session?.yUndoManager ?? null,
    awareness: session?.awareness ?? null,
    provider: session?.provider ?? null,
    inboundGate: session?.inboundGate ?? null,
    status,
    synced,
    hasEverSynced,
    readonly,
    stopped,
    uncapturedText,
    setLocalAwareness,
    subscribeStateless,
    sendStateless,
  };
}
