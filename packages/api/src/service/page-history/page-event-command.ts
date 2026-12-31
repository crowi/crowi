import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';

import Crowi from 'src/crowi';
import type { PageDocument, PendingHistoryEntry } from 'src/models/page';
import {
  PAGE_HISTORY_EVENT_SOURCES,
  type PageHistoryEventKind,
  type PageHistoryEventSource,
  type StoredPageHistoryPayloadByKind,
} from 'src/models/page-history-event';
import { acquirePageWriteSite } from 'src/models/page-write-site';
import { materializePendingEntry } from './materialize';
import { guarded } from 'src/models/authorization-model-support';
import { createLogger } from 'src/util/logger';

/**
 * RFC-0021 §6.2 (Phase 2c-1) — the shared command skeleton every metadata-
 * event writer is built on (`commands/visibility.ts`'s `changePageVisibility`
 * first, `publishDraftPage` next). One Page CAS confirms the domain state
 * change (`plan`'s `set`) and the metadata event's outbox entry TOGETHER —
 * there is no window where one exists without the other. Only `PendingHistoryEntry`/
 * `materializePendingEntry` (Phase 1) exist below this; no lease, reaper, or
 * new Page field is introduced (DC-9).
 *
 * Only `Types.ObjectId`/plain-value imports come from `models/page-history-event`
 * (no cycle: that module never imports `models/page`). `PageDocument`/
 * `PendingHistoryEntry` are `import type` ONLY — a value import here would
 * recreate the `models/page.ts` <-> this-module runtime cycle `page-grants.ts`'s
 * doc comment documents (a `tsx`-run entry point throws a TDZ `ReferenceError`
 * on it), since `models/page.ts` itself imports `commands/visibility.ts` (which
 * imports this module).
 *
 * Two responsibilities the loop below alternates between, decided fresh
 * every iteration by `plan(snapshot)` against a `.lean()` read (never a
 * cached/hydrated value, and never schema-default-filled — DC-2):
 *
 *   (a) `plan` returns an `event` — the Page is `historyTracking.state ===
 *       'ready'` AND the plan could produce a truthful payload for it. The
 *       write assigns the next `historySequence`, stamps a `page_event`
 *       outbox entry, and drains any pre-existing outbox occupant first
 *       (bounded drain-assist budget) before spending a claim attempt.
 *   (b) `plan` returns `event: null` (DC-3: not `ready`; DC-4: `ready` but
 *       the plan can't write a truthful event) — only the domain fields in
 *       `set` change. `historySequence`/`pendingHistoryEntry` are never
 *       read, pinned, or written on this path; the outbox is never touched.
 *
 * NEVER throws — every non-`committed` outcome (including an unexpected
 * internal failure) collapses to a typed outcome so a caller can always
 * distinguish "retryable" (`contended`) from "terminal" (`rejected`/`noop`/
 * `not-found`) without its own try/catch (DC-1's Error semantics contract).
 */

/**
 * `.lean()` generic value. Every field is optional/nullable because a
 * legacy Page document can be missing `grant`/`creator`/`historyTracking`/
 * `historySequence` entirely (DC-2/DC-4) — a `plan` must never assume a
 * schema default filled a gap that `.lean()` shows as genuinely absent.
 */
export interface PageCommandSnapshot {
  _id: Types.ObjectId;
  /** The content pointer as stored: a Page whose seed has not landed has no ObjectId here. */
  revision?: unknown;
  /** The listed users in stored order. */
  grantedUsers?: Types.ObjectId[] | null;
  grant?: number | null;
  creator?: Types.ObjectId | null;
  status?: string | null;
  historySequence?: number | null;
  historyTracking?: { state?: 'untracked' | 'migrating' | 'ready' | null } | null;
  pendingHistoryEntry?: PendingHistoryEntry | null;
}

/**
 * `plan`'s return value. Only `write` ever produces a CAS; `noop`/`reject`
 * short-circuit the command before any read/write of the history fields.
 * `event: null` on a `write` decision is the no-event branch (DC-3/DC-4) —
 * `expected`/`set` still apply, but the skeleton adds no history-field
 * clauses to either the filter or the update.
 */
export type PageCommandPlanResult =
  | { decision: 'noop'; reason: string }
  | { decision: 'reject'; reason: string }
  | {
      decision: 'write';
      /** CAS filter clauses to pin, in ADDITION to `_id` (added by the skeleton) and the history-field clauses (added by the skeleton per branch — never by `plan`). */
      expected: Record<string, unknown>;
      /** `$set` clauses for the domain fields being changed, in ADDITION to the history fields the skeleton adds on the event branch. */
      set: Record<string, unknown>;
      event: { kind: PageHistoryEventKind; payload: StoredPageHistoryPayloadByKind[PageHistoryEventKind] } | null;
    };

