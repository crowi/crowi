'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

/**
 * editor-preview-reliability §3 — local recovery buffer for the collab
 * editor.
 *
 * The realtime editor keeps the in-progress document in an in-memory
 * Y.Doc / CodeMirror buffer that is destroyed by any of:
 *   - `force-reload` (`window.location.reload()` after a server
 *     `crowi:force-reload` or a save `CONFLICT`),
 *   - the 20-editor-cap readonly flip (writes silently rejected),
 *   - `auth-failed` (the WebSocket is rejected; unsynced local edits
 *     never reached the server).
 *
 * In every one of those cases the user's most recent typing may only
 * exist in the browser. This hook periodically snapshots the current
 * editor text into `localStorage` (page-scoped, TTL'd) so that, after a
 * reload / recovery, we can offer to restore it. The buffer is the ONLY
 * sanctioned client-buffer use (the spec keeps the server Document as
 * the save source of truth — see the spec's architecture note); it never
 * feeds a save, only a restore proposal the user explicitly accepts.
 *
 * Storage shape (one key per page): `crowi:collab-recovery:<pageId>` →
 * `{ text, savedAt, retention? }`. We keep only the latest snapshot per page; the
 * TTL sweeps stale entries on read so a one-off crash doesn't leave a
 * forever-pending restore prompt. An until-resolved copy is the exception: no
 * TTL, no overwrite, no clear, until the user resolves it.
 */

const KEY_PREFIX = 'crowi:collab-recovery:';

/** Default snapshot cadence — frequent enough to bound loss, cheap (one localStorage write). */
const DEFAULT_SNAPSHOT_INTERVAL_MS = 5_000;

/** Entries older than this are treated as expired and ignored / swept. */
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // 24h

/**
 * `until-resolved` marks the copy captured when a session's document was swapped out from under the user (a token
 * reissue, an epoch change, a force-reload, a lost permission). It is kept past the TTL and across tabs and visits
 * until the user resolves it, and nothing else may overwrite or remove it.
 */
export type RecoveryRetention = 'until-resolved';

interface RecoveryEntry {
  text: string;
  savedAt: number;
  retention?: RecoveryRetention;
}

export interface RecoverySnapshot {
  text: string;
  savedAt: number;
  retention?: RecoveryRetention;
  /** `false` only for an until-resolved copy the browser refused to store: it lives in this tab's memory alone. */
  persisted?: boolean;
}

export interface CaptureBeforeDisposeResult {
  /** The copy is in localStorage. `false` means it is held in memory only (or a different copy is still pending). */
  stored: boolean;
}

export interface UseCollabRecoveryBufferOptions {
  /** Page the buffer is scoped to. `null` disables the buffer (create flow). */
  pageId: string | null | undefined;
  /**
   * Live getter for the current editor text. Called on the snapshot
   * interval; return `null` to skip a snapshot (editor not ready). Keep
   * it cheap — it runs on a timer.
   */
  getText: () => string | null;
  /**
   * Whether snapshotting is active. Callers pass `synced && !readonly` so
   * we only snapshot a real editing session, and `dirty` so an untouched
   * doc doesn't overwrite a meaningful buffer with its seed text.
   */
  enabled: boolean;
  snapshotIntervalMs?: number;
  ttlMs?: number;
}

export interface UseCollabRecoveryBufferResult {
  /**
   * A restorable snapshot from a previous session for this page, or
   * `null` when none exists / it expired. Read once on mount; the caller
   * surfaces a "restore unsaved changes?" prompt and calls `clear()`
   * after the user accepts or dismisses.
   */
  recoverable: RecoverySnapshot | null;
  /** Force a snapshot now (e.g. just before a known-destructive reload). */
  snapshotNow: () => void;
  /** Drop the stored buffer for this page (after restore / dismiss). Never removes an until-resolved copy. */
  clear: () => void;
  /**
   * Synchronously keep the text of a document that is about to be destroyed, with the until-resolved marker. An
   * empty text is kept too. While an earlier, different copy is unresolved it is left in place and this returns
   * `{ stored: false }`.
   */
  captureBeforeDispose: (pageId: string, text: string) => CaptureBeforeDisposeResult;
  /** The unresolved copy for this page, from storage or from memory when storage refused it. */
  pending: RecoverySnapshot | null;
  /** The user's explicit resolution (copied, downloaded, discarded, or restored and saved): drop every copy. */
  resolve: () => void;
}

