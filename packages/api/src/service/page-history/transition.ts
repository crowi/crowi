import { Types } from 'mongoose';

import Crowi from 'src/crowi';
import { type PageDocument, STATUS_RENAMING } from 'src/models/page';
import type { PageHistoryEventSource } from 'src/models/page-history-event';
import { nullOrValue } from 'src/models/access-components';
import {
  acquirePageWriteSite,
  assertJointPageWriteContext,
  type JointPageWriteContext,
  jointPageBaseFilter,
  type PageSiteUpdate,
} from 'src/models/page-write-site';

import { type PageCommandPlanResult, type PageEventCommandOutcome, runPageEventCommand } from './page-event-command';

/**
 * RFC-0021 Phase 2c-2a — the shared runner behind every command that moves a
 * Page's path.
 *
 * The move is three writes, not one, because a path change and its history
 * event cannot be made atomic across documents. Step 1 claims the Page and
 * moves it; step 2 settles whatever the vacated path needs; step 3 leaves the
 * transition and appends the event. `Page.historyTransition` is what makes that
 * safe: it names the operation that owns the move, so a second command cannot
 * enter, and an execution that comes back after a crash can tell its own
 * unfinished move from someone else's.
 *
 * This module deliberately knows nothing about `PageHistoryOperation`. It
 * classifies what it finds and returns a value; recording terminal results is
 * the command service's job. Keeping that boundary is what lets the runner land
 * before the operation record's design is settled.
 */

const enterWriter = acquirePageWriteSite('service/page-history/transition.ts#enterTransition');

/** The one terminal write of this site, shared by the history claim and the joint move. */
const writeEnter = (
  crowi: Crowi,
  filter: Record<string, unknown>,
  update: PageSiteUpdate<'service/page-history/transition.ts#enterTransition'>,
): Promise<PageDocument | null> => enterWriter.findOneAndUpdate(crowi, filter, update, { returnDocument: 'after' });

/** How many times to retry step 1 when the Page turns out not to have entered yet (matches the 2c-1 claim budget). */
const DEFAULT_MAX_ENTER_ATTEMPTS = 3;

/** The event the leaving CAS appends — same shape the 2c-1 plan callback returns. */
type TransitionEvent = NonNullable<Extract<PageCommandPlanResult, { decision: 'write' }>['event']>;

export interface PageTransitionInput {
  pageId: Types.ObjectId;
  /** The owning operation's id. Pinned by both the entering and the leaving CAS, and injected into the event envelope. */
  operationId: string;
  /**
   * Which operation the event is filed under. Defaults to the transition's own
   * owner; a subtree member overrides it with its root's grouping id so N
   * pages' events read as one logical operation. Equality is the default for
   * ordinary commands; subtree members use distinct values because every
   * member record needs its own unique operation id.
   */
  eventOperationId?: string;
  /** Which command owns the move (`'rename'`, `'trash'`, ...), recorded on the Page so recovery knows what to finish. */
  kind: string;
  fromPath: string;
  toPath: string;
  fromStatus: string | null;
  /**
   * Whether the Page carried a `status` field at all. A legacy Page has none,
   * and `{ status: undefined }` is dropped on the way to Mongo, so the entering
   * CAS has to pin `{ $exists: false }` rather than a value. Never infer this
   * from `fromStatus === null` — an explicit null and a missing field are
   * different documents.
   */
  fromStatusPresent: boolean;
  toStatus: string | null;
  actor: Types.ObjectId | null;
  source: PageHistoryEventSource;
  /**
   * Built at step 3, not passed as a value, because a payload can depend on
   * what the earlier steps actually did — rename's `redirectCreated` is the
   * outcome of step 2, not the caller's request. Handing the runner a value up
   * front would force every such command to describe an intention as if it were
   * a result.
   */
  buildEvent: () => TransitionEvent;
  /**
   * Command-specific, idempotent work that must happen once the Page is claimed. Re-run on resume. `enteredEpoch` is
   * the epoch the claim left the Page at — the claim's own post-image on the first run, the re-read row on a resume —
   * so cleanup can be bounded to the lineage the claim superseded and never read a later epoch.
   */
  afterEnter?: (entered: { enteredEpoch: number }) => Promise<void>;
  /** Command-specific handling of the path the Page just left (a redirect stub, or nothing). Re-run on resume. */
  settleVacatedPath?: () => Promise<void>;
  options?: { maxEnterAttempts?: number };
}

