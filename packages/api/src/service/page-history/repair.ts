import mongoose, { Types } from 'mongoose';

import Crowi from 'src/crowi';
import type { PendingHistoryEntry } from 'src/models/page';
import { isDuplicateKeyError } from 'src/util/map-duplicate-key-error';
import { UNTRACKED_STATE_FILTER, hasSequencedHistory, readHistoryTrackingState } from './content-sequence';
import { materializePendingEntry } from './materialize';
import { isObjectIdLike } from './pending-entry-shape';
import { acquirePageWriteSite } from 'src/models/page-write-site';
import { requireRevisionReaderSnapshot, revisionReachabilityClause } from 'src/service/page-access/revision-reachability';
import { loadRawPageVersionEvidence, PageEvidenceMalformedError, type PageVersionEvidence } from 'src/service/page-authorization-evaluator';

/**
 * RFC-0021 §6.4/§13.2a (`feature-page-history-phase1-model`, Phase 1) —
 * repair for the two failure classes Phase 1 must detect and fix ahead of
 * Phase 2 enabling any history-producing writer:
 *
 * (a) {@link repairPendingEntries} — a Page whose outbox slot
 *     (`pendingHistoryEntry`) is still occupied because a prior writer
 *     crashed between materializing its target and draining the marker.
 * (b)/(c) {@link scanUnsequencedRevisions} — a `ready` Page with a Revision
 *     that has no `historySequence` (RFC §13.2a: a replica that doesn't
 *     evaluate `historyTracking.state` can still append an unsequenced
 *     Revision to an already-`ready` Page — no predicate can stop it, only
 *     detect it), and the cross-collection duplicate-sequence corruption
 *     check that must pass before any such Page is repaired.
 *
 * Phase 1 wires NO boot hook, background scheduler, or HTTP route to call
 * these — only an explicitly operator-invoked entry point
 * (`util/page-history-repair.ts` -> `crowi-admin page-history repair`,
 * RFC §6.4's "運用者が起動できる入口も用意する"). In normal Phase-1 operation
 * that entry point finds nothing to do (the spec's flow section: "テストが
 * 唯一の実行者であり、それが意図した状態である" — Phase 1 ships no writer, so no outbox
 * entry and no unsequenced Revision on a `ready` Page exists outside a
 * test). `scanUnsequencedRevisions` in particular must stay off any
 * automatic trigger (boot / scheduler): every Phase 1 Page is `ready` with
 * unsequenced Revisions by construction, so an unconditional auto-run would
 * mass-assign sequences that Phase 2's real backfill migration (RFC §13.2)
 * is the one that owns — `util/page-history-repair.ts` keeps that scan
 * behind its own explicit `--scan` flag for exactly this reason.
 */

/**
 * `revisionId`/`sequence` are populated when the failed outbox entry names a
 * specific Revision/sequence (`content_revision`/`migration_revision` — and
 * `page_event`'s own `sequence`, though that variant has no `revisionId`) —
 * left `undefined` when the failure isn't tied to one (codex review attempt
 * 3, AC-7/8: "operator report ... `failed` lacks revision/sequence"), so the
 * operator-facing report (`util/page-history-repair.ts` /
 * `@crowi/admin-cli`'s `formatRepairReport`) can print exactly which
 * Revision/sequence a failure concerns instead of only the Page.
 */
export interface OutboxRepairFailure {
  pageId: string;
  revisionId?: string;
  sequence?: number;
  reason: string;
}

/**
 * True-numeric guard shared by every place a `historySequence`/`sequence`
 * value read via `.lean()` (NO schema casting applied) flows toward an
 * operator-facing report field typed `number` (AC-8b) — a native-driver-
 * injected non-numeric value (a string, an object, ...) must never be
 * reported as though it were a legitimate sequence. `Number.isFinite`
 * additionally rejects `NaN`/`Infinity`, which a raw driver write could also
 * produce.
 */
function safeSequenceValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Extracts `{revisionId, sequence}` from an outbox entry for {@link OutboxRepairFailure} reporting — `page_event` carries no `revisionId` (only its own `sequence`). */
function pendingEntryRevisionAndSequence(entry: PendingHistoryEntry | undefined | null): { revisionId?: string; sequence?: number } {
  if (entry == null) return {};
  // `entry` is read via `.lean()`, so no schema casting was applied: a native-driver-injected non-ObjectId in
  // `revisionId` survives unchanged and must not be reported verbatim in the operator-facing failure (AC-8b).
  const safeRevisionId = (value: unknown): string | undefined => (isObjectIdLike(value) ? String(value) : undefined);
  switch (entry.type) {
    case 'page_event':
      return { sequence: safeSequenceValue(entry.event?.sequence) };
    case 'content_revision':
    case 'migration_revision':
      return { revisionId: safeRevisionId(entry.revisionId), sequence: safeSequenceValue(entry.sequence) };
    default:
      return {};
  }
}

/**
 * AC-8b (spec §"設計の主な判断": "修復レポートに値そのものを載せない") — a Mongoose
 * `ValidationError`'s own `.message` is NOT the short "Xxx validation
 * failed" its constructor sets; `ValidationError#addError` (mongoose's
 * `lib/error/validation.js`) overwrites `.message` with
 * `combinePathErrors(this)`, which concatenates every failing path's OWN
 * error `.message` — and a `CastError`/`ValidatorError`'s message
 * interpolates the RAW violating value (e.g. `Cast to Number failed for
 * value "someone@example.com" ...`). A corrupt or native-driver-injected
 * outbox entry can put an arbitrary string — a real user's email, a page's
 * share token, anything — into a validated field (`candidate.validate()` in
 * `materialize.ts`'s `page_event` branch is the reachable path), so passing
 * `err.message` straight through into an operator-facing `reason`
 * (destined for logs / `crowi-admin` stdout) risks leaking it. Field NAMES
 * are kept — an operator needs to know WHICH field failed; VALUES are not.
 *
 * Exported (codex review attempt 2, round 6: "admin-cli prints raw
 * initialization/repair error messages ... escaping the service-level
 * per-page catches") — `@crowi/api`'s `util/page-history-repair.ts`
 * re-exports this so `@crowi/admin-cli`'s `page-history repair` command can
 * apply the SAME redaction to the two error paths that escape every
 * service-level per-page `try`/`catch` in this file: Crowi initialization
 * failure and a structural failure inside `runPageHistoryRepair` itself.
 */