/**
 * Called fresh with a NEW `.lean()` snapshot on every loop iteration
 * (including every retry after a lost CAS race — F-8) — never memoises a
 * prior read, never touches the DB or any process-shared mutable state
 * itself. A losing writer that retries therefore always plans against the
 * true, current "before" state, never a stale one.
 */
export type PageCommandPlan = (snapshot: PageCommandSnapshot) => PageCommandPlanResult;

export interface PageEventCommandInput {
  pageId: Types.ObjectId;
  /** Event envelope `actor`. `null` for a system-initiated change. */
  actor: Types.ObjectId | null;
  /** Already-converted value — pass the result of {@link toPageHistoryEventSource}, never a raw `editVia`/`authContext.kind` string. */
  source: PageHistoryEventSource;
  /**
   * Pins the event envelope's `operationId` instead of minting one per attempt.
   * Pass it when several pages' events belong to ONE logical operation (a
   * subtree command) or when `{page, operationId, kind}` has to serve as the
   * durable evidence that this operation already committed — a value chosen
   * per attempt can satisfy neither.
   */
  operationId?: string;
  plan: PageCommandPlan;
  /** Same defaults/semantics as `content-sequence.ts`'s allocator (DC-9: same retry budget). */
  options?: { maxClaimAttempts?: number; maxDrainAssists?: number };
  /**
   * Run under the authorization marker this command's operation holds: both terminal writes pin the marker in place
   * of `accessPolicyTransition: null`. Absent, the command requires that no marker holds the Page.
   */
  marker?: MarkerPinnedPageEventExpected;
  /**
   * With `marker`: the same terminal write also releases that marker — `accessPolicyTransition: null` and the
   * generation N + 1 → N + 2 — so the anchor's history entry and the end of its own operation's hold land together,
   * never one without the other. The marker's generation is the one `marker.accessGeneration` pins.
   */
  clearMarker?: true;
}

/**
 * The predicate a history command pins when it runs UNDER an authorization marker it owns, in place
 * of the ordinary `accessPolicyTransition: null`: the marker's operation id, fence and kind, and the
 * Page's `accessGeneration` at N + 1 (the generation the marker installed). The two are exclusive —
 * a command either requires no marker or requires one specific marker.
 */
export type MarkerPinnedPageEventExpected = {
  readonly 'accessPolicyTransition.operationId': Types.ObjectId;
  readonly 'accessPolicyTransition.fence': string;
  readonly 'accessPolicyTransition.kind': string;
  readonly accessGeneration: number;
  readonly accessPolicyTransition?: never;
};

/** What a marker-owning history command would hand a marker-pinned runner: the pinned predicate and the same plan a plain command has. */
export interface MarkerPinnedPageEventCommandContract {
  readonly expected: MarkerPinnedPageEventExpected;
  readonly plan: PageCommandPlan;
}

/**
 * Never thrown by {@link runPageEventCommand} — every outcome is a value.
 * `rejected` (the plan declined based on the state it observed — retrying
 * changes nothing) is distinct from `contended` (a CAS/outbox race burned
 * the retry budget — a later retry can still succeed). Every non-`committed`
 * variant carries neither `page` nor `sequence` nor `eventId`: no state
 * change happened, so there is nothing to report beyond why.
 */
export type PageEventCommandOutcome =
  | { status: 'committed'; page: PageDocument; sequence: number | null; eventId: Types.ObjectId | null; materialized: boolean }
  | { status: 'noop'; reason: string }
  | { status: 'rejected'; reason: string }
  | { status: 'contended'; reason: 'claim-budget-exhausted' | 'drain-budget-exhausted' }
  | { status: 'not-found' };

// Two terminal writes, two sites: the event branch and the no-event branch differ in what they may
// touch (the outbox and the sequence counter are event-only), and both refuse a Page that an
// authorization transition currently holds.
const eventWriter = acquirePageWriteSite('service/page-history/page-event-command.ts#runPageEventCommand:event');
const noEventWriter = acquirePageWriteSite('service/page-history/page-event-command.ts#runPageEventCommand:noEvent');

const DEFAULT_MAX_CLAIM_ATTEMPTS = 3;
const DEFAULT_MAX_DRAIN_ASSISTS = 5;

const SNAPSHOT_PROJECTION = 'grant grantedUsers creator status revision historySequence historyTracking pendingHistoryEntry';