function storageKey(pageId: string): string {
  return `${KEY_PREFIX}${pageId}`;
}

/** Until-resolved copies the browser refused to store, kept for this tab's life. */
const memoryHeld = new Map<string, RecoveryEntry>();

function parseEntry(raw: string | null): RecoveryEntry | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<RecoveryEntry>;
    if (typeof parsed?.text !== 'string' || typeof parsed?.savedAt !== 'number') return null;
    return { text: parsed.text, savedAt: parsed.savedAt, ...(parsed.retention === 'until-resolved' ? { retention: 'until-resolved' as const } : {}) };
  } catch {
    return null;
  }
}

function storedEntry(pageId: string): RecoveryEntry | null {
  if (typeof window === 'undefined') return null;
  try {
    return parseEntry(window.localStorage.getItem(storageKey(pageId)));
  } catch {
    return null;
  }
}

function pendingEntry(pageId: string): RecoverySnapshot | null {
  const stored = storedEntry(pageId);
  if (stored?.retention === 'until-resolved') return { ...stored, persisted: true };
  const held = memoryHeld.get(pageId);
  return held ? { ...held, persisted: false } : null;
}

function readEntry(pageId: string, ttlMs: number): RecoverySnapshot | null {
  if (typeof window === 'undefined') return null;
  const pending = pendingEntry(pageId);
  if (pending) return pending;
  const entry = storedEntry(pageId);
  if (!entry) return null;
  if (Date.now() - entry.savedAt > ttlMs) {
    // Expired — sweep it so a stale prompt never resurfaces.
    try {
      window.localStorage.removeItem(storageKey(pageId));
    } catch {
      // ignore
    }
    return null;
  }
  return { text: entry.text, savedAt: entry.savedAt };
}

function writeEntry(pageId: string, text: string): void {
  if (typeof window === 'undefined') return;
  // B3 — never snapshot an EMPTY doc as recoverable. An empty buffer would
  // later prompt "restore unsaved changes?" offering to replace the real
  // synced content with nothing. An empty recovery snapshot carries no
  // recoverable work, so a write of '' is a no-op (it also can't usefully
  // overwrite a meaningful earlier snapshot — see `snapshotNow` / the timer).
  if (text.length === 0) return;
  if (pendingEntry(pageId)) return;
  try {
    const entry: RecoveryEntry = { text, savedAt: Date.now() };
    window.localStorage.setItem(storageKey(pageId), JSON.stringify(entry));
  } catch {
    // Quota / disabled storage — best-effort, drop silently.
  }
}

function removeEntry(pageId: string): void {
  if (typeof window === 'undefined') return;
  if (pendingEntry(pageId)) return;
  try {
    window.localStorage.removeItem(storageKey(pageId));
  } catch {
    // ignore
  }
}

function resolveEntry(pageId: string): void {
  memoryHeld.delete(pageId);
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(storageKey(pageId));
  } catch {
    // ignore
  }
}

/** The synchronous capture behind `captureBeforeDispose`; usable from a provider teardown with no React in between. */
export function captureRecoveryBeforeDispose(pageId: string, text: string): CaptureBeforeDisposeResult {
  const existing = pendingEntry(pageId);
  if (existing) return { stored: existing.text === text && existing.persisted === true };
  const entry: RecoveryEntry = { text, savedAt: Date.now(), retention: 'until-resolved' };
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(storageKey(pageId), JSON.stringify(entry));
      if (pendingEntry(pageId)?.text === text) return { stored: true };
    } catch {
      // Refused: held in memory below, and the UI blocks reload until it is resolved.
    }
  }
  memoryHeld.set(pageId, entry);
  return { stored: false };
}

