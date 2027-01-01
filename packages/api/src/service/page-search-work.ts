import type { SearchDriver } from '@crowi/plugin-api';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { objectIdHex } from 'src/models/page-access-canonical';
import {
  type AckedPageSearchWork,
  ackPageSearchWork,
  blockPageSearchWork,
  type ClaimedPageSearchWork,
  claimPageSearchWork,
  enqueuePageSearchWork,
  listHeldPageSearchWork,
  listOwedPageSearchWork,
  readPageSearchWork,
  releasePageSearchWork,
  resolveHeldPageSearchWork,
} from 'src/models/page-search-work';
import {
  isSearchIndexFailureReason,
  projectPageForSearch,
  readiness,
  reasonFor,
  type SearchIndexFailureReason,
  type SearchIndexSyncResult,
} from 'src/util/page-search-projection';

/**
 * The one path every per-Page search index write takes (I-2): a ticket, a token-owned worker that writes the
 * Page's current state once, and an acknowledgement of exactly the ticket the worker captured. Events, the by-id
 * reindex, the strict barrier and removals all come through here; none of them writes the driver directly.
 *
 * A failure before the driver is called (readiness, the fresh read, the mapping), or one the driver reports as its own
 * mapping failure, which it raises before it sends the document, releases the row and completes nothing, so the next
 * request retries. Any other driver call that rejects, times out or is interrupted cannot be shown not
 * to have applied, so the row stays owned and records a fixed code (I-3): later requests still take tickets, but no
 * worker writes the Page and no strict caller is acknowledged until an operator resolves the row in a maintenance
 * stop. Elapsed time never releases it.
 */

const WORKER_ROUNDS = 3;
const STRICT_BUDGET_MS = 5_000;
const STRICT_POLL_MS = 25;
const MAPPING_RETRY_MS = 1_000;
const DRAIN_BATCH = 100;
const DRAIN_BUDGET_MS = 5_000;

export type PageSearchWorkOutcome =
  /** `tickets`: the row as the acknowledgement left it, when this call wrote it. */
  | { kind: 'acked'; tickets?: AckedPageSearchWork }
  | { kind: 'idle' }
  | { kind: 'held'; code: string | null }
  | { kind: 'failed'; reason: SearchIndexFailureReason }
  | { kind: 'blocked'; reason: SearchIndexFailureReason };

const toPageId = (id: string | Types.ObjectId): Types.ObjectId => (typeof id === 'string' ? new Types.ObjectId(id) : id);

/** Acknowledge a claim. A row no longer owned was released by maintenance, so this write cannot count as done. */
async function acknowledge(crowi: Crowi, claim: ClaimedPageSearchWork): Promise<PageSearchWorkOutcome> {
  const tickets = await ackPageSearchWork(crowi, claim);
  return tickets ? { kind: 'acked', tickets } : { kind: 'failed', reason: 'SEARCH_INDEX_WRITE_FAILED' };
}

/** Write the Page's current state to the driver once, under a claim. */
async function writeOnce(crowi: Crowi, searcher: SearchDriver, claim: ClaimedPageSearchWork): Promise<PageSearchWorkOutcome> {
  const ready = await readiness(searcher);
  if (ready === false) {
    // No index is built yet: nothing to keep in sync. The rebuild that builds one reads every Page.
    return acknowledge(crowi, claim);
  }
  if (ready !== true) {
    await releasePageSearchWork(crowi, claim);
    return { kind: 'failed', reason: ready };
  }
  const id = objectIdHex(claim.pageId);
  const projection = await projectPageForSearch(crowi, id);
  if (projection.kind === 'failed') {
    await releasePageSearchWork(crowi, claim);
    return { kind: 'failed', reason: projection.reason };
  }
  try {
    if (projection.kind === 'index') await searcher.index(projection.doc);
    else await searcher.remove(id);
  } catch (err) {
    const reason = reasonFor(err, projection.kind === 'index' ? 'SEARCH_INDEX_WRITE_FAILED' : 'SEARCH_INDEX_REMOVE_FAILED');
    if (reason === 'SEARCH_INDEX_MAP_FAILED') {
      await releasePageSearchWork(crowi, claim);
      return { kind: 'failed', reason };
    }
    await blockPageSearchWork(crowi, claim, reason);
    return { kind: 'blocked', reason };
  }
  return acknowledge(crowi, claim);
}

/**
 * Run the worker for one Page: claim the row, write, acknowledge, and go again while more tickets arrived during the
 * write (bounded). A row another worker owns is left to it; a held row reports its recorded code.
 */
