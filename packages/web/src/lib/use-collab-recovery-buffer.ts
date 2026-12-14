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
 *
 * A second, different until-resolved copy goes to `<key>:next` and moves up when the first is resolved; a third is
 * refused, and the caller holds the next document exchange until a slot frees. While a copy is pending, the ordinary
 * snapshot is written to `<key>:latest` instead of being dropped, and moves to the main key after the last resolution.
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
  /** The copy is in localStorage. `false` means it is held in memory only, or was not kept at all. */
  stored: boolean;
  /**
   * The copy is kept (in storage or in memory). `false` only when both recovery slots already hold other unresolved
   * copies: the caller must keep the document alive and capture it again once a slot frees.
   */
  kept: boolean;
}

/** Identifies one unresolved copy, so a stale prompt cannot resolve a copy it never showed. */
export type RecoveryCopyRef = Pick<RecoverySnapshot, 'text' | 'savedAt'>;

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
   * A snapshot to offer for restore: on mount, the one a previous session left; mid-session, the oldest unresolved
   * copy as soon as one is captured, and the next one after each resolution. The caller surfaces a "restore unsaved
   * changes?" prompt and calls `clear()` (ordinary snapshot) or `resolve(copy)` (unresolved copy) afterwards.
   */
  recoverable: RecoverySnapshot | null;
  /** Force a snapshot now (e.g. just before a known-destructive reload). */
  snapshotNow: () => void;
  /**
   * Drop the ordinary snapshot for this page and stop snapshotting until the next enable cycle (after a save or an
   * explicit discard of the edit). Never removes an until-resolved copy.
   */
  clear: () => void;
  /**
   * Drop only the ordinary snapshot a prompt offered (restored, dismissed, or equal to the synced document). The
   * current edit keeps being snapshotted.
   */
  dismiss: (copy: RecoveryCopyRef) => void;
  /**
   * Synchronously keep the text of a document that is about to be destroyed, with the until-resolved marker. An
   * empty text is kept too. Up to two different copies are kept; a third is refused with `kept: false`.
   */
  captureBeforeDispose: (pageId: string, text: string) => CaptureBeforeDisposeResult;
  /** The oldest unresolved copy for this page, from storage or from memory when storage refused it. */
  pending: RecoverySnapshot | null;
  /** Every unresolved copy for this page, oldest first (at most two). */
  pendingCopies: readonly RecoverySnapshot[];
  /**
   * The user's explicit resolution (copied, downloaded, discarded, or restored and saved) of one copy: the given one,
   * or the oldest when omitted. A copy that is no longer pending is a no-op. The next copy, if any, moves up.
   */
  resolve: (copy?: RecoveryCopyRef) => void;
  /**
   * Compares every copy not compared yet with the text a new session synced to, and drops the copies that equal it:
   * the server already has that text, so nothing would be recovered. Call once per document, after its first sync.
   */
  settleAgainstSynced: (syncedText: string) => void;
  /** The copy was compared with a synced document since it was captured (or since this mount) and did not match it. */
  isSettled: (copy: RecoveryCopyRef) => boolean;
}

/** How many different unresolved copies a page keeps; a further exchange waits until one is resolved. */
export const MAX_PENDING_RECOVERY_COPIES = 2;

function storageKey(pageId: string): string {
  return `${KEY_PREFIX}${pageId}`;
}

/** The second unresolved copy, captured while the first was still pending. */
function secondKey(pageId: string): string {
  return `${KEY_PREFIX}${pageId}:next`;
}

/** The ordinary periodic snapshot, written here while the main key holds an unresolved copy. */
function sideKey(pageId: string): string {
  return `${KEY_PREFIX}${pageId}:latest`;
}

/** Until-resolved copies the browser refused to store, kept for this tab's life, by the storage key they belong at. */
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

function storedAt(key: string): RecoveryEntry | null {
  if (typeof window === 'undefined') return null;
  try {
    return parseEntry(window.localStorage.getItem(key));
  } catch {
    return null;
  }
}

