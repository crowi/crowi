import { Types } from 'mongoose';

import Crowi from 'src/crowi';
import { isObjectId } from 'src/models/authorization-model-support';
import { GRANT_PUBLIC, GRANTS } from 'src/models/page-grants';
import { runPageEventCommand, toPageHistoryEventSource } from '../page-event-command';
import type { MarkerPinnedPageEventExpected, PageCommandPlan, PageCommandSnapshot, PageEventCommandOutcome } from '../page-event-command';

/**
 * RFC-0021 §6.2/DC-2/DC-4 (Phase 2c-1) — the `visibility_changed` command. Only the visibility operation
 * (`service/page-access/mutation-operations.ts`) calls it: `PUT /pages/grant` is the one way an existing
 * Page's visibility changes.
 *
 * `expected`/`event` are computed from THIS call's `.lean()` snapshot only
 * (never from `input` alone) — `fromGrant`/`creator` must be the value
 * actually stored, not what the caller believes it to be, or a concurrent
 * winner's change would be silently overwritten by a stale CAS filter that
 * happens to still match (DC-2/F-8).
 */

/** The compatibility command: no marker, the Page's current state decides the change and the event. */
export interface CompatibilityVisibilityInput {
  mode?: 'compatibility';
  pageId: Types.ObjectId;
  toGrant: number;
  /** Also the `grantedUsers` rebuild input (deduped against the Page's `creator`). */
  actor: Types.ObjectId;
  /** Raw `editVia`/`authContext.kind` — converted to `PageHistoryEventSource` internally. */
  source?: string;
}

/**
 * The domain write of a visibility operation, run under the marker that operation holds. The source and the
 * target were fixed when the operation was accepted; the write is pinned to that source (and to the marker), so a
 * replay finds the Page either still at the source or already at the target, never anywhere else. The event's
 * operation id is the authorization operation's id, so a resumed write never records a second event.
 */
export interface MarkerVisibilityInput {
  mode: 'marker';
  pageId: Types.ObjectId;
  actor: Types.ObjectId;
  source?: string;
  operationId: Types.ObjectId;
  marker: MarkerPinnedPageEventExpected;
  fixedSource: { grant: number | null; grantedUsers: readonly Types.ObjectId[] | null; creator: Types.ObjectId | null };
  target: { grant: number; grantedUsers: readonly Types.ObjectId[] };
}

export type ChangeVisibilityInput = CompatibilityVisibilityInput | MarkerVisibilityInput;

const sameIds = (a: readonly unknown[] | null | undefined, b: readonly unknown[] | null | undefined): boolean =>
  Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((id, i) => String(id) === String(b[i]));

/** The event of a change from `fromGrant` to `toGrant`: only from a valid stored grant, and only when it differs. */
function visibilityEvent(fromGrant: number | null, toGrant: number) {
  const fromGrantIsValid = fromGrant != null && (GRANTS as readonly number[]).includes(fromGrant);
  return fromGrantIsValid && fromGrant !== toGrant ? { kind: 'visibility_changed' as const, payload: { fromGrant: fromGrant as number, toGrant } } : null;
}

/** The W-3b seeded condition: the stored content pointer is an ObjectId. Missing, null or any other value is unseeded. */
export const isSeededPointer = (value: unknown): boolean => isObjectId(value);

export async function changePageVisibility(crowi: Crowi, input: ChangeVisibilityInput): Promise<PageEventCommandOutcome> {
  if (input.mode === 'marker') return changePageVisibilityUnderMarker(crowi, input);
  return changePageVisibilityCompatibility(crowi, input);
}

async function changePageVisibilityUnderMarker(crowi: Crowi, input: MarkerVisibilityInput): Promise<PageEventCommandOutcome> {
  // An event this operation already recorded is never recorded again: a resume after the event landed sees the Page
  // at the target and writes nothing, and one whose event is still in the outbox leaves it to the materializer.
  const PageHistoryEvent = crowi.model('PageHistoryEvent');
  const recorded = await PageHistoryEvent.exists({ page: input.pageId, operationId: input.operationId.toHexString(), kind: 'visibility_changed' });

  const plan: PageCommandPlan = (snapshot: PageCommandSnapshot) => {
    if (!isSeededPointer(snapshot.revision)) return { decision: 'reject', reason: 'unseeded' };
    if (snapshot.grant === input.target.grant && sameIds(snapshot.grantedUsers, input.target.grantedUsers))
      return { decision: 'noop', reason: 'already-applied' };
    return {
      decision: 'write',
      expected: {
        grant: input.fixedSource.grant,
        grantedUsers: input.fixedSource.grantedUsers === null ? { $exists: false } : [...input.fixedSource.grantedUsers],
        creator: input.fixedSource.creator,
        revision: { $type: 'objectId' },
      },
      set: { grant: input.target.grant, grantedUsers: [...input.target.grantedUsers] },
      event: recorded ? null : visibilityEvent(input.fixedSource.grant, input.target.grant),
    };
  };

  return runPageEventCommand(crowi, {
    pageId: input.pageId,
    actor: input.actor,
    source: toPageHistoryEventSource(input.source),
    operationId: input.operationId.toHexString(),
    marker: input.marker,
    plan,
  });
}

async function changePageVisibilityCompatibility(crowi: Crowi, input: CompatibilityVisibilityInput): Promise<PageEventCommandOutcome> {
  const plan: PageCommandPlan = (snapshot: PageCommandSnapshot) => {
    const fromGrant = snapshot.grant ?? null;
    const creator = snapshot.creator ?? null;

    // W-3b: a Page whose seed has not landed carries no ObjectId pointer, and its visibility is not changed
    // until it has one — the seed writes the initial visibility and must not be overwritten by a value
    // computed before it.
    if (!isSeededPointer(snapshot.revision)) return { decision: 'reject', reason: 'unseeded' };

    // DC-2: public grant clears `grantedUsers`; any other grant keeps the acting
    // user plus the Page's creator (deduped — an admin changing their own
    // page's grant must not double-list themselves).
    const grantedUsers: Types.ObjectId[] = [];
    if (input.toGrant !== GRANT_PUBLIC) {
      grantedUsers.push(input.actor);
      if (creator != null && String(creator) !== String(input.actor)) {
        grantedUsers.push(creator);
      }
    }

    // DC-4 — a Page whose stored `grant` isn't one of the 4 valid enum
    // values (a legacy `updatePage` bug's `grant: null` write, or any other
    // corruption) can never carry a truthful `fromGrant`. The state change
    // still applies; only the event is skipped.
    const event = visibilityEvent(fromGrant, input.toGrant);

    // Always `write`, never `noop` — even a same-grant call still rebuilds
    // `grantedUsers`, so there is always a domain-field change to apply,
    // just never an event when `fromGrant === toGrant`.
    return {
      decision: 'write',
      expected: { grant: fromGrant, creator, revision: { $type: 'objectId' } },
      set: { grant: input.toGrant, grantedUsers },
      event,
    };
  };

  return runPageEventCommand(crowi, {
    pageId: input.pageId,
    actor: input.actor,
    source: toPageHistoryEventSource(input.source),
    plan,
  });
}
