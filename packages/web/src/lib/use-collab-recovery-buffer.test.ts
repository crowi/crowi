import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureRecoveryBeforeDispose, isRecoveryFull, useCollabRecoveryBuffer } from './use-collab-recovery-buffer';

/**
 * editor-preview-reliability §3 — local recovery buffer tests. Drives
 * the hook against the jsdom `localStorage` (real, per-test reset by
 * vitest's `restoreMocks` + an explicit clear).
 */

const KEY = (pageId: string) => `crowi:collab-recovery:${pageId}`;

beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
});

afterEach(() => {
  vi.useRealTimers();
  window.localStorage.clear();
  cleanup();
});

describe('useCollabRecoveryBuffer', () => {
  it('snapshots the editor text to localStorage on the interval while enabled', () => {
    let text = 'hello';
    renderHook(() =>
      useCollabRecoveryBuffer({
        pageId: 'p1',
        getText: () => text,
        enabled: true,
        snapshotIntervalMs: 1000,
      }),
    );

    expect(window.localStorage.getItem(KEY('p1'))).toBeNull();
    text = 'hello world';
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    const stored = JSON.parse(window.localStorage.getItem(KEY('p1'))!);
    expect(stored.text).toBe('hello world');
    expect(typeof stored.savedAt).toBe('number');
  });

  it('does not snapshot while disabled', () => {
    renderHook(() =>
      useCollabRecoveryBuffer({
        pageId: 'p1',
        getText: () => 'unsaved',
        enabled: false,
        snapshotIntervalMs: 1000,
      }),
    );
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(window.localStorage.getItem(KEY('p1'))).toBeNull();
  });

  it('snapshotNow writes immediately', () => {
    const { result } = renderHook(() =>
      useCollabRecoveryBuffer({
        pageId: 'p1',
        getText: () => 'flush me',
        enabled: false,
      }),
    );
    act(() => {
      result.current.snapshotNow();
    });
    expect(JSON.parse(window.localStorage.getItem(KEY('p1'))!).text).toBe('flush me');
  });

  it('surfaces a prior snapshot as `recoverable` on mount and clears it on demand', () => {
    window.localStorage.setItem(KEY('p1'), JSON.stringify({ text: 'recovered draft', savedAt: Date.now() }));
    const { result } = renderHook(() =>
      useCollabRecoveryBuffer({
        pageId: 'p1',
        getText: () => null,
        enabled: false,
      }),
    );
    expect(result.current.recoverable?.text).toBe('recovered draft');

    act(() => {
      result.current.clear();
    });
    expect(result.current.recoverable).toBeNull();
    expect(window.localStorage.getItem(KEY('p1'))).toBeNull();
  });

  it('ignores an expired snapshot (TTL) and sweeps it', () => {
    const stale = Date.now() - 48 * 60 * 60 * 1000; // 48h ago
    window.localStorage.setItem(KEY('p1'), JSON.stringify({ text: 'old', savedAt: stale }));
    const { result } = renderHook(() =>
      useCollabRecoveryBuffer({
        pageId: 'p1',
        getText: () => null,
        enabled: false,
        ttlMs: 24 * 60 * 60 * 1000,
      }),
    );
    expect(result.current.recoverable).toBeNull();
    expect(window.localStorage.getItem(KEY('p1'))).toBeNull();
  });

  it('M2 regression: after clear() (save success / explicit discard) a fresh mount sees no recoverable snapshot', () => {
    // M2 was: the recovery buffer was never cleared on a successful save or
    // an explicit discard, so the 24h TTL left a stale snapshot that
    // spuriously prompted "restore unsaved changes?" on the next mount (and
    // could restore over newer content). `edit-page-client` now calls
    // `recovery.clear()` in both branches; this asserts the hook contract
    // those calls rely on — once cleared, a later mount surfaces nothing.
    const { result, unmount } = renderHook(() =>
      useCollabRecoveryBuffer({
        pageId: 'p1',
        getText: () => 'about to be saved',
        enabled: false,
      }),
    );
    act(() => {
      result.current.snapshotNow();
    });
    expect(window.localStorage.getItem(KEY('p1'))).not.toBeNull();

    // Simulate the save-success / discard path.
    act(() => {
      result.current.clear();
    });
    unmount();

    // A fresh mount (re-open the page) must NOT surface the cleared buffer.
    const { result: remounted } = renderHook(() =>
      useCollabRecoveryBuffer({
        pageId: 'p1',
        getText: () => null,
        enabled: false,
      }),
    );
    expect(remounted.current.recoverable).toBeNull();
  });

  it('B3: never snapshots an EMPTY doc (would offer to replace real content with nothing)', () => {
    // An empty buffer must not be written — a later mount would otherwise
    // prompt "restore unsaved changes?" offering to replace the synced
    // content with an empty string. Both the interval and `snapshotNow`
    // must skip an empty getText.
    let text = '';
    const { result } = renderHook(() =>
      useCollabRecoveryBuffer({
        pageId: 'p1',
        getText: () => text,
        enabled: true,
        snapshotIntervalMs: 1000,
      }),
    );

    act(() => {
      vi.advanceTimersByTime(2000);
      result.current.snapshotNow();
    });
    expect(window.localStorage.getItem(KEY('p1'))).toBeNull();

    // Once it has real content, snapshotting resumes.
    text = 'now there is content';
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(JSON.parse(window.localStorage.getItem(KEY('p1'))!).text).toBe('now there is content');
  });

  it('B2: keeps snapshotting while enabled even after a transient sync dip (the caller gates on hasEverSynced)', () => {
    // The B2 contract the hook relies on: snapshotting is driven by the
    // `enabled` flag the caller passes (`hasEverSynced && !readonly && dirty`,
    // NOT the live `synced`), so offline edits during a transient disconnect
    // are still captured. We simulate "still enabled while offline" and assert
    // the timer keeps writing.
    let text = 'edited while offline';
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useCollabRecoveryBuffer({ pageId: 'p1', getText: () => text, enabled, snapshotIntervalMs: 1000 }),
      {
        initialProps: { enabled: true },
      },
    );

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(JSON.parse(window.localStorage.getItem(KEY('p1'))!).text).toBe('edited while offline');

    // Further offline edits keep being snapshotted while enabled.
    text = 'more offline edits';
    rerender({ enabled: true });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(JSON.parse(window.localStorage.getItem(KEY('p1'))!).text).toBe('more offline edits');
    expect(result.current.recoverable).toBeNull(); // own-session snapshots aren't surfaced as recoverable
  });

  it('tail (round 3): clear() cancels the armed interval so a pending tick cannot resurrect the cleared buffer', () => {
    // The race: `clear()` removes the entry + sets recoverable=null, but the
    // still-armed 5s snapshot interval (active while `enabled`) fires moments
    // later and re-writes the buffer we just cleared, resurrecting a stale
    // "restore unsaved changes?" prompt on the next mount. `clear()` must
    // cancel the timer + suppress the flush handlers until the next enable
    // cycle re-arms them.
    const text = 'unsaved work';
    const { result } = renderHook(() =>
      useCollabRecoveryBuffer({
        pageId: 'p1',
        getText: () => text,
        enabled: true,
        snapshotIntervalMs: 1000,
      }),
    );

    // First tick writes the buffer.
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(window.localStorage.getItem(KEY('p1'))).not.toBeNull();

    // Clear (e.g. the user restored / discarded). The interval is still armed
    // (enabled is unchanged), so without the fix the next tick would re-write.
    act(() => {
      result.current.clear();
    });
    expect(window.localStorage.getItem(KEY('p1'))).toBeNull();

    // Advance well past several interval periods — the cancelled timer must
    // not resurrect the buffer.
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(window.localStorage.getItem(KEY('p1'))).toBeNull();

    // A deliberate snapshotNow lifts suppression so the buffer can be kept
    // fresh again (the user is editing once more).
    act(() => {
      result.current.snapshotNow();
    });
    expect(JSON.parse(window.localStorage.getItem(KEY('p1'))!).text).toBe('unsaved work');
  });

  it('is a no-op when pageId is null (create flow)', () => {
    const { result } = renderHook(() =>
      useCollabRecoveryBuffer({
        pageId: null,
        getText: () => 'x',
        enabled: true,
        snapshotIntervalMs: 500,
      }),
    );
    act(() => {
      vi.advanceTimersByTime(2000);
      result.current.snapshotNow();
    });
    expect(window.localStorage.length).toBe(0);
    expect(result.current.recoverable).toBeNull();
  });
});