/**
 * `PAGE_HISTORY_EVENT_SOURCES` is the closed envelope vocabulary; any other
 * value (an unrecognized `editVia`, or none at all) collapses to `'system'`
 * rather than throwing — a command must never fail an otherwise-valid state
 * change over an unrecognized/missing edit-channel label.
 */
export function toPageHistoryEventSource(value: string | null | undefined): PageHistoryEventSource {
  if (value != null && (PAGE_HISTORY_EVENT_SOURCES as readonly string[]).includes(value)) {
    return value as PageHistoryEventSource;
  }
  return 'system';
}

/** No marker at all, or exactly the one this command's operation holds. */
const markerClause = (marker: MarkerPinnedPageEventExpected | undefined): Record<string, unknown> =>
  marker
    ? {
        'accessPolicyTransition.operationId': marker['accessPolicyTransition.operationId'],
        'accessPolicyTransition.fence': marker['accessPolicyTransition.fence'],
        'accessPolicyTransition.kind': marker['accessPolicyTransition.kind'],
        accessGeneration: marker.accessGeneration,
      }
    : { accessPolicyTransition: null };

/** The marker release a `clearMarker` command adds to its own terminal write, or nothing. */
const markerReleaseSet = (input: Pick<PageEventCommandInput, 'clearMarker' | 'marker'>): Record<string, unknown> =>
  input.clearMarker && input.marker ? { accessPolicyTransition: null, accessGeneration: input.marker.accessGeneration + 1 } : {};

type EventToWrite = NonNullable<Extract<PageCommandPlanResult, { decision: 'write' }>['event']>;

/** The event branch's terminal write: the domain change, the next sequence and the outbox entry, at the sequence read. */
function eventTerminalWrite(
  input: Pick<PageEventCommandInput, 'pageId' | 'actor' | 'source' | 'marker' | 'clearMarker'> & {
    expected: Record<string, unknown>;
    set: Record<string, unknown>;
    sequence: number;
    operationId: string;
    event: EventToWrite;
  },
) {
  const entryId = new Types.ObjectId();
  // Generated BEFORE the write it identifies (RFC §5.3 — the materialization idempotency key), same timing
  // principle as `content-sequence.ts`'s own `entryId`/`operationId`.
  const eventId = new Types.ObjectId();
  const sequence = input.sequence + 1;
  return {
    eventId,
    filter: {
      _id: input.pageId,
      ...input.expected,
      'historyTracking.state': 'ready',
      historySequence: input.sequence,
      pendingHistoryEntry: null,
      ...markerClause(input.marker),
    } as Record<string, unknown>,
    update: {
      $set: {
        ...input.set,
        ...markerReleaseSet(input),
        historySequence: sequence,
        pendingHistoryEntry: {
          entryId,
          type: 'page_event',
          event: {
            _id: eventId,
            page: input.pageId,
            sequence,
            kind: input.event.kind,
            actor: input.actor,
            occurredAt: new Date(),
            operationId: input.operationId,
            source: input.source,
            payload: input.event.payload,
          },
        },
      },
    },
  };
}

/**
 * The no-event branch's terminal write (F-3/F-4, DC-3/DC-4): only the domain fields change.
 * `historySequence`/`pendingHistoryEntry` are neither pinned nor written — the filter's ONLY history-field clause
 * is whichever tracking state was actually observed (DC-2: "イベントを書かない branch の filter は…観測した tracking
 * 状態を pin するだけ"). A Page in the (unreachable-by-any-current-writer) `migrating` state matches neither clause
 * and falls through to `contended` — fail closed, per the open question on that state.
 */
function noEventTerminalWrite(
  input: Pick<PageEventCommandInput, 'pageId' | 'marker' | 'clearMarker'> & {
    expected: Record<string, unknown>;
    set: Record<string, unknown>;
    isReady: boolean;
  },
) {
  const trackingFilter: Record<string, unknown> = input.isReady
    ? { 'historyTracking.state': 'ready' }
    : { $or: [{ 'historyTracking.state': 'untracked' }, { 'historyTracking.state': null }] };
  return {
    filter: { _id: input.pageId, ...input.expected, ...trackingFilter, ...markerClause(input.marker) } as Record<string, unknown>,
    update: { $set: { ...input.set, ...markerReleaseSet(input) } },
  };
}

export interface MarkerReleaseEventItem {
  pageId: Types.ObjectId;
  marker: MarkerPinnedPageEventExpected;
  /** The release's own CAS clauses, as a single command's `expected` would give them. */
  expected: Record<string, unknown>;
  event: EventToWrite;
}

