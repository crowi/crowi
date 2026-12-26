import { EventEmitter } from 'node:events';
import type { Types } from 'mongoose';
import Crowi from 'src/crowi';
import { STATUS_DELETED } from 'src/models/page';
import { autoWatchPage } from 'src/util/auto-watch';
import { createLogger } from 'src/util/logger';
import type { PageLike } from 'src/util/page-response';
import { indexPageInSearch, removePageFromSearch } from 'src/util/page-search-index';

/** The save itself has succeeded by now, so nothing but the log says that this part of it did not happen. */
const warnAfterSave = (what: string, page: { _id: unknown }, err: unknown) =>
  createLogger('crowi:events:page').warn(`${what} failed after a page was saved`, {
    pageId: String(page._id),
    errorName: err instanceof Error ? err.name : 'unknown',
  });

const isPageLike = (value: unknown): value is PageLike => typeof value === 'object' && value !== null && '_id' in value;

const hasId = (value: unknown): value is { _id: Types.ObjectId } => typeof value === 'object' && value !== null && '_id' in value;

export default class PageEvent extends EventEmitter {
  public crowi: Crowi;

  constructor(crowi: Crowi) {
    super();
    this.crowi = crowi;
    // EventEmitter's `on(name, listener)` does not bind `this` for the
    // listener; pre-bind so `this.crowi` is reachable from inside.
    this.onCreate = this.onCreate.bind(this);
    this.onUpdate = this.onUpdate.bind(this);
    this.onDelete = this.onDelete.bind(this);
  }

  onCreate(savedPage: unknown, user: unknown) {
    this.registerBacklinks(savedPage);
    if (isPageLike(savedPage)) this.crowi.trackSideEffect(indexPageInSearch(this.crowi, savedPage));
    this.autoWatch(savedPage, user);
    this.markReadOnSave(savedPage, user);
  }

  // The third arg of the 'update' emit is unused (Page.updatePage passes
  // `undefined`); the fourth is the `revisionCreated` flag (true only when
  // the 'update' emit followed a new body revision — see Page.updatePage /
  // collab attach.ts). rename / metadata-only 'update' emits omit it
  // (falsy), so they don't notify.
  onUpdate(savedPage: unknown, user: unknown, _bookmarkCount?: unknown, revisionCreated?: unknown) {
    this.registerBacklinks(savedPage);
    if (isPageLike(savedPage)) this.crowi.trackSideEffect(indexPageInSearch(this.crowi, savedPage));
    // Materialise the editor's WATCH row first, then fan out the UPDATE
    // notification: getNotificationTargetUsers excludes the actionUser, so
    // the editor never gets notified of their own save.
    this.autoWatch(savedPage, user);
    if (revisionCreated === true) {
      this.notifyPageUpdate(savedPage, user);
      this.markReadOnSave(savedPage, user);
    }
  }

  // Hard delete (Page.completelyDeletePage) ONLY. Soft delete does NOT
  // reach here, nor does it flow through 'update': `Page.deletePage` calls
  // `Page.rename(..., { createRedirectPage: true })`, and that branch of
  // `Page.rename` returns early via `Page.createPage(...)` (which emits
  // 'create' for the new public redirect stub) BEFORE the `pageEvent.emit
  // ('update', ...)` at the end of `rename` — so the trashed document
  // itself never fires a page event at all. Its search-index entry is
  // reindexed/removed out-of-band instead, by the `deletePage` Hono
  // handler calling `indexPageInSearchById` directly
  // (feature-restricted-grant-share-banner).
  onDelete(savedPage: unknown, _user: unknown) {
    if (isPageLike(savedPage)) this.crowi.trackSideEffect(removePageFromSearch(this.crowi, savedPage));
  }

