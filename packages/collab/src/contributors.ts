import Debug from 'debug';

const debug = Debug('crowi:collab:contributors');

/**
 * Who edited a page since its last save, drained into the new Revision's `contributors`.
 *
 * `onChange` records the authenticated user of each connection whose update was applied; nothing a client says about
 * itself is taken. Records are kept per page and document epoch, so those of a generation the page has left (rename,
 * delete, restore) never reach a later generation's save.
 *
 * This in-process tracker serves a single instance. With Redis configured the host passes a Redis-backed tracker, so a
 * save also sees the editors connected to other replicas. Either way the record is best effort: it is not ordered
 * against a concurrent save.
 */
export interface ContributorsTracker {
  /** Add `userId` to the set of the page's epoch. Fire and forget: it never throws or makes the caller wait. */
  record(pageId: string, epoch: number, userId: string): void;
  /** Return the current members AND clear the set. */
  drain(pageId: string, epoch: number): Promise<string[]>;
  /** Drop the set of the page's epoch. */
  clear(pageId: string, epoch: number): Promise<void>;
  /** Test-only: peek without draining. */
  _peek(pageId: string, epoch: number): Promise<string[]>;
}

export function createContributorsTracker(): ContributorsTracker {
  const sets = new Map<string, Set<string>>();
  const keyOf = (pageId: string, epoch: number): string => `${pageId}:${epoch}`;

  return {
    record(pageId, epoch, userId) {
      if (!pageId || !userId) return;
      const key = keyOf(pageId, epoch);
      let entry = sets.get(key);
      if (!entry) {
        entry = new Set<string>();
        sets.set(key, entry);
      }
      entry.add(userId);
      debug('record(%s, %d, %s) — set size=%d', pageId, epoch, userId, entry.size);
    },
    async drain(pageId, epoch) {
      const key = keyOf(pageId, epoch);
      const entry = sets.get(key);
      if (!entry) return [];
      // The whole entry goes, so a long-running process never retains an empty set per page it ever saw.
      sets.delete(key);
      debug('drain(%s, %d) — %d members', pageId, epoch, entry.size);
      return Array.from(entry);
    },
    async clear(pageId, epoch) {
      sets.delete(keyOf(pageId, epoch));
    },
    async _peek(pageId, epoch) {
      return Array.from(sets.get(keyOf(pageId, epoch)) ?? []);
    },
  };
}
