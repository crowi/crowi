import Debug from 'debug';

const debug = Debug('crowi:collab:invalidate');

/**
 * What an external write (`Page.updatePage`, a rename, a trash) does to the live documents of this process.
 *
 * It is a matter of speed, not of correctness. The write has already moved the page's epoch, so nothing of the old
 * document can be saved, checkpointed or admitted any more, on any replica. But under `unloadImmediately` the document
 * lives on until its last client leaves, and whoever connects in the meantime would be handed it. So for each page:
 *
 *   a. `crowi:force-reload` is broadcast to the connected clients (the relay carries it to the other replicas);
 *   b. the document is taken out of the registry at once, so the next connection loads the new body;
 *   c. after a short grace, the connections left on it are closed.
 *
 * A replica that had no document open is not told, and neither are its peers: clients there are closed at their next
 * edit or by the periodic re-check, which both compare the epoch.
 */

/** Reason codes for an external-edit invalidation broadcast. */
export type InvalidateReason = 'page-body-replaced' | 'page-renamed' | 'page-deleted';

/**
 * The pages whose document this process has just detached. An entry expires by the clock after the grace, so one whose
 * drain never ran does not stay.
 */
export interface InvalidatedPagesStore {
  /** Mark a page as invalidating until `now + graceMs`. */
  mark(documentName: string, graceMs: number): void;
  /** True while the page is within its drain window. */
  isInvalidating(documentName: string): boolean;
  /** Clear the mark (drain finished). */
  clear(documentName: string): void;
}

export function createInvalidatedPagesStore(): InvalidatedPagesStore {
  const expiries = new Map<string, number>();
  return {
    mark(documentName, graceMs) {
      expiries.set(documentName, Date.now() + graceMs);
      debug('mark invalidating: %s (grace=%dms)', documentName, graceMs);
    },
    isInvalidating(documentName) {
      const expiry = expiries.get(documentName);
      if (expiry === undefined) return false;
      if (Date.now() >= expiry) {
        expiries.delete(documentName);
        return false;
      }
      return true;
    },
    clear(documentName) {
      expiries.delete(documentName);
    },
  };
}

/**
 * Default drain grace (ms) between the force-reload broadcast and forcing
 * the stale connections closed. Long enough for a client to act on the
 * broadcast (open the force-reload dialog, snapshot its recovery buffer) and
 * reload on its own terms; short enough that a client that ignores the
 * broadcast is still kicked promptly so it can't keep saving against the
 * stale doc. Documented as an openQuestion — tune with telemetry.
 */
export const DEFAULT_INVALIDATE_GRACE_MS = 1500;

export interface PageInvalidator {
  /**
   * Invalidate the live collab doc(s) for `pageIds` after an external edit
   * committed. Always resolves (best-effort): a failure to reach a doc must
   * never propagate back into the HTTP / model write that triggered it.
   */
  invalidatePages(pageIds: string[], reason: InvalidateReason): Promise<void>;
}

/**
 * A live Hocuspocus connection, as exposed by `Document.getConnections()`.
 * `close(event)` is `Connection.prototype.close` (installed
 * `@hocuspocus/server@4.0.0`, `dist/hocuspocus-server.cjs`): if the
 * connection is still attached to its document, it detaches, fires the
 * `onClose` callbacks, and sends a close frame to the client — the same
 * effect `Hocuspocus.closeConnections` produces, just reached via the
 * document object directly instead of a registry name lookup (see
 * `InvalidatorInstance`'s doc comment below for why that distinction is
 * load-bearing).
 */
export interface InvalidatorConnection {
  close(event?: { code: number; reason: string }): void;
}

/**
 * The narrow slice of a Hocuspocus engine/document the invalidator touches:
 * look up a live document (to broadcast force-reload and enumerate its
 * connections), **detach it from the registry** (so a reconnect during the
 * drain can't re-attach to the stale Y.Doc), and force-close the
 * connections that were attached to THAT captured document object. A real
 * `Hocuspocus` / `Document` (installed `@hocuspocus/server@4.0.0`)
 * satisfies this structurally; tests pass a minimal fake.
 *
 * **AC-34 (bug fix, verified against the installed `@hocuspocus/server@4.0.0`
 * dist)**: `Hocuspocus.prototype.closeConnections(documentName)` re-looks-up
 * the document BY NAME every time it's called (`this.documents.forEach((d)
 * => { if (documentName && d.name !== documentName) return; ... })`). Once
 * `instance.documents.delete(documentName)` below has run (the SAME-tick
 * detach that lets a reconnect materialise fresh instead of re-attaching to
 * the stale doc), a LATER `instance.closeConnections(documentName)` call —
 * exactly what the scheduled drain used to do — finds NOTHING under that
 * name and closes ZERO connections, silently stranding any client that
 * ignored the force-reload broadcast and kept its stale connection open.
 * Worse, if a NEW document has since been registered under the same name
 * (a reconnect that raced the drain and re-materialised), a name-based
 * `closeConnections` call would kick THAT fresh connection instead — wrong
 * target entirely. The fix: capture the `Document` reference BEFORE
 * detaching it, and after the grace period close ITS connections directly
 * via `getConnections()` — a reference to a JS object stays valid after its
 * registry entry is deleted, and only its actual attached connections are
 * closed regardless of what (if anything) is registered under the name by
 * then.
 */
