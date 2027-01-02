import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, cleanup, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type PropsWithChildren, useCallback, useEffect, useRef, useState } from 'react';
import * as Y from 'yjs';

/**
 * editor-preview-reliability (round 2) `useCollabSession` lifecycle tests:
 *   - D1: an established connection persists across the token-TTL window —
 *     no provider rebuild / editor remount while connected (the proactive
 *     wsToken refetch was removed).
 *   - D2: the bounded auth-failed recovery re-arms its backoff, escalates to
 *     a terminal `authRecoveryExhausted` when the budget is spent, and
 *     clears the flag when the session recovers via any path.
 *   - D-8: a forced exchange (a force-reload, a 4409 epoch close, a 4403 access loss) stops the old session's
 *     editing, keeps the old document's text through the synchronous teardown capture into the recovery buffer, and
 *     re-authenticates on a fresh token.
 */

const { getYjsToken, FakeProvider, providerInstances } = vi.hoisted(() => {
  interface Instance {
    document: Y.Doc;
    config: Record<string, unknown> & {
      onStatus?: (e: { status: string }) => void;
      onSynced?: (e: { state: boolean }) => void;
      onAuthenticationFailed?: () => void;
      onAuthenticated?: (e: { scope: string }) => void;
      onClose?: (e: { event: { code: number } }) => void;
      onStateless?: (e: { payload: string }) => void;
    };
    destroy: () => void;
    disconnect: ReturnType<typeof vi.fn>;
  }
  const instances: Instance[] = [];
  class FakeProvider {
    document: Y.Doc;
    awareness: object;
    config: Instance['config'];
    destroy = vi.fn();
    disconnect = vi.fn();
    sendStateless = vi.fn();
    onMessage = vi.fn();
    // As Hocuspocus 4 behaves on a socket open whose authentication then fails: the counter is reset to 1 and no sync
    // status ever brings it back to 0. The recovery path must not rely on it.
    unsyncedChanges = 1;
    hasUnsyncedChanges = true;
    constructor(config: Instance['config']) {
      this.config = config;
      this.document = config.document as Y.Doc;
      this.awareness = { setLocalState: vi.fn(), setLocalStateField: vi.fn(), getStates: () => new Map(), on: vi.fn(), off: vi.fn() };
      instances.push({ document: this.document, config, destroy: this.destroy, disconnect: this.disconnect });
    }
  }
  return { getYjsToken: vi.fn(), FakeProvider, providerInstances: instances };
});

vi.mock('@/lib/api-client', () => ({
  apiClient: { pages: { ':id': { 'yjs-token': { $get: getYjsToken } } } },
  apiBaseUrl: () => 'http://localhost:4301/api',
}));

vi.mock('@/lib/use-auth', () => ({
  useAuth: () => ({ user: null, isLoading: false, isAuthenticated: false, logout: vi.fn(), refetch: vi.fn() }),
}));

vi.mock('@hocuspocus/provider', () => ({
  HocuspocusProvider: FakeProvider,
  WebSocketStatus: { Connecting: 'connecting', Connected: 'connected', Disconnected: 'disconnected' },
}));

import { captureRecoveryBeforeDispose, isRecoveryFull, useCollabRecoveryBuffer } from '@/lib/use-collab-recovery-buffer';
import { useCollabSession } from './collaborative-markdown-editor';

afterEach(() => {
  cleanup();
  providerInstances.length = 0;
  getYjsToken.mockReset();
  vi.useRealTimers();
});

const tokenOk = (wsToken: string) => ({
  ok: true as const,
  status: 200,
  json: () =>
    Promise.resolve({
      wsToken,
      pageId: 'page-1',
      // A short 5-minute TTL — the point of D1 is that we do NOT refetch
      // around it while connected.
      expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
      readonly: false,
    }),
});

function makeWrapper() {
  const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0, gcTime: 0 } } });
  return function Wrapper({ children }: PropsWithChildren) {
    return createElement(QueryClientProvider, { client }, children);
  };
}

