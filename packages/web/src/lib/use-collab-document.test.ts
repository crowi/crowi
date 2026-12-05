import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import * as Y from 'yjs';

// Fake HocuspocusProvider — captures `onStatus` / `onAuthenticationFailed`
// callbacks so tests can trigger transitions explicitly. We use
// `vi.hoisted` to lift the constructor + the per-test instance list
// above the auto-hoisted `vi.mock` call so both the factory and the
// test bodies can reach them without a TDZ violation.
const { FakeProvider, providerInstances } = vi.hoisted(() => {
  interface Instance {
    destroy: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    document: Y.Doc;
    awareness: object;
    config: {
      onStatus?: (e: { status: string }) => void;
      onAuthenticationFailed?: () => void;
      onSynced?: (e: { state: boolean }) => void;
      onAuthenticated?: (e: { scope: string }) => void;
      onClose?: (e: { event: { code: number } }) => void;
      onStateless?: (e: { payload: string }) => void;
    } & Record<string, unknown>;
  }
  const instances: Instance[] = [];
  class FakeProvider {
    destroy: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
    document: Y.Doc;
    awareness: object;
    config: Instance['config'];
    constructor(config: Instance['config']) {
      this.config = config;
      this.destroy = vi.fn();
      this.disconnect = vi.fn();
      // Hocuspocus normally creates its own Y.Doc when `document` is
      // not passed, but our hook always passes one. Mirror that here
      // so observers on `yText` keep working in tests.
      // The hook always supplies a document; we just rely on that
      // here to avoid importing yjs inside the hoisted factory block.
      this.document = config.document as Y.Doc;
      this.awareness = {
        setLocalState: vi.fn(),
        setLocalStateField: vi.fn(),
        getStates: () => new Map(),
        on: vi.fn(),
        off: vi.fn(),
      };
      instances.push({
        destroy: this.destroy,
        disconnect: this.disconnect,
        document: this.document,
        awareness: this.awareness,
        config,
      });
    }
    sendStateless = vi.fn();
  }
  return { FakeProvider, providerInstances: instances };
});
vi.mock('@hocuspocus/provider', () => ({
  HocuspocusProvider: FakeProvider,
  WebSocketStatus: {
    Connecting: 'connecting',
    Connected: 'connected',
    Disconnected: 'disconnected',
  },
}));

import { useCollabDocument } from './use-collab-document';

beforeEach(() => {
  providerInstances.length = 0;
});