describe('D-8: teardown直前の全文/空文字、旧snapshotを新seed/別saveで上書きしない、until-resolvedの本文/空文字をcapture→unmount→25時間/7日後remountでも提示、通常/marker無し旧entryはTTL削除、明示解決だけclear、storage拒否を検知', () => {
  const HOUR = 60 * 60 * 1000;
  const mount = (pageId: string, getText: () => string | null = () => null, enabled = false) =>
    renderHook(() => useCollabRecoveryBuffer({ pageId, getText, enabled, snapshotIntervalMs: 1000 }));

  it.each([
    ['the full text', 'line one\nline two'],
    ['an empty text', ''],
  ])('keeps %s captured just before teardown, marked until-resolved', (_label, text) => {
    const { result } = mount('p1');
    let outcome: { stored: boolean } | undefined;
    act(() => {
      outcome = result.current.captureBeforeDispose('p1', text);
    });
    expect(outcome).toEqual({ stored: true, kept: true });
    const stored = JSON.parse(window.localStorage.getItem(KEY('p1'))!);
    expect(stored).toMatchObject({ text, retention: 'until-resolved' });
    expect(result.current.pending).toMatchObject({ text, retention: 'until-resolved', persisted: true });
  });

  it.each([
    ['25 hours', 25 * HOUR],
    ['7 days', 7 * 24 * HOUR],
  ])('an until-resolved copy (and an empty one) survives unmount and is offered again after %s', (_label, elapsed) => {
    for (const [pageId, text] of [
      ['p-body', 'kept body'],
      ['p-empty', ''],
    ] as const) {
      const first = mount(pageId);
      act(() => {
        first.result.current.captureBeforeDispose(pageId, text);
      });
      first.unmount();
      vi.setSystemTime(Date.now() + elapsed);
      const again = mount(pageId);
      expect(again.result.current.recoverable).toMatchObject({ text, retention: 'until-resolved' });
      expect(again.result.current.pending).toMatchObject({ text });
      again.unmount();
    }
  });

  it('an ordinary snapshot, and an old entry without the marker, still expire after the TTL', () => {
    window.localStorage.setItem(KEY('old'), JSON.stringify({ text: 'legacy entry', savedAt: Date.now() }));
    const { result, unmount } = mount('p1', () => 'periodic', true);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    unmount();
    vi.setSystemTime(Date.now() + 25 * HOUR);
    expect(mount('p1').result.current.recoverable).toBeNull();
    expect(mount('old').result.current.recoverable).toBeNull();
    expect(window.localStorage.getItem(KEY('old'))).toBeNull();
    expect(result.current.pending).toBeNull();
  });

  it('the periodic timer, a new seed, a pagehide flush and an ordinary clear never overwrite or remove the pending copy', () => {
    let text = 'new session text';
    const { result } = mount('p1', () => text, true);
    act(() => {
      result.current.captureBeforeDispose('p1', 'old session text');
    });
    act(() => {
      vi.advanceTimersByTime(3000);
      window.dispatchEvent(new Event('pagehide'));
      result.current.snapshotNow();
    });
    text = 'saved elsewhere';
    act(() => {
      result.current.clear();
    });
    expect(JSON.parse(window.localStorage.getItem(KEY('p1'))!)).toMatchObject({ text: 'old session text', retention: 'until-resolved' });
    expect(result.current.pending?.text).toBe('old session text');
  });

  it('a second, different capture is kept next to the unresolved one, oldest first', () => {
    const { result } = mount('p1');
    act(() => {
      result.current.captureBeforeDispose('p1', 'first');
    });
    let second: { stored: boolean; kept: boolean } | undefined;
    act(() => {
      second = result.current.captureBeforeDispose('p1', 'second');
    });
    expect(second).toEqual({ stored: true, kept: true });
    expect(result.current.pending?.text).toBe('first');
    expect(result.current.pendingCopies.map((copy) => copy.text)).toEqual(['first', 'second']);
    expect(JSON.parse(window.localStorage.getItem(KEY('p1'))!)).toMatchObject({ text: 'first', retention: 'until-resolved' });
    // Both survive a reload of the page.
    expect(mount('p1').result.current.pendingCopies.map((copy) => copy.text)).toEqual(['first', 'second']);
  });

  it('two token swaps with different unsynced text: both stay recoverable, offered one after the other', () => {
    let live = 'typed before the first drop';
    const { result } = mount('p1', () => live, true);
    // First exchange: the old document is captured, and offered at once (not only on the next mount).
    act(() => {
      result.current.captureBeforeDispose('p1', live);
    });
    expect(result.current.recoverable).toMatchObject({ text: 'typed before the first drop', retention: 'until-resolved' });
    // The user keeps typing in the new session; the periodic snapshot still keeps that text.
    live = 'typed before the second drop';
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(JSON.parse(window.localStorage.getItem(`${KEY('p1')}:latest`)!).text).toBe('typed before the second drop');
    // Second exchange before the first copy was resolved.
    act(() => {
      result.current.captureBeforeDispose('p1', live);
    });
    expect(result.current.pendingCopies.map((copy) => copy.text)).toEqual(['typed before the first drop', 'typed before the second drop']);
    expect(result.current.recoverable?.text).toBe('typed before the first drop');
    // Resolving the first offers the second.
    act(() => {
      result.current.resolve(result.current.pendingCopies[0]);
    });
    expect(result.current.recoverable).toMatchObject({ text: 'typed before the second drop', retention: 'until-resolved' });
    expect(JSON.parse(window.localStorage.getItem(KEY('p1'))!)).toMatchObject({ text: 'typed before the second drop', retention: 'until-resolved' });
    expect(window.localStorage.getItem(`${KEY('p1')}:next`)).toBeNull();
  });

  it('resolving the last copy mid-session keeps the periodic snapshot running', () => {
    let text = 'before the resolve';
    const { result } = mount('p1', () => text, true);
    act(() => {
      result.current.captureBeforeDispose('p1', 'kept copy');
    });
    act(() => {
      result.current.resolve();
    });
    text = 'typed after the resolve';
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(JSON.parse(window.localStorage.getItem(KEY('p1'))!)).toMatchObject({ text: 'typed after the resolve' });
  });

  it('a resolve for a copy that is no longer pending is a no-op', () => {
    const { result } = mount('p1');
    act(() => {
      result.current.captureBeforeDispose('p1', 'first');
      result.current.captureBeforeDispose('p1', 'second');
    });
    const first = result.current.pendingCopies[0];
    act(() => {
      result.current.resolve(first);
    });
    act(() => {
      result.current.resolve(first);
    });
    expect(result.current.pendingCopies.map((copy) => copy.text)).toEqual(['second']);
  });

  it('a third, different capture is refused while two are pending, and kept once one is resolved', () => {
    const { result } = mount('p1');
    act(() => {
      result.current.captureBeforeDispose('p1', 'first');
      result.current.captureBeforeDispose('p1', 'second');
    });
    expect(isRecoveryFull('p1')).toBe(true);
    let third: { stored: boolean; kept: boolean } | undefined;
    act(() => {
      third = result.current.captureBeforeDispose('p1', 'third');
    });
    expect(third).toEqual({ stored: false, kept: false });
    expect(result.current.pendingCopies.map((copy) => copy.text)).toEqual(['first', 'second']);
    act(() => {
      result.current.resolve();
    });
    expect(isRecoveryFull('p1')).toBe(false);
    act(() => {
      third = result.current.captureBeforeDispose('p1', 'third');
    });
    expect(third).toEqual({ stored: true, kept: true });
    expect(result.current.pendingCopies.map((copy) => copy.text)).toEqual(['second', 'third']);
  });

  it('after the last copy is resolved, the side snapshot moves to the main key without being offered to this session', () => {
    const { result } = mount('p1', () => 'current session text', true);
    act(() => {
      result.current.captureBeforeDispose('p1', 'old session text');
    });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    act(() => {
      result.current.resolve();
    });
    expect(result.current.recoverable).toBeNull();
    expect(JSON.parse(window.localStorage.getItem(KEY('p1'))!)).toMatchObject({ text: 'current session text' });
    expect(window.localStorage.getItem(`${KEY('p1')}:latest`)).toBeNull();
    // clear() (after a save) removes it, so a later mount is not prompted.
    act(() => {
      result.current.clear();
    });
    expect(window.localStorage.getItem(KEY('p1'))).toBeNull();
  });

  it('a side snapshot an earlier visit left behind is offered first as an ordinary snapshot, never taking a slot or being overwritten', () => {
    const first = mount('p1', () => 'typed after the copy');
    act(() => {
      first.result.current.captureBeforeDispose('p1', 'old copy');
      first.result.current.snapshotNow();
    });
    first.unmount();
    const again = mount('p1', () => 'next visit text', true);
    expect(again.result.current.recoverable).toEqual({ text: 'typed after the copy', savedAt: expect.any(Number) });
    expect(again.result.current.pendingCopies.map((copy) => copy.text)).toEqual(['old copy']);
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(JSON.parse(window.localStorage.getItem(`${KEY('p1')}:latest`)!).text).toBe('typed after the copy');
    // Answering it (restore, dismiss, or it matched the synced document) hands over to the pending copy.
    act(() => {
      again.result.current.clear();
    });
    expect(again.result.current.recoverable?.text).toBe('old copy');
    expect(again.result.current.pendingCopies.map((copy) => copy.text)).toEqual(['old copy']);
  });

  it('a left-behind side snapshot stays offered while a pending copy is resolved under it', () => {
    const first = mount('p1', () => 'typed after both copies');
    act(() => {
      first.result.current.captureBeforeDispose('p1', 'copy one');
      first.result.current.captureBeforeDispose('p1', 'copy two');
      first.result.current.snapshotNow();
    });
    first.unmount();
    const again = mount('p1', () => 'next visit text', true);
    expect(again.result.current.recoverable?.text).toBe('typed after both copies');
    act(() => {
      again.result.current.resolve();
    });
    expect(again.result.current.recoverable?.text).toBe('typed after both copies');
    expect(again.result.current.pendingCopies.map((copy) => copy.text)).toEqual(['copy two']);
  });

  it('a copy equal to the text the next session syncs to is dropped; a different one is kept and marked compared, once', () => {
    const { result } = mount('p1');
    act(() => {
      result.current.captureBeforeDispose('p1', 'already on the server');
    });
    act(() => {
      result.current.settleAgainstSynced('already on the server');
    });
    expect(result.current.pendingCopies).toEqual([]);
    expect(window.localStorage.getItem(KEY('p1'))).toBeNull();

    act(() => {
      result.current.captureBeforeDispose('p1', 'never reached the server');
    });
    const copy = result.current.pendingCopies[0];
    expect(result.current.isSettled(copy)).toBe(false);
    act(() => {
      result.current.settleAgainstSynced('what the server has');
    });
    expect(result.current.isSettled(copy)).toBe(true);
    // Compared once: a later document that happens to match does not drop it.
    act(() => {
      result.current.settleAgainstSynced('never reached the server');
    });
    expect(result.current.pendingCopies.map((c) => c.text)).toEqual(['never reached the server']);
  });

  it('only an explicit resolve clears it', () => {
    const { result } = mount('p1');
    act(() => {
      result.current.captureBeforeDispose('p1', 'kept');
    });
    act(() => {
      result.current.resolve();
    });
    expect(window.localStorage.getItem(KEY('p1'))).toBeNull();
    expect(result.current.pending).toBeNull();
    expect(result.current.recoverable).toBeNull();
  });

  it('a storage refusal is reported and the copy is held in memory', () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    try {
      const { result } = mount('p-refused');
      let outcome: { stored: boolean } | undefined;
      act(() => {
        outcome = result.current.captureBeforeDispose('p-refused', 'only in memory');
      });
      expect(outcome).toEqual({ stored: false, kept: true });
      expect(result.current.pending).toMatchObject({ text: 'only in memory', persisted: false });
      act(() => {
        result.current.resolve();
      });
      expect(result.current.pending).toBeNull();
    } finally {
      setItem.mockRestore();
    }
  });

  it('the module-level capture works with no hook mounted (synchronous teardown)', () => {
    expect(captureRecoveryBeforeDispose('p-direct', 'from teardown')).toEqual({ stored: true, kept: true });
    expect(mount('p-direct').result.current.pending?.text).toBe('from teardown');
  });
});