describe('useCollabSession lifecycle (D1 / D2)', () => {
  beforeEach(() => {
    getYjsToken.mockResolvedValue(tokenOk('jwt.first'));
  });

  it('D1: stays connected across the token-TTL window WITHOUT rebuilding the provider (no editor remount)', async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useCollabSession('page-1'), { wrapper: makeWrapper() });

    // Let the first token resolve + the provider build.
    await vi.waitFor(() => expect(providerInstances.length).toBe(1));
    act(() => {
      providerInstances[0]?.config.onStatus?.({ status: 'connected' });
      providerInstances[0]?.config.onSynced?.({ state: true });
    });
    expect(result.current.hasEverSynced).toBe(true);
    expect(getYjsToken).toHaveBeenCalledTimes(1);

    // Advance well past the 5-minute TTL while connected. With the proactive
    // refetchInterval removed (D1), no new token is fetched and the single
    // provider is never torn down → the editor never remounts mid-edit.
    await act(async () => {
      vi.advanceTimersByTime(10 * 60 * 1000);
      await Promise.resolve();
    });

    expect(getYjsToken).toHaveBeenCalledTimes(1);
    expect(providerInstances.length).toBe(1);
    expect(providerInstances[0]?.destroy).not.toHaveBeenCalled();
    expect(result.current.hasEverSynced).toBe(true);
  });

  it('D2: auth-failed re-arms the bounded backoff, escalates to terminal, then clears ONLY on a confirmed sync', async () => {
    // The first token resolves (provider #1 built). Every subsequent refetch
    // REJECTS — so no new provider is built and the single provider stays in
    // auth-failed; the backoff self-reschedules until the budget is spent and
    // we escalate to terminal. Real timers (the backoff is 1s+2s+4s = 7s) with
    // a generous test timeout keeps the async react-query + setTimeout
    // interleaving deterministic.
    getYjsToken.mockResolvedValueOnce(tokenOk('jwt.first')).mockRejectedValue(new Error('still rejected'));

    const { result } = renderHook(() => useCollabSession('page-1'), { wrapper: makeWrapper() });
    await waitFor(() => expect(providerInstances.length).toBe(1));

    // First sync so hasEverSynced latches (the editor is mounted) before the
    // failure.
    act(() => {
      providerInstances[0]?.config.onStatus?.({ status: 'connected' });
      providerInstances[0]?.config.onSynced?.({ state: true });
    });
    expect(result.current.hasEverSynced).toBe(true);

    // Drive the provider into the terminal auth-failed state.
    act(() => {
      providerInstances[0]?.config.onAuthenticationFailed?.();
    });
    expect(result.current.status).toBe('auth-failed');
    expect(result.current.authRecoveryExhausted).toBe(false);
    // D1b — the mount gate stays up during recovery (editor mounted,
    // "reconnecting…"); it is NOT cleared on auth-failed.
    expect(result.current.hasEverSynced).toBe(true);

    // The 3-step backoff self-reschedules; each refetch rejects, status stays
    // auth-failed, and after the budget is spent we escalate to terminal. The
    // attempt counter survives the oscillation (it lives in a ref), so the
    // budget genuinely drains instead of resetting on every transient connect.
    await waitFor(() => expect(result.current.authRecoveryExhausted).toBe(true), { timeout: 15000 });
    // No new provider was built on the rejected refetches.
    expect(providerInstances.length).toBe(1);
    // D1b — once terminal, the mount gate is masked off (editor flips to the
    // terminal "session expired" state).
    expect(result.current.hasEverSynced).toBe(false);

    // A transient connect WITHOUT a sync must NOT clear the terminal flag —
    // the rebuilt provider could immediately auth-fail again; only a confirmed
    // sync proves recovery.
    act(() => {
      providerInstances[0]?.config.onStatus?.({ status: 'connected' });
    });
    expect(result.current.authRecoveryExhausted).toBe(true);

    // A CONFIRMED sync (SyncStep2) clears the terminal flag, restores the
    // mount gate, and re-arms for any future episode.
    act(() => {
      providerInstances[0]?.config.onSynced?.({ state: true });
    });
    await waitFor(() => expect(result.current.authRecoveryExhausted).toBe(false));
    expect(result.current.hasEverSynced).toBe(true);
  }, 20000);
});

/** The edit page's wiring, reduced to the recovery path. */
function useEditorShell(pageId: string) {
  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(false);
  const captureRef = useRef<(pageId: string, text: string) => { kept: boolean }>(captureRecoveryBeforeDispose);
  const onBeforeDispose = useCallback((disposed: string, text: string, _reason: string, info: { locallyEdited: boolean }) => {
    if (!dirtyRef.current || !info.locallyEdited) return;
    return captureRef.current(disposed, text).kept;
  }, []);
  const session = useCollabSession(pageId, { onBeforeDispose, holdExchange: isRecoveryFull });
  const recovery = useCollabRecoveryBuffer({ pageId, getText: () => session.yText?.toString() ?? null, enabled: false });
  useEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty]);
  useEffect(() => {
    captureRef.current = recovery.captureBeforeDispose;
  }, [recovery.captureBeforeDispose]);
  return { session, recovery, setDirty };
}

