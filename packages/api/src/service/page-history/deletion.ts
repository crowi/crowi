import type { PageDeletionRecord } from '@crowi/api-contract';
import Debug from 'debug';
import { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import { nullOrValue } from 'src/models/access-components';
import type { PageDeletionRecordDocument } from 'src/models/page-deletion-record';
import { acquirePageWriteSite, assertJointPageWriteContext, type JointPageWriteContext, jointPageBaseFilter } from 'src/models/page-write-site';
import { purgePageHistoryEvents } from './purge';

const debug = Debug('crowi:service:page-history:deletion');

const deletionWriter = acquirePageWriteSite('service/page-history/deletion.ts#deletePageWithMode');

export type PageDeletionMode = 'user_hard_delete' | 'creation_cancel' | 'redirect_stub_cleanup' | 'internal_cleanup';

/**
 * Runs a single post-delete cleanup step, logging (not throwing) on failure.
 * The Page row is already gone by the time any caller uses this, so a failed
 * step is orphan-row hygiene, not a condition that can undo the deletion.
 */
async function runBestEffortCleanup(label: string, pageId: Types.ObjectId, task: () => Promise<unknown>): Promise<void> {
  try {
    await task();
  } catch (err) {
    debug('%s failed for page %s: %s', label, String(pageId), (err as Error)?.message ?? err);
  }
}

export interface PageDeletionInput {
  pageId: Types.ObjectId;
  path: string;
  actor: Types.ObjectId | null;
  mode: PageDeletionMode;
  /**
   * A joint path operation's delete: one exact row — the marker it owns, the sealed path, redirect target, pointer and
   * content base — and nothing else. No record is written and nothing is cleaned here: the operation records its
   * deletion record before and drives every collection's cleanup after the delete is adopted, each with its own progress.
   */
  exact?: JointPageWriteContext;
}

/** Whether an exact delete took the row: removed now, already gone (a resend after an unknown answer), or a row that is not the sealed one. */
export type ExactDeleteOutcome = 'deleted' | 'absent' | 'mismatch';

/**
 * Once `Page.deleteOne` commits, cleanup failures cannot roll the Page back.
 * The message is intentionally limited to the page id and closed step names:
 * the Hono delete handler returns it to the client, while raw driver details
 * remain reachable only through `cause` for local diagnostics.
 */
export class PageCleanupIncompleteError extends Error {
  readonly pageId: string;
  readonly steps: string[];

  constructor(pageId: Types.ObjectId, steps: string[], options?: { cause?: unknown }) {
    super(`page cleanup incomplete for page ${pageId}: ${steps.join(', ')}`);
    this.name = 'PageCleanupIncompleteError';
    this.pageId = String(pageId);
    this.steps = steps;
    if (options?.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

export async function deletePageWithMode(crowi: Crowi, input: PageDeletionInput, onPageDeleted?: () => void): Promise<ExactDeleteOutcome | undefined> {
  const Page = crowi.model('Page');
  const PageDeletionRecord = crowi.model('PageDeletionRecord');
  const PageYjsUpdate = crowi.model('PageYjsUpdate');
  const Revision = crowi.model('Revision');
  const Backlink = crowi.model('Backlink');
  const Watcher = crowi.model('Watcher');
  const Like = crowi.model('Like');
  const Seen = crowi.model('Seen');
  const context = input.exact;
  if (context) assertJointPageWriteContext(context);

  if (!context && input.mode === 'user_hard_delete') {
    // Losing the Page without its evidence is irreversible. The opposite
    // crash direction intentionally leaves a detectable record beside a Page
    // that still exists.
    await PageDeletionRecord.create({
      pageId: input.pageId,
      path: input.path,
      actor: input.actor,
      deletedAt: new Date(),
      mode: input.mode,
    });
  }

  // Arm off: a Page another transition holds is never deleted out from under it — both transitions pinned null. A
  // joint path operation's delete: one exact row, the marker it owns and the sealed path, redirect target, pointer
  // and content base, and nothing else; no record and no cleanup here (the operation drives both with progress).
  const filter: Record<string, unknown> = context
    ? {
        ...jointPageBaseFilter(context),
        path: context.source.path,
        redirectTo: context.source.redirectTo,
        status: nullOrValue(context.source.status),
        effectiveAccessPolicyId: nullOrValue(context.source.effectiveAccessPolicyId),
      }
    : { _id: input.pageId, accessPolicyTransition: null, historyTransition: null };
  let removed: { deletedCount: number };
  try {
    removed = await deletionWriter.deleteOne(crowi, filter);
  } catch (err) {
    debug('Page.deleteOne failed for page %s', String(input.pageId));
    throw err;
  }
  if (removed.deletedCount !== 1) {
    // An unknown answer is read back by the same id: gone is adopted; a row that is still there was not deleted.
    const still = await Page.collection.findOne({ _id: input.pageId }, { projection: { _id: 1 }, readPreference: 'primary' });
    if (context) return still === null ? 'absent' : 'mismatch';
    if (still !== null) throw new Error('This page is being moved by another operation.');
  } else if (context) {
    onPageDeleted?.();
    return 'deleted';
  }
  onPageDeleted?.();
  // These three are kept out of the steps[]/causes[] aggregation below on
  // purpose — a fail-fast placement before Page.deleteOne would risk leaving
  // a still-live Page with half its relations gone (e.g. Backlink succeeds,
  // Watcher fails), which is strictly worse than an orphan row pointing at
  // an already-deleted Page.
  await runBestEffortCleanup('PageYjsUpdate.deleteMany', input.pageId, () => PageYjsUpdate.deleteMany({ pageId: input.pageId }).exec());
  await runBestEffortCleanup('Backlink.removeByPageIdForHardDelete', input.pageId, () => Backlink.removeByPageIdForHardDelete(input.pageId));
  await runBestEffortCleanup('Watcher.removeByPageId', input.pageId, () => Watcher.removeByPageId(input.pageId));
  // feature-page-relations-collections D-6 — same best-effort sibling
  // treatment: a failure here leaves an orphan `likes`/`seens` row, never
  // a terminal error (there is no undo-the-delete recovery path — see
  // this function's `steps[]` comment above and D-6's discussion of why).
  await runBestEffortCleanup('Like.removeByPageId', input.pageId, () => Like.removeByPageId(input.pageId));
  await runBestEffortCleanup('Seen.removeByPageId', input.pageId, () => Seen.removeByPageId(input.pageId));
  await runBestEffortCleanup('PageRead.removeByPageId', input.pageId, () => crowi.model('PageRead').removeByPageId(input.pageId));

  // A failed cleanup never skips its sibling. The Page is already gone, so
  // callers need one terminal error containing every incomplete step.
  const steps: string[] = [];
  const causes: unknown[] = [];
  try {
    await Revision.removeRevisionsByPageId(input.pageId);
  } catch (cause) {
    steps.push('revisions');
    causes.push(cause);
  }
  try {
    await purgePageHistoryEvents(crowi, input.pageId);
  } catch (cause) {
    steps.push('history-events');
    causes.push(cause);
  }

  if (steps.length > 0) {
    throw new PageCleanupIncompleteError(input.pageId, steps, { cause: causes.length === 1 ? causes[0] : causes });
  }
  return undefined;
}

/**
 * D-4: the deletion record of a hard delete, written once under a fixed id before the root is deleted. A resend that
 * finds the id taken treats it as written; the operation's own progress, not the record, says it was written, so an
 * administrator who erased it afterwards does not see it come back.
 */
export async function ensurePageDeletionRecord(
  crowi: Crowi,
  input: { recordId: Types.ObjectId; pageId: Types.ObjectId; path: string; actor: Types.ObjectId | null },
): Promise<void> {
  try {
    await crowi.model('PageDeletionRecord').create({
      _id: input.recordId,
      pageId: input.pageId,
      path: input.path,
      actor: input.actor,
      deletedAt: new Date(),
      mode: 'user_hard_delete',
    });
  } catch (err) {
    if ((err as { code?: number }).code !== 11000) throw err;
  }
}

/** The collections a deleted Page's rows live in, in the order a joint delete cleans them. */
export const PAGE_RELATION_CLEANUP_STEPS = [
  'bookmarks',
  'attachments',
  'comments',
  'revisions',
  'history-events',
  'yjs-updates',
  'backlinks',
  'watchers',
  'likes',
  'seens',
  'page-reads',
  'activities',
  'shares',
] as const;
export type PageRelationCleanupStep = (typeof PAGE_RELATION_CLEANUP_STEPS)[number];

/**
 * D-5: remove the rows that belong to a Page whose delete was adopted, one collection at a time, skipping the ones
 * already done. Each finished step is reported to `record` before the next starts, so a stop resumes at the first step
 * not recorded. A failed step stays undone and the rest still run; nothing is bounded by a row count.
 */
export async function cleanupDeletedPageRelations(
  crowi: Crowi,
  input: { pageId: Types.ObjectId; done: readonly string[]; record: (step: PageRelationCleanupStep) => Promise<void> },
): Promise<{ complete: boolean; failed: PageRelationCleanupStep[] }> {
  const { pageId } = input;
  const run: Record<PageRelationCleanupStep, () => Promise<unknown>> = {
    bookmarks: () => crowi.model('Bookmark').removeBookmarksByPageId(pageId),
    attachments: async () => {
      const remaining = await crowi.model('Attachment').removeAttachmentsDurablyByPageId(pageId);
      if (remaining > 0) throw new Error('attachment storage removal incomplete');
    },
    comments: () => crowi.model('Comment').removeCommentsByPageId(pageId),
    revisions: () => crowi.model('Revision').removeRevisionsByPageId(pageId),
    'history-events': () => purgePageHistoryEvents(crowi, pageId),
    'yjs-updates': () => crowi.model('PageYjsUpdate').deleteMany({ pageId }).exec(),
    backlinks: () => crowi.model('Backlink').removeByPageIdForHardDelete(pageId),
    watchers: () => crowi.model('Watcher').removeByPageId(pageId),
    likes: () => crowi.model('Like').removeByPageId(pageId),
    seens: () => crowi.model('Seen').removeByPageId(pageId),
    'page-reads': () => crowi.model('PageRead').removeByPageId(pageId),
    activities: () => crowi.model('Activity').removeByPage(pageId),
    shares: () => crowi.model('Share').deleteByPageId(pageId),
  };
  const failed: PageRelationCleanupStep[] = [];
  for (const step of PAGE_RELATION_CLEANUP_STEPS) {
    if (input.done.includes(step)) continue;
    try {
      await run[step]();
      await input.record(step);
    } catch (err) {
      debug('%s cleanup failed for page %s: %s', step, String(pageId), (err as Error)?.message ?? err);
      failed.push(step);
    }
  }
  return { complete: failed.length === 0, failed };
}

const toView = (record: PageDeletionRecordDocument): PageDeletionRecord => ({
  _id: record._id.toString(),
  pageId: record.pageId.toString(),
  path: record.path,
  actor: record.actor?.toString() ?? null,
  deletedAt: record.deletedAt.toISOString(),
  mode: record.mode,
});

export async function listPageDeletionRecords(crowi: Crowi, input: { pageId?: string; limit: number }): Promise<PageDeletionRecord[]> {
  const PageDeletionRecord = crowi.model('PageDeletionRecord');
  const filter = input.pageId === undefined ? {} : { pageId: new Types.ObjectId(input.pageId) };
  const records = await PageDeletionRecord.find(filter).sort({ deletedAt: -1 }).limit(input.limit).exec();
  return records.map(toView);
}

export async function listPageDeletionRecordsByPath(crowi: Crowi, input: { path: string; limit: number }): Promise<PageDeletionRecord[]> {
  const PageDeletionRecord = crowi.model('PageDeletionRecord');
  const records = await PageDeletionRecord.find({ path: input.path }).sort({ deletedAt: -1 }).limit(input.limit).exec();
  return records.map(toView);
}

/**
 * Erase records on an operator's explicit request (DC-6).
 *
 * Logged through `console.info` rather than this module's `debug`: DC-6 wants
 * the erasure itself to stay auditable, and `debug` output is suppressed unless
 * the operator happened to set `DEBUG`. Only the identifiers are recorded —
 * logging what was erased would defeat the erasure.
 */
export async function erasePageDeletionRecords(crowi: Crowi, input: { actorId: string; selector: { recordId: string } | { path: string } }): Promise<number> {
  const PageDeletionRecord = crowi.model('PageDeletionRecord');

  if ('recordId' in input.selector) {
    const result = await PageDeletionRecord.deleteOne({ _id: new Types.ObjectId(input.selector.recordId) }).exec();
    console.info(`[page-deletion-record:erase] admin=${input.actorId} recordId=${input.selector.recordId} deletedCount=${result.deletedCount}`);
    return result.deletedCount;
  }

  const result = await PageDeletionRecord.deleteMany({ path: input.selector.path }).exec();
  console.info(`[page-deletion-record:erase] admin=${input.actorId} path=${input.selector.path} deletedCount=${result.deletedCount}`);
  return result.deletedCount;
}