export async function runPageSearchWork(crowi: Crowi, pageId: string | Types.ObjectId, searcher: SearchDriver): Promise<PageSearchWorkOutcome> {
  const id = toPageId(pageId);
  let last: PageSearchWorkOutcome = { kind: 'idle' };
  for (let round = 0; round < WORKER_ROUNDS; round++) {
    const claim = await claimPageSearchWork(crowi, id);
    if (!claim) {
      if (last.kind !== 'idle') return last;
      const row = await readPageSearchWork(crowi, id);
      if (row?.ownerToken) return { kind: 'held', code: row.blockedCode };
      return last;
    }
    last = await writeOnce(crowi, searcher, claim);
    // Nothing is owed: a ticket taken after this is written by the worker its own requester runs.
    if (last.kind !== 'acked' || (last.tickets && last.tickets.requested <= last.tickets.completed)) return last;
  }
  return last;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Request a write of the Page's current state and drive the worker until this request's own ticket is written, a
 * failure is recorded, or the bounded budget runs out (another request's live worker is waited for, never taken
 * over). A mapping the index refused is tried again within that budget: nobody repeats a saved page's event. For events
 * and the by-id reindex.
 */
export async function requestPageSearchSync(crowi: Crowi, pageId: string | Types.ObjectId, searcher: SearchDriver): Promise<PageSearchWorkOutcome> {
  const id = toPageId(pageId);
  const ticket = await enqueuePageSearchWork(crowi, id);
  const deadline = Date.now() + STRICT_BUDGET_MS;
  for (;;) {
    const outcome = await runPageSearchWork(crowi, id, searcher);
    const row = await readPageSearchWork(crowi, id);
    if (row && row.completed >= ticket) return { kind: 'acked' };
    const refused = outcome.kind === 'failed' && outcome.reason === 'SEARCH_INDEX_MAP_FAILED';
    if (!refused && (outcome.kind === 'failed' || outcome.kind === 'blocked')) return outcome;
    if (outcome.kind === 'held' && outcome.code !== null) return outcome;
    if (Date.now() >= deadline) return outcome;
    await sleep(refused ? MAPPING_RETRY_MS : STRICT_POLL_MS);
  }
}

/**
 * The strict barrier (I-1): take a ticket, drive the worker, and acknowledge only once that ticket is completed —
 * a write captured before this call never counts. A held row is reported by its recorded code, a pre-driver
 * failure by its stage, and a live worker of another request is waited for within a bounded budget.
 */
export async function strictPageSearchSync(crowi: Crowi, pageId: string | Types.ObjectId, searcher: SearchDriver): Promise<SearchIndexSyncResult> {
  const id = toPageId(pageId);
  const ticket = await enqueuePageSearchWork(crowi, id);
  const deadline = Date.now() + STRICT_BUDGET_MS;
  for (;;) {
    const outcome = await runPageSearchWork(crowi, id, searcher);
    if (outcome.kind === 'acked' && outcome.tickets && outcome.tickets.completed >= ticket) return { ok: true };
    const row = await readPageSearchWork(crowi, id);
    if (row && row.completed >= ticket) return { ok: true };
    if (outcome.kind === 'failed' || outcome.kind === 'blocked') return { ok: false, reason: outcome.reason };
    if (outcome.kind === 'held' && outcome.code !== null) {
      return { ok: false, reason: isSearchIndexFailureReason(outcome.code) ? outcome.code : 'SEARCH_INDEX_WRITE_FAILED' };
    }
    if (Date.now() >= deadline) return { ok: false, reason: 'SEARCH_INDEX_WRITE_FAILED' };
    await sleep(STRICT_POLL_MS);
  }
}

export type DrainPageSearchWorkResult = {
  processed: number;
  failures: { pageId: string; reason: SearchIndexFailureReason }[];
  /** The last row this call drove, to pass as the next call's exclusive `after`; null when nothing is left. */
  next: Types.ObjectId | null;
};

/**
 * The explicit sweep over owed, unowned rows (at most 100 and 5 seconds of step starts per call): each is driven by
 * the same worker. The first row runs whatever the clock says, so every call moves the cursor. A held row is not
 * touched here; it belongs to the maintenance repair.
 */
export async function drainPageSearchWork(
  crowi: Crowi,
  input: { after: Types.ObjectId | null; limit?: number } = { after: null },
): Promise<DrainPageSearchWorkResult> {
  const searcher = crowi.getSearcher();
  const limit = Math.min(input.limit ?? DRAIN_BATCH, DRAIN_BATCH);
  const rows = await listOwedPageSearchWork(crowi, { after: input.after, limit });
  const result: DrainPageSearchWorkResult = { processed: 0, failures: [], next: null };
  if (!searcher) return result;
  const deadline = Date.now() + DRAIN_BUDGET_MS;
  for (const [index, row] of rows.entries()) {
    if (index > 0 && Date.now() >= deadline) {
      result.next = rows[index - 1]._id;
      return result;
    }
    const outcome = await runPageSearchWork(crowi, row.pageId, searcher);
    result.processed += 1;
    if (outcome.kind === 'failed' || outcome.kind === 'blocked') result.failures.push({ pageId: objectIdHex(row.pageId), reason: outcome.reason });
  }
  result.next = rows.length === limit ? (rows[rows.length - 1]?._id ?? null) : null;
  return result;
}

// ---------------------------------------------------------------------------------------------
// Maintenance (I-3 / I-4)
// ---------------------------------------------------------------------------------------------

declare const searchMaintenanceBrand: unique symbol;

/**
 * Proof that the caller runs inside a maintenance stop: every API replica and automatic restart stopped, and the
 * search backend's in-flight requests drained (`drained`), or a fresh concrete index switched in that no earlier
 * request can reach (`isolated-index`). Only the operator CLI opens one; nothing on a request path can.
 */
export type SearchMaintenanceContext = Readonly<{ isolation: 'drained' | 'isolated-index'; readonly [searchMaintenanceBrand]: true }>;

const maintenanceContexts = new WeakSet<object>();

export function openSearchMaintenanceContext(input: { isolation: 'drained' | 'isolated-index' }): SearchMaintenanceContext {
  const context = Object.freeze({ isolation: input.isolation }) as SearchMaintenanceContext;
  maintenanceContexts.add(context);
  return context;
}

export const isSearchMaintenanceContext = (value: unknown): value is SearchMaintenanceContext =>
  typeof value === 'object' && value !== null && maintenanceContexts.has(value);

/** The code shown for a row whose worker has not said for long how its write ended: most likely it was killed. */
export const SEARCH_WORK_UNFINISHED = 'SEARCH_WORK_UNFINISHED';

export type HeldSearchWork = { pageId: string; ticket: number; code: string };

/** The held rows: page id, the ticket its owner captured and the recorded code. Read-only. */
export async function inspectHeldPageSearchWork(
  crowi: Crowi,
  input: { after: Types.ObjectId | null; limit?: number } = { after: null },
): Promise<HeldSearchWork[]> {
  const rows = await listHeldPageSearchWork(crowi, { after: input.after, limit: Math.min(input.limit ?? DRAIN_BATCH, DRAIN_BATCH) });
  return rows.map((row) => ({ pageId: objectIdHex(row.pageId), ticket: row.ownerTicket ?? row.requested, code: row.blockedCode ?? SEARCH_WORK_UNFINISHED }));
}

export type RepairPageSearchWorkResult =
  | { kind: 'refused'; reason: 'maintenance-required' | 'search-unavailable' }
  | { kind: 'repaired'; acknowledged: string[]; failed: { pageId: string; reason: SearchIndexFailureReason }[] };

/**
 * Resolve held rows during a maintenance stop. Each row is synced fresh, by itself, and only a sync that succeeded
 * completes the ticket that row's owner captured and releases that owner; a row whose sync failed keeps its owner.
 * A bulk rebuild that succeeded elsewhere releases nothing here. Without a maintenance context nothing is touched.
 */
export async function repairPageSearchWork(crowi: Crowi, input: { context: unknown; pageIds?: readonly string[] }): Promise<RepairPageSearchWorkResult> {
  if (!isSearchMaintenanceContext(input.context)) return { kind: 'refused', reason: 'maintenance-required' };
  const searcher = crowi.getSearcher();
  if (!searcher) return { kind: 'refused', reason: 'search-unavailable' };
  const result: { acknowledged: string[]; failed: { pageId: string; reason: SearchIndexFailureReason }[] } = { acknowledged: [], failed: [] };

  const targets: { pageId: Types.ObjectId; token: string; ticket: number }[] = [];
  if (input.pageIds && input.pageIds.length > 0) {
    for (const hex of input.pageIds) {
      const row = await readPageSearchWork(crowi, new Types.ObjectId(hex));
      if (row?.ownerToken && row.ownerTicket !== null) targets.push({ pageId: row.pageId, token: row.ownerToken, ticket: row.ownerTicket });
    }
  } else {
    let after: Types.ObjectId | null = null;
    for (;;) {
      const rows = await listHeldPageSearchWork(crowi, { after, limit: DRAIN_BATCH, everyOwner: true });
      for (const row of rows)
        if (row.ownerToken && row.ownerTicket !== null) targets.push({ pageId: row.pageId, token: row.ownerToken, ticket: row.ownerTicket });
      if (rows.length < DRAIN_BATCH) break;
      after = rows[rows.length - 1]._id;
    }
  }

  for (const target of targets) {
    const id = objectIdHex(target.pageId);
    const ready = await readiness(searcher);
    if (ready !== true) {
      result.failed.push({ pageId: id, reason: ready === false ? 'SEARCH_INDEX_FETCH_FAILED' : ready });
      continue;
    }
    const projection = await projectPageForSearch(crowi, id);
    if (projection.kind === 'failed') {
      result.failed.push({ pageId: id, reason: projection.reason });
      continue;
    }
    try {
      if (projection.kind === 'index') await searcher.index(projection.doc);
      else await searcher.remove(id);
    } catch (err) {
      result.failed.push({ pageId: id, reason: reasonFor(err, projection.kind === 'index' ? 'SEARCH_INDEX_WRITE_FAILED' : 'SEARCH_INDEX_REMOVE_FAILED') });
      continue;
    }
    if (await resolveHeldPageSearchWork(crowi, target)) {
      result.acknowledged.push(id);
      // Tickets taken after the owner's capture are still owed: the ordinary worker writes them now.
      await runPageSearchWork(crowi, target.pageId, searcher);
    }
  }
  return { kind: 'repaired', ...result };
}