describe('D-8: 別sessionのrename直後のローカル入力、force-reload/4409で編集停止→teardown同期capture→新epoch再認証、journal-only本文/空文字の回収コピー保持、token交換/readonly復帰', () => {
  let serial = 0;
  const current = () => providerInstances[providerInstances.length - 1];

  beforeEach(() => {
    serial = 0;
    window.localStorage.clear();
    getYjsToken.mockImplementation(() => {
      serial += 1;
      return Promise.resolve(tokenOk(`jwt.${serial}`));
    });
  });

  afterEach(() => {
    window.localStorage.clear();
  });

  async function editingSession() {
    const hook = renderHook(() => useEditorShell('page-1'), { wrapper: makeWrapper() });
    await waitFor(() => expect(providerInstances).toHaveLength(1));
    act(() => {
      current().config.onAuthenticated?.({ scope: 'read-write' });
      current().config.onSynced?.({ state: true });
    });
    expect(hook.result.current.session.readonly).toBe(false);
    return hook;
  }

  it('local input typed just after another session renamed the Page is kept when the force-reload stops editing, and a fresh token re-authenticates', async () => {
    const { result } = await editingSession();
    act(() => {
      current().document.getText('content').insert(0, 'typed right after the rename');
      result.current.setDirty(true);
    });
    act(() => {
      current().config.onStateless?.({ payload: JSON.stringify({ kind: 'crowi:force-reload', reason: 'page-renamed' }) });
    });
    expect(result.current.session.stopped).toBe('force-reload');
    expect(result.current.session.readonly).toBe(true);
    expect(result.current.recovery.pending).toMatchObject({ text: 'typed right after the rename', retention: 'until-resolved' });
    // The new provider is constructed inside the same effect that sets the hook's state, so its count can be seen
    // before React renders that state: wait for the rendered state too.
    await waitFor(() => {
      expect(providerInstances).toHaveLength(2);
      expect(result.current.session.stopped).toBeNull();
    });
    expect(current().config.token).toBe('jwt.2');
    act(() => {
      current().config.onAuthenticated?.({ scope: 'read-write' });
    });
    expect(result.current.session.readonly).toBe(false);
    // The new session's own text does not release the kept copy.
    expect(result.current.recovery.pending?.text).toBe('typed right after the rename');
  });

  it('a 4409 close keeps journal-only text (and an empty document) and the new session starts on a fresh token', async () => {
    for (const text of ['journal-only edit', '']) {
      window.localStorage.clear();
      providerInstances.length = 0;
      const { result, unmount } = await editingSession();
      act(() => {
        const content = current().document.getText('content');
        content.insert(0, 'seed');
        content.delete(0, content.length);
        if (text) content.insert(0, text);
        result.current.setDirty(true);
      });
      act(() => {
        current().config.onClose?.({ event: { code: 4409 } });
      });
      expect(result.current.session.stopped).toBe('epoch-changed');
      expect(current().disconnect).toHaveBeenCalled();
      expect(result.current.recovery.pending).toMatchObject({ text, retention: 'until-resolved' });
      await waitFor(() => {
        expect(providerInstances).toHaveLength(2);
        expect(result.current.session.stopped).toBeNull();
      });
      unmount();
    }
  });

  it('a lost access (4403) keeps the dropped document; the re-authentication that follows comes back readonly and is reflected', async () => {
    const { result } = await editingSession();
    act(() => {
      current().document.getText('content').insert(0, 'before the access loss');
      result.current.setDirty(true);
    });
    act(() => {
      current().config.onClose?.({ event: { code: 4403 } });
    });
    await waitFor(() => expect(providerInstances).toHaveLength(2));
    expect(result.current.recovery.pending?.text).toBe('before the access loss');
    act(() => {
      current().config.onAuthenticated?.({ scope: 'readonly' });
    });
    expect(result.current.session.readonly).toBe(true);
    expect(result.current.session.stopped).toBeNull();
  });

  it('two exchanges keep both unsynced texts; a third waits on the old token with its text alive, and goes ahead once one copy is resolved', async () => {
    const { result } = await editingSession();
    const typeAndClose = (text: string) => {
      act(() => {
        current().document.getText('content').insert(0, text);
        result.current.setDirty(true);
      });
      act(() => {
        current().config.onClose?.({ event: { code: 4409 } });
      });
    };
    typeAndClose('first unsynced');
    await waitFor(() => expect(providerInstances).toHaveLength(2));
    typeAndClose('second unsynced');
    await waitFor(() => expect(providerInstances).toHaveLength(3));
    expect(result.current.recovery.pendingCopies.map((copy) => copy.text)).toEqual(['first unsynced', 'second unsynced']);

    // Both slots are taken: the stop's capture is refused, the fresh token is fetched but not used.
    typeAndClose('third unsynced');
    await waitFor(() => expect(getYjsToken).toHaveBeenCalledTimes(4));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(providerInstances).toHaveLength(3);
    expect(current().document.getText('content').toString()).toBe('third unsynced');

    act(() => {
      result.current.recovery.resolve(result.current.recovery.pendingCopies[0]);
    });
    await waitFor(() => expect(providerInstances).toHaveLength(4));
    expect(current().config.token).toBe('jwt.4');
    expect(result.current.recovery.pendingCopies.map((copy) => copy.text)).toEqual(['second unsynced', 'third unsynced']);
  });

  it('ordinary reconnects (auth failure, fresh token) keep each text until the new session syncs to it, then free the slot; they never hold the exchange', async () => {
    const { result } = await editingSession();
    for (const [index, text] of ['first edit', 'second edit', 'third edit'].entries()) {
      act(() => {
        const content = current().document.getText('content');
        content.delete(0, content.length);
        content.insert(0, text);
        result.current.setDirty(true);
      });
      act(() => {
        current().config.onAuthenticationFailed?.();
      });
      await waitFor(
        () => {
          expect(providerInstances).toHaveLength(index + 2);
          expect(result.current.recovery.pendingCopies.map((copy) => copy.text)).toEqual([text]);
        },
        { timeout: 5000 },
      );
      // The new session syncs to the same text (the server had it): the copy is compared and dropped.
      act(() => {
        const server = new Y.Doc();
        server.getText('content').insert(0, text);
        Y.applyUpdate(current().document, Y.encodeStateAsUpdate(server));
        current().config.onAuthenticated?.({ scope: 'read-write' });
        current().config.onSynced?.({ state: true });
        result.current.recovery.settleAgainstSynced(current().document.getText('content').toString());
      });
      expect(result.current.recovery.pendingCopies).toEqual([]);
    }
  }, 20000);

  it('after the token is refused until recovery gives up (setup became required), a new token brings the session back, keeping unsent input', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0, gcTime: 0 } } });
    const hook = renderHook(() => useEditorShell('page-1'), {
      wrapper: ({ children }: PropsWithChildren) => createElement(QueryClientProvider, { client }, children),
    });
    await waitFor(() => expect(providerInstances).toHaveLength(1));
    act(() => {
      current().config.onAuthenticated?.({ scope: 'read-write' });
      current().config.onSynced?.({ state: true });
    });
    const first = current();
    // The server closed the socket: typing from here on does not reach it.
    act(() => {
      first.document.getText('content').insert(0, 'typed but never sent');
      hook.result.current.setDirty(true);
    });
    getYjsToken.mockResolvedValue({ ok: false, status: 403, json: () => Promise.resolve({ error: { code: 'TWO_FACTOR_SETUP_REQUIRED', message: '' } }) });
    vi.useFakeTimers();
    act(() => {
      first.config.onAuthenticationFailed?.();
    });
    // The 1s, 2s and 4s backoff.
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(hook.result.current.session.authRecoveryExhausted).toBe(true);
    vi.useRealTimers();
    expect(providerInstances).toHaveLength(1);

    // Setup done: the dialog drops the token query, which is all the session needs.
    getYjsToken.mockResolvedValue(tokenOk('jwt.after-setup'));
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['yjsToken', 'page-1'], refetchType: 'active' });
    });
    await waitFor(() => expect(providerInstances).toHaveLength(2), { timeout: 5000 });
    expect(hook.result.current.recovery.pendingCopies.map((copy) => copy.text)).toEqual(['typed but never sent']);
    act(() => {
      current().config.onAuthenticated?.({ scope: 'read-write' });
      current().config.onSynced?.({ state: true });
    });
    await waitFor(() => expect(hook.result.current.session.authRecoveryExhausted).toBe(false));
    expect(hook.result.current.session.hasEverSynced).toBe(true);
  });

  it('a session with no unsaved local edits keeps nothing', async () => {
    const { result } = await editingSession();
    act(() => {
      current().document.getText('content').insert(0, 'a co-editor wrote this');
    });
    act(() => {
      current().config.onClose?.({ event: { code: 4409 } });
    });
    expect(result.current.recovery.pending).toBeNull();
  });
});
