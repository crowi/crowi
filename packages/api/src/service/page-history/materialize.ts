import type { Types } from 'mongoose';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';

import Crowi from 'src/crowi';
import { createLogger } from 'src/util/logger';
import type { PageDocument, PendingHistoryEntry } from 'src/models/page';
import { acquirePageWriteSite } from 'src/models/page-write-site';
import { classifyPendingEventIdentity, isWellFormedPendingEntry, PageHistoryOutboxMalformedError, validatePendingEntryPayload } from './pending-entry-shape';

// The single terminal write on the Page here: clearing the outbox slot. `materializePendingEntry`
// itself only reads the Page and writes the history event or the Revision it points at.
const drainWriter = acquirePageWriteSite('service/page-history/materialize.ts#drainPendingHistoryEntry');

/**
 * RFC-0021 §5.5/§6.4 (`feature-page-history-phase1-model`, Phase 1) — the
 * idempotent materializer for `Page.pendingHistoryEntry`. Reads the single
 * outbox slot, durably finishes whichever variant it holds, then drains the
 * marker. Phase 1 ships no writer that ever populates the outbox — the only
 * callers are `service/page-history/repair.ts` (background/operator repair)
 * and this module's own tests, exercising the mechanism Phase 2's command
 * cutover will depend on.
 *
 * "Re-running produces the same result" is the only correctness bar (spec
 * §"設計の主な判断"): every branch below is written as a conditional write
 * that is a no-op once its target already reflects the entry, so a crash
 * between the materialize step and the drain step (repair's job) can always
 * be resumed by simply calling this function again.
 *
 * Draining is identity-matched on `entry.entryId` ONLY (RFC §5.5, revised —
 * "outbox の drain は entryId 1 フィールドだけで一致を見る") — never by comparing the
 * entry's other fields. See `models/page.ts`'s `PendingHistoryEntry` doc
 * comment for why: a native driver can write fields outside this schema's
 * declared vocabulary, so any content-based "is this still the same entry"
 * check can only ever cover a fixed, incomplete set of known fields: an
 * opaque id sidesteps the question entirely.
 */

export interface MaterializeResult {
  /** Whether the outbox slot was found empty (`false`) — i.e. this call did no work — or drained by this call (`true`). */
  drained: boolean;
}

/**
 * Materializer-side shape guard. `pendingHistoryEntrySchema`'s own `pre('validate')` hook only
 * fires on the `Page.prototype.save()` path, and every real outbox claim writes the entry with a
 * raw update that never runs it, so a malformed entry has to be caught here, before the raw
 * `updateOne`/`findById` calls below fail with an opaque driver error or write `undefined` into a
 * required column. The rule is the shared one (`pending-entry-shape.ts`); this only turns "not
 * well formed" into the sanitized error. The outbox marker is left untouched, so the entry
 * surfaces in the operator's repair report instead of being silently drained away.
 */
function assertWellFormedPendingEntry(entry: PendingHistoryEntry): void {
  if (!isWellFormedPendingEntry(entry)) {
    throw new PageHistoryOutboxMalformedError();
  }
}

/**
 * Pre-write ownership/existence guard for the `content_revision` /
 * `migration_revision` variants: reads the target Revision BEFORE the
 * conditional `updateOne`, so a corrupt outbox entry pointing at a Revision
 * that doesn't exist — or belongs to a DIFFERENT Page — is rejected before
 * it can stamp a bogus `historySequence` onto that foreign Revision.
 * `verifyRevisionMaterialized` (below) still re-checks the same invariants
 * AFTER the write as defense in depth against the read-then-write gap, but
 * by then a corrupt entry has already been prevented from writing in the
 * first place.
 *
 * `Revision.page` is optional in the schema (legacy orphans that predate
 * DC-5's id-based ref, or a revision the id-backfill could not confidently
 * resolve — see `models/revision.ts`'s doc comment). That legacy allowance
 * does NOT extend to this outbox path: every `content_revision` /
 * `migration_revision` entry is produced by a writer that read the target
 * Revision via the SAME Page it is now claiming, so a `page: null` (or
 * missing) Revision reached through this outbox slot is never a legitimate
 * legacy orphan — it is either a stale/corrupt entry or a caller bypassing
 * the writer contract. Require EXACT equality with the outbox-owning Page;
 * `null`/missing is rejected the same as a mismatched id.
 */