/** Writes and reads back; `false` when the browser refused or did not keep it. */
function storeAt(key: string, entry: RecoveryEntry): boolean {
  if (typeof window === 'undefined') return false;
  try {
    window.localStorage.setItem(key, JSON.stringify(entry));
  } catch {
    return false;
  }
  const back = storedAt(key);
  return back?.text === entry.text && back.savedAt === entry.savedAt;
}

function removeAt(key: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(key);
  } catch {
    // ignore
  }
}

function pendingAt(key: string): RecoverySnapshot | null {
  const stored = storedAt(key);
  if (stored?.retention === 'until-resolved') return { ...stored, persisted: true };
  const held = memoryHeld.get(key);
  return held ? { ...held, persisted: false } : null;
}

function pendingEntries(pageId: string): RecoverySnapshot[] {
  return [pendingAt(storageKey(pageId)), pendingAt(secondKey(pageId))].filter((copy): copy is RecoverySnapshot => copy !== null);
}

function pendingEntry(pageId: string): RecoverySnapshot | null {
  return pendingEntries(pageId)[0] ?? null;
}

/** Both recovery slots hold unresolved copies: a further document exchange would have nowhere to keep its text. */
export function isRecoveryFull(pageId: string | null | undefined): boolean {
  if (!pageId) return false;
  return pendingEntries(pageId).length >= MAX_PENDING_RECOVERY_COPIES;
}

function readEntry(pageId: string, ttlMs: number): RecoverySnapshot | null {
  if (typeof window === 'undefined') return null;
  const latest = unofferedLatest.has(pageId) ? storedAt(sideKey(pageId)) : null;
  if (latest && Date.now() - latest.savedAt <= ttlMs) return { text: latest.text, savedAt: latest.savedAt };
  if (latest) {
    // Expired like any ordinary snapshot: it must not be offered ahead of the unresolved copy, nor block new writes.
    unofferedLatest.delete(pageId);
    removeAt(sideKey(pageId));
  }
  const pending = pendingEntry(pageId);
  if (pending) return pending;
  const entry = storedAt(storageKey(pageId));
  if (!entry) return null;
  if (Date.now() - entry.savedAt > ttlMs) {
    // Expired — sweep it so a stale prompt never resurfaces.
    removeAt(storageKey(pageId));
    return null;
  }
  return { text: entry.text, savedAt: entry.savedAt };
}

/** Pages whose side key holds an earlier mount's snapshot that is offered but not answered yet: nothing overwrites it. */
const unofferedLatest = new Set<string>();

function writeEntry(pageId: string, text: string): void {
  if (typeof window === 'undefined') return;
  // B3 — never snapshot an EMPTY doc as recoverable. An empty buffer would
  // later prompt "restore unsaved changes?" offering to replace the real
  // synced content with nothing. An empty recovery snapshot carries no
  // recoverable work, so a write of '' is a no-op (it also can't usefully
  // overwrite a meaningful earlier snapshot — see `snapshotNow` / the timer).
  if (text.length === 0) return;
  // While an unresolved copy holds the main key, the current session's text still needs a crash copy: it goes to the
  // side key, and moves to the main key once every unresolved copy is resolved. Quota / disabled storage is
  // best-effort here, as before.
  if (!pendingEntry(pageId)) {
    storeAt(storageKey(pageId), { text, savedAt: Date.now() });
    return;
  }
  if (unofferedLatest.has(pageId)) return;
  storeAt(sideKey(pageId), { text, savedAt: Date.now() });
}

function removeEntry(pageId: string): void {
  unofferedLatest.delete(pageId);
  removeAt(sideKey(pageId));
  if (pendingAt(storageKey(pageId))) return;
  removeAt(storageKey(pageId));
}

/** Removes the ordinary snapshot `copy` if it is still the one stored; a newer snapshot of this session stays. */
function dismissEntry(pageId: string, copy: RecoveryCopyRef): void {
  const side = storedAt(sideKey(pageId));
  if (side && sameCopy(side, copy)) {
    unofferedLatest.delete(pageId);
    removeAt(sideKey(pageId));
    return;
  }
  const main = storedAt(storageKey(pageId));
  if (main && main.retention !== 'until-resolved' && sameCopy(main, copy)) removeAt(storageKey(pageId));
}

