import type { Types } from 'mongoose';
import type { PageViewer } from 'src/service/page-authorization-read';
import { escapeRegExp } from 'src/util/regex';
import { GRANT_OWNER, GRANT_PUBLIC, GRANT_RESTRICTED, GRANT_SPECIFIED } from './page-grants';

/**
 * Legacy page visibility vocabulary — status constants, the query clauses that
 * express "which pages may this viewer see", and the pure predicates the
 * authorization facade and the draft-hiding call sites share.
 *
 * A dependency-free leaf (only `page-grants`, which is itself a leaf): the
 * authorization facade needs these rules but must not import `page.ts` or
 * `util/ts-rest-helpers.ts` at runtime, and `page.ts` re-exports every symbol
 * here unchanged so no existing `from 'src/models/page'` import changes.
 */

export const STATUS_WIP = 'wip';
export const STATUS_PUBLISHED = 'published';
export const STATUS_DELETED = 'deleted';
export const STATUS_DEPRECATED = 'deprecated';
/**
 * RFC-0004: first-class draft state. A page created via `POST
 * /api/pages/drafts` (Phase 3) starts as `draft` and transitions to
 * `published` exactly once when the author first saves. The transition
 * is one-way — there is no path back to `draft`. Draft pages are
 * visible only to their author: listing / search / backlink queries
 * exclude other users' drafts (see `findListByStartWith` /
 * `findListByCreator`), and collab WebSocket connections to a draft
 * page are rejected for non-authors (see `routes/ts-rest/page-collab.ts`
 * + `@crowi/collab` `onAuthenticate`).
 */
export const STATUS_DRAFT = 'draft';
/**
 * RFC-0021 Phase 2c-2: the Page is between the entering and leaving CAS of a
 * path-moving command. Unlike every other status this one is transient and
 * belongs to no user-visible lifecycle — it exists so ordinary readers can skip
 * a Page whose path is momentarily ambiguous.
 *
 * It never carries ownership: which command owns the transition is
 * `historyTransition`'s job, and code asking "may I proceed?" must consult that
 * rather than the status.
 */
export const STATUS_RENAMING = 'renaming';
export const STATUSES = [STATUS_WIP, STATUS_PUBLISHED, STATUS_DELETED, STATUS_DEPRECATED, STATUS_DRAFT, STATUS_RENAMING] as const;

/**
 * Statuses that mean "mid-transition, not a settled state". Readers exclude
 * these; the exclusion itself lands with the writers that produce them.
 *
 * Kept as one array plus one predicate so a future transitional status is added
 * in a single place instead of in every reader's inline string comparison.
 */
export const PAGE_TRANSITIONAL_STATUSES = [STATUS_RENAMING] as const;

export function isTransitionalPageStatus(status: string | null | undefined): boolean {
  return status != null && (PAGE_TRANSITIONAL_STATUSES as readonly string[]).includes(status);
}

/**
 * `$or` status clause for "pages visible to a given viewer" (RFC-0004):
 * published and legacy-null pages are always visible; a `draft` page is
 * visible only to its creator.
 *
 * When the surrounding query is already pinned to a single `creator`,
 * pass that as `creatorId` — the draft clause is then a bare
 * `{ status: 'draft' }`, included only when `viewerId === creatorId`.
 * When the query spans multiple creators, omit `creatorId` — the draft
 * clause carries its own `creator: viewerId` constraint.
 */
export function visiblePageStatusOr(viewerId: Types.ObjectId | string, creatorId?: Types.ObjectId | string): Array<Record<string, unknown>> {
  const or: Array<Record<string, unknown>> = [{ status: null }, { status: STATUS_PUBLISHED }];
  if (creatorId === undefined) {
    or.push({ status: STATUS_DRAFT, creator: viewerId });
  } else if (String(viewerId) === String(creatorId)) {
    or.push({ status: STATUS_DRAFT });
  }
  return or;
}

/**
 * `$or` grant clause for "pages readable by a given user": public and
 * legacy-null pages are always readable; restricted / specified / owner
 * pages only when the user is in `grantedUsers`; the page's creator can
 * always read it regardless of `grantedUsers` membership (kept in sync
 * with the pure `isLegacyPageGrantedFor` rule below).
 */
export function visiblePageGrantOr(userId: Types.ObjectId | string): Array<Record<string, unknown>> {
  return [
    { grant: null },
    { grant: GRANT_PUBLIC },
    { grant: GRANT_RESTRICTED, grantedUsers: userId },
    { grant: GRANT_SPECIFIED, grantedUsers: userId },
    { grant: GRANT_OWNER, grantedUsers: userId },
    { creator: userId },
  ];
}

/**
 * Match conditions for "pages authored by `creatorId` that the viewer can
 * see" — the profile "created pages" set. `findListByCreator` builds its
 * `find()` from this; callers that need an accurate *count* of the same set
 * (`GET /user/{username}` `createdPagesCount`, `GET /user/{username}/pages`
 * `total`, `GET /pages/list?user=` `total`) call it directly with the same
 * viewer instead of re-deriving the conditions inline, so the two queries can
 * never drift apart.
 *
 * On top of the viewer's own read filter, the creator listing keeps its
 * product rule: the creator's own drafts are visible only to themself
 * (`visiblePageStatusOr`). Under the legacy authority any other viewer is
 * further restricted to `GRANT_PUBLIC` rows — the creator listing never
 * exposes restricted/specified/owner pages to someone other than the creator,
 * even if the viewer is in `grantedUsers`. Under the model authority the
 * viewer's read filter is the only condition.
 */
