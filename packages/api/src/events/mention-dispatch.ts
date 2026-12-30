import Debug from 'debug';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { ActivityDocument } from 'src/models/activity';
import type { RevisionDocument, RevisionMention } from 'src/models/revision';
import { isCanonicalPointerRow, requireRevisionReaderSnapshot, revisionReachabilityClause } from 'src/service/page-access/revision-reachability';
import { loadRawPageVersionEvidence, PageEvidenceMalformedError, type PageVersionEvidence } from 'src/service/page-authorization-evaluator';
import type { UserDocument } from 'src/models/user';
import { selectReadableRecipients } from 'src/util/notification-recipients';
import { REVISION_HISTORY_SORT } from 'src/util/revision-order';

const debug = Debug('crowi:events:mention-dispatch');

interface PageLike {
  _id: Types.ObjectId | string;
  path?: string;
  revision?: Types.ObjectId | string | null;
}

interface UserLike {
  _id: Types.ObjectId | string;
}

/**
 * RFC-0002 Phase 8 mention dispatcher. Listens for `pageEvent('update')`
 * (the canonical post-save hook for both create and update — `createPage`
 * emits 'create' for backlink registration and 'update' is the broader
 * page-state-changed signal), then:
 *
 *   1. Loads the latest revision and reads `metadata.mentions[]`.
 *   2. Loads the previous revision (if any) for diff, so only **newly
 *      added** `@username` tokens trigger a notification — re-saving
 *      a page without changing mentions is a no-op.
 *   3. Resolve each new mention to a User document, skipping
 *      self-mention / inactive user / unknown username, then keep only
 *      the users who can read the page (one authorization call for all
 *      of them, against the page re-read from the database). For each
 *      of those, create an Activity (action MENTION) and a Notification
 *      directly for the single recipient via
 *      `Notification.upsertByActivity`.
 *
 * The `Activity.post('save')` hook for MENTION is intentionally a no-op
 * (see `models/activity.ts`) — a mention has exactly one recipient and
 * MUST NOT fan out to page watchers.
 *
 * Listener is fire-and-forget: failures are logged via console.warn so
 * the page save / event chain is never blocked. Mirrors Phase 4
 * `events/render-cache.ts` invalidation pattern.
 *
 * Registration happens from `Crowi.setupRenderer()` so that the renderer
 * (and Revision model) is available when the first save fires.
 */
export function registerMentionDispatch(crowi: Crowi): void {
  const pageEvent = crowi.event('Page');

  const handle = (savedPage: unknown, user: unknown) => {
    crowi.trackSideEffect(
      Promise.resolve()
        .then(() => {
          // Dispatch reads + writes several collections. Skip once the
          // connection is no longer `connected` so a side effect that
          // fired after teardown began only logs at debug rather than
          // throwing teardown-noise. Normal operation is unaffected.
          if (!crowi.isMongoConnected()) {
            debug('skip dispatch: mongo connection not connected');
            return;
          }
          return dispatchMentions(crowi, savedPage as PageLike | undefined, user as UserLike | undefined);
        })
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          debug('dispatch failed: %s', message);
        }),
    );
  };

  // Subscribe to both 'create' (first save of a new page) and 'update'
  // (subsequent saves). Without 'create', a page created with @alice in
  // its initial body would never fire a notification — the diff vs. a
  // non-existent previous revision still resolves to "all mentions are
  // new" inside `dispatchMentions`, so the same handler works for both.
  pageEvent.on('create', handle);
  pageEvent.on('update', handle);
}

/**
 * Core dispatch routine. Exported for unit testing without going through
 * the EventEmitter — the listener path itself is intentionally minimal
 * (just a try/catch wrapper) so most of the logic lives here.
 */