async function assertRevisionOwnedByPage(crowi: Crowi, pageId: Types.ObjectId, revisionId: Types.ObjectId): Promise<void> {
  const Revision = crowi.model('Revision');
  const revision = await Revision.findById(revisionId).select('page').lean().exec();
  if (revision == null) {
    throw new Error(`materializePendingEntry: revision ${String(revisionId)} not found (page ${String(pageId)})`);
  }
  assertRevisionPageMatches(pageId, revisionId, revision.page);
}

/**
 * The "does this Revision's `page` match the outbox slot's owning Page"
 * check shared by {@link assertRevisionOwnedByPage} (pre-write) and
 * {@link verifyRevisionMaterialized} (post-write) — same condition, same
 * message, so the two guards can never drift apart on what counts as a
 * mismatch.
 */
function assertRevisionPageMatches(pageId: Types.ObjectId, revisionId: Types.ObjectId, revisionPage: unknown): void {
  if (revisionPage == null || String(revisionPage) !== String(pageId)) {
    throw new Error(
      `materializePendingEntry: revision ${String(revisionId)} belongs to a different page than the outbox entry claims (page ${String(pageId)})`,
    );
  }
}

/**
 * Re-reads the Revision this `content_revision`/`migration_revision` entry
 * targeted and asserts it durably reflects the entry — never trust the
 * `updateOne` call site's `matchedCount`/`modifiedCount` alone, because
 * BOTH "this call just wrote it" and "a prior call already wrote the exact
 * same value" report `matchedCount: 0` against the `{ historySequence: null
 * }` filter (the second is the intended idempotent no-op; the first two
 * failure modes below are not). Throws — leaving the
 * outbox marker occupied for repair/operator investigation — rather than
 * draining over an undetected corruption:
 * - the Revision no longer exists (deleted out from under the entry),
 * - the Revision belongs to a different Page than this outbox slot, or
 * - `historySequence` (or, when checked, `historyOperationId`) durably
 *   holds a DIFFERENT value than this entry — i.e. a collision, not a
 *   repeat of this same write.
 */
async function verifyRevisionMaterialized(
  crowi: Crowi,
  pageId: Types.ObjectId,
  revisionId: Types.ObjectId,
  expectedSequence: number,
  expectedOperationId?: string,
): Promise<void> {
  const Revision = crowi.model('Revision');
  const revisionAfter = await Revision.findById(revisionId).select('page historySequence historyOperationId').lean().exec();
  if (revisionAfter == null) {
    throw new Error(`materializePendingEntry: revision ${String(revisionId)} not found while verifying materialization (page ${String(pageId)})`);
  }
  // Same "no legacy-orphan exemption on this outbox path" rationale as
  // `assertRevisionOwnedByPage` above — `null`/missing `page` is rejected
  // the same as a mismatched id.
  assertRevisionPageMatches(pageId, revisionId, revisionAfter.page);
  // AC-8b (codex review attempt 5/2, advisor follow-up): both mismatch
  // messages below deliberately omit the actual stored/expected values.
  // `.lean()` returns the raw driver output with NO schema casting applied
  // — a Number-typed `historySequence` corrupted via native-driver bypass
  // (e.g. an email string) survives this read completely unchanged; there
  // is no cast step here to reject it the way a live Mongoose Document's
  // hydration would. (This module's earlier — now corrected — assumption
  // that "a non-numeric value fails cast before reaching this comparison"
  // does not hold for a `.lean()` read; verified empirically that a
  // native-driver-injected string in a nested `payload` field survives an
  // equivalent hydration path elsewhere in this same file.) So neither
  // field here can be trusted to only ever hold a "safe" value — report
  // that a mismatch was found, never the raw value on either side.
  if (revisionAfter.historySequence !== expectedSequence) {
    throw new Error(`materializePendingEntry: revision ${String(revisionId)} historySequence mismatch (page ${String(pageId)}) — values redacted`);
  }
  if (expectedOperationId !== undefined && revisionAfter.historyOperationId !== expectedOperationId) {
    throw new Error(`materializePendingEntry: revision ${String(revisionId)} historyOperationId mismatch (page ${String(pageId)}) — values redacted`);
  }
}