describe('useCollabDocument', () => {
  it('does not create a provider when pageId is missing', () => {
    renderHook(() => useCollabDocument({ pageId: null, wsToken: null }));
    expect(providerInstances).toHaveLength(0);
  });

  it('does not create a provider when wsToken is missing', () => {
    renderHook(() => useCollabDocument({ pageId: 'page-1', wsToken: null }));
    expect(providerInstances).toHaveLength(0);
  });

  it('builds the provider once pageId + wsToken are both supplied', () => {
    const { result } = renderHook(() => useCollabDocument({ pageId: 'page-1', wsToken: 'jwt.abc' }));
    expect(providerInstances).toHaveLength(1);
    expect(providerInstances[0].config.name).toBe('page-1');
    expect(providerInstances[0].config.token).toBe('jwt.abc');
    expect(result.current.yText).not.toBeNull();
    expect(result.current.yUndoManager).not.toBeNull();
    expect(result.current.awareness).not.toBeNull();
  });

  it('reports the status emitted by the provider', () => {
    const { result } = renderHook(() => useCollabDocument({ pageId: 'page-1', wsToken: 'jwt.abc' }));
    expect(result.current.status).toBe('connecting');

    act(() => {
      providerInstances[0].config.onStatus?.({ status: 'connected' });
    });
    expect(result.current.status).toBe('connected');

    act(() => {
      providerInstances[0].config.onStatus?.({ status: 'disconnected' });
    });
    expect(result.current.status).toBe('disconnected');
  });

  it('flips readonly on authentication failure', () => {
    const { result } = renderHook(() => useCollabDocument({ pageId: 'page-1', wsToken: 'jwt.abc' }));
    expect(result.current.readonly).toBe(false);

    act(() => {
      providerInstances[0].config.onAuthenticationFailed?.();
    });
    expect(result.current.readonly).toBe(true);
    expect(result.current.status).toBe('auth-failed');
  });

  it('starts unsynced and flips synced on the onSynced callback (§2)', () => {
    const { result } = renderHook(() => useCollabDocument({ pageId: 'page-1', wsToken: 'jwt.abc' }));
    // `status: connected` can stand before the initial sync, so synced
    // must start false even after the socket opens.
    expect(result.current.synced).toBe(false);
    act(() => {
      providerInstances[0].config.onStatus?.({ status: 'connected' });
    });
    expect(result.current.synced).toBe(false);

    act(() => {
      providerInstances[0].config.onSynced?.({ state: true });
    });
    expect(result.current.synced).toBe(true);
  });

  it('resets synced to false on disconnect and on auth failure (§2)', () => {
    const { result } = renderHook(() => useCollabDocument({ pageId: 'page-1', wsToken: 'jwt.abc' }));
    act(() => {
      providerInstances[0].config.onSynced?.({ state: true });
    });
    expect(result.current.synced).toBe(true);

    act(() => {
      providerInstances[0].config.onStatus?.({ status: 'disconnected' });
    });
    expect(result.current.synced).toBe(false);

    act(() => {
      providerInstances[0].config.onSynced?.({ state: true });
    });
    expect(result.current.synced).toBe(true);
    act(() => {
      providerInstances[0].config.onAuthenticationFailed?.();
    });
    expect(result.current.synced).toBe(false);
  });

  it('propagates the initialReadonly bit from the wsToken response', () => {
    const { result } = renderHook(() => useCollabDocument({ pageId: 'page-1', wsToken: 'jwt.abc', initialReadonly: true }));
    expect(result.current.readonly).toBe(true);
  });

  it('destroys the provider on unmount', () => {
    const { unmount } = renderHook(() => useCollabDocument({ pageId: 'page-1', wsToken: 'jwt.abc' }));
    expect(providerInstances).toHaveLength(1);
    const destroy = providerInstances[0].destroy;
    unmount();
    expect(destroy).toHaveBeenCalled();
  });

  it('tears down and rebuilds the provider when wsToken changes', () => {
    const { rerender } = renderHook(({ token }) => useCollabDocument({ pageId: 'page-1', wsToken: token }), {
      initialProps: { token: 'jwt.first' },
    });
    expect(providerInstances).toHaveLength(1);
    const firstDestroy = providerInstances[0].destroy;

    rerender({ token: 'jwt.second' });
    expect(firstDestroy).toHaveBeenCalled();
    expect(providerInstances).toHaveLength(2);
    expect(providerInstances[1].config.token).toBe('jwt.second');
  });

  it('tears down and rebuilds the provider when pageId changes', () => {
    const { rerender } = renderHook(({ pageId }) => useCollabDocument({ pageId, wsToken: 'jwt' }), {
      initialProps: { pageId: 'page-1' },
    });
    expect(providerInstances).toHaveLength(1);
    const firstDestroy = providerInstances[0].destroy;

    rerender({ pageId: 'page-2' });
    expect(firstDestroy).toHaveBeenCalled();
    expect(providerInstances).toHaveLength(2);
    expect(providerInstances[1].config.name).toBe('page-2');
  });

  describe('D-2/8: onStatusとauthenticated readonly、旧token拒否→新token、cap downgrade', () => {
    it('reflects the scope the server authenticated with, including a cap downgrade to readonly', () => {
      const { result } = renderHook(() => useCollabDocument({ pageId: 'page-1', wsToken: 'jwt.abc' }));
      act(() => {
        providerInstances[0].config.onAuthenticated?.({ scope: 'read-write' });
      });
      expect(result.current.readonly).toBe(false);
      act(() => {
        providerInstances[0].config.onAuthenticated?.({ scope: 'readonly' });
      });
      expect(result.current.readonly).toBe(true);
    });

    it.each([
      [4403, 'revoked'],
      [4409, 'epoch-changed'],
    ] as const)('close %i stops editing, keeps the text through the capture and does not reconnect with the old token', (code, reason) => {
      const onBeforeDispose = vi.fn();
      const { result } = renderHook(() => useCollabDocument({ pageId: 'page-1', wsToken: 'jwt.old', onBeforeDispose }));
      act(() => {
        providerInstances[0].config.onAuthenticated?.({ scope: 'read-write' });
        providerInstances[0].config.onSynced?.({ state: true });
        providerInstances[0].document.getText('content').insert(0, 'typed just before the close');
      });
      act(() => {
        providerInstances[0].config.onClose?.({ event: { code } });
      });
      expect(result.current.stopped).toBe(reason);
      expect(result.current.readonly).toBe(true);
      expect(result.current.synced).toBe(false);
      expect(providerInstances[0].disconnect).toHaveBeenCalled();
      expect(onBeforeDispose).toHaveBeenCalledWith('page-1', 'typed just before the close', reason, { locallyEdited: true });
    });

    it('a normal close neither stops nor captures', () => {
      const onBeforeDispose = vi.fn();
      const { result } = renderHook(() => useCollabDocument({ pageId: 'page-1', wsToken: 'jwt.old', onBeforeDispose }));
      act(() => {
        providerInstances[0].config.onClose?.({ event: { code: 1000 } });
      });
      expect(result.current.stopped).toBeNull();
      expect(onBeforeDispose).not.toHaveBeenCalled();
    });

    it('a force-reload message stops editing and captures an empty document too', () => {
      const onBeforeDispose = vi.fn();
      const { result } = renderHook(() => useCollabDocument({ pageId: 'page-1', wsToken: 'jwt.old', onBeforeDispose }));
      act(() => {
        providerInstances[0].config.onStateless?.({ payload: JSON.stringify({ kind: 'crowi:force-reload', reason: 'page-renamed' }) });
      });
      expect(result.current.stopped).toBe('force-reload');
      expect(onBeforeDispose).toHaveBeenCalledWith('page-1', '', 'force-reload', { locallyEdited: false });
    });

    it('the old token is refused, a new token rebuilds an editable session and the stop is cleared', () => {
      const onBeforeDispose = vi.fn();
      const { result, rerender } = renderHook(({ token }) => useCollabDocument({ pageId: 'page-1', wsToken: token, onBeforeDispose }), {
        initialProps: { token: 'jwt.old' },
      });
      act(() => {
        providerInstances[0].config.onClose?.({ event: { code: 4409 } });
      });
      expect(result.current.readonly).toBe(true);
      rerender({ token: 'jwt.new' });
      expect(providerInstances).toHaveLength(2);
      expect(providerInstances[1].config.token).toBe('jwt.new');
      expect(result.current.stopped).toBeNull();
      act(() => {
        providerInstances[1].config.onAuthenticated?.({ scope: 'read-write' });
      });
      expect(result.current.readonly).toBe(false);
      // The stopped document was captured once, at the stop; the rebuild did not capture it again.
      expect(onBeforeDispose).toHaveBeenCalledTimes(1);
    });

    it('a capture that was not kept is offered again', () => {
      const onBeforeDispose = vi.fn().mockReturnValueOnce(false);
      const { rerender } = renderHook(({ token }) => useCollabDocument({ pageId: 'page-1', wsToken: token, onBeforeDispose }), {
        initialProps: { token: 'jwt.old' },
      });
      act(() => {
        providerInstances[0].document.getText('content').insert(0, 'not kept yet');
        providerInstances[0].config.onClose?.({ event: { code: 4409 } });
      });
      rerender({ token: 'jwt.new' });
      expect(onBeforeDispose).toHaveBeenNthCalledWith(1, 'page-1', 'not kept yet', 'epoch-changed', { locallyEdited: true });
      // Nothing holds it (no holdExchange), so the stopped document is offered again at once, and not a third time at
      // the teardown.
      expect(onBeforeDispose).toHaveBeenNthCalledWith(2, 'page-1', 'not kept yet', 'epoch-changed', { locallyEdited: true });
      expect(onBeforeDispose).toHaveBeenCalledTimes(2);
    });

    it('a document that only received remote updates is reported as not locally edited', () => {
      const onBeforeDispose = vi.fn();
      const { rerender } = renderHook(({ token }) => useCollabDocument({ pageId: 'page-1', wsToken: token, onBeforeDispose }), {
        initialProps: { token: 'jwt.a' },
      });
      const remote = new Y.Doc();
      remote.getText('content').insert(0, 'from a co-editor');
      act(() => {
        Y.applyUpdate(providerInstances[0].document, Y.encodeStateAsUpdate(remote));
      });
      rerender({ token: 'jwt.b' });
      expect(onBeforeDispose).toHaveBeenCalledWith('page-1', 'from a co-editor', 'token-swap', { locallyEdited: false });
    });

    it('holds a new token while the document has local edits no capture kept and holdExchange says so, and takes it once released', () => {
      let hold = true;
      const onBeforeDispose = vi.fn();
      const { result, rerender } = renderHook(
        ({ token }) => useCollabDocument({ pageId: 'page-1', wsToken: token, onBeforeDispose, holdExchange: () => hold }),
        { initialProps: { token: 'jwt.a' } },
      );
      act(() => {
        providerInstances[0].document.getText('content').insert(0, 'not acknowledged');
      });
      expect(result.current.uncapturedText).toBe(true);
      rerender({ token: 'jwt.b' });
      expect(providerInstances).toHaveLength(1);
      expect(onBeforeDispose).not.toHaveBeenCalled();
      hold = false;
      rerender({ token: 'jwt.b' });
      expect(providerInstances).toHaveLength(2);
      expect(providerInstances[1].config.token).toBe('jwt.b');
      expect(onBeforeDispose).toHaveBeenCalledTimes(1);
    });

    it('a stopped document whose capture was refused is kept as soon as holdExchange frees, without waiting for a new token', () => {
      let hold = true;
      const onBeforeDispose = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
      const { result, rerender } = renderHook(() => useCollabDocument({ pageId: 'page-1', wsToken: 'jwt.a', onBeforeDispose, holdExchange: () => hold }));
      act(() => {
        providerInstances[0].document.getText('content').insert(0, 'refused at the stop');
        providerInstances[0].config.onClose?.({ event: { code: 4403 } });
      });
      expect(onBeforeDispose).toHaveBeenCalledTimes(1);
      expect(result.current.uncapturedText).toBe(true);
      hold = false;
      rerender();
      expect(onBeforeDispose).toHaveBeenCalledTimes(2);
      expect(onBeforeDispose).toHaveBeenLastCalledWith('page-1', 'refused at the stop', 'revoked', { locallyEdited: true });
      expect(result.current.uncapturedText).toBe(false);
    });

    it('a token reissue for the same page captures the dropped document synchronously; a page change or unmount does not', () => {
      const onBeforeDispose = vi.fn();
      const { rerender, unmount } = renderHook(({ pageId, token }) => useCollabDocument({ pageId, wsToken: token, onBeforeDispose }), {
        initialProps: { pageId: 'page-1', token: 'jwt.a' },
      });
      act(() => {
        providerInstances[0].document.getText('content').insert(0, 'local input');
      });
      rerender({ pageId: 'page-1', token: 'jwt.b' });
      expect(onBeforeDispose).toHaveBeenCalledWith('page-1', 'local input', 'token-swap', { locallyEdited: true });
      rerender({ pageId: 'page-2', token: 'jwt.b' });
      unmount();
      expect(onBeforeDispose).toHaveBeenCalledTimes(1);
    });
  });
});