export type MarkerReleaseEventBatchResult =
  /** `complete`: every item's marker is released. Otherwise the caller reads the Pages again. */
  { kind: 'attempted'; complete: boolean; threw: boolean } | { kind: 'lease-lost' };

/**
 * The marker release of {@link runPageEventCommand} (`clearMarker`, an event when the Page is `ready`) for many
 * Pages, sent once: each Page's release and outbox entry are still one `updateOne` with the single command's filter.
 * A busy outbox is drained first; a Page whose outbox stays busy is left for the caller's next attempt. With
 * `keepMarker` the entry is written under the marker, which stays: a Page that is not `ready` writes nothing then.
 */
export async function runMarkerReleaseEventBatch(
  crowi: Crowi,
  input: {
    actor: Types.ObjectId | null;
    source: PageHistoryEventSource;
    operationId: string;
    items: readonly MarkerReleaseEventItem[];
    renew: () => Promise<'ok' | 'lease-lost'>;
    keepMarker?: boolean;
  },
): Promise<MarkerReleaseEventBatchResult> {
  const read = async (ids: Types.ObjectId[]): Promise<Map<string, PageCommandSnapshot>> => {
    const rows = await guarded('page', () =>
      crowi
        .model('Page')
        .find({ _id: { $in: ids } })
        .select(SNAPSHOT_PROJECTION)
        .lean()
        .exec(),
    );
    return new Map((rows as unknown as PageCommandSnapshot[]).map((row) => [String(row._id), row]));
  };
  const snapshots = await read(input.items.map((item) => item.pageId));
  const occupied = input.items.filter((item) => {
    const snapshot = snapshots.get(String(item.pageId));
    return snapshot?.historyTracking?.state === 'ready' && snapshot.pendingHistoryEntry != null;
  });
  if (occupied.length > 0) {
    for (const item of occupied) {
      try {
        await materializePendingEntry(crowi, item.pageId);
      } catch {
        // A stuck occupant is `repair.ts`'s to finish; the Page stays marked.
      }
    }
    for (const [key, snapshot] of await read(occupied.map((item) => item.pageId))) snapshots.set(key, snapshot);
  }

  const events: ReturnType<typeof eventTerminalWrite>[] = [];
  const noEvents: ReturnType<typeof noEventTerminalWrite>[] = [];
  for (const item of input.items) {
    const snapshot = snapshots.get(String(item.pageId));
    if (!snapshot) continue;
    const release = { pageId: item.pageId, marker: item.marker, clearMarker: input.keepMarker ? undefined : (true as const), expected: item.expected, set: {} };
    if (snapshot.historyTracking?.state !== 'ready') {
      if (!input.keepMarker) noEvents.push(noEventTerminalWrite({ ...release, isReady: false }));
      continue;
    }
    const sequence = snapshot.historySequence;
    if (snapshot.pendingHistoryEntry != null || typeof sequence !== 'number' || !Number.isFinite(sequence)) continue;
    events.push(
      eventTerminalWrite({
        ...release,
        actor: input.actor,
        source: input.source,
        operationId: input.operationId,
        sequence,
        event: item.event,
      }),
    );
  }

  let matched = 0;
  let threw = false;
  for (const [writer, writes] of [
    [eventWriter, events],
    [noEventWriter, noEvents],
  ] as const) {
    if (writes.length === 0) continue;
    if ((await input.renew()) === 'lease-lost') return { kind: 'lease-lost' };
    try {
      matched += (await writer.bulkUpdateOne(crowi, writes)).matchedCount;
    } catch (err) {
      threw = true;
      createLogger('crowi:page-history:release').warn('a bulk page write failed', { errorName: err instanceof Error ? err.name : 'unknown' });
    }
  }
  return { kind: 'attempted', complete: matched === input.items.length, threw };
}