/**
 * Clears `Page.pendingHistoryEntry` — but ONLY if it still holds an entry
 * with the SAME `entryId` (RFC §5.5, revised). Exported alongside
 * {@link materializePendingEntry} for the AC-5b drain-identity tests and for
 * Phase 2's future direct callers (a command that already knows its own
 * entry was materialized — e.g. by a prior partial attempt — and only needs
 * to clear the marker, without re-running the materialize step).
 *
 * Requires `entry.entryId` to be set: an entry without one would cast to a
 * Mongo filter value of `undefined`, which this driver/schema version
 * happens to match nothing (verified empirically — never "matches every
 * entry" the way a naive reading of "the filter degenerates to `{_id:
 * pageId}`" might suggest) — but that is an accident of the current BSON/
 * Mongoose cast behavior for a legacy, deprecated wire type, not a
 * guarantee this code should depend on. Reject explicitly instead: an
 * `entryId`-less entry is a caller bug (every real entry gets one before
 * it is ever placed — see `PendingHistoryEntry`'s doc comment), not a
 * legitimate "drain nothing" no-op.
 */
export async function drainPendingHistoryEntry(crowi: Crowi, pageId: Types.ObjectId, entry: PendingHistoryEntry): Promise<MaterializeResult> {
  if (entry.entryId == null) {
    throw new Error(`drainPendingHistoryEntry: entry is missing entryId (page ${String(pageId)}) — refusing to drain by an unscoped filter`);
  }
  const result = await drainWriter.updateOne(crowi, { _id: pageId, 'pendingHistoryEntry.entryId': entry.entryId }, { $unset: { pendingHistoryEntry: '' } });
  return { drained: result.modifiedCount === 1 };
}

/**
 * Reads `pageId`'s outbox slot and, if occupied, durably finishes it:
 *
 * - `page_event` — checks whether a `PageHistoryEvent` keyed by the outbox's
 *   pre-generated `_id` (the idempotency key, RFC §5.3) already exists
 *   FIRST, before touching `entry.event` at all. If it does, this is a
 *   repeat call after a prior success (possibly one that then crashed
 *   before draining) — "もう存在するなら何もしない" (spec §"設計の主な判断") — and
 *   nothing further is validated or written; only the drain below runs.
 *   Otherwise the document is validated (kind-scoped payload schema) BEFORE
 *   the write so nothing unvalidated is ever persisted, even though the
 *   write itself is a raw `updateOne` (Mongoose does not run schema
 *   validators on `update*` by default), and the entry's own `page` field is
 *   asserted to match `pageId` (the outbox slot's owner) — a corrupt entry
 *   naming a different Page is rejected outright rather than materializing
 *   an event for the wrong Page. Checking existence BEFORE validation matters:
 *   a native driver can corrupt the STAGED outbox copy (`entry.event`) after
 *   a successful upsert, and that corruption must never be able to block
 *   recovery of a target that is already durably written (codex review
 *   attempt 2/round 6, AC-5/AC-5b).
 * - `content_revision` / `migration_revision` — conditionally sets the
 *   target `Revision`'s `historySequence` (and, for `content_revision`,
 *   `historyOperationId`) ONLY while it is still unset (`historySequence:
 *   null` — matches both a missing field and an explicit `null`, codex
 *   review attempt 2, AC-7) — a second call after the first succeeded
 *   matches nothing and is a no-op. The target Revision's ownership is
 *   asserted BEFORE this write (see {@link assertRevisionOwnedByPage}).
 *
 * Either way, once the target state is durable, the outbox entry is
 * drained (identity-matched on `entryId` only — see
 * {@link drainPendingHistoryEntry}). Returns `{ drained: false }`
 * immediately if the outbox was already empty (nothing to do — including
 * the case where a PRIOR call to this same function already fully
 * completed).
 */