export async function dispatchMentions(crowi: Crowi, savedPage: PageLike | undefined, user: UserLike | undefined): Promise<void> {
  if (!savedPage || !user) {
    debug('skip: missing savedPage or user');
    return;
  }
  const pageId = savedPage._id;
  if (!pageId || !savedPage.revision) {
    debug('skip: savedPage missing _id or revision (page=%o)', pageId);
    return;
  }

  const Revision = crowi.model('Revision');
  const User = crowi.model('User');
  const Activity = crowi.model('Activity');
  const Notification = crowi.model('Notification');

  // R-B: the current revision is the Page's own canonical pointer as the primary shows it now, never an id the
  // event carried; R-C: the previous one is looked up under that same evidence, so a staged candidate that did
  // not win is never diffed against and never makes a mention look new.
  let evidence: PageVersionEvidence | null;
  try {
    evidence = await loadRawPageVersionEvidence(crowi, new Types.ObjectId(String(pageId)));
  } catch (err) {
    if (err instanceof PageEvidenceMalformedError) return;
    throw err;
  }
  if (!evidence || !evidence.revision) {
    debug('skip: page %s has no current revision', String(pageId));
    return;
  }
  // Only what `isCanonicalPointerRow` and the mention diff read; `body` / `renderedAst` stay in the database.
  const currentRev = (await Revision.findById(evidence.revision).select('page authorizationStage meta').read('primary').exec()) as RevisionDocument | null;
  if (!currentRev || !isCanonicalPointerRow(currentRev.toObject({ depopulate: true }), evidence.pageId)) {
    debug('skip: latest revision of page %s not readable', String(pageId));
    return;
  }

  const currentMentions = extractMentionUsernames(currentRev.meta?.mentions);
  if (currentMentions.size === 0) {
    return;
  }

  // Previous revision on the same page, keyed by the immutable `page` id
  // (DC-5 — see `RevisionDocument.page`; a `path` key could mix in an
  // unrelated page that later reused this path). First-save (no prior
  // revision) degrades to "all mentions are new", which is the desired
  // semantics.
  // `select('meta')`: only `meta.mentions` is read — without it this
  // per-save findOne fetches the full body/renderedAst of the previous
  // revision just to throw it away.
  requireRevisionReaderSnapshot(crowi);
  const prevRevisionQuery = { $and: [{ page: evidence.pageId, _id: { $ne: currentRev._id } }, revisionReachabilityClause(evidence)] };
  const prevRev = (await Revision.findOne(prevRevisionQuery).sort(REVISION_HISTORY_SORT).select('meta').read('primary').exec()) as RevisionDocument | null;
  const prevMentions = extractMentionUsernames(prevRev?.meta?.mentions);

  const newUsernames: string[] = [];
  for (const username of currentMentions) {
    if (!prevMentions.has(username)) {
      newUsernames.push(username);
    }
  }
  if (newUsernames.length === 0) {
    return;
  }

  const authorId = user._id;

  // Resolve every new username first, so who may read the page is decided for all of them in one call.
  let users: UserDocument[];
  try {
    users = (await User.find({ username: { $in: newUsernames } }).exec()) as UserDocument[];
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[crowi:mention-dispatch] failed to resolve the mentions on page ${String(pageId)}: ${message}`);
    return;
  }
  const userByName = new Map(users.map((found) => [found.username, found]));

  // Walked in the order the body names them, which is the order the notifications are made in.
  const candidates: Array<{ username: string; mentionedUser: UserDocument }> = [];
  for (const username of newUsernames) {
    const mentionedUser = userByName.get(username);
    if (!mentionedUser) {
      console.warn(`[crowi:mention-dispatch] unknown username '@${username}' on page ${String(pageId)} — skipping`);
      continue;
    }
    if (mentionedUser.status !== User.STATUS_ACTIVE) {
      debug('skip: user %s status %s != ACTIVE', username, mentionedUser.status);
      continue;
    }
    if (String(mentionedUser._id) === String(authorId)) {
      debug('skip: self-mention by %s', username);
      continue;
    }
    candidates.push({ username, mentionedUser });
  }
  if (candidates.length === 0) {
    return;
  }

  // The Activity itself says "someone mentioned you on this page", so it is not created for a user who cannot
  // read the page. `savedPage` is the event-time value; the stored page decides, since its grant may have moved.
  const readableIds = await selectReadableRecipients(
    crowi,
    pageId,
    candidates.map(({ mentionedUser }) => mentionedUser._id),
  );
  const readable = new Set(readableIds.map(String));

  for (const { username, mentionedUser } of candidates) {
    if (!readable.has(String(mentionedUser._id))) {
      debug('skip: user %s cannot read page %s', username, String(pageId));
      continue;
    }
    try {
      const activity = (await Activity.createByPageMention(savedPage, mentionedUser, { _id: authorId })) as ActivityDocument;
      await Notification.upsertByActivity(mentionedUser._id, activity);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[crowi:mention-dispatch] failed to dispatch mention for '@${username}': ${message}`);
    }
  }
}

function extractMentionUsernames(mentions: RevisionMention[] | undefined): Set<string> {
  const set = new Set<string>();
  if (!Array.isArray(mentions)) return set;
  for (const m of mentions) {
    if (m && typeof m.username === 'string' && m.username.length > 0) {
      set.add(m.username);
    }
  }
  return set;
}