export type PageTransitionOutcome =
  /** The move landed: the Page is at `toPath` with `toStatus`, and the event is appended. */
  | { status: 'committed'; page: PageDocument; sequence: number | null; eventId: Types.ObjectId | null }
  /** The move had already landed before this execution ran (a resumed or duplicated attempt). No write was made. */
  | { status: 'already-settled'; page: PageDocument }
  /** This invocation observed another transition owner; it does not prove whether this operation landed earlier. */
  | { status: 'owned-elsewhere'; ownerOperationId: string }
  /** This invocation exhausted its step-1 CAS budget; a concurrent delivery may still enter or finish the operation. */
  | { status: 'contended' }
  /** This invocation observed the Page absent once; the operation may have landed before the Page was deleted. */
  | { status: 'page-missing' }
  /** The Page is in a state this runner will not act on — left exactly as found, for an operator to resolve. */
  | { status: 'incomplete'; reason: string };

/** What a re-read of the Page says about how far this operation got. Shared with the repair sweep so both read the table the same way. */
export type ResumeDecision =
  | { decision: 'resume-own' }
  | { decision: 'already-settled' }
  | { decision: 'not-entered' }
  | { decision: 'owned-elsewhere'; ownerOperationId: string }
  | { decision: 'page-missing' }
  | { decision: 'indeterminate' };

/** The raw fields the classification reads. Deliberately not 2c-1's snapshot: that projection carries neither `path` nor `historyTransition`. */
export interface TransitionPageSnapshot {
  path?: string | null;
  status?: string | null;
  historyTransition?: { operationId?: string | null; kind?: string | null } | null;
}

export type ResumeExpectation = Pick<PageTransitionInput, 'operationId' | 'fromPath' | 'toPath' | 'fromStatus' | 'fromStatusPresent' | 'toStatus'>;

const statusMatches = (observed: string | null | undefined, expected: string | null, expectedPresent: boolean): boolean => {
  // An absent field reads as `undefined` from `.lean()`, and the command
  // recorded whether it was absent — so "no status, and none was expected" is a
  // match, while "no status, but a value was expected" is not.
  if (!expectedPresent) return observed == null;
  return (observed ?? null) === expected;
};

/**
 * Decide how far this operation got, from a fresh read of the Page.
 *
 * Both the runner (when its entering CAS matches nothing) and the repair sweep
 * ask this question, and they must answer it identically — they differ only in
 * what they do with the answer.
 */
export function classifyResume(page: TransitionPageSnapshot | null | undefined, expected: ResumeExpectation): ResumeDecision {
  if (page == null) return { decision: 'page-missing' };

  const owner = page.historyTransition?.operationId;
  if (owner != null) {
    return owner === expected.operationId ? { decision: 'resume-own' } : { decision: 'owned-elsewhere', ownerOperationId: owner };
  }

  // No transition is held, so the Page is settled — on one side or the other.
  if (page.path === expected.toPath && statusMatches(page.status, expected.toStatus, true)) {
    return { decision: 'already-settled' };
  }
  if (page.path === expected.fromPath && statusMatches(page.status, expected.fromStatus, expected.fromStatusPresent)) {
    return { decision: 'not-entered' };
  }
  return { decision: 'indeterminate' };
}

/**
 * Step 1 — claim the transition and move the Page in one conditional update.
 *
 * Pinning `historyTransition: null` is the mutual exclusion: Mongo matches that
 * against both an absent field and an explicit null, so a Page that has never
 * transitioned and one that finished its last transition are equally enterable,
 * while one mid-move is not.
 */
export async function enterTransition(crowi: Crowi, input: PageTransitionInput): Promise<PageDocument | null> {
  // `accessPolicyTransition: null` is the other half of the mutual exclusion: a Page held by an
  // authorization transition cannot be entered by a history transition, and the reverse holds too.
  const filter: Record<string, unknown> = {
    _id: input.pageId,
    path: input.fromPath,
    historyTransition: null,
    accessPolicyTransition: null,
    status: input.fromStatusPresent ? input.fromStatus : { $exists: false },
  };
  // A trash or a restore ends the Page's collab lineage: its checkpoint is dropped in the very write that advances the
  // epoch, so no later write can find a checkpoint the new epoch never made. A rename keeps it.
  const resetsLineage = input.kind === 'trash' || input.kind === 'restore';
  return writeEnter(crowi, filter, {
    $set: {
      path: input.toPath,
      status: STATUS_RENAMING,
      historyTransition: { operationId: input.operationId, kind: input.kind },
      ...(resetsLineage ? { yjsState: null, yjsCheckpointAt: null } : {}),
    },
    // Every existing path-moving write advances the collab lifecycle epoch
    // (`updatePageProperty`'s `advanceEpoch`, which `rename` / `deletePage` /
    // `revertDeletedPage` all pass) — that is what forces an editor attached
    // to the old path off the document. Entering a transition moves the path,
    // so it has to advance it too, and in THIS update: a separate write would
    // leave a page whose path moved while its epoch did not if we crashed
    // between them. It stays an `$inc`: two transitions racing on one Page must
    // both count, which a `$set` of base + 1 would lose.
    $inc: { collabLifecycleVersion: 1 },
  });
}