export async function materializePendingEntry(crowi: Crowi, pageId: Types.ObjectId): Promise<MaterializeResult> {
  const Page = crowi.model('Page');
  const page = (await Page.findById(pageId).select('pendingHistoryEntry').exec()) as PageDocument | null;
  const entry = page?.pendingHistoryEntry;
  if (entry == null) {
    return { drained: false };
  }
  assertWellFormedPendingEntry(entry);

  if (entry.type === 'page_event') {
    const PageHistoryEvent = crowi.model('PageHistoryEvent');
    // AC-5/AC-5b (codex review attempt 2/round 6): who owns the event — and whether it is already
    // durable — is decided BEFORE `entry.event` is validated or hydrated at all. A prior call can
    // have upserted the event and then crashed before draining (the AC-6 scenario); on retry the
    // staged copy is re-read off the SAME Page, and any corruption of that (now redundant) copy must
    // never block recovery of a target that is already durably written. The lookup is a single
    // primary read shared with `Page.pushRevision` (`classifyPendingEventIdentity`).
    const identity = await classifyPendingEventIdentity(crowi, pageId, entry);
    if (identity === 'foreign-page' || identity === 'malformed') {
      throw new PageHistoryOutboxMalformedError();
    }
    if (identity === 'absent') {
      // Not materialized yet, so the staged copy is all there is to check: it must name this Page.
      if (String(entry.event.page) !== String(pageId)) {
        throw new PageHistoryOutboxMalformedError();
      }
      // A payload the schema rejects surfaces as its own validation error: the repair report already
      // redacts those field by field, and it tells the operator which field is wrong.
      await validatePendingEntryPayload(crowi, entry);
      const validated = new PageHistoryEvent(entry.event).toObject() as unknown as Record<string, unknown>;
      delete validated._id;
      try {
        // `page` is always this slot's Page, whatever the staged copy said, and it is part of the
        // filter: an event that appeared under another Page since the lookup cannot be adopted.
        await PageHistoryEvent.updateOne({ _id: entry.event._id, page: pageId }, { $setOnInsert: { ...validated, page: pageId } }, { upsert: true }).exec();
      } catch (err) {
        if (isDuplicateKeyError(err)) throw new PageHistoryOutboxMalformedError();
        throw err;
      }
      const landed = await PageHistoryEvent.findOne({ _id: entry.event._id, page: pageId }, { _id: 1 }).read('primary').lean().exec();
      if (landed == null) throw new PageHistoryOutboxMalformedError();
    }
  } else if (entry.type === 'content_revision') {
    await assertRevisionOwnedByPage(crowi, pageId, entry.revisionId);
    const Revision = crowi.model('Revision');
    // `page: pageId` in the filter is belt-and-suspenders alongside the
    // pre-write `assertRevisionOwnedByPage` check above: even if the
    // Revision's ownership changed between that read and this write, the
    // conditional update itself can never stamp a foreign/orphan Revision.
    // `historySequence: null` (codex review attempt 2, AC-7) matches BOTH a
    // MISSING field and an EXPLICIT `null` — MongoDB's documented equality
    // rule for `null` — so a Revision some earlier bug/corruption left with
    // a literal `null` (as opposed to simply never having the field) is
    // still treated as unsequenced and eligible for this write, not as
    // "already assigned".
    await Revision.updateOne(
      { _id: entry.revisionId, page: pageId, historySequence: null },
      { $set: { historySequence: entry.sequence, historyOperationId: entry.operationId } },
    ).exec();
    await verifyRevisionMaterialized(crowi, pageId, entry.revisionId, entry.sequence, entry.operationId);
  } else if (entry.type === 'migration_revision') {
    await assertRevisionOwnedByPage(crowi, pageId, entry.revisionId);
    const Revision = crowi.model('Revision');
    await Revision.updateOne({ _id: entry.revisionId, page: pageId, historySequence: null }, { $set: { historySequence: entry.sequence } }).exec();
    await verifyRevisionMaterialized(crowi, pageId, entry.revisionId, entry.sequence);
  }

  return drainPendingHistoryEntry(crowi, pageId, entry);
}

/**
 * {@link materializePendingEntry} for the `page_event` slots of many Pages (D-6): the same checks in bulk. Only the
 * ordinary shape is handled here; anything else (a malformed entry, another Page's event, a payload the schema
 * rejects, a bulk write that failed) goes to the single materializer. Never throws: the entries are already durable
 * on their Pages, and a failure leaves them for the next write or `repairPendingEntries`.
 */
