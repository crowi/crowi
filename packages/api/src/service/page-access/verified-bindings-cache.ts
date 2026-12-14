import type Crowi from 'src/crowi';
import { sameStringList } from 'src/models/authorization-model-support';
import { type CanonicalPageAccessBinding, objectIdHex } from 'src/models/page-access-canonical';
import type { PolicySnapshotHead } from 'src/models/page-access-policy';

/**
 * Bindings that passed snapshot verification, kept per process. A completed snapshot is never rewritten and a
 * revision id is never reused, so what `policyId:headRevision` verified to once is what it would verify to again.
 * The head itself is not cached: each request reads it from the primary, so a policy change is a new key.
 *
 * Only the evaluator reads through this. The recovery listing and the other readers of a snapshot must keep going
 * to the database, since finding a damaged snapshot is part of their job.
 */

/** Bounded by rows rather than keys: a policy that names users one by one holds many rows by itself. */
export const VERIFIED_BINDINGS_MAX_ROWS = 100_000;

interface Entry {
  principalSummary: readonly string[];
  bindings: readonly CanonicalPageAccessBinding[];
}

/** `entries` is in least-recently-used order: a hit is moved to the end of the Map. */
interface Cache {
  entries: Map<string, Entry>;
  rows: number;
}

const caches = new WeakMap<Crowi, Cache>();

const keyOf = (head: PolicySnapshotHead, headRevision: string): string => `${objectIdHex(head._id)}:${headRevision}`;

/** The verified bindings of the head's snapshot, or `null` when this process has not verified it against these principals. */
export function readVerifiedBindings(crowi: Crowi, head: PolicySnapshotHead): readonly CanonicalPageAccessBinding[] | null {
  const cache = caches.get(crowi);
  if (!cache || head.headRevision === null) return null;
  const key = keyOf(head, head.headRevision);
  const entry = cache.entries.get(key);
  // A head whose principals differ from the manifest's is damaged: it goes to the database and fails there.
  if (!entry || !sameStringList(entry.principalSummary, head.headPrincipals)) return null;
  cache.entries.delete(key);
  cache.entries.set(key, entry);
  return entry.bindings;
}

/** Keep bindings that were just verified against `head`. Never call this with the outcome of a failed verification. */
export function rememberVerifiedBindings(crowi: Crowi, head: PolicySnapshotHead, bindings: readonly CanonicalPageAccessBinding[]): void {
  if (head.headRevision === null || bindings.length > VERIFIED_BINDINGS_MAX_ROWS) return;
  let cache = caches.get(crowi);
  if (!cache) {
    cache = { entries: new Map(), rows: 0 };
    caches.set(crowi, cache);
  }
  const key = keyOf(head, head.headRevision);
  cache.rows -= cache.entries.get(key)?.bindings.length ?? 0;
  cache.entries.delete(key);
  cache.entries.set(key, { principalSummary: [...head.headPrincipals], bindings });
  cache.rows += bindings.length;
  for (const [oldest, entry] of cache.entries) {
    if (cache.rows <= VERIFIED_BINDINGS_MAX_ROWS) break;
    cache.entries.delete(oldest);
    cache.rows -= entry.bindings.length;
  }
}

/** Test seam: a test that damages a snapshot already read has to forget it first. Refuses to run outside a test process. */
export function clearVerifiedBindingsForTests(crowi: Crowi): void {
  if (process.env.NODE_ENV !== 'test') throw new Error('clearVerifiedBindingsForTests is only available under test');
  caches.delete(crowi);
}