/**
 * Step 3 — leave the transition and append the event in the 2c-1 command's
 * single CAS, so the Page never settles without its history row.
 *
 * The plan pins `historyTransition.operationId` and `path` rather than reading
 * them, because 2c-1's snapshot projection carries neither. The CAS is what
 * decides whether this execution still owns the move.
 */
export async function exitTransition(crowi: Crowi, input: PageTransitionInput): Promise<PageTransitionOutcome> {
  const outcome = await runPageEventCommand(crowi, {
    pageId: input.pageId,
    actor: input.actor,
    source: input.source,
    operationId: input.eventOperationId ?? input.operationId,
    plan: () => ({
      decision: 'write',
      expected: { 'historyTransition.operationId': input.operationId, path: input.toPath },
      // `status` is written even when `toStatus` is null: 2c-1's plan only
      // reaches `$set`, so a Page that had no status before the move settles
      // with an explicit null rather than an absent field. The two are
      // equivalent everywhere the status is read (`isPublic`, and every filter
      // uses Mongo's null-equality).
      set: { status: input.toStatus, historyTransition: null },
      event: input.buildEvent(),
    }),
  });

  if (outcome.status === 'committed') {
    return { status: 'committed', page: outcome.page, sequence: outcome.sequence, eventId: outcome.eventId };
  }
  // Anything else leaves the Page mid-transition on purpose — the move is not
  // abandoned, it is handed to the operator's repair with its claim intact.
  return { status: 'incomplete', reason: outcome.status };
}

/**
 * Run the whole move, resuming rather than restarting when the Page turns out
 * to have moved already.
 *
 * `afterEnter` and `settleVacatedPath` run on the resumed path too — they are
 * required to be idempotent precisely so recovery can replay them instead of
 * having to know which of them already ran.
 */
export async function runPageTransition(crowi: Crowi, input: PageTransitionInput): Promise<PageTransitionOutcome> {
  const Page = crowi.model('Page');
  const maxEnterAttempts = input.options?.maxEnterAttempts ?? DEFAULT_MAX_ENTER_ATTEMPTS;

  let entered: PageDocument | null = null;
  for (let attempt = 1; attempt <= maxEnterAttempts; attempt++) {
    entered = await enterTransition(crowi, input);
    if (entered != null) break;

    // Primary: a secondary lagging behind the exit CAS reads as "not entered"
    // and sends this delivery around the retry loop against a move that has
    // already landed.
    const current = (await Page.findById(input.pageId).select('path status historyTransition').read('primary').lean().exec()) as TransitionPageSnapshot | null;
    const decision = classifyResume(current, input);
    switch (decision.decision) {
      case 'resume-own':
        // Step 1 already landed for us; pick up from `afterEnter`.
        entered = (await Page.findById(input.pageId).exec()) as PageDocument | null;
        if (entered == null) return { status: 'page-missing' };
        break;
      case 'already-settled': {
        const settled = (await Page.findById(input.pageId).exec()) as PageDocument | null;
        return settled == null ? { status: 'page-missing' } : { status: 'already-settled', page: settled };
      }
      case 'not-entered':
        // Someone moved the Page back, or our own read raced the write. Retry
        // the entering CAS until the budget runs out.
        continue;
      case 'owned-elsewhere':
        return { status: 'owned-elsewhere', ownerOperationId: decision.ownerOperationId };
      case 'page-missing':
        return { status: 'page-missing' };
      case 'indeterminate':
        return { status: 'incomplete', reason: 'unrecognised-page-state' };
    }
    if (entered != null) break;
  }

  if (entered == null) return { status: 'contended' };

  const enteredEpoch = typeof entered.collabLifecycleVersion === 'number' ? entered.collabLifecycleVersion : 0;
  await input.afterEnter?.({ enteredEpoch });
  await input.settleVacatedPath?.();
  return exitTransition(crowi, input);
}