describe('answering a restore prompt drops only the offered copy', () => {
  const mountDirty = (pageId: string, getText: () => string) =>
    renderHook(({ enabled }) => useCollabRecoveryBuffer({ pageId, enabled, getText }), { initialProps: { enabled: false } });

  it('keeps snapshotting new edits after the previous session prompt is dismissed while dirty', () => {
    let text = 'previous';
    const first = mountDirty('p1', () => text);
    act(() => {
      first.result.current.snapshotNow();
    });
    first.unmount();
    const second = mountDirty('p1', () => text);
    const offered = second.result.current.recoverable!;
    expect(offered.text).toBe('previous');
    text = 'edited';
    second.rerender({ enabled: true });
    act(() => {
      vi.advanceTimersByTime(6000);
    });
    expect(JSON.parse(window.localStorage.getItem(KEY('p1'))!).text).toBe('edited');
    act(() => {
      second.result.current.dismiss(offered);
    });
    expect(second.result.current.recoverable).toBeNull();
    expect(JSON.parse(window.localStorage.getItem(KEY('p1'))!).text).toBe('edited');
    text = 'more typing';
    act(() => {
      vi.advanceTimersByTime(12000);
    });
    expect(JSON.parse(window.localStorage.getItem(KEY('p1'))!).text).toBe('more typing');
    text = 'typed just before closing';
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    second.unmount();
    expect(mountDirty('p1', () => text).result.current.recoverable?.text).toBe('typed just before closing');
  });

  it('removes the offered copy when it is still the stored one', () => {
    window.localStorage.setItem(KEY('p1'), JSON.stringify({ text: 'offered', savedAt: Date.now() }));
    const { result } = mountDirty('p1', () => 'live');
    act(() => {
      result.current.dismiss(result.current.recoverable!);
    });
    expect(window.localStorage.getItem(KEY('p1'))).toBeNull();
    expect(result.current.recoverable).toBeNull();
  });

  it('dismissing a left-behind side snapshot hands over to the pending copy and lets this session snapshot again', () => {
    const first = renderHook(() => useCollabRecoveryBuffer({ pageId: 'p1', enabled: false, getText: () => 'typed after the copy' }));
    act(() => {
      first.result.current.captureBeforeDispose('p1', 'old copy');
      first.result.current.snapshotNow();
    });
    first.unmount();
    const again = renderHook(() => useCollabRecoveryBuffer({ pageId: 'p1', enabled: true, getText: () => 'next visit text', snapshotIntervalMs: 1000 }));
    act(() => {
      again.result.current.dismiss(again.result.current.recoverable!);
    });
    expect(again.result.current.recoverable?.text).toBe('old copy');
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(JSON.parse(window.localStorage.getItem(`${KEY('p1')}:latest`)!).text).toBe('next visit text');
    expect(again.result.current.pendingCopies.map((copy) => copy.text)).toEqual(['old copy']);
  });

  it('after a save clears the buffer, neither the timer nor a pagehide brings the saved text back', () => {
    const { result, unmount } = renderHook(() =>
      useCollabRecoveryBuffer({ pageId: 'p1', enabled: true, getText: () => 'saved text', snapshotIntervalMs: 1000 }),
    );
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(window.localStorage.getItem(KEY('p1'))).not.toBeNull();
    act(() => {
      result.current.clear();
    });
    act(() => {
      vi.advanceTimersByTime(5000);
      window.dispatchEvent(new Event('pagehide'));
    });
    unmount();
    expect(window.localStorage.getItem(KEY('p1'))).toBeNull();
  });
});

describe('an expired side snapshot', () => {
  it('is not offered ahead of the unresolved copy after the TTL', () => {
    captureRecoveryBeforeDispose('p1', 'permanent');
    const first = renderHook(() => useCollabRecoveryBuffer({ pageId: 'p1', enabled: true, getText: () => 'expired' }));
    act(() => {
      first.result.current.snapshotNow();
    });
    first.unmount();
    vi.advanceTimersByTime(25 * 60 * 60 * 1000);
    const second = renderHook(() => useCollabRecoveryBuffer({ pageId: 'p1', enabled: false, getText: () => 'expired' }));
    expect(second.result.current.pending?.text).toBe('permanent');
    expect(second.result.current.recoverable?.text).toBe('permanent');
    expect(window.localStorage.getItem(`${KEY('p1')}:latest`)).toBeNull();
  });
});
