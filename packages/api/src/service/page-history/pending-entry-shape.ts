import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { AuthorizationModelOperationalError } from 'src/models/authorization-model-support';

/**
 * The one place that decides whether a `Page.pendingHistoryEntry` is usable: its shape, its payload
 * and which Page owns the history event it names. The schema's `pre('validate')` hook, the content
 * writers (`Page.pushRevision` and the quiet maintenance rewrite, before either saves a Revision) and
 * the outbox drain (`materialize.ts`) all call these functions and hold no check of their own, so they
 * can never disagree about what a well-formed entry is.
 */

/** Fields each outbox variant owns, `entryId` included. A field outside the variant's set must be absent. */
const FIELDS_BY_TYPE: Readonly<Record<string, readonly string[]>> = {
  page_event: ['entryId', 'event'],
  content_revision: ['entryId', 'revisionId', 'sequence', 'occurredAt', 'operationId'],
  migration_revision: ['entryId', 'revisionId', 'sequence', 'migrationOwner'],
};
const ALL_FIELDS = Array.from(new Set(Object.values(FIELDS_BY_TYPE).flat()));

/**
 * The outbox entry cannot be trusted to finish or to be written over. Fixed message, no identifier,
 * payload or driver text: it reaches HTTP 400 mapping and the operator's repair report unchanged.
 */
export class PageHistoryOutboxMalformedError extends Error {
  readonly code = 'page-history-outbox-malformed';

  constructor() {
    super('page history outbox entry is malformed');
    this.name = 'PageHistoryOutboxMalformedError';
  }
}

export type PendingEventIdentity = 'durable-here' | 'absent' | 'foreign-page' | 'malformed';

const has = (value: unknown): boolean => value !== undefined && value !== null;

const HEX_OBJECT_ID = /^[0-9a-fA-F]{24}$/;
/** An ObjectId, or the 24-hex string form of one: what a raw (uncast) outbox value must look like to be trusted or reported. */
export const isObjectIdLike = (value: unknown): boolean => value instanceof Types.ObjectId || (typeof value === 'string' && HEX_OBJECT_ID.test(value));

/**
 * Whether the entry has exactly the fields its variant owns. Reads properties, so a hydrated
 * subdocument and a plain object are judged alike. A `page_event` must also carry an `event` whose
 * `_id` and `page` are ObjectIds (or 24-hex strings): they are the values the identity lookup below
 * queries with, and an entry without them cannot be classified at all.
 */
export function isWellFormedPendingEntry(entry: unknown): boolean {
  if (entry == null || typeof entry !== 'object') return false;
  const self = entry as Record<string, unknown>;
  const allowed = FIELDS_BY_TYPE[String(self.type)];
  if (!allowed) return false;
  for (const field of ALL_FIELDS) {
    if (!allowed.includes(field) && has(self[field])) return false;
  }
  for (const field of allowed) {
    if (!has(self[field])) return false;
  }
  if (self.type === 'page_event') {
    const event = self.event as Record<string, unknown>;
    if (typeof event !== 'object' || event === null) return false;
    if (!isObjectIdLike(event._id) || !isObjectIdLike(event.page)) return false;
  }
  return true;
}

/**
 * Validate the mirrored event's payload the way materialization would, without persisting it.
 * Only a `page_event` has a payload; the two Revision variants have nothing to check here.
 */
export async function validatePendingEntryPayload(crowi: Crowi, entry: { type?: unknown; event?: unknown }): Promise<void> {
  if (entry.type !== 'page_event') return;
  const PageHistoryEvent = crowi.model('PageHistoryEvent');
  await new PageHistoryEvent(entry.event).validate();
}

/**
 * Who owns the history event this entry names, read once from the primary. Call it only for an entry
 * `isWellFormedPendingEntry` accepted. `durable-here` means the event already exists under this Page:
 * the staged copy no longer matters and must not be able to block recovery. `absent` means it is not
 * materialized yet, so the staged copy is all there is to check. `foreign-page` means the id is taken
 * by another Page's event. The read never goes to a secondary: a lagging replica's "not there yet"
 * would be mistaken for "not materialized".
 */
export async function classifyPendingEventIdentity(crowi: Crowi, pageId: Types.ObjectId, entry: { event?: { _id?: unknown } }): Promise<PendingEventIdentity> {
  const PageHistoryEvent = crowi.model('PageHistoryEvent');
  try {
    const row = (await PageHistoryEvent.findOne({ _id: entry.event?._id as Types.ObjectId }, { page: 1 })
      .read('primary')
      .lean()
      .exec()) as { page?: unknown } | null;
    if (row == null) return 'absent';
    return String(row.page) === String(pageId) ? 'durable-here' : 'foreign-page';
  } catch (err) {
    if (err instanceof Error && err.name === 'CastError') return 'malformed';
    // Any other failure is the driver's: the handlers put an error message into their response, so the driver's
    // own text (collection, filter, ids) must not travel that far.
    throw new AuthorizationModelOperationalError('page-history');
  }
}

/**
 * Refuse to save a Revision onto a Page whose outbox slot holds an entry that could never be finished, before
 * anything is written. A well-formed entry of either Revision variant, and a `page_event` whose event is already
 * durable under this Page, never blocks a content save: the staged copy no longer matters. Every rejection throws
 * the one sanitized error; nothing about the entry, its event or its owner leaves this function. The slot is the
 * one the write's base read saw.
 */
export async function assertOutboxAllowsContentSave(crowi: Crowi, pageId: Types.ObjectId, slot: unknown): Promise<void> {
  if (slot == null) return;
  if (!isWellFormedPendingEntry(slot)) throw new PageHistoryOutboxMalformedError();
  const entry = slot as { type: string; event: { _id?: unknown; page?: unknown } };
  if (entry.type !== 'page_event') return;

  const identity = await classifyPendingEventIdentity(crowi, pageId, entry);
  if (identity === 'durable-here') return;
  if (identity !== 'absent') throw new PageHistoryOutboxMalformedError();
  if (String(entry.event.page) !== String(pageId)) throw new PageHistoryOutboxMalformedError();
  try {
    await validatePendingEntryPayload(crowi, entry);
  } catch {
    throw new PageHistoryOutboxMalformedError();
  }
}