export function redactErrorReason(err: unknown): string {
  if (err instanceof mongoose.Error.ValidationError) {
    const paths = Object.keys(err.errors);
    return `validation failed: ${paths.map((p) => `${p}: [redacted]`).join(', ')}`;
  }
  if (err instanceof mongoose.Error.CastError) {
    return `cast failed: ${err.path}: [redacted]`;
  }
  if (err instanceof mongoose.Error.StrictModeError) {
    // `StrictModeError#message` is already field-name-only ("Field `X` is
    // not in schema and strict mode is set to throw.") — no raw value to
    // redact — but routed through the same `field: [redacted]` shape for
    // consistency with the other two branches above.
    return `strict mode rejected unknown field: ${err.path}: [redacted]`;
  }
  if (isDuplicateKeyError(err)) {
    // AC-8b (codex review attempt 2, round 6): a MongoDB duplicate-key
    // (E11000) error is raised by the DRIVER, not Mongoose — it is never an
    // instance of any `mongoose.Error` subclass above, so without this
    // branch it fell through to the generic `err.message` fallback below.
    // That message embeds the raw colliding value verbatim (e.g. `E11000
    // duplicate key error ... dup key: { page: ..., operationId:
    // "someone@example.com", kind: "visibility_changed" }`) — reachable via
    // `materialize.ts`'s `page_event` upsert when a corrupt/native-driver-
    // written entry's `operationId` collides with an existing event's
    // `{page, operationId, kind}` under a DIFFERENT `_id`. Report only the
    // colliding FIELD NAMES from the driver's structured `keyPattern`/
    // `keyValue` (same source `util/map-duplicate-key-error.ts` prefers),
    // never the message.
    const mongoErr = err as { keyPattern?: Record<string, unknown>; keyValue?: Record<string, unknown> };
    const fields = Object.keys(mongoErr.keyPattern ?? mongoErr.keyValue ?? {});
    return fields.length > 0 ? `duplicate key: ${fields.map((f) => `${f}: [redacted]`).join(', ')}` : 'duplicate key: [redacted]';
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * Shared bounded/resumable-scan options (codex review attempt 3, implementation
 * map: "Page-by-page batch, resumable" — the prior version's `Page.find(...).exec()`
 * loaded every matching Page into memory in one round-trip, unbounded).
 * Both {@link repairPendingEntries} and {@link scanUnsequencedRevisions} page
 * through their match with an `_id`-sorted cursor instead, so memory per call
 * stays bounded by `batchSize` regardless of how many Pages match, and a
 * caller that persists a prior call's `lastPageId` can resume exactly where
 * it left off (e.g. after the operator CLI process itself was killed
 * mid-scan) via `resumeAfterId`.
 */
export interface RepairScanOptions {
  /** Bounds how many Page documents are loaded into memory per round-trip; defaults to 200. Exposed mainly so tests can force multiple internal batches against a handful of fixtures. */
  batchSize?: number;
  /** Resume a previous (possibly interrupted) scan: only Pages with `_id > resumeAfterId` are visited. Pair with a prior call's `lastPageId`. */
  resumeAfterId?: Types.ObjectId | string;
  /**
   * RFC-0021 §D-5 (Phase 2a) — {@link scanUnsequencedRevisions} only, ignored by
   * {@link repairPendingEntries}. A Revision younger than this (by
   * `createdAt`) is not distinguishable from "an in-flight allocator claim
   * that hasn't materialized yet" (§D-2's ordinary, non-error path), so the
   * scan leaves it alone rather than risk racing a live claim. Defaults to
   * `600_000` (10 minutes) — the spec's own bound on how long that window
   * can plausibly stay open. `0` disables the grace window entirely (tests
   * exercising immediate repair pass this explicitly). A Page this scan has
   * just restored from a demotion is always scanned with `0` regardless of
   * this value, so its unsequenced Revisions do not vanish from the history
   * list until the next scan.
   */
  minAgeMs?: number;
}

const DEFAULT_REPAIR_BATCH_SIZE = 200;
const DEFAULT_MIN_AGE_MS = 600_000;

function resolveCursor(resumeAfterId: Types.ObjectId | string | undefined): Types.ObjectId | undefined {
  if (resumeAfterId == null) return undefined;
  return typeof resumeAfterId === 'string' ? new Types.ObjectId(resumeAfterId) : resumeAfterId;
}

/** `minAgeMs === 0` must stay 0 (tests rely on disabling the grace window entirely) — only `undefined` falls back to the default, hence `??` and not `||`. */
function resolveMinAgeMs(minAgeMs: number | undefined): number {
  return minAgeMs ?? DEFAULT_MIN_AGE_MS;
}

/**
 * Validates `RepairScanOptions.batchSize` (advisory, codex review attempt 2,
 * round 6) — the bounded-scan guarantee both {@link repairPendingEntries} and
 * {@link scanUnsequencedRevisions} document only holds if `batchSize` is a
 * genuine positive integer. MongoDB's `Query#limit(0)` means UNBOUNDED (not
 * "zero results"), so a programmatic caller passing `0` — or a negative /
 * non-integer value, which would cast to something Mongo either rejects or
 * silently coerces — could otherwise defeat the bound this option exists to
 * provide, even though the CLI wrapper (`@crowi/admin-cli`'s
 * `parsePositiveIntOption`) already validates its own `--batch-size` input.
 * Throws before either scan does any work.
 */
function resolveBatchSize(batchSize: number | undefined): number {
  if (batchSize === undefined) return DEFAULT_REPAIR_BATCH_SIZE;
  if (!Number.isInteger(batchSize) || batchSize <= 0) {
    throw new Error(`RepairScanOptions.batchSize must be a positive integer, got ${JSON.stringify(batchSize)}`);
  }
  return batchSize;
}

export interface OutboxRepairResult {
  /** Pages found with a non-empty `pendingHistoryEntry` at scan time. */
  scannedPages: number;
  /** Pages whose outbox slot this call successfully drained. */
  repairedPageIds: string[];
  /**
   * Pages `materializePendingEntry` rejected as corrupt (verify-before-drain
   * mismatch, malformed entry, ...) — reported, never silently swallowed.
   * One corrupt Page must not abort the scan for every OTHER pending Page
   * (codex review attempt 2), so this loop always continues past a failure.
   */
  failed: OutboxRepairFailure[];
  /** The highest Page `_id` visited this call (as a string), or `null` if nothing matched. Pass as `resumeAfterId` to a later call to continue from just after it. */
  lastPageId: string | null;
}

/**
 * Background/operator repair path (a): scans every Page with a non-empty
 * `pendingHistoryEntry` and re-runs {@link materializePendingEntry} for
 * each. Idempotent by construction (materialize.ts's own doc comment) — a
 * Page whose outbox was already fully materialized before a crash simply
 * gets its marker drained on this pass; a Page with nothing pending is
 * never visited (empty-outbox pages don't match the scan filter).
 *
 * Each Page is materialized independently inside its own try/catch: a
 * `materializePendingEntry` rejection (e.g. its verify-before-drain guard
 * catching a corrupt outbox entry) is collected into `failed` instead of
 * propagating, so one bad Page can never stop the rest of the batch from
 * being repaired.
 *
 * Pages within a call are visited in bounded batches (`options.batchSize`,
 * default 200) via an `_id`-sorted cursor, so a call over a large pending
 * set never holds more than one batch in memory. When nothing matches, the
 * cost is exactly one index scan that returns zero rows (spec's Performance
 * contract).
 */
export async function repairPendingEntries(crowi: Crowi, options: RepairScanOptions = {}): Promise<OutboxRepairResult> {
  const Page = crowi.model('Page');
  const batchSize = resolveBatchSize(options.batchSize);

  const repairedPageIds: string[] = [];
  const failed: OutboxRepairFailure[] = [];
  let scannedPages = 0;
  let cursor = resolveCursor(options.resumeAfterId);
  let lastPageId: string | null = null;

  for (;;) {
    const match: Record<string, unknown> = { pendingHistoryEntry: { $exists: true } };
    if (cursor != null) match._id = { $gt: cursor };
    // `pendingHistoryEntry` is selected alongside `_id` (not re-read after a
    // failure) so a rejected entry's own revisionId/sequence can be reported
    // in `failed` (codex review attempt 3, AC-7/8) — `materializePendingEntry`
    // never mutates the outbox before it throws, so this in-hand copy is
    // still exactly what it saw.
    const batch = await Page.find(match).sort({ _id: 1 }).limit(batchSize).select('_id pendingHistoryEntry').lean().exec();
    if (batch.length === 0) break;

    for (const row of batch) {
      const pageId = row._id as Types.ObjectId;
      scannedPages += 1;
      cursor = pageId;
      lastPageId = String(pageId);
      try {
        const result = await materializePendingEntry(crowi, pageId);
        if (result.drained) {
          repairedPageIds.push(String(pageId));
        }
      } catch (err) {
        const entry = row.pendingHistoryEntry as PendingHistoryEntry | undefined | null;
        failed.push({
          pageId: String(pageId),
          ...pendingEntryRevisionAndSequence(entry),
          reason: redactErrorReason(err),
        });
      }
    }

    if (batch.length < batchSize) break;
  }

  return { scannedPages, repairedPageIds, failed, lastPageId };
}

/** `reason` (codex review attempt 3, AC-7/8: "operator report ... `repaired` lacks `reason`") explains WHY this Revision was assigned a sequence, for the operator-facing report — not just that it was. */
export interface RepairedRevisionSequence {
  pageId: Types.ObjectId;
  revisionId: Types.ObjectId;
  assignedSequence: number;
  reason: string;
}

/**
 * `revisionId` (codex review attempt 3, AC-7/8: "operator report ... `blocked`
 * lacks revision identity") names ONE Revision that holds the duplicate/lagged
 * sequence — `undefined` only for the (Phase-1-unreachable, since no writer
 * creates a `PageHistoryEvent` yet) case where every owner of that sequence is
 * a `PageHistoryEvent` instead. `reason` always enumerates every owner (kind +
 * id), so a duplicate spanning `Revision` and `PageHistoryEvent` is fully
 * identifiable from the string even when only one id fits the structured field.
 */
export interface BlockedPageForDuplicateSequence {
  pageId: Types.ObjectId;
  revisionId?: Types.ObjectId;
  duplicateSequence: number;
  reason: string;
}

/** One `{kind, id}` owner of a given `historySequence`/`PageHistoryEvent.sequence` value — used only to build a {@link BlockedPageForDuplicateSequence} report. */
interface SequenceOwner {
  kind: 'revision' | 'page_event';
  id: Types.ObjectId;
}

/** Renders every owner of a duplicated/lagged sequence value into the `reason` string (codex review attempt 3: the structured `revisionId` field alone can't name a `page_event` owner). */
function describeSequenceOwners(owners: SequenceOwner[]): string {
  return owners.map((o) => `${o.kind} ${String(o.id)}`).join(', ');
}

/** The first `revision`-kind owner's id, if any — the structured `revisionId` field on {@link BlockedPageForDuplicateSequence}. */
function firstRevisionOwner(owners: SequenceOwner[]): Types.ObjectId | undefined {
  return owners.find((o) => o.kind === 'revision')?.id;
}

/** A demoted Page (sequenced history but `untracked`) the scan put back to `ready`. */
export interface RestoredDemotedPage {
  pageId: Types.ObjectId;
  restoredSequence: number;
  trackingStartedAt: Date;
  reason: string;
}

export interface UnsequencedRevisionScanResult {
  /** Pages the cursor visited (`ready` and `untracked`). */
  scannedPages: number;
  /** Demoted Pages whose tracking state the scan restored to `ready`. */
  restored: RestoredDemotedPage[];
  /** Revisions the scan found without a `historySequence` and successfully assigned one to, oldest (`createdAt, _id`) first. */
  repaired: RepairedRevisionSequence[];
  /** Pages the scan found a duplicate `historySequence` on (across `Revision` and `PageHistoryEvent`) — reported, NOT auto-repaired. */
  blocked: BlockedPageForDuplicateSequence[];
  /**
   * Pages where assigning a sequence hit an error unrelated to the
   * duplicate/allocator-lag checks above — e.g. a Page whose outbox slot
   * was already occupied by an entry `materializePendingEntry` rejects as
   * corrupt (a stale/malformed entry left by something other than this
   * scan). One such Page must not abort the scan for every OTHER ready
   * Page (same reasoning as `repairPendingEntries`'s `failed`).
   */
  failed: OutboxRepairFailure[];
  /** The highest Page `_id` visited this call (as a string), or `null` if nothing matched. Pass as `resumeAfterId` to a later call to continue from just after it. */
  lastPageId: string | null;
}

/** `migrationOwner` tag this repair path stamps on the outbox entries it claims — distinguishes its writes from a future Phase 2 migration worker's. */
const REPAIR_MIGRATION_OWNER = 'repair:scanUnsequencedRevisions';

/**
 * Bounds the claim retry loop below. Losing the CAS is the ordinary way this
 * scan yields to a concurrent claimant of the same Page's slot — another
 * repair scan, `allocateContentSequence`, or a page-event command — and
 * draining a foreign occupant before retrying spends an attempt too. A lost
 * attempt commits nothing, so giving up is always safe: the Revision is
 * simply deferred (`null`) to a later scan. The bound exists so an operator-
 * invoked scan finishes even on a Page under a steady stream of live writes
 * instead of spinning against them.
 */
const MAX_CLAIM_ATTEMPTS = 3;

/**
 * Thrown by {@link claimAndAssignSequence} ONLY when the CAS that allocates
 * `nextSequence` already committed (the Page's `historySequence` allocator
 * has durably moved) but the immediately-following `materializePendingEntry`
 * call then fails — e.g. the target Revision was deleted or reparented
 * between the CAS and the materialize read (codex review attempt 4, AC-7/8:
 * "failed[] entry captures pageId/revisionId/reason but omits the sequence
 * value ... scan-failure entries must preserve the known sequence"). Carries
 * `assignedSequence` so {@link scanOneReadyPage} can report the sequence this
 * call actually claimed on the allocator, even though the write to the
 * target was never durably confirmed. Deliberately NOT thrown by the
 * earlier "found the slot already occupied by someone else, drained it,
 * retry" branch — that materialize call never claimed a sequence of its
 * own, so it must not be misreported as one.
 */
class ClaimedSequenceMaterializeError extends Error {
  readonly assignedSequence: number;
  constructor(assignedSequence: number, cause: unknown) {
    // AC-8b: `.message` is what ends up in the operator-facing `reason`
    // below (via `redactErrorReason`, which passes a plain `Error`'s
    // `.message` through unchanged) — redact `cause` HERE so a raw
    // Mongoose validation message can never reach it. `cause` itself is
    // still attached (unredacted) for local debugging/stack traces, never
    // surfaced to a report.
    super(redactErrorReason(cause));
    this.name = 'ClaimedSequenceMaterializeError';
    this.assignedSequence = assignedSequence;
    if (cause instanceof Error) this.cause = cause;
  }
}

/**
 * Claims the outbox slot for `revisionId` with a `migration_revision` entry
 * (the same one-slot mechanism RFC §13.2's real backfill migration uses —
 * "the migration variant uses the same bounded mechanism while writers are
 * fenced"), then materializes it. Returns the assigned sequence, or `null`
 * if the claim could not be won within {@link MAX_CLAIM_ATTEMPTS} attempts
 * (a future repair pass will retry — this never loses the Revision, only
 * defers it). Throws {@link ClaimedSequenceMaterializeError} (not the raw
 * materialize error) when the claim itself succeeded but materializing it
 * failed, so the sequence this call allocated is never lost from the
 * caller's error report.
 */
// The repair claim's terminal write: the allocator advance and the outbox entry, and nothing else.
const sequenceClaimWriter = acquirePageWriteSite('service/page-history/repair.ts#commitRepairSequenceClaim');
// The demoted-Page restore's terminal write: the tracking state and its counter, and nothing else.
const demotedRestoreWriter = acquirePageWriteSite('service/page-history/repair.ts#restoreDemotedPage');

/**
 * The one conditional write of a repair claim. It pins the allocator value and an empty outbox slot (no other claim
 * landed in between), the content pointers the candidate was found reachable under, and both transitions null —
 * a Page whose pointer moved, or that a transition holds, is not claimed. The entry is well-formed by construction:
 * every field is a literal here.
 */
async function commitRepairSequenceClaim(
  crowi: Crowi,
  input: {
    pageId: Types.ObjectId;
    expectedSequence: number;
    nextSequence: number;
    revisionId: Types.ObjectId;
    pointers: { revision: Types.ObjectId | null; currentRevision: Types.ObjectId | null };
  },
) {
  return sequenceClaimWriter.updateOne(
    crowi,
    {
      _id: input.pageId,
      historySequence: input.expectedSequence,
      pendingHistoryEntry: null,
      revision: input.pointers.revision,
      currentRevision: input.pointers.currentRevision,
      historyTransition: null,
      accessPolicyTransition: null,
    },
    {
      $set: {
        historySequence: input.nextSequence,
        pendingHistoryEntry: {
          entryId: new Types.ObjectId(),
          type: 'migration_revision',
          revisionId: input.revisionId,
          sequence: input.nextSequence,
          migrationOwner: REPAIR_MIGRATION_OWNER,
        },
      },
    },
  );
}

async function claimAndAssignSequence(crowi: Crowi, pageId: Types.ObjectId, revisionId: Types.ObjectId): Promise<number | null> {
  const Page = crowi.model('Page');
  const Revision = crowi.model('Revision');

  for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt += 1) {
    // The Page (allocator + outbox slot) is read BEFORE the Revision
    // re-check below, and the order is load-bearing. The CAS further down
    // only fences the Page: it proves no other claim committed between
    // THIS read and the write, nothing about the Revision. Every writer
    // that can ever sequence `revisionId` goes through that same slot —
    // claim (bumping `historySequence`), materialize, drain — so a claim
    // that finished sequencing it either committed before this read (then
    // its drain also preceded this read, since the slot must be empty for
    // us to proceed, and the re-check below sees the assigned value) or
    // would have to commit after our CAS (impossible while our entry
    // occupies the slot). Re-checking the Revision first and reading the
    // Page second leaves a gap between the two reads in which a concurrent
    // scan can run its whole cycle: the re-check still says "unsequenced",
    // the Page read then sees the advanced counter and an empty slot, and
    // the CAS succeeds against a Revision that is already sequenced. That
    // entry can never materialize (`materializePendingEntry`'s
    // `historySequence: null` filter never matches again), so the outbox
    // stays jammed and one allocator increment is burned.
    const current = await Page.findById(pageId).select('historySequence pendingHistoryEntry').exec();
    if (current == null) {
      return null;
    }
    if (current.pendingHistoryEntry != null) {
      // The slot is occupied by someone else's entry — drain it via the
      // normal materializer, then retry the read on the next loop turn.
      await materializePendingEntry(crowi, pageId);
      continue;
    }

    // Fresh re-check on EVERY attempt — not just the first: a concurrent
    // `scanUnsequencedRevisions` pass (another process, or an earlier
    // iteration of THIS loop that helped drain someone else's occupied slot
    // above) may have already assigned `revisionId` a sequence since it was
    // enumerated in the caller's now-stale `missingRevisions` snapshot.
    //
    // `!= null` — NOT `!== undefined` — because an explicit
    // `historySequence: null` must be treated the SAME as the field being
    // entirely absent (both mean "unsequenced"), matching `materialize.ts`'s
    // `{ historySequence: null }` CAS filter (MongoDB's own equality rule for
    // `null`); treating an explicit `null` as "already assigned" would leave
    // that Revision unsequenced forever.
    // W-2: the Page's own pointers as the primary shows them now; the candidate must belong to this Page and be
    // reachable under them (a staged candidate that did not win is never sequenced), and the claim below is pinned
    // to these pointers and to no transition, so a pointer that moves before the claim makes it retry.
    let evidence: PageVersionEvidence | null;
    try {
      evidence = await loadRawPageVersionEvidence(crowi, pageId);
    } catch (err) {
      if (err instanceof PageEvidenceMalformedError) return null;
      throw err;
    }
    if (evidence == null) return null;
    requireRevisionReaderSnapshot(crowi);
    const currentRevision = await Revision.findOne({ $and: [{ _id: revisionId, page: pageId }, revisionReachabilityClause(evidence)] })
      .select('historySequence')
      .read('primary')
      .lean()
      .exec();
    if (currentRevision == null || currentRevision.historySequence != null) {
      return null;
    }

    const expectedSequence = safeSequenceValue(current.historySequence);
    if (expectedSequence === undefined) {
      throw new Error('page historySequence counter is not a number — corrupted; skipping this page (value redacted)');
    }
    const nextSequence = expectedSequence + 1;
    // `entryId` (RFC §5.5, revised) is generated HERE — before the CAS that
    // writes it — per the same "the id must exist before the write it
    // identifies" timing principle `PageHistoryOperation`'s
    // `Idempotency-Key` follows. It is the ONLY field
    // `drainPendingHistoryEntry` (materialize.ts) matches on to clear this
    // claim's slot.
    const claim = await commitRepairSequenceClaim(crowi, {
      pageId,
      expectedSequence,
      nextSequence,
      revisionId,
      pointers: { revision: evidence.revision, currentRevision: evidence.currentRevision },
    });
    if (claim.matchedCount !== 1) {
      // Lost the race (someone else advanced historySequence or claimed the
      // slot between the read and this write) — retry.
      continue;
    }
    try {
      await materializePendingEntry(crowi, pageId);
    } catch (err) {
      // The CAS above already durably allocated `nextSequence` on the Page's
      // allocator — wrap so the caller can still report it (codex review
      // attempt 4).
      throw new ClaimedSequenceMaterializeError(nextSequence, err);
    }
    return nextSequence;
  }

  return null;
}

/**
 * Repair paths (b) and (c): walks every `ready` Page (RFC §13.2a) and every
 * `untracked` Page that holds sequenced history (a demotion, see
 * {@link restoreDemotedPage}) and, per Page:
 *
 * 1. Verifies `Revision.historySequence` and `PageHistoryEvent.sequence`
 *    values for the Page share no duplicate (the normative cross-collection
 *    invariant the spec's Transaction/concurrency contract describes). If a
 *    duplicate is found, the Page is reported as `blocked` and NOTHING is
 *    assigned to it this pass — "重複は破損であり、勝手に直すと履歴が嘘になる".
 * 2. Otherwise, finds Revisions with no `historySequence`, oldest
 *    (`createdAt, _id`) first, and assigns each a fresh sequence via
 *    {@link claimAndAssignSequence} — ordering a late-detected write after
 *    everything already committed, "since it was in fact written later"
 *    (RFC §13.2a).
 *
 * `ready` Pages are visited in bounded batches (`options.batchSize`,
 * default 200) via an `_id`-sorted cursor, same rationale as
 * `repairPendingEntries` above.
 */
export async function scanUnsequencedRevisions(crowi: Crowi, options: RepairScanOptions = {}): Promise<UnsequencedRevisionScanResult> {
  const Page = crowi.model('Page');
  const batchSize = resolveBatchSize(options.batchSize);
  const minAgeMs = resolveMinAgeMs(options.minAgeMs);

  const repaired: RepairedRevisionSequence[] = [];
  const blocked: BlockedPageForDuplicateSequence[] = [];
  const failed: OutboxRepairFailure[] = [];
  const restored: RestoredDemotedPage[] = [];
  let scannedPages = 0;
  let cursor = resolveCursor(options.resumeAfterId);
  let lastPageId: string | null = null;

  for (;;) {
    const match: Record<string, unknown> = { 'historyTracking.state': { $in: ['ready', 'untracked', null] } };
    if (cursor != null) match._id = { $gt: cursor };
    const batch = await Page.find(match).sort({ _id: 1 }).limit(batchSize).select('_id historyTracking.state').lean().exec();
    if (batch.length === 0) break;

    for (const row of batch) {
      const pageId = row._id as Types.ObjectId;
      scannedPages += 1;
      cursor = pageId;
      lastPageId = String(pageId);
      try {
        if (readHistoryTrackingState(row) === 'ready') {
          await scanOneReadyPage(crowi, pageId, minAgeMs, { repaired, blocked, failed });
        } else {
          await restoreDemotedPage(crowi, pageId, { repaired, blocked, failed, restored });
        }
      } catch (err) {
        // A failure NOT tied to any one Revision claim (e.g. the initial
        // Revision/PageHistoryEvent lookup itself) — the per-revision catch
        // inside `scanOneReadyPage` handles the claim-loop case with
        // revisionId attached; this is the page-level net around everything
        // else. Report and move on to the next Page rather than abort the
        // whole batch (codex review attempt 2).
        failed.push({ pageId: String(pageId), reason: redactErrorReason(err) });
      }
    }

    if (batch.length < batchSize) break;
  }

  return { scannedPages, restored, repaired, blocked, failed, lastPageId };
}

/**
 * Collects who holds each assigned sequence on a Page. Returns `null` after
 * recording a `failed` (non-numeric value) or `blocked` (duplicate) entry, in
 * which case the caller must not touch the Page.
 */
async function collectSequenceOwners(
  crowi: Crowi,
  pageId: Types.ObjectId,
  into: { blocked: BlockedPageForDuplicateSequence[]; failed: OutboxRepairFailure[] },
): Promise<Map<number, SequenceOwner[]> | null> {
  const Revision = crowi.model('Revision');
  const PageHistoryEvent = crowi.model('PageHistoryEvent');
  const { blocked, failed } = into;

  // `historySequence: { $exists: true, $ne: null }` (codex review attempt 2,
  // round 6, AC-7) — the field must be BOTH present AND not `null` to count
  // as "actually assigned". A plain `{ $exists: true }` also matches a
  // Revision whose `historySequence` was explicitly set to `null` (by an
  // earlier bug or corruption), which would then flow into `sequenceOwners`
  // below as though `null` were a real sequence value — treating an
  // unsequenced Revision as already-sequenced (and, if two such rows exist,
  // manufacturing a false "duplicate" report keyed on `null`).
  const [revisionRows, eventRows] = await Promise.all([
    Revision.find({ page: pageId, historySequence: { $exists: true, $ne: null } })
      .select('_id historySequence')
      .lean()
      .exec(),
    PageHistoryEvent.find({ page: pageId }).select('_id sequence').lean().exec(),
  ]);

  // `sequenceOwners` (codex review attempt 3, AC-7/8: "operator report ...
  // `blocked` lacks revision identity") tracks WHICH Revision/PageHistoryEvent
  // holds each sequence value, not just how many rows do — see
  // `BlockedPageForDuplicateSequence`'s doc comment.
  const sequenceOwners = new Map<number, SequenceOwner[]>();
  for (const r of revisionRows) {
    // AC-8b (codex review attempt 2, round 6): `.lean()` applies NO schema
    // casting — a native-driver-injected non-numeric `historySequence`
    // survives this read unchanged. Reject it here, before it can become a
    // `Map` key: letting it through risked a corrupted (secret-shaped) value
    // reaching `duplicateSequence` verbatim if two rows happened to share it.
    const seq = safeSequenceValue(r.historySequence);
    if (seq === undefined) {
      failed.push({
        pageId: String(pageId),
        revisionId: String(r._id),
        reason: 'revision has a non-numeric historySequence value — corrupted; skipping this page (value redacted)',
      });
      return null;
    }
    const owners = sequenceOwners.get(seq) ?? [];
    owners.push({ kind: 'revision', id: r._id as Types.ObjectId });
    sequenceOwners.set(seq, owners);
  }
  for (const e of eventRows) {
    const seq = safeSequenceValue(e.sequence);
    if (seq === undefined) {
      failed.push({
        pageId: String(pageId),
        reason: 'a PageHistoryEvent has a non-numeric sequence value — corrupted; skipping this page (value redacted)',
      });
      return null;
    }
    const owners = sequenceOwners.get(seq) ?? [];
    owners.push({ kind: 'page_event', id: e._id as Types.ObjectId });
    sequenceOwners.set(seq, owners);
  }
  const duplicate = Array.from(sequenceOwners.entries()).find(([, owners]) => owners.length > 1);
  if (duplicate) {
    const [duplicateSequence, owners] = duplicate;
    blocked.push({
      pageId,
      revisionId: firstRevisionOwner(owners),
      duplicateSequence,
      reason: `duplicate historySequence across Revision/PageHistoryEvent (${describeSequenceOwners(owners)}) — blocked for manual repair, not auto-fixed`,
    });
    return null;
  }

  return sequenceOwners;
}

const DEMOTED_COUNTER_CORRUPT_REASON = 'demoted page has a non-numeric historySequence counter — corrupted; skipping this page (value redacted)';

/**
 * A Page that holds sequenced Revisions / events but is marked `untracked` was
 * demoted by a stale document save (promotion is otherwise one-way). Puts it
 * back to `ready` when its sequences are free of duplicates; reports `blocked`
 * (and writes nothing) when they are not. A plain untracked Page (no sequenced
 * rows) is not visited by anything and is not reported.
 */
async function restoreDemotedPage(
  crowi: Crowi,
  pageId: Types.ObjectId,
  into: {
    repaired: RepairedRevisionSequence[];
    blocked: BlockedPageForDuplicateSequence[];
    failed: OutboxRepairFailure[];
    restored: RestoredDemotedPage[];
  },
): Promise<void> {
  const Page = crowi.model('Page');
  const Revision = crowi.model('Revision');
  const { blocked, failed, restored } = into;

  const readPage = () => Page.findById(pageId).select('historySequence historyTracking pendingHistoryEntry').lean().exec();
  // Most untracked Pages have no sequenced history, so that cheaper check goes first.
  if (!(await hasSequencedHistory(crowi, pageId))) {
    return;
  }
  let page = await readPage();
  // A Page that moved to `ready` after the batch read is handled by the next scan.
  if (page == null || readHistoryTrackingState(page) !== 'untracked') {
    return;
  }

  if (page.pendingHistoryEntry != null) {
    try {
      await materializePendingEntry(crowi, pageId);
    } catch (err) {
      failed.push({ pageId: String(pageId), reason: redactErrorReason(err) });
      return;
    }
    page = await readPage();
    if (page == null || readHistoryTrackingState(page) !== 'untracked' || page.pendingHistoryEntry != null) {
      return;
    }
  }

  const owners = await collectSequenceOwners(crowi, pageId, { blocked, failed });
  if (owners == null) {
    return;
  }

  const observed: unknown = page.historySequence;
  if (observed != null && safeSequenceValue(observed) === undefined) {
    failed.push({ pageId: String(pageId), reason: DEMOTED_COUNTER_CORRUPT_REASON });
    return;
  }
  const observedCounter = (observed as number | null | undefined) ?? null;
  const maxAssigned = owners.size > 0 ? Math.max(...owners.keys()) : 0;
  const restoredSequence = Math.max(observedCounter ?? 0, maxAssigned);

  let trackingStartedAt: Date | null = (page.historyTracking?.trackingStartedAt as Date | null | undefined) ?? null;
  if (trackingStartedAt == null) {
    const lowest = Math.min(...owners.keys());
    const lowestOwners = owners.get(lowest) ?? [];
    if (lowestOwners.length === 1 && lowestOwners[0].kind === 'revision') {
      const lowestRevision = await Revision.findById(lowestOwners[0].id).select('createdAt').lean().exec();
      trackingStartedAt = (lowestRevision?.createdAt as Date | undefined) ?? null;
    }
    if (trackingStartedAt == null) {
      blocked.push({
        pageId,
        revisionId: undefined,
        duplicateSequence: lowest,
        reason: 'demoted page whose lowest sequence is not held by a Revision — cannot determine the tracking start; blocked for manual repair, not auto-fixed',
      });
      return;
    }
  }

  const result = await demotedRestoreWriter.updateOne(
    crowi,
    {
      _id: pageId,
      ...UNTRACKED_STATE_FILTER,
      historySequence: observedCounter,
      pendingHistoryEntry: null,
      historyTransition: null,
      accessPolicyTransition: null,
    },
    { $set: { historySequence: restoredSequence, historyTracking: { state: 'ready', trackingStartedAt } } },
  );
  if (result.matchedCount !== 1) {
    return;
  }
  restored.push({
    pageId,
    restoredSequence,
    trackingStartedAt,
    reason: 'page held sequenced history but was marked untracked; tracking put back to ready by the repair scan',
  });

  // The grace window exists to avoid racing an allocator claim that has not
  // materialized yet; the outbox slot CAS and the allocator's Revision recheck
  // already prevent a double assignment. Keeping it here would leave Revisions
  // created after the tracking boundary out of the history list until the next scan.
  await scanOneReadyPage(crowi, pageId, 0, into);
}

/** One ready Page's worth of work for {@link scanUnsequencedRevisions} — split out so the per-Page try/catch above has a single call to wrap. */
async function scanOneReadyPage(
  crowi: Crowi,
  pageId: Types.ObjectId,
  minAgeMs: number,
  into: { repaired: RepairedRevisionSequence[]; blocked: BlockedPageForDuplicateSequence[]; failed: OutboxRepairFailure[] },
): Promise<void> {
  const Page = crowi.model('Page');
  const Revision = crowi.model('Revision');
  const { repaired, blocked, failed } = into;

  const sequenceOwners = await collectSequenceOwners(crowi, pageId, into);
  if (sequenceOwners == null) {
    return;
  }

  // Allocator-vs-max validation (codex review attempt 2, spec's
  // Transaction/concurrency contract: "修復処理が ready な Page を提供する前に
  // 両者が sequence を共有していないことを検証する"). `Page.historySequence`
  // is the SOLE next-sequence allocator (see `claimAndAssignSequence`
  // below) — if it has already fallen behind the highest sequence any
  // Revision/PageHistoryEvent actually holds, the next value it would
  // hand out can collide with one already committed. That is corruption
  // in its own right (the counter and its rows have desynchronized), not
  // a case this scan may paper over by incrementing anyway — block, the
  // same as an already-realized duplicate. A counter AHEAD of the max is
  // normal (a crashed claim can leave a gap) and is not flagged.
  //
  // The counter itself is re-read HERE, fresh — never from the batch-time
  // `Page.find(...)` snapshot the caller enumerated this Page from (codex
  // review attempt 5/2: a controlled two-scan race showed a paused scan
  // resuming with a stale `counterValue` that pre-dated a CONCURRENT
  // `claimAndAssignSequence` CAS which had already durably advanced both
  // the allocator and the Revision it targeted — falsely reporting a
  // healthy Page as blocked). Reading it AFTER `revisionRows`/`eventRows`
  // above only narrows the staleness window further in the safe direction:
  // a counter that has since moved AHEAD of what this read of the rows saw
  // is the documented "counter ahead of max is normal" case, never a false
  // block.
  const currentPage = await Page.findById(pageId).select('historySequence historyTracking').lean().exec();
  const counterValue = (currentPage?.historySequence as number | undefined) ?? 0;

  const maxAssignedSequence = sequenceOwners.size > 0 ? Math.max(...sequenceOwners.keys()) : 0;
  if (counterValue < maxAssignedSequence) {
    const owners = sequenceOwners.get(maxAssignedSequence) ?? [];
    blocked.push({
      pageId,
      revisionId: firstRevisionOwner(owners),
      duplicateSequence: maxAssignedSequence,
      reason: `historySequence counter (${counterValue}) is behind the highest assigned sequence (${maxAssignedSequence}, held by ${describeSequenceOwners(owners)}) — allocating from it would risk a collision; blocked for manual repair, not auto-fixed`,
    });
    return;
  }

  // §D-5 (Phase 2a) — two independent `createdAt` bounds, layered onto the `historySequence: null`
  // filter below:
  //
  // (1) `$gte: trackingStartedAt` — a Revision written BEFORE this Page was
  //     promoted to `ready` sits below the tracking boundary BY DESIGN (RFC
  //     §13.2a: the merged timeline only orders from the boundary forward)
  //     and must never be assigned a sequence — doing so would place it
  //     ahead of newer, already-sequenced Revisions, reversing history.
  //     `trackingStartedAt` is read fresh here (same read as `counterValue`
  //     above, not the batch-time snapshot, to avoid the same staleness risk
  //     that read guards against). A `ready` Page with no
  //     `trackingStartedAt` (legacy/test-only — every REAL promotion sets it
  //     atomically, §D-4a) imposes no lower bound, preserving Phase 1's
  //     original unfiltered scan behavior for that case.
  // (2) `$lte: now - minAgeMs` — a Revision younger than the grace window
  //     may simply be an allocator claim that hasn't finished materializing
  //     yet (§D-2's ordinary path, not a crash). Skipping it here narrows
  //     the window this scan can race a live claim in; it does not need to
  //     close that window entirely — `allocateContentSequence`'s own
  //     re-check (§D-10) is what makes a late double-assignment impossible
  //     even when this scan and a live writer overlap.
  //
  // `historySequence: null` itself matches BOTH a missing field and an
  // explicit `null` (MongoDB's documented equality rule for `null`) — the
  // counterpart to the `$ne: null` query above, so a Revision left with a
  // literal `null` by an earlier bug is still found here as unsequenced
  // instead of being invisible to repair.
  const trackingStartedAt = currentPage?.historyTracking?.trackingStartedAt ?? undefined;
  const createdAtFilter: Record<string, Date> = { $lte: new Date(Date.now() - minAgeMs) };
  if (trackingStartedAt != null) {
    createdAtFilter.$gte = trackingStartedAt as Date;
  }
  // R-C: only Revisions reachable for this Page are candidates; a staged candidate that did not win is never sequenced.
  let scanEvidence: PageVersionEvidence | null = null;
  try {
    scanEvidence = await loadRawPageVersionEvidence(crowi, pageId);
  } catch (err) {
    if (!(err instanceof PageEvidenceMalformedError)) throw err;
  }
  requireRevisionReaderSnapshot(crowi);
  const reachable = scanEvidence ? revisionReachabilityClause(scanEvidence) : { authorizationStage: { $exists: false } };
  const missingRevisions = await Revision.find({ page: pageId, historySequence: null, createdAt: createdAtFilter, $and: [reachable] })
    .read('primary')
    .sort({ createdAt: 1, _id: 1 })
    .select('_id')
    .lean()
    .exec();

  for (const missing of missingRevisions) {
    const revisionId = missing._id as Types.ObjectId;
    try {
      const assignedSequence = await claimAndAssignSequence(crowi, pageId, revisionId);
      if (assignedSequence != null) {
        repaired.push({
          pageId,
          revisionId,
          assignedSequence,
          reason: 'unsequenced Revision assigned a sequence in createdAt,_id order (oldest first) by the repair scan',
        });
      }
    } catch (err) {
      // `claimAndAssignSequence` can reach into ANOTHER writer's occupied
      // outbox slot to drain it before claiming (see its doc comment) — that
      // materialize call can throw on a corrupt/malformed entry left by
      // something other than this scan. That same occupied-slot condition
      // would reject identically for every OTHER Revision still queued on
      // THIS Page (the outbox is a single Page-wide slot), so report once
      // and stop this Page's loop — rather than emit one duplicate `failed`
      // entry per remaining Revision — while still letting every OTHER Page
      // in the batch proceed untouched.
      //
      // `ClaimedSequenceMaterializeError` (codex review attempt 4) means the
      // CAS itself already committed `assignedSequence` on the allocator
      // before materializing failed — surface it so the operator report
      // doesn't lose the one piece of state that IS durable.
      const sequence = err instanceof ClaimedSequenceMaterializeError ? err.assignedSequence : undefined;
      failed.push({ pageId: String(pageId), revisionId: String(revisionId), sequence, reason: redactErrorReason(err) });
      return;
    }
  }
}
