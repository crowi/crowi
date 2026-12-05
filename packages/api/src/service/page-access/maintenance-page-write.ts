import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { AuthorizationModelOperationalError, guarded, isObjectId } from 'src/models/authorization-model-support';
import type { PageDocument } from 'src/models/page';
import { acquirePageWriteSite } from 'src/models/page-write-site';
import type { PrepareRevisionPage } from 'src/models/revision';
import type { UserDocument } from 'src/models/user';
import { allocateContentSequence } from 'src/service/page-history/content-sequence';
import { assertOutboxAllowsContentSave, PageHistoryOutboxMalformedError } from 'src/service/page-history/pending-entry-shape';
import {
  commitContentPointerWrite,
  issueMaintenancePageContentWrite,
  loadBaseRevisionContentType,
  PageWriteIndeterminateError,
  ProtectedPageWriteDeniedError,
} from '../page-authorization-write';
import { type PageWriteEffect, UPDATE_PAGE_EFFECTS } from './page-write-registry';
import {
  beginMaintenancePageWrite,
  getProtectedPageWriteBaseEvidence,
  getProtectedPageWritePendingHistoryEntry,
  getProtectedPageWriteResponseBase,
  ProtectedPageWriteConflictError,
  type ProtectedWriteBaseEvidence,
} from './protected-page-write';
import { requireRevisionReaderSnapshot, revisionReachabilityClause } from './revision-reachability';

/**
 * The one door a maintenance rewrite of a Page body goes through: a migration, or a URL replacement, writes
 * a new Revision without a person behind it. The caller says WHICH kind of rewrite it is; what the rewrite
 * does besides writing the Revision (events, live-document invalidation, sequence, cache) follows from
 * that kind in a fixed table, never from a flag the caller passes — a caller cannot ask for fewer effects
 * than its kind has.
 *
 * Both kinds begin from one snapshot of the Page (`beginMaintenancePageWrite`) and land only on it: the
 * pointer write is the base-pinned compare-and-set every content writer uses, so a Page that moved on between
 * the read and the write is a conflict, never overwritten. No actor is authorized and none is invented: the
 * Revision is attributed to the given user. Neither kind moves the Page's timestamps.
 *
 *  - event-emitting (a migration): the new body was derived from `sourceRevisionId`, which must be the base's
 *    pointer; the rewrite runs as `Page.updatePage` and has exactly that command's effects.
 *  - quiet (a URL replacement): the body is derived from the base's own current body at write time; the
 *    lifecycle-owner write runs at this module's own site, with no page event, auto-watch or notification.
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
  /** The acting user; omitted means the Page's last updater (or its creator). */
  actorId?: Types.ObjectId | null;
}

/** A URL replacement: the body is derived from the Page's current body at write time, with no events. */
export interface QuietMaintenanceInput {
  effects: 'quiet';
  pageId: Types.ObjectId;
  /** The new body from the base's current body, or null when there is nothing to change. */
  deriveCurrentBody: (currentBody: string) => string | null;
  /** The author of the new Revision (the operator's `--user`). */
  actorId: Types.ObjectId;
}

export type MaintenancePageRevisionInput = EventEmittingMaintenanceInput | QuietMaintenanceInput;

export type MaintenancePageRevisionResult =
  | { kind: 'committed'; page: PageDocument | null; revisionId: Types.ObjectId }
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

// The quiet rewrite's terminal write: the lifecycle-owner `$set` of the maintenance-rewrite profile, nothing else.
const quietWriter = acquirePageWriteSite('service/page-access/maintenance-page-write.ts#commitQuietMaintenancePage');

/** Map a write failure to the closed result; nothing about the driver, the filter or the body leaves. */
function failureResult(err: unknown): MaintenancePageRevisionResult {
  if (err instanceof ProtectedPageWriteConflictError) return { kind: 'conflict', reason: 'page-version-changed', retryable: true };
  if (err instanceof PageWriteIndeterminateError) return { kind: 'recovery-required', code: 'write-indeterminate' };
  if (err instanceof ProtectedPageWriteDeniedError) return { kind: 'conflict', reason: 'page-version-changed', retryable: true };
  if (err instanceof PageHistoryOutboxMalformedError) return { kind: 'recovery-required', code: 'history-outbox-blocked' };
  if (err instanceof AuthorizationModelOperationalError) return { kind: 'recovery-required', code: 'write-failed' };
  return { kind: 'recovery-required', code: 'update-failed' };
}

/** The user the Revision is attributed to: the requested one, else the base's last updater, else its creator. */
async function resolveActor(
  crowi: Crowi,
  requested: Types.ObjectId | null | undefined,
  base: ProtectedWriteBaseEvidence,
): Promise<UserDocument | null | 'failed'> {
  const projection = getProtectedPageWriteResponseBase(base);
  const fallback = [projection.lastUpdateUser, projection.creator].find((value): value is Types.ObjectId => isObjectId(value)) ?? null;
  const actorId = requested ?? fallback;
  if (!actorId) return null;
  try {
    return (await crowi.model('User').findById(actorId).exec()) as UserDocument | null;
  } catch {
    return 'failed';
  }
}

/** The base's current body, read by the base's own pointer under its reachability; null when it cannot be read. */
async function readBaseBody(crowi: Crowi, base: ProtectedWriteBaseEvidence): Promise<string | null> {
  const evidence = getProtectedPageWriteBaseEvidence(base);
  if (evidence.revision === null) return null;
  requireRevisionReaderSnapshot(crowi);
  const Revision = crowi.model('Revision');
  const row = (await guarded('revision', () =>
    Revision.collection.findOne(
      { $and: [{ _id: evidence.revision, page: evidence.pageId }, revisionReachabilityClause(evidence)] },
      { projection: { body: 1 }, readPreference: 'primary' },
    ),
  )) as { body?: unknown } | null;
  return typeof row?.body === 'string' ? row.body : null;
}

