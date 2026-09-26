import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { PageWriteTargetMissingError, type PageDocument } from 'src/models/page';
import { type PageWriteEffect, UPDATE_PAGE_EFFECTS } from './page-write-registry';

/**
 * The one door a maintenance rewrite of a Page body goes through: a migration, or a URL replacement, writes
 * a new Revision without a person behind it. The caller says WHICH kind of rewrite it is; what the rewrite
 * does besides writing the Revision (events, live-document invalidation, sequence, cache) follows from
 * that kind in a fixed table, never from a flag the caller passes — a caller cannot ask for fewer effects
 * than its kind has.
 *
 * Only the event-emitting kind runs in this release. It compares the Page's current revision with the one
 * the new body was derived from, and then hands the write to `Page.updatePage`, so it has exactly that
 * command's effects. The check and the write are two steps, so a revision that changes between them is not
 * caught here: pinning the source revision inside the write itself belongs to the maintenance-rewrite
 * profile the mutation-level leaf adds. The quiet kind is declared (its input type and its effects) and
 * cannot be passed to this function.
 */

/** A body rewrite by a migration: the new body was computed from `sourceRevisionId`. */
export interface EventEmittingMaintenanceInput {
  effects: 'event-emitting';
  pageId: Types.ObjectId;
  /** The revision the new body was derived from; a Page that has moved on since is a conflict, not a rewrite. */
  sourceRevisionId: Types.ObjectId;
  newBody: string;
  /** The body the new one replaces, when the caller has it: identical bodies are not rewritten. */
  sourceBody?: string;
  /** The acting user; null attributes the Revision to no one (a system rewrite). */
  actorId?: Types.ObjectId | null;
}

/** A URL replacement: the body is derived from the Page's current body at write time, with no events. */
export interface QuietMaintenanceInput {
  effects: 'quiet';
  pageId: Types.ObjectId;
  deriveCurrentBody: (currentBody: string) => string | null;
}

export type MaintenancePageRevisionInput = EventEmittingMaintenanceInput | QuietMaintenanceInput;

export type MaintenancePageRevisionResult =
  | { kind: 'committed'; page: PageDocument; revisionId: Types.ObjectId }
  | { kind: 'skipped'; reason: 'missing-page' | 'missing-source' | 'no-change' | 'unsupported-content-type' }
  | { kind: 'conflict'; reason: 'source-revision-changed' | 'page-version-changed'; retryable: true }
  | { kind: 'recovery-required'; code: string };

export interface MaintenanceEffects {
  /** How many page events, auto-watch registrations and notifications the rewrite may cause. */
  pageEvents: 'update-page' | 0;
  autoWatch: 'update-page' | 0;
  notification: 'update-page' | 0;
  /** Every other effect, all bound to the same page id. */
  effects: readonly PageWriteEffect[];
}

const frozen = (effects: MaintenanceEffects): MaintenanceEffects => Object.freeze({ ...effects, effects: Object.freeze([...effects.effects]) });

const MAINTENANCE_EFFECT_TABLE: Readonly<Record<MaintenancePageRevisionInput['effects'], MaintenanceEffects>> = Object.freeze({
  // Exactly `Page.updatePage`'s effects, because that is what the event-emitting kind delegates to.
  'event-emitting': frozen({ pageEvents: 'update-page', autoWatch: 'update-page', notification: 'update-page', effects: UPDATE_PAGE_EFFECTS }),
  quiet: frozen({ pageEvents: 0, autoWatch: 0, notification: 0, effects: ['sequence-allocation', 'live-doc-invalidation', 'renderer-cache-eviction'] }),
});

/** The effects a kind of maintenance rewrite has. Read-only: a caller cannot change them. */
export function getMaintenanceEffects(kind: MaintenancePageRevisionInput['effects']): MaintenanceEffects {
  return MAINTENANCE_EFFECT_TABLE[kind];
}

export async function commitMaintenancePageRevision(crowi: Crowi, input: EventEmittingMaintenanceInput): Promise<MaintenancePageRevisionResult> {
  const Page = crowi.model('Page');
  const User = crowi.model('User');

  // The preflight reads the primary: a lagging secondary could show the revision the caller derived from
  // after the Page had already moved on. A driver failure of either read is reported as a closed result that
  // carries a code and nothing the driver said, and nothing has been written yet.
  let page: PageDocument | null;
  try {
    page = (await Page.findById(input.pageId).read('primary').exec()) as PageDocument | null;
  } catch {
    return { kind: 'recovery-required', code: 'page-read-failed' };
  }
  if (!page) return { kind: 'skipped', reason: 'missing-page' };
  if (page.revision == null) return { kind: 'skipped', reason: 'missing-source' };
  if (page.contentType === 'artifact') return { kind: 'skipped', reason: 'unsupported-content-type' };
  const current = (page.revision as { _id?: Types.ObjectId })._id ?? page.revision;
  if (String(current) !== String(input.sourceRevisionId)) return { kind: 'conflict', reason: 'source-revision-changed', retryable: true };
  if (input.sourceBody !== undefined && input.sourceBody === input.newBody) return { kind: 'skipped', reason: 'no-change' };

  const actingUserId = input.actorId === undefined ? (page.lastUpdateUser ?? page.creator) : input.actorId;
  let user: Awaited<ReturnType<typeof User.findById>> | null = null;
  if (actingUserId) {
    try {
      user = await User.findById(actingUserId).exec();
    } catch {
      return { kind: 'recovery-required', code: 'user-read-failed' };
    }
  }

  try {
    // A body rewrite must not reorder recently-updated lists nor replace "last updated by" with a migration bot.
    const written = (await Page.updatePage(page, input.newBody, user, { preserveTimestamps: true })) as PageDocument;
    const revisionId = ((written.revision as { _id?: Types.ObjectId })._id ?? written.revision) as Types.ObjectId;
    return { kind: 'committed', page: written, revisionId };
  } catch (err) {
    // The Page row vanished between the read and the write: there is nothing left to rewrite.
    if (err instanceof PageWriteTargetMissingError) return { kind: 'skipped', reason: 'missing-page' };
    return { kind: 'recovery-required', code: 'update-failed' };
  }
}
