import Debug from 'debug';
import type * as Y from 'yjs';

const debug = Debug('crowi:collab:doc-epoch');

/**
 * The generation (`Page.collabLifecycleVersion`) each live document was loaded at.
 *
 * Every write that replaces a page's body from outside the editor, moves the page or trashes it advances the number in
 * the same update. A document keeps the one it was loaded under, and whatever it does afterwards (an admitted edit, a
 * journal row, a checkpoint, a save, a message to another replica) is checked against or marked with it. This is what
 * keeps an older document from writing over a newer body, on any replica.
 *
 * The per-name entries are not evicted on unload: the next load overwrites them, and there is at most one per page.
 */
export interface DocEpochStore {
  /** Record the `collabLifecycleVersion` a freshly-materialised server doc was seeded from. */
  set(documentName: string, epoch: number): void;
  /**
   * Read the epoch the server doc for `documentName` was materialised from.
   * `undefined` when the doc was never loaded in this process — the save
   * flow / `persistYjsState` treat this as "expected epoch unknown → fall
   * back to the non-epoch predicate" (fail-safe, not a bypass: a process
   * that never recorded a base cannot forge a MATCHING stale epoch either).
   */
  get(documentName: string): number | undefined;
  /** Forget the epoch for a document (teardown / external invalidation). */
  delete(documentName: string): void;
  /**
   * Fix the epoch one materialised Y.Doc was loaded under. Kept per document object, never per name: a later load of
   * the same Page records its own document, so an older document is never re-tagged with a newer epoch.
   */
  bindDocument(document: Y.Doc, epoch: number): void;
  /** The epoch `document` was materialised under; `undefined` for a document no load recorded. */
  documentEpoch(document: Y.Doc): number | undefined;
}

export function createDocEpochStore(): DocEpochStore {
  const epochs = new Map<string, number>();
  const documents = new WeakMap<Y.Doc, number>();
  return {
    bindDocument(document, epoch) {
      if (!documents.has(document)) documents.set(document, epoch);
    },
    documentEpoch(document) {
      return documents.get(document);
    },
    set(documentName, epoch) {
      epochs.set(documentName, epoch);
      debug('doc epoch set: %s -> %d', documentName, epoch);
    },
    get(documentName) {
      return epochs.get(documentName);
    },
    delete(documentName) {
      epochs.delete(documentName);
    },
  };
}