export function creatorPageListMatch(creatorId: Types.ObjectId | string, viewer: PageViewer): Record<string, unknown> {
  const match: Record<string, unknown> = {
    creator: creatorId,
    redirectTo: null,
    $or: visiblePageStatusOr(viewer.id, creatorId),
    $and: [viewer.readFilter],
  };
  // A legacy rule only: under the model authority the read filter alone says what another user may see, and a Page
  // whose policy grants READ while its legacy grant still says OWNER is listed like any other readable Page.
  if (viewer.authority === 'legacy' && String(creatorId) !== String(viewer.id)) {
    match.grant = GRANT_PUBLIC;
  }
  return match;
}

/**
 * The path condition shared by both path listings: pages whose path starts with `path` literally, plus the
 * slash-less twin of a portal path. A page name may contain `.`, `(`, `|` and other regex metacharacters, so the
 * path is escaped: unescaped, `/a.c/` would also take in `/abc/…`, and a request's path would run as a regex in the database.
 */
function startWithPathCondition(path: string): Record<string, string | RegExp>[] {
  const pathCondition: Record<string, string | RegExp>[] = [{ path: new RegExp(`^${escapeRegExp(path)}`) }];
  if (path.match(/\/$/) && path.length > 1) {
    pathCondition.push({ path: path.substring(0, path.length - 1) });
  }
  return pathCondition;
}

/**
 * Match conditions for the pages a viewer reads under `path` — the
 * portal/path-listing set of `GET /pages/list`. `findListByStartWith` builds
 * its `find()` from this when handed a viewer, and the route counts the same
 * match for `total`, so the listing and its count share one read filter.
 * Which statuses are listed (live, or trash too) is the viewer's lifecycle.
 *
 * `opt.excludeIds` folds a `_id: $nin` clause into the SAME match `find` and
 * `count` share, for the `portalPage` / `contentPage` ids `GET /pages/list`
 * surfaces separately and drops from `pages`, so `pages.length` stays
 * accurate against `limit` at the skip/limit boundary.
 */
export function readStartWithPageListMatch(path: string, viewer: PageViewer, opt: { excludeIds?: Types.ObjectId[] } = {}): Record<string, unknown> {
  const match: Record<string, unknown> = { $and: [{ $or: startWithPathCondition(path) }, viewer.readFilter] };
  if (opt.excludeIds && opt.excludeIds.length > 0) {
    match._id = { $nin: opt.excludeIds };
  }
  return match;
}

/**
 * Match conditions for "pages starting with `path`, visible to `viewerId`"
 * under the legacy grant and status rule — the member set a path-moving
 * command (rename, subtree rename) enumerates as its input. Reading surfaces
 * use `readStartWithPageListMatch`; this one keeps its own rule so a mutation
 * never silently narrows the set of Pages it has to move.
 */
export function startWithPageListMatch(
  path: string,
  viewerId: Types.ObjectId | string,
  opt: { includeDeletedPage?: boolean; excludeIds?: Types.ObjectId[] } = {},
): Record<string, unknown> {
  const andClauses: Record<string, unknown>[] = [{ $or: startWithPathCondition(path) }];
  if (!opt.includeDeletedPage) {
    andClauses.push({ $or: visiblePageStatusOr(viewerId) });
  }
  const match: Record<string, unknown> = {
    redirectTo: null,
    $or: visiblePageGrantOr(viewerId),
    $and: andClauses,
  };
  if (opt.excludeIds && opt.excludeIds.length > 0) {
    match._id = { $nin: opt.excludeIds };
  }
  return match;
}

type IdLike = Types.ObjectId | string | null | undefined;

/**
 * The single place that decides whether a draft is hidden from a viewer
 * (RFC-0004): a non-draft is never hidden, and a draft is visible only to its
 * creator. Fails closed on a draft with no creator (legacy / imported rows) or
 * an anonymous viewer — an unattributable draft is hidden from everyone rather
 * than shown to anyone, and comparing against a missing creator must never
 * throw.
 */
export function isDraftStatusHiddenFrom(status: string | null | undefined, creatorId: IdLike, viewerId: IdLike): boolean {
  if (status !== STATUS_DRAFT) return false;
  if (creatorId == null || viewerId == null) return true;
  return String(creatorId) !== String(viewerId);
}

type UserRefLike = Types.ObjectId | string | { _id: Types.ObjectId | string } | null | undefined;

function userRefId(ref: UserRefLike): Types.ObjectId | string | null {
  if (ref == null) return null;
  return typeof ref === 'object' && '_id' in ref && ref._id != null ? ref._id : (ref as Types.ObjectId | string);
}

function userRefToString(ref: UserRefLike): string | null {
  const id = userRefId(ref);
  return id === null ? null : String(id);
}

/** The creator's id whether `creator` is a bare id or a populated user; `null` when the Page has none. */
export function pageCreatorId(page: { creator?: unknown }): Types.ObjectId | string | null {
  return userRefId(page.creator as UserRefLike);
}

/**
 * The legacy read rule as a pure function of a Page snapshot: public (or
 * legacy-null) grant, the creator, or a stored `grantedUsers` member. A
 * non-public Page is always readable by its creator even when the creator is
 * not listed in `grantedUsers` — the same rule `visiblePageGrantOr` expresses
 * as a query clause and `PageDocument#isGrantedFor` applies to a hydrated
 * document. Never throws on a missing creator.
 */
export function isLegacyPageGrantedFor(
  snapshot: { grant?: number | null; creator?: UserRefLike; grantedUsers?: readonly UserRefLike[] | null },
  actorId: Types.ObjectId | string,
): boolean {
  if (!snapshot.grant || snapshot.grant === GRANT_PUBLIC) return true;
  const actor = String(actorId);
  if (userRefToString(snapshot.creator) === actor) return true;
  return (snapshot.grantedUsers ?? []).some((granted) => userRefToString(granted) === actor);
}