export async function runPageEventCommand(crowi: Crowi, input: PageEventCommandInput): Promise<PageEventCommandOutcome> {
  if (input.clearMarker && !input.marker) return { status: 'rejected', reason: 'clear-without-marker' };
  try {
    const maxClaimAttempts = input.options?.maxClaimAttempts ?? DEFAULT_MAX_CLAIM_ATTEMPTS;
    const maxDrainAssists = input.options?.maxDrainAssists ?? DEFAULT_MAX_DRAIN_ASSISTS;
    const Page = crowi.model('Page');

    let claimAttemptsUsed = 0;
    let drainAssistsUsed = 0;

    for (;;) {
      // F-1 step 2 — the ONLY read of Page state this iteration performs.
      // Every filter clause and every payload value below traces back to
      // THIS snapshot; no other request's state, and no process-shared
      // mutable state, is ever consulted.
      const raw = await Page.findById(input.pageId).select(SNAPSHOT_PROJECTION).lean().exec();
      if (raw == null) {
        return { status: 'not-found' };
      }
      const snapshot = raw as PageCommandSnapshot;

      const result = input.plan(snapshot);
      if (result.decision === 'noop') {
        return { status: 'noop', reason: result.reason };
      }
      if (result.decision === 'reject') {
        return { status: 'rejected', reason: result.reason };
      }

      const isReady = snapshot.historyTracking?.state === 'ready';
      const writeEvent = isReady && result.event != null;

      if (writeEvent) {
        const pendingEntry = snapshot.pendingHistoryEntry;
        if (pendingEntry != null) {
          if (drainAssistsUsed >= maxDrainAssists) {
            return { status: 'contended', reason: 'drain-budget-exhausted' };
          }
          drainAssistsUsed += 1;
          try {
            await materializePendingEntry(crowi, input.pageId);
          } catch {
            // A stuck/corrupt occupant left by another writer is not this
            // call's entry to fix — `repair.ts` (operator-invoked) exists
            // for that. The bounded budget above caps how many times this
            // loop retries past it before reporting `contended` honestly.
          }
          continue;
        }

        const n = snapshot.historySequence;
        if (typeof n !== 'number' || !Number.isFinite(n)) {
          // `historySequence` is the allocator/optimistic-lock value on a
          // `ready` Page (DC-2) — a native-driver-corrupted non-numeric
          // value can never seed a CAS filter or an increment. Fail closed
          // (same posture as the `'migrating'` open question) rather than
          // write `NaN`/garbage into the field.
          return { status: 'contended', reason: 'claim-budget-exhausted' };
        }

        if (claimAttemptsUsed >= maxClaimAttempts) {
          return { status: 'contended', reason: 'claim-budget-exhausted' };
        }
        claimAttemptsUsed += 1;

        // A caller may pin one logical operation across retries/pages;
        // `eventId` stays attempt-local because a losing CAS persists nothing.
        const { eventId, filter, update } = eventTerminalWrite({
          pageId: input.pageId,
          actor: input.actor,
          source: input.source,
          marker: input.marker,
          clearMarker: input.clearMarker,
          expected: result.expected,
          set: result.set,
          sequence: n,
          operationId: input.operationId ?? randomUUID(),
          event: result.event as EventToWrite,
        });

        const after = await eventWriter.findOneAndUpdate(crowi, filter, update, { returnDocument: 'after' });
        if (after == null) {
          // Lost the race — a concurrent writer advanced `historySequence`
          // or filled the outbox between our read and this write. Re-read
          // and retry from the top (F-8): the plan must see a FRESH
          // snapshot, never reuse the stale `expected`/`event` this losing
          // attempt computed.
          continue;
        }

        let materialized = false;
        try {
          await materializePendingEntry(crowi, input.pageId);
          materialized = true;
        } catch {
          // The state change is already durable — the CAS above committed
          // (DC-1). Materialize failure never fails the command; the
          // outbox entry is left for a future command's drain-assist or
          // the operator-invoked `repairPendingEntries` to finish.
        }

        return { status: 'committed', page: after, sequence: n + 1, eventId, materialized };
      }

      // No-event branch: see `noEventTerminalWrite`.
      if (claimAttemptsUsed >= maxClaimAttempts) {
        return { status: 'contended', reason: 'claim-budget-exhausted' };
      }
      claimAttemptsUsed += 1;

      const noEvent = noEventTerminalWrite({
        pageId: input.pageId,
        marker: input.marker,
        clearMarker: input.clearMarker,
        expected: result.expected,
        set: result.set,
        isReady,
      });
      const after = await noEventWriter.findOneAndUpdate(crowi, noEvent.filter, noEvent.update, { returnDocument: 'after' });
      if (after == null) {
        // Lost the race, or the tracking state moved between our read and
        // this write (e.g. a concurrent content save promoted the Page to
        // `ready`) — re-read and retry so `plan` is re-evaluated against
        // the CURRENT tracking state, not the stale one that lost.
        continue;
      }

      return { status: 'committed', page: after, sequence: null, eventId: null, materialized: false };
    }
  } catch {
    // Never throws (Error semantics contract) — an unexpected failure
    // (e.g. a transient DB error mid-loop) collapses to the same
    // `contended` outcome a spent retry budget produces, so every caller
    // has exactly one shape to handle for "didn't commit, may be retryable".
    return { status: 'contended', reason: 'claim-budget-exhausted' };
  }
}