export interface InvalidatorInstance {
  documents: {
    get(documentName: string): { broadcastStateless(payload: string): void; getConnections(): InvalidatorConnection[] } | undefined;
    delete(documentName: string): void;
  };
}

/**
 * Mirrors `@hocuspocus/common`'s `ResetConnection` `CloseEvent` (code 4205:
 * "the server successfully processed the request, asks that the requester
 * reset its document view, and is not returning any content"). Duplicated
 * as a plain object here rather than adding `@hocuspocus/common` as a
 * direct dependency for one constant — `@hocuspocus/server` re-exports the
 * `Connection` / `Document` TYPES but not this value.
 */
const RESET_CONNECTION_CLOSE_EVENT = { code: 4205, reason: 'Reset Connection' };

export interface CreatePageInvalidatorOptions {
  /** The live Hocuspocus engine whose documents we broadcast to / close. */
  instance: InvalidatorInstance;
  /** Marked while a page drains. */
  invalidatedPages: InvalidatedPagesStore;
  /** Drain grace (ms). Defaults to {@link DEFAULT_INVALIDATE_GRACE_MS}. */
  graceMs?: number;
  /**
   * Schedule the post-grace close. Defaults to `setTimeout` (with `unref` so
   * the timer can't keep a process alive). Tests inject a synchronous
   * scheduler so they can drive the drain deterministically.
   */
  schedule?: (fn: () => void, ms: number) => void;
}

export function createPageInvalidator(opts: CreatePageInvalidatorOptions): PageInvalidator {
  const { instance, invalidatedPages } = opts;
  const graceMs = opts.graceMs ?? DEFAULT_INVALIDATE_GRACE_MS;
  const schedule =
    opts.schedule ??
    ((fn, ms): void => {
      const timer = setTimeout(fn, ms);
      // Never block process exit on a pending drain timer.
      if (typeof timer === 'object' && timer && 'unref' in timer && typeof timer.unref === 'function') {
        timer.unref();
      }
    });

  return {
    async invalidatePages(pageIds, reason) {
      for (const pageId of pageIds) {
        try {
          invalidatedPages.mark(pageId, graceMs);

          // Step 2a — broadcast force-reload to whoever is connected now.
          const doc = instance.documents.get(pageId);
          if (doc) {
            try {
              doc.broadcastStateless(JSON.stringify({ kind: 'crowi:force-reload', reason }));
              debug('broadcast crowi:force-reload (reason=%s) for page %s', reason, pageId);
            } catch (err) {
              console.warn(`[crowi:collab] invalidatePages: broadcastStateless failed for page ${pageId}:`, (err as Error).message);
            }

            // Before the grace, and in this tick: Hocuspocus hands a registered document to the next connection without
            // loading it again. The old document's own later unload must not remove the one registered after it;
            // `AuthorizedHocuspocus.shouldUnloadDocument` checks identity for that.
            try {
              instance.documents.delete(pageId);
              debug('invalidatePages: detached stale doc for page %s from the registry (reconnect re-materialises clean)', pageId);
            } catch (err) {
              console.warn(`[crowi:collab] invalidatePages: documents.delete failed for page ${pageId}:`, (err as Error).message);
            }
          } else {
            // Nothing to drain: the next connection loads the new body.
            debug('invalidatePages: no active doc for page %s — nothing to drain', pageId);
            invalidatedPages.clear(pageId);
            continue;
          }

          // Step 2b (close) — after the grace window, force the stale
          // connections closed so a client that ignored the broadcast is
          // kicked and must reconnect (then re-materialises clean).
          //
          // AC-34 fix: close the CAPTURED `doc`'s own connections directly
          // (`doc.getConnections()`) instead of `instance.closeConnections
          // (pageId)`. The latter re-looks-up the registry BY NAME — an
          // entry this same function already deleted above — and would
          // silently close nothing (or, worse, close a DIFFERENT document
          // that reconnected under the same name during the grace window).
          // The `doc` reference stays valid and its connections stay
          // attached to it regardless of the registry state; closing each
          // one directly reaches a stale client even though it's no longer
          // reachable by name.
          schedule(() => {
            try {
              const connections = doc.getConnections();
              for (const connection of connections) {
                connection.close(RESET_CONNECTION_CLOSE_EVENT);
              }
              debug('invalidatePages: closed %d stale connection(s) for page %s after %dms grace', connections.length, pageId, graceMs);
            } catch (err) {
              console.warn(`[crowi:collab] invalidatePages: closing stale connections failed for page ${pageId}:`, (err as Error).message);
            } finally {
              invalidatedPages.clear(pageId);
            }
          }, graceMs);
        } catch (err) {
          // Defensive — invalidation is best-effort and must never bubble
          // back into the triggering write.
          console.warn(`[crowi:collab] invalidatePages failed for page ${pageId}:`, (err as Error).message);
          invalidatedPages.clear(pageId);
        }
      }
    },
  };
}