export async function materializePendingPageEvents(crowi: Crowi, pageIds: readonly Types.ObjectId[]): Promise<void> {
  if (pageIds.length === 0) return;
  const fallback = new Map<string, Types.ObjectId>();
  const handled = new Map<string, Types.ObjectId>();
  try {
    const Page = crowi.model('Page');
    const PageHistoryEvent = crowi.model('PageHistoryEvent');
    const pages = (await Page.find({ _id: { $in: [...pageIds] } })
      .select('pendingHistoryEntry')
      .exec()) as PageDocument[];

    const staged: { pageId: Types.ObjectId; entry: Extract<PendingHistoryEntry, { type: 'page_event' }> }[] = [];
    for (const page of pages) {
      const entry = page.pendingHistoryEntry;
      if (entry == null) continue;
      const pageId = page._id as Types.ObjectId;
      if (isWellFormedPendingEntry(entry) && entry.type === 'page_event' && String(entry.event.page) === String(pageId)) {
        staged.push({ pageId, entry });
      } else {
        fallback.set(String(pageId), pageId);
      }
    }

    const eventsById = async (): Promise<Map<string, string>> => {
      const rows = (await PageHistoryEvent.find({ _id: { $in: staged.map(({ entry }) => entry.event._id) } }, { page: 1 })
        .read('primary')
        .lean()
        .exec()) as unknown as { _id: Types.ObjectId; page: unknown }[];
      return new Map(rows.map((row) => [String(row._id), String(row.page)]));
    };

    const upserts: { pageId: Types.ObjectId; eventId: Types.ObjectId; doc: Record<string, unknown> }[] = [];
    const existing = staged.length > 0 ? await eventsById() : new Map<string, string>();
    for (const { pageId, entry } of staged) {
      const owner = existing.get(String(entry.event._id));
      if (owner !== undefined) {
        if (owner === String(pageId)) handled.set(String(pageId), pageId);
        else fallback.set(String(pageId), pageId);
        continue;
      }
      try {
        await validatePendingEntryPayload(crowi, entry);
      } catch {
        fallback.set(String(pageId), pageId);
        continue;
      }
      const doc = new PageHistoryEvent(entry.event).toObject() as unknown as Record<string, unknown>;
      delete doc._id;
      upserts.push({ pageId, eventId: entry.event._id as Types.ObjectId, doc: { ...doc, page: pageId } });
    }

    if (upserts.length > 0) {
      try {
        await PageHistoryEvent.bulkWrite(
          upserts.map(({ pageId, eventId, doc }) => ({
            updateOne: { filter: { _id: eventId, page: pageId }, update: { $setOnInsert: doc }, upsert: true },
          })),
          { ordered: false },
        );
      } catch (err) {
        // What landed is read back below.
        createLogger('crowi:page-history:materialize').warn('a bulk history write failed', { errorName: err instanceof Error ? err.name : 'unknown' });
      }
      const landed = await eventsById();
      for (const { pageId, eventId } of upserts) {
        if (landed.get(String(eventId)) === String(pageId)) handled.set(String(pageId), pageId);
        else fallback.set(String(pageId), pageId);
      }
    }

    const drains = staged.filter(({ pageId }) => handled.has(String(pageId)));
    if (drains.length > 0) {
      await drainWriter.bulkUpdateOne(
        crowi,
        drains.map(({ pageId, entry }) => ({
          filter: { _id: pageId, 'pendingHistoryEntry.entryId': entry.entryId },
          update: { $unset: { pendingHistoryEntry: '' } },
        })),
      );
    }
  } catch (err) {
    createLogger('crowi:page-history:materialize').warn('bulk materialization failed', { errorName: err instanceof Error ? err.name : 'unknown' });
    for (const pageId of pageIds) fallback.set(String(pageId), pageId);
  }
  for (const pageId of fallback.values()) {
    try {
      await materializePendingEntry(crowi, pageId);
    } catch {
      // Left in the outbox, as a single release leaves it.
    }
  }
}