function copyId(copy: RecoveryCopyRef): string {
  return `${copy.savedAt}:${copy.text}`;
}

function sameCopy(a: RecoveryCopyRef, b: RecoveryCopyRef): boolean {
  return a.text === b.text && a.savedAt === b.savedAt;
}

/** Puts an entry at `key`, in storage when the browser keeps it, otherwise in memory (and clears the stored one). */
function placeAt(key: string, entry: RecoveryEntry, persisted: boolean): void {
  memoryHeld.delete(key);
  if (persisted && storeAt(key, entry)) return;
  removeAt(key);
  memoryHeld.set(key, entry);
}

/** Keeps an until-resolved entry in the next free slot, oldest first. */
function keepPending(pageId: string, entry: RecoveryEntry): CaptureBeforeDisposeResult {
  const main = storageKey(pageId);
  const orphan = pendingAt(main) === null ? pendingAt(secondKey(pageId)) : null;
  if (orphan) {
    // The main key lost its copy (e.g. storage cleared by the browser) while the second one remains: move it up first,
    // so the older copy stays first.
    placeAt(main, { text: orphan.text, savedAt: orphan.savedAt, retention: 'until-resolved' }, orphan.persisted === true);
    memoryHeld.delete(secondKey(pageId));
    removeAt(secondKey(pageId));
  }
  const copies = pendingEntries(pageId);
  const same = copies.find((copy) => copy.text === entry.text);
  if (same) return { stored: same.persisted === true, kept: true };
  if (copies.length >= MAX_PENDING_RECOVERY_COPIES) return { stored: false, kept: false };
  const target = copies.length === 0 ? main : secondKey(pageId);
  if (storeAt(target, entry)) {
    memoryHeld.delete(target);
    return { stored: true, kept: true };
  }
  // Refused: held in memory, and the UI blocks reload until it is resolved.
  removeAt(target);
  memoryHeld.set(target, entry);
  return { stored: false, kept: true };
}

/**
 * A side snapshot an earlier mount left behind (a crash, or a reload while a copy was pending) is an ordinary snapshot:
 * with no copy pending it moves to the main key; otherwise it is offered first (see `readEntry`) and kept from being
 * overwritten until it is answered. Like any ordinary snapshot it is dropped when it matches the synced document.
 */
function adoptLatest(pageId: string): void {
  const side = sideKey(pageId);
  const latest = storedAt(side);
  if (!latest) {
    unofferedLatest.delete(pageId);
    return;
  }
  if (pendingEntries(pageId).length > 0) {
    unofferedLatest.add(pageId);
    return;
  }
  const main = storedAt(storageKey(pageId));
  if ((!main || main.savedAt <= latest.savedAt) && storeAt(storageKey(pageId), { text: latest.text, savedAt: latest.savedAt })) removeAt(side);
}

/** Returns whether a pending copy was resolved. */
function resolveEntry(pageId: string, target?: RecoveryCopyRef): boolean {
  const main = storageKey(pageId);
  const next = secondKey(pageId);
  const first = pendingAt(main);
  const second = pendingAt(next);
  const chosen = target ?? first ?? second;
  if (!chosen) return false;
  if (second && sameCopy(second, chosen)) {
    memoryHeld.delete(next);
    removeAt(next);
  } else if (first && sameCopy(first, chosen)) {
    memoryHeld.delete(main);
    if (second) {
      // Written to the main key before the second key is removed, so a crash in between leaves a duplicate, not a loss.
      placeAt(main, { text: second.text, savedAt: second.savedAt, retention: 'until-resolved' }, second.persisted === true);
      memoryHeld.delete(next);
      removeAt(next);
    } else if (!unofferedLatest.has(pageId)) {
      // This session's own side snapshot becomes the ordinary snapshot again (overwriting the resolved copy).
      const latest = storedAt(sideKey(pageId));
      if (latest && storeAt(main, { text: latest.text, savedAt: latest.savedAt })) removeAt(sideKey(pageId));
      else removeAt(main);
    } else {
      removeAt(main);
    }
  } else {
    return false;
  }
  return true;
}