export async function commitMaintenancePageRevision(crowi: Crowi, input: MaintenancePageRevisionInput): Promise<MaintenancePageRevisionResult> {
  let begun: Awaited<ReturnType<typeof beginMaintenancePageWrite>>;
  try {
    begun = await beginMaintenancePageWrite(crowi, input.pageId);
  } catch {
    return { kind: 'recovery-required', code: 'page-read-failed' };
  }
  if (begun.kind === 'not-found') return { kind: 'skipped', reason: 'missing-page' };
  if (begun.kind === 'malformed') return { kind: 'recovery-required', code: 'page-malformed' };
  const evidence = getProtectedPageWriteBaseEvidence(begun.base);
  if (evidence.revision === null) return { kind: 'skipped', reason: 'missing-source' };
  if (input.effects === 'event-emitting' && !evidence.revision.equals(input.sourceRevisionId)) {
    return { kind: 'conflict', reason: 'source-revision-changed', retryable: true };
  }

  let baseContentType: 'markdown' | 'artifact';
  try {
    baseContentType = await loadBaseRevisionContentType(crowi, { pageId: input.pageId, base: begun.base });
  } catch {
    return { kind: 'recovery-required', code: 'source-unreadable' };
  }
  // RFC-0020 §1 — an artifact body never goes through a body rewrite. Either the base Revision or the Page hint
  // saying artifact is enough: a wrong hint must not let a rewrite reach an artifact body, nor a missing one let it in.
  if (baseContentType === 'artifact' || evidence.contentType === 'artifact') return { kind: 'skipped', reason: 'unsupported-content-type' };

  if (input.effects === 'event-emitting') {
    if (input.sourceBody !== undefined && input.sourceBody === input.newBody) return { kind: 'skipped', reason: 'no-change' };
    const user = await resolveActor(crowi, input.actorId, begun.base);
    if (user === 'failed') return { kind: 'recovery-required', code: 'user-read-failed' };
    if (!user) return { kind: 'recovery-required', code: 'actor-unavailable' };
    const context = issueMaintenancePageContentWrite({ actorId: user._id, page: begun.page, base: begun.base, contentType: 'markdown', baseContentType });
    try {
      const written = (await crowi.model('Page').updatePage(context, input.newBody, user, { preserveTimestamps: true })) as PageDocument;
      const revisionId = ((written.revision as { _id?: Types.ObjectId })._id ?? written.revision) as Types.ObjectId;
      return { kind: 'committed', page: written, revisionId };
    } catch (err) {
      return failureResult(err);
    }
  }

  return commitQuietMaintenancePage(crowi, input, begun, baseContentType);
}

/**
 * The quiet rewrite: derive the body from the base's own current body, save it as a new Revision and move both
 * pointers with the maintenance-rewrite profile at this site. Timestamps and visibility are left exactly as they
 * were; the only trace is the new Revision's author. After the write is accepted: the content sequence, the
 * live-document invalidation and the renderer cache eviction — no page event, auto-watch or notification.
 */
async function commitQuietMaintenancePage(
  crowi: Crowi,
  input: QuietMaintenanceInput,
  begun: Extract<Awaited<ReturnType<typeof beginMaintenancePageWrite>>, { kind: 'ok' }>,
  baseContentType: 'markdown' | 'artifact',
): Promise<MaintenancePageRevisionResult> {
  let currentBody: string | null;
  try {
    currentBody = await readBaseBody(crowi, begun.base);
  } catch {
    return { kind: 'recovery-required', code: 'source-unreadable' };
  }
  if (currentBody === null) return { kind: 'skipped', reason: 'missing-source' };
  const newBody = input.deriveCurrentBody(currentBody);
  if (newBody === null || newBody === currentBody) return { kind: 'skipped', reason: 'no-change' };

  const user = await resolveActor(crowi, input.actorId, begun.base);
  if (user === 'failed') return { kind: 'recovery-required', code: 'user-read-failed' };
  if (!user) return { kind: 'recovery-required', code: 'actor-unavailable' };

  const Revision = crowi.model('Revision');
  const page = begun.page;
  let revisionId: Types.ObjectId;
  try {
    // The same outbox gate `Page.pushRevision` applies, on the slot the base read saw, before the candidate exists.
    await assertOutboxAllowsContentSave(crowi, page.pageId, getProtectedPageWritePendingHistoryEntry(begun.base));
    const candidate = await Revision.prepareRevision(
      { _id: page.pageId, path: page.path, revision: page.revision, contentType: baseContentType } as PrepareRevisionPage,
      newBody,
      user,
      { contentType: baseContentType },
    );
    const context = issueMaintenancePageContentWrite({ actorId: user._id, page, base: begun.base, contentType: baseContentType, baseContentType });
    const committed = await commitContentPointerWrite(crowi, {
      context,
      revision: candidate,
      command: 'maintenance-rewrite',
      preserveTimestamps: true,
      write: (filter, update) => quietWriter.updateOne(crowi, filter, update),
    });
    revisionId = committed.revision._id;
  } catch (err) {
    return failureResult(err);
  }

  // RFC-0021 §D-1/§D-6 — after the accepted pointer write, and never turning it into a failure.
  await allocateContentSequence(crowi, page.pageId, revisionId);
  crowi.model('Page').invalidateLiveCollabDoc(page.pageId);
  const renderer = crowi.renderer;
  if (renderer && crowi.isMongoConnected()) {
    try {
      await renderer.cache.invalidatePage(String(page.pageId));
    } catch {
      // best-effort — a stale embed cache entry is not worth failing the rewrite
    }
  }
  return { kind: 'committed', page: null, revisionId };
}