  /**
   * feature-watch-autosubscribe — materialise a WATCH watcher row for the
   * acting user when they create a page or save a new revision. This is the
   * single fan-out point that covers BOTH save paths:
   *   - HTTP saves (`Page.createPage` / `Page.updatePage`), and
   *   - realtime collab saves (`collab/attach.ts` re-emits the same
   *     `crowi.event('Page').emit('update', pageDoc, userDoc, ...)`).
   *
   * Guards:
   *   - Defensive `status === 'deleted'` skip below: in the current call
   *     graph, 'update' is never actually emitted for a trashed document
   *     (`Page.deletePage`'s rename takes the `createRedirectPage` branch,
   *     which returns early before emitting 'update' — see the corrected
   *     comment on `onDelete` above), so this guard is a backstop against
   *     auto-watching a deleter, not a path that fires today.
   *   - Best-effort: failures are swallowed (same posture as backlink /
   *     search indexing) — the comment handler is the only path that needs
   *     the result synchronously.
   */
  private autoWatch(savedPage: unknown, user: unknown) {
    if (!hasId(savedPage) || !hasId(user)) return;
    // Skip soft-delete / trash transitions; the deleter is not a participant.
    if ((savedPage as { status?: unknown }).status === STATUS_DELETED) return;

    const Watcher = this.crowi.model('Watcher');
    this.crowi.trackSideEffect(
      Promise.resolve()
        .then(() => {
          // Skip the deferred upsert once the connection is no longer
          // `connected` — it would only throw teardown-noise. Normal
          // operation (readyState === 1) is unaffected.
          if (!this.crowi.isMongoConnected()) return;
          return autoWatchPage(Watcher, user._id, savedPage._id);
        })
        .catch((err) => {
          warnAfterSave('watching the page', savedPage, err);
        }),
    );
  }

  /**
   * feature-page-update-notification — create an UPDATE Activity when a page
   * body gets a new revision. The Activity.post('save') hook fans it out to
   * every WATCH watcher (minus IGNORE / the editor / inactive users), and
   * Notification.upsertByActivity collapses repeated / multi-editor updates
   * into one notification per recipient.
   *
   * Guards / posture mirror autoWatch:
   *   - Only invoked when the 'update' emit carried `revisionCreated === true`
   *     (Page.updatePage / collab save), so rename / metadata-only updates
   *     never reach here.
   *   - Skip soft-delete / trash transitions (status === 'deleted').
   *   - Best-effort: a failed Activity insert must not fail the save; the
   *     notification is simply dropped (same posture as backlink / search /
   *     auto-watch).
   */
  private notifyPageUpdate(savedPage: unknown, user: unknown) {
    if (!hasId(savedPage) || !hasId(user)) return;
    if ((savedPage as { status?: unknown }).status === STATUS_DELETED) return;

    const Activity = this.crowi.model('Activity');
    this.crowi.trackSideEffect(
      Promise.resolve()
        .then(() => {
          if (!this.crowi.isMongoConnected()) return;
          return Activity.createByPageUpdate(savedPage, user);
        })
        .catch((err) => {
          warnAfterSave('notifying the watchers', savedPage, err);
        }),
    );
  }

  /**
   * A web save leaves its author having read the revision they wrote. A save made with an OAuth or personal access
   * token is an AI or a script writing, not the person reading, so it marks nothing. No baseline is created.
   * Best-effort, like `autoWatch`.
   */
  private markReadOnSave(savedPage: unknown, user: unknown) {
    if (!hasId(savedPage) || !hasId(user)) return;
    if ((savedPage as { status?: unknown }).status === STATUS_DELETED) return;
    const revision = (savedPage as { revision?: { _id?: unknown; editVia?: unknown } }).revision;
    if (!revision?._id || revision.editVia === 'oauth' || revision.editVia === 'pat') return;

    this.crowi.trackSideEffect(
      Promise.resolve()
        .then(() => {
          if (!this.crowi.isMongoConnected()) return;
          const state = { lastReadRevisionId: revision._id as Types.ObjectId, readAt: new Date() };
          return this.crowi
            .model('PageRead')
            .writeState(user._id, savedPage._id, state)
            .then(() => undefined);
        })
        .catch((err) => {
          warnAfterSave('marking the page as read', savedPage, err);
        }),
    );
  }

  private registerBacklinks(savedPage: unknown) {
    // A move emits the page without its body, which did not change; there is nothing to read links from.
    if (!hasId(savedPage) || !(savedPage as { revision?: { body?: unknown } }).revision?.body) return;

    const Backlink = this.crowi.model('Backlink');
    this.crowi.trackSideEffect(
      Promise.resolve()
        .then(() => {
          if (!this.crowi.isMongoConnected()) return;
          return Backlink.createBySavedPage(savedPage);
        })
        .catch((err) => {
          warnAfterSave('registering backlinks', savedPage, err);
        }),
    );
  }
}