export function useCollabRecoveryBuffer(options: UseCollabRecoveryBufferOptions): UseCollabRecoveryBufferResult {
  const { pageId, getText, enabled } = options;
  const snapshotIntervalMs = options.snapshotIntervalMs ?? DEFAULT_SNAPSHOT_INTERVAL_MS;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;

  // Keep the live getter in a ref so the snapshot interval effect doesn't
  // re-subscribe on every parent render (the getter is usually an inline
  // closure with an unstable identity).
  const getTextRef = useRef(getText);
  useEffect(() => {
    getTextRef.current = getText;
  }, [getText]);

  // Tail (round 3) — `clear()` vs the still-armed 5s snapshot interval race:
  // a `clear()` (after restore / discard / save) removes the entry, but the
  // periodic interval (and the pagehide/visibility flush) can fire moments
  // later and re-write the buffer we just cleared, resurrecting a stale
  // "restore unsaved changes?" prompt on the next mount. We hold the active
  // interval id in a ref so `clear()` can cancel it synchronously, and a
  // `suppressed` flag so the flush handlers skip a write until the next
  // enable cycle re-arms the interval (which clears the flag).
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const suppressedRef = useRef(false);

  // Read any prior snapshot ONCE on mount (per page). Reading after the
  // first snapshot write would echo back this session's own text.
  const [recoverable, setRecoverable] = useState<RecoverySnapshot | null>(null);
  const [pending, setPending] = useState<RecoverySnapshot | null>(null);
  useEffect(() => {
    // Reading the prior snapshot once on mount IS the external-resource
    // sync this effect exists for (localStorage is the external store) —
    // the classic "subscribe + publish" shape the lint rule exempts in
    // spirit. We seed state from localStorage exactly when `pageId`
    // changes; same pattern as `use-presence.ts`'s mount reset.
    if (!pageId) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setRecoverable(null);
      setPending(null);
      return;
    }
    setRecoverable(readEntry(pageId, ttlMs));
    setPending(pendingEntry(pageId));
  }, [pageId, ttlMs]);

  const snapshotNow = useCallback(() => {
    if (!pageId) return;
    const text = getTextRef.current();
    if (text == null) return;
    // An explicit snapshot is a deliberate write (a pre-destruction save on
    // auth-failed / readonly-flip / force-reload). Lift any suppression a
    // prior `clear()` set so a later interval tick can keep this buffer fresh.
    suppressedRef.current = false;
    writeEntry(pageId, text);
  }, [pageId]);

  const clear = useCallback(() => {
    if (!pageId) return;
    // Cancel any armed snapshot timer + suppress the flush handlers so a
    // pending interval tick can't re-write the entry we're about to remove.
    if (intervalRef.current !== null) {
      clearInterval(intervalRef.current);
      intervalRef.current = null;
    }
    suppressedRef.current = true;
    removeEntry(pageId);
    setRecoverable(pendingEntry(pageId));
  }, [pageId]);

  const captureBeforeDispose = useCallback(
    (targetPageId: string, text: string) => {
      const result = captureRecoveryBeforeDispose(targetPageId, text);
      if (targetPageId === pageId) setPending(pendingEntry(targetPageId));
      return result;
    },
    [pageId],
  );

  const resolve = useCallback(() => {
    if (!pageId) return;
    if (intervalRef.current !== null) {
      clearInterval(intervalRef.current);
      intervalRef.current = null;
    }
    suppressedRef.current = true;
    resolveEntry(pageId);
    setRecoverable(null);
    setPending(null);
  }, [pageId]);

  // Periodic snapshot while an active editing session is enabled.
  useEffect(() => {
    if (!pageId || !enabled) return;
    // A fresh enable cycle re-arms snapshotting, so lift any suppression a
    // prior `clear()` set.
    suppressedRef.current = false;
    const timer = setInterval(() => {
      if (suppressedRef.current) return;
      const text = getTextRef.current();
      if (text == null) return;
      writeEntry(pageId, text);
    }, snapshotIntervalMs);
    intervalRef.current = timer;
    return () => {
      clearInterval(timer);
      if (intervalRef.current === timer) intervalRef.current = null;
    };
  }, [pageId, enabled, snapshotIntervalMs]);

  // Best-effort final snapshot on tab close / hide — `pagehide` covers
  // the bfcache + actual unload, `visibilitychange` the background tab.
  useEffect(() => {
    if (!pageId || !enabled) return;
    const flush = () => {
      if (suppressedRef.current) return;
      const text = getTextRef.current();
      if (text == null) return;
      writeEntry(pageId, text);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [pageId, enabled]);

  // Tail (round 3) — memoise the returned object. `snapshotNow` / `clear`
  // are already stable (`useCallback`); without this `useMemo` the literal
  // `{ recoverable, snapshotNow, clear }` was a fresh reference every render,
  // so any consumer effect listing `recovery` in its deps re-ran on every
  // parent render (re-subscribing the restore-prompt / status effects).
  return useMemo(
    () => ({ recoverable, snapshotNow, clear, captureBeforeDispose, pending, resolve }),
    [recoverable, snapshotNow, clear, captureBeforeDispose, pending, resolve],
  );
}