// ---------------------------------------------------------------------------------------------
// The joint variants (RFC-0026 J-4): a move a path operation drives under its own access marker
// ---------------------------------------------------------------------------------------------

/** What a joint move leaves the Page at. The pointer fields are present only when the move changes them. */
export interface JointTransitionFinal {
  path: string;
  status: string | null;
  effectiveAccessPolicyId?: Types.ObjectId | null;
  authorizationPath?: string | null;
}

/**
 * Step 1 of a joint move: in place of `historyTransition: null` and `accessPolicyTransition: null` it pins the exact
 * marker the parent operation owns at N + 1, the Page's sealed source (path, status, pointer, identity fields) and
 * its content base (revision, current revision, epoch — each with its raw presence), and it writes the final path,
 * status and pointer together. The marker is the exclusion, so no history transition is claimed. With
 * `advanceEpoch` the epoch becomes the sealed base + 1 as a literal: a write that raced the epoch matches nothing.
 * A zero match is classified by the caller from a fresh read.
 */
export async function enterJointTransition(
  crowi: Crowi,
  context: JointPageWriteContext,
  input: { final: JointTransitionFinal; advanceEpoch: boolean },
): Promise<'written' | 'zero-match'> {
  const write = jointEnterWrite(context, input);
  return (await writeEnter(crowi, write.filter, write.update)) ? 'written' : 'zero-match';
}

/** {@link enterJointTransition} for many Pages in one `bulkWrite`; a match count short of `items` is judged by the caller. */
export function enterJointTransitionsBatch(
  crowi: Crowi,
  items: readonly { context: JointPageWriteContext; final: JointTransitionFinal }[],
  input: { advanceEpoch: boolean },
) {
  return enterWriter.bulkUpdateOne(
    crowi,
    items.map(({ context, final }) => jointEnterWrite(context, { final, advanceEpoch: input.advanceEpoch })),
  );
}

function jointEnterWrite(context: JointPageWriteContext, input: { final: JointTransitionFinal; advanceEpoch: boolean }) {
  assertJointPageWriteContext(context);
  const source = context.source;
  const filter: Record<string, unknown> = {
    ...jointPageBaseFilter(context),
    path: source.path,
    redirectTo: null,
    status: nullOrValue(source.status),
    effectiveAccessPolicyId: nullOrValue(source.effectiveAccessPolicyId),
  };
  const set: Record<string, unknown> = { path: input.final.path, status: input.final.status };
  if ('effectiveAccessPolicyId' in input.final) set.effectiveAccessPolicyId = input.final.effectiveAccessPolicyId ?? null;
  if ('authorizationPath' in input.final) set.authorizationPath = input.final.authorizationPath ?? null;
  if (input.advanceEpoch) set.collabLifecycleVersion = (nullOrValue(source.collabLifecycleVersion) ?? 0) + 1;
  return { filter, update: { $set: set } };
}

/** What the release of a joint move pins: the parent's marker at N + 1 and the Page at its final. */
export function jointExitRelease(context: JointPageWriteContext, final: JointTransitionFinal) {
  assertJointPageWriteContext(context);
  const expected: Record<string, unknown> = { path: final.path, redirectTo: null };
  if ('effectiveAccessPolicyId' in final) expected.effectiveAccessPolicyId = final.effectiveAccessPolicyId ?? null;
  return {
    marker: {
      'accessPolicyTransition.operationId': context.marker.operationId,
      'accessPolicyTransition.fence': context.marker.fence,
      'accessPolicyTransition.kind': context.marker.kind,
      accessGeneration: context.marker.generation,
    },
    expected,
  };
}

/**
 * Step 3 of a joint move: the Page's path event (when it tracks history) and the release of the parent's marker at
 * N + 2 in one CAS, pinned to the marker and the final path. The event is filed under `eventOperationId`, the
 * identity the child's evidence looks for.
 */
export async function exitJointTransition(
  crowi: Crowi,
  context: JointPageWriteContext,
  input: {
    actor: Types.ObjectId | null;
    source: PageHistoryEventSource;
    eventOperationId: string;
    final: JointTransitionFinal;
    event: TransitionEvent | null;
  },
): Promise<PageEventCommandOutcome> {
  const { marker, expected } = jointExitRelease(context, input.final);
  return runPageEventCommand(crowi, {
    pageId: context.pageId,
    actor: input.actor,
    source: input.source,
    operationId: input.eventOperationId,
    marker,
    clearMarker: true,
    plan: () => ({ decision: 'write', expected, set: {}, event: input.event }),
  });
}