/** The synchronous capture behind `captureBeforeDispose`; usable from a provider teardown with no React in between. */
export function captureRecoveryBeforeDispose(pageId: string, text: string): CaptureBeforeDisposeResult {
  return keepPending(pageId, { text, savedAt: Date.now(), retention: 'until-resolved' });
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
  const [pendingCopies, setPendingCopies] = useState<readonly RecoverySnapshot[]>([]);
  // Copies already compared with a synced document in this mount (the ref for synchronous reads, the state to render).
  const settledRef = useRef<ReadonlySet<string>>(new Set());
  const [settledIds, setSettledIds] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    // Reading the prior snapshot once on mount IS the external-resource
    // sync this effect exists for (localStorage is the external store) —
    // the classic "subscribe + publish" shape the lint rule exempts in
    // spirit. We seed state from localStorage exactly when `pageId`
    // changes; same pattern as `use-presence.ts`'s mount reset.
    if (!pageId) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setRecoverable(null);
      setPendingCopies([]);
      return;
    }
    settledRef.current = new Set();
    setSettledIds(settledRef.current);
    adoptLatest(pageId);
    setRecoverable(readEntry(pageId, ttlMs));
    setPendingCopies(pendingEntries(pageId));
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

  const dismiss = useCallback(
    (copy: RecoveryCopyRef) => {
      if (!pageId) return;
      dismissEntry(pageId, copy);
      setRecoverable((current) => (current && !sameCopy(current, copy) ? current : pendingEntry(pageId)));
    },
    [pageId],
  );

  const captureBeforeDispose = useCallback(
    (targetPageId: string, text: string) => {
      const result = captureRecoveryBeforeDispose(targetPageId, text);
      if (targetPageId === pageId) {
        // Offered at once, not only on the next mount, so the user resolves it before another exchange needs a slot.
        const copies = pendingEntries(targetPageId);
        setPendingCopies(copies);
        // An ordinary snapshot offered on mount and not answered yet stays offered; `clear()` hands over to this copy.
        setRecoverable((current) => (current && current.retention !== 'until-resolved' ? current : (copies[0] ?? current)));
      }
      return result;
    },
    [pageId],
  );

  const resolve = useCallback(
    (copy?: RecoveryCopyRef) => {
      if (!pageId) return;
      if (!resolveEntry(pageId, copy)) return;
      // The crash snapshot keeps running: the session's own text still needs it. A save calls `clear()` itself.
      const copies = pendingEntries(pageId);
      setPendingCopies(copies);
      // The last resolution does not offer the promoted side snapshot: it is this session's own text. An earlier
      // mount's snapshot still being offered stays offered.
      setRecoverable((current) => (current && current.retention !== 'until-resolved' && unofferedLatest.has(pageId) ? current : (copies[0] ?? null)));
    },
    [pageId],
  );

  const settleAgainstSynced = useCallback(
    (syncedText: string) => {
      if (!pageId) return;
      const settled = new Set(settledRef.current);
      let changed = false;
      for (const copy of pendingEntries(pageId)) {
        const id = copyId(copy);
        if (settled.has(id)) continue;
        changed = true;
        if (copy.text === syncedText) resolveEntry(pageId, copy);
        else settled.add(id);
      }
      if (!changed) return;
      const copies = pendingEntries(pageId);
      setPendingCopies(copies);
      setRecoverable((current) => (current && current.retention !== 'until-resolved' ? current : (copies[0] ?? null)));
      settledRef.current = settled;
      setSettledIds(settled);
    },
    [pageId],
  );

  const isSettled = useCallback((copy: RecoveryCopyRef) => settledIds.has(copyId(copy)), [settledIds]);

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
    () => ({
      recoverable,
      snapshotNow,
      clear,
      dismiss,
      captureBeforeDispose,
      pending: pendingCopies[0] ?? null,
      pendingCopies,
      resolve,
      settleAgainstSynced,
      isSettled,
    }),
    [recoverable, snapshotNow, clear, dismiss, captureBeforeDispose, pendingCopies, resolve, settleAgainstSynced, isSettled],
  );
}
