import type { PageCallerAccess, PageContentType, PageUser } from '@crowi/api-contract';
import { RESERVED_TOP_LEVEL_NAMES, USER_TAB_NAMES } from '@crowi/api-contract';
import type { InvalidateReason } from '@crowi/collab';
import Debug from 'debug';
import { Document, Model, model, Schema, Types } from 'mongoose';
import { ArtifactInternalError } from 'src/artifact/ingest';
import Crowi from 'src/crowi';
import { getActivationSnapshot } from 'src/service/page-access/activation-snapshot';
import type { PageContentCommandId } from 'src/service/page-access/page-write-registry';
import type { ProtectedWriteBaseEvidence } from 'src/service/page-access/protected-page-write';
import { findReachableRevision, populateCanonicalRevisions } from 'src/service/page-access/revision-reachability';
import type { AuthorizePageReadOptions, Decision } from 'src/service/page-authorization';
import type { PageVersionEvidence } from 'src/service/page-authorization-evaluator';
import type { AuthorizedPageReadCapture, PageViewer } from 'src/service/page-authorization-read';
import type { CommittedContentPointerWrite, PageContentWriteContext, PageCreationAuthority, TerminalPageWrite } from 'src/service/page-authorization-write';
import { type ArtifactPreWriteAccepted, PageContentTypeConflictError } from 'src/service/page-body-write';
import { allocateContentSequence } from 'src/service/page-history/content-sequence';
import { deletePageWithMode, PageCleanupIncompleteError, type PageDeletionInput } from 'src/service/page-history/deletion';
import { assertOutboxAllowsContentSave, isWellFormedPendingEntry, PageHistoryOutboxMalformedError } from 'src/service/page-history/pending-entry-shape';
import type { PageListReadScope } from 'src/service/page-list-read-scope';
import { PAGE_LIST_PAGE_SELECT, PAGE_LIST_REVISION_SELECT } from 'src/util/page-list-projection';
import { escapeRegExp } from 'src/util/regex';
import { type PopulatedUser, toISOStringOrNull, toPageUser, toStringId } from 'src/util/ts-rest-helpers';
import { type CreationReceipt, creationReceiptSchema, nullOrValue, type PageAccessTransition, pageAccessTransitionSchema } from './access-components';
import { AuthorizationModelOperationalError, ensureCollectionAndIndexes, guarded } from './authorization-model-support';
// Split into their own leaf module (feature-page-history-phase1-model) so
// `page-history-event.ts` can depend on `GRANTS` without a page.ts <->
// page-history-event.ts import cycle — see `page-grants.ts`'s doc comment
// for why the cycle matters (a `tsx`-run entry point throws a TDZ
// `ReferenceError` on it; `ts-jest` silently tolerated it). Imported (for
// this file's own use) AND re-exported below unchanged, so every existing
// `from 'src/models/page'` import site keeps working.
import { GRANT_OWNER, GRANT_PUBLIC, GRANT_RESTRICTED, GRANT_SPECIFIED, GRANTS, PAGE_GRANT_ERROR } from './page-grants';
import {
  PAGE_HISTORY_EVENT_KINDS,
  PAGE_HISTORY_EVENT_SOURCES,
  type PageHistoryEventKind,
  type PageHistoryEventSource,
  pageHistoryEventPayloadSchema,
  type StoredPageHistoryPayloadByKind,
} from './page-history-event';
import { buildPageListReadFilter } from './page-list-read-filter';
import { captureReadPageEvidence } from './page-read-evidence';
import {
  creatorPageListMatch,
  isDraftStatusHiddenFrom,
  isLegacyPageGrantedFor,
  isTransitionalPageStatus,
  PAGE_TRANSITIONAL_STATUSES,
  readStartWithPageListMatch,
  STATUS_DELETED,
  STATUS_DEPRECATED,
  STATUS_DRAFT,
  STATUS_PUBLISHED,
  STATUS_RENAMING,
  STATUS_WIP,
  STATUSES,
  startWithPageListMatch,
  visiblePageGrantOr,
  visiblePageStatusOr,
} from './page-visibility';
import { assertJointPageWriteContext, type JointPageWriteContext, jointPageBaseFilter, PageWriteBoundaryError, registerRawPageModel } from './page-write-site';
import type { PrepareRevisionOptions, PrepareRevisionPage, RevisionDocument } from './revision';
import { UserDocument } from './user';

type PageWriteService = typeof import('src/service/page-authorization-write');

/** How many Pages of the full-scan stream share one revision lookup. */
const STREAM_REVISION_BATCH = 200;

// The legacy visibility vocabulary lives in the dependency-free `page-visibility`
// leaf (the authorization facade shares it without importing this module); it is
// re-exported unchanged so every existing `from 'src/models/page'` import keeps working.
export {
  creatorPageListMatch,
  GRANT_OWNER,
  GRANT_PUBLIC,
  GRANT_RESTRICTED,
  GRANT_SPECIFIED,
  GRANTS,
  isDraftStatusHiddenFrom,
  isLegacyPageGrantedFor,
  isTransitionalPageStatus,
  PAGE_GRANT_ERROR,
  PAGE_TRANSITIONAL_STATUSES,
  PageCleanupIncompleteError,
  PageContentTypeConflictError,
  PageHistoryOutboxMalformedError,
  readStartWithPageListMatch,
  STATUS_DELETED,
  STATUS_DEPRECATED,
  STATUS_DRAFT,
  STATUS_PUBLISHED,
  STATUS_RENAMING,
  STATUS_WIP,
  STATUSES,
  startWithPageListMatch,
  visiblePageGrantOr,
  visiblePageStatusOr,
};

/**
 * A user's home page (`/user/<username>`). Its path is bound to the
 * username, so it can be neither renamed nor deleted (it is also not a
 * valid rename *destination*). Tolerates an optional trailing slash for
 * defence-in-depth. Deeper pages under the home (`/user/<name>/memo`)
 * are normal pages and are NOT matched. Shared by `isDeletableName` /
 * `isRenamableName` so the two guards never drift; mirrors the web
 * `isUserHomePath`.
 */
export const USER_HOME_PAGE_PATH = /^\/user\/[^/]+\/?$/;

/** Where a Page stored under `/trash/` returns to. */
export const revertDeletedPageName = (path: string): string => path.replace('/trash', '');

/** Builds the `Crowi:Page:NotFound` error that callers map onto a 404. */
function pageNotFoundError(): Error {
  const error = new Error('Page not found');
  error.name = 'Crowi:Page:NotFound';
  return error;
}

export const TYPE_PORTAL = 'portal';
export const TYPE_USER = 'user';
export const TYPE_PUBLIC = 'public';
export const TYPES = [TYPE_PORTAL, TYPE_USER, TYPE_PUBLIC] as const;

export interface PageDocument extends Document {
  _id: Types.ObjectId;
  path: string;
  revision: Types.ObjectId;
  // A "real" page stores `null`; a redirect stub left behind by a rename
  // stores the destination path. Nullable throughout (see `isRedirectOriginPage`
  // and the many `{ redirectTo: null }` real-page filters / creates).
  redirectTo: string | null;
  status: string;
  grant: number;
  grantedUsers: Types.ObjectId[];
  creator: Types.ObjectId;
  lastUpdateUser: Types.ObjectId;
  commentCount: number;
  extended: Record<string, any>;
  createdAt: Date;
  updatedAt: Date;
  /** v1 relation arrays, never selected; only the relation migration and the user dedup name them. */
  liker?: unknown;
  seenUsers?: unknown;
  /**
   * RFC-0003: pointer to the most recent `Revision` produced by the
   * collaborative save flow. Semantically identical to the legacy
   * `revision` field; introduced as a separate name to make the new
   * code path explicit. Phase 5 will populate it alongside `revision`
   * inside the save transaction; older pages and pages saved before
   * Phase 5 lands return `null` here and read code should fall back to
   * `revision`. The duplication is intentional during the v2.0
   * transition — see `openQuestions[0]` in the Phase 1 task file.
   */
  currentRevision?: Types.ObjectId | null;
  /**
   * RFC-0003: binary snapshot of the page's Y.Doc (output of
   * `Y.encodeStateAsUpdate`). Phase 3 reads this in `onLoadDocument`
   * to restore the doc; Phase 4's compaction writes it. `null` means
   * "no live Yjs state yet — build a fresh doc from the latest
   * revision's body". External writers that bypass Yjs MUST also
   * set this to `null` so connected clients are force-reloaded
   * (Phase 6).
   *
   * Subject to MongoDB's 16 MB BSON document cap. Phase 4's
   * compaction step keeps the snapshot bounded; Phase 1 ships
   * without a runtime size guard.
   */
  yjsState?: Buffer | null;
  /** RFC-0003: timestamp of the most recent `yjsState` checkpoint. */
  yjsCheckpointAt?: Date | null;
  /**
   * RFC-0017 Phase 1: monotonic collab lifecycle epoch. Advanced (atomically,
   * in the SAME `updateOne` as the mutation) whenever a lifecycle transition
   * durably changes what a live collab editor is attached to — rename
   * (`path`), soft delete / revert (`status`), or an external body replace
   * (`currentRevision`). A wsToken mints the page's epoch at the time it was
   * issued; `onAuthenticate` / `executeSave`'s atomic CAS / `onLoadDocument`'s
   * replay filter all compare against the CURRENT row value, so a token or a
   * materialised Y.Doc that predates a transition is refused even when the
   * legacy path/status/currentRevision-based checks would otherwise pass
   * (self-invalidation hole — see `docs/rfcs/0017-collab-invalidate-on-rename-delete.md`).
   * `default: 0` so every pre-existing row hydrates to a defined value
   * without a backfill migration being load-bearing for correctness (the
   * migration in `migration/migrations/collab-lifecycle-version.ts` is
   * additive housekeeping, not a prerequisite).
   */
  collabLifecycleVersion: number;

  /**
   * RFC-0021 §5.4 (Phase 1) — monotonic, page-local ordering counter for
   * `PageHistoryEvent`/`Revision.historySequence`. Absent (or null) reads as
   * 0: the schema deliberately has no default, because a stale hydrated Page
   * would write the default back on a later `save()` and undo a promotion.
   * The history-producing Page CAS is the sole allocator that increments it.
   */
  historySequence?: number | null;
  /** RFC-0021 §5.5a (Phase 1) — see `HistoryTracking`'s doc comment above. Absent reads as `untracked`. */
  historyTracking?: HistoryTracking | null;
  /** RFC-0021 §5.5 (Phase 1) — see `PendingHistoryEntry`'s doc comment above. */
  pendingHistoryEntry?: PendingHistoryEntry | null;
  /** RFC-0021 Phase 2c-2 — see `PageHistoryTransition`'s doc comment above. */
  historyTransition?: PageHistoryTransition | null;
  /**
   * RFC-0020 §1 — denormalized list-view hint, copied from the current
   * Revision's `contentType` on the SAME Page document write that moves
   * `revision`/`currentRevision`. Not an independent authority: a Page
   * without a `revision` pointer has no kind yet, and any hint value left
   * over on such a document must not be trusted (see
   * `PageContentTypeConflictError` / `Revision.prepareRevision`'s
   * pointer-aware resolution). Optional so pre-existing rows read as
   * `undefined`; the response serializer normalizes missing to
   * `'markdown'`.
   */
  contentType?: PageContentType;

  /**
   * Page authorization model (RFC-0026) — all four are optional and carry no
   * default, so a pre-existing row stays byte-identical until a migration or a
   * protected write sets them, and hydrating then saving a Page never writes
   * defaults back. Absent `effectiveAccessPolicyId` reads as "not migrated" and
   * is denied by the model evaluator.
   */
  /** The policy that currently governs this Page. */
  effectiveAccessPolicyId?: Types.ObjectId | null;
  /** Page-local version of the pointer / lifecycle / authorization path; absent reads as 0. */
  accessGeneration?: number | null;
  /** The stable path used to resolve authorization ancestors; kept across trash so a deleted Page stays protected by its old policy. */
  authorizationPath?: string | null;
  /** Present only while an authorization transition owns this Page; see `PageAccessTransition`. */
  accessPolicyTransition?: PageAccessTransition | null;
  /** Plugin metadata slots, keyed by the encoded plugin name; absent when no plugin has written one. */
  metadata?: Map<string, unknown>;
  /** The private receipt of a hierarchy creation (RFC-0026 C); absent on every Page created any other way. Never serialized. */
  creationReceipt?: CreationReceipt;

  // dynamic fields
  latestRevision?: Types.ObjectId;

  isPublished(): boolean;
  isDeleted(): boolean;
  isDeprecated(): boolean;
  isDraft(): boolean;
  isPublic(): boolean;
  isPortal(): boolean;
  isCreator(user: any): boolean;
  isGrantedFor(user: any): boolean;
  isLatestRevision(): boolean;
  isUpdatable(previousRevision): boolean;
  isRedirectOriginPage(): boolean;
  isUnlinkable(user: any): boolean;
  isWIP(): boolean;
  unlink(user: any): any;
  getSlackChannel(): any;
  getNotificationTargetUsers(): any;
}

/** Options for `Page.pushRevision`. */
export interface PushRevisionOptions {
  /**
   * Which registered content command this write is. Only `Page.updatePage` names one other than
   * the default: it owns the collab lifecycle (Yjs reset, epoch advance), a bare `pushRevision`
   * (a direct push) does not. A creation context always writes its seed and ignores this.
   */
  command?: PageContentCommandId;
  /**
   * When true, leave `lastUpdateUser` / `updatedAt` at their current values
   * instead of bumping them to the acting user / now. Used by body-rewrite
   * migrations so an `apply` doesn't reorder recently-updated lists or
   * overwrite a page's "last updated by" with the migration bot. legacy pages
   * whose values are null/undefined are left untouched (never set to
   * `undefined`). See `migration/runner.ts` `rewritePageBody`.
   */
  preserveTimestamps?: boolean;
  /**
   * The handler's artifact pre-write success value. An artifact Revision is
   * only accepted together with it (and a body equal to the stored one); the
   * model never runs ingest itself.
   */
  artifactPreWrite?: ArtifactPreWriteAccepted;
}

/** Options for `Page.updatePage` (4th arg). The kind of the new Revision is the context's, resolved from its base. */
export interface UpdatePageOptions {
  editVia?: string;
  preserveTimestamps?: boolean;
  /** Required (with a body equal to the one stored) when the context's kind is artifact; see `PushRevisionOptions`. */
  artifactPreWrite?: ArtifactPreWriteAccepted;
  /** The body the writer sent, when the one stored was merged from it; see `RevisionDocument.liveWriteBase`. */
  liveWriteBase?: string;
}

/** Options for `Page.createPage`. `creation` says whose creation it is; nothing else may stand in for it. */
export interface CreatePageOptions {
  creation: PageCreationAuthority;
  grant?: number;
  redirectTo?: string | null;
  allowNonExistentUserPage?: boolean;
  format?: string;
  editVia?: string;
  /** New pages default to `'markdown'`; Markdown-only writers declare it explicitly. */
  contentType?: PageContentType;
  artifactPreWrite?: ArtifactPreWriteAccepted;
  /**
   * RFC-0026 L-3: the typed adapter a joint path operation creates its redirect stub through. The stub is inserted
   * with a fixed id (so an unknown answer is read back by that id) and with its pointer and authorization path
   * initialized in the same insert: the source's original pointer and authorization path under model authority, no
   * pointer and the vacated path under legacy authority. Only with `redirectTo` and the redirect-stub system creation.
   */
  redirectStub?: { stubId: Types.ObjectId; effectiveAccessPolicyId: Types.ObjectId | null; authorizationPath: string };
}

/**
 * RFC-0026 L-1: what a trash or a restore pins when it resets the collab lineage under its own marker — the exact
 * marker at N + 1 and the content base the move's child sealed (revision, current revision and epoch, each with raw
 * presence). The reset and the epoch's base + 1 land in that one compare-and-set.
 */
export interface CollabLineageOwner {
  context: JointPageWriteContext;
}

/**
 * The journal-only cleanup after a lifecycle write whose own update already reset the checkpoint and advanced the
 * epoch: the rows of `previousEpoch` and older (and rows carrying no epoch) go; rows of a newer epoch stay.
 */
export interface CollabJournalCleanup {
  previousEpoch: number;
}

export type CreateDraftPageResult =
  | { kind: 'created'; page: PageDocument }
  /** The seed did not land (`not-applied`: the caller may remove the empty draft) or could not be judged (`indeterminate`: leave it). */
  | { kind: 'seed-failed'; pageId: Types.ObjectId; seed: 'not-applied' | 'indeterminate'; error: unknown }
  /**
   * Under page-marker-producers: the creation was accepted at its internal path and did not publish in this request.
   * The Page is never removed to compensate; its author resumes or cancels it by id.
   */
  | { kind: 'not-published'; pageId: Types.ObjectId; reason: 'pending' | 'scope-changed' | 'path-conflict' | 'cancelled'; code: string };

type StartWithListSort = { sort?: string; desc?: number; offset?: number; limit?: number; select?: string };
/** Options of a reading path listing; which statuses it lists is the viewer's lifecycle. */
export type ReadStartWithListOption = StartWithListSort & { excludeIds?: Types.ObjectId[] };
/** Options of a path-moving command's member enumeration. */
export type StartWithListOption = StartWithListSort & { includeDeletedPage?: boolean; excludeIds?: Types.ObjectId[] };

/** The read option only the direct read of one Page (`GET /pages`) passes; see `AuthorizePageReadOptions.deniedRead`. */
export type DirectPageReadOptions = Pick<AuthorizePageReadOptions, 'deniedRead'> & { onAuthorized?: AuthorizedPageReadCapture };

/** What a direct read names: a Page by id, or the live Page at a path and, optionally, one of its Revisions. */
export type ModelPageReadTarget =
  | Readonly<{ kind: 'id'; pageId: string | Types.ObjectId }>
  | Readonly<{ kind: 'path'; path: string; revisionId?: string | Types.ObjectId | null }>;

/** The Page row a direct read found, before anything has been decided about it. By id it is already populated. */
export type LocatedPageRead = Readonly<{ target: ModelPageReadTarget; page: PageDocument }>;

/** A located Page that was authorized, and which Revision the read then serves. */
export type AuthorizedLocatedPageRead = LocatedPageRead &
  Readonly<{
    revision:
      | Readonly<{ kind: 'populated' }>
      | Readonly<{ kind: 'canonical' }>
      | Readonly<{ kind: 'historical'; revisionId: Types.ObjectId; evidence: Readonly<PageVersionEvidence> }>;
  }>;

/** Options of `findChildSegments`: `projectAccess` resolves the caller's access to the output nodes' own leaf and portal ids (lowercase hex key; null is unknown). Absent, every node's access is null. */
export interface ChildSegmentOptions {
  projectAccess?: (pageIds: readonly Types.ObjectId[]) => Promise<ReadonlyMap<string, PageCallerAccess | null>>;
}

export interface PageModel extends Model<PageDocument> {
  GRANT_PUBLIC: number;
  GRANT_RESTRICTED: number;
  GRANT_SPECIFIED: number;
  GRANT_OWNER: number;
  PAGE_GRANT_ERROR: number;
  TYPE_PORTAL: string;
  TYPE_PUBLIC: string;
  TYPE_USER: string;

  populatePageData(pageData, revision?: RevisionDocument | null): Promise<PageDocument>;
  populatePageListToAnyObjects(pageIdObjectArray): any;
  updateCommentCount(page, num): any;
  hasPortalPage(path, user, revisionId?): Promise<boolean>;
  findExistingTwin(path: string, options?: { excludeId?: unknown }): Promise<PageDocument | null>;
  getGrantLabels(): any;
  normalizePath(path): any;
  getUserPagePath(user): any;
  getDeletedPageName(path): any;
  getRevertDeletedPageName(path): any;
  isDeletableName(path): any;
  isRenamableName(path): any;
  isCreatableName(name): any;
  fixToCreatableName(path): any;
  updateRevision(pageId, revisionId, cb): any;
  exists(query): any;
  findUpdatedList(offset, limit, cb): any;
  findPageById(id): Promise<PageDocument>;
  /** Storage internals of the direct reads (`findPageByIdAndGrantedUser`, `findPage`, the page view): locate, authorize, complete. */
  locatePageForRead(target: ModelPageReadTarget): Promise<LocatedPageRead | null>;
  authorizeLocatedPageRead(located: LocatedPageRead, actor: { _id: Types.ObjectId }, options?: DirectPageReadOptions): Promise<AuthorizedLocatedPageRead>;
  completeLocatedPageRead(authorized: AuthorizedLocatedPageRead): Promise<PageDocument | null>;
  /** The portal Page of a listing, located under the list scope itself; see the implementation. */
  locateListPortalForRead(
    path: string,
    revisionId: string | null,
    scope: PageListReadScope,
  ): Promise<{ kind: 'canonical'; authorized: AuthorizedLocatedPageRead } | { kind: 'historical'; located: LocatedPageRead } | null>;
  findPageByIdAndGrantedUser(id, userData, readOptions?: DirectPageReadOptions): Promise<PageDocument>;
  /**
   * RFC-0021 §16 — the read a re-entering path-moving command uses instead
   * of `findPageByIdAndGrantedUser`. See the implementation below (right
   * after `findPageByIdAndGrantedUser`) for why it exists and exactly which
   * check it drops.
   */
  findPageByIdForReentry(id, userData): Promise<PageDocument | null>;
  /**
   * feature-restricted-grant-share-banner Phase 1 — grant-on-first-access
   * (invite-link) resolution for the `IdRedirector`-only share URL. See
   * the implementation below (right after `findPageByIdAndGrantedUser`)
   * for the eligibility rule and the TOCTOU-safe atomic write.
   */
  findPageByIdForSharedLinkAccess(id, userData, accessKey: string): Promise<{ page: PageDocument; granted: boolean }>;
  findPage(path, userData, revisionId?, ignoreNotFound?, readOptions?: DirectPageReadOptions): Promise<PageDocument | null>;
  findPageByPath(path): Promise<PageDocument>;
  isExistByPath(path): any;
  isExistById(id): any;
  isNonExistentUserPage(path: string): Promise<boolean>;
  isNonExistentUserTrashPage(path: string): Promise<boolean>;
  findListByPageIds(ids, options, viewer?: PageViewer): any;
  findPagesByIds(ids, options?: { select?: string }): any;
  findListByCreator(user: { _id: Types.ObjectId }, option: { limit?: number; offset?: number; select?: string }, viewer: PageViewer): Promise<PageDocument[]>;
  getStreamOfFindAll(options?): any;
  /** A reading surface passes the viewer it resolved; a path-moving command's member enumeration passes the user. */
  /** The root / whole-wiki listing: the viewer's read filter, a literal path prefix and the excluded Pages, with its count. See the implementation. */
  findReadableList(
    viewer: PageViewer,
    options: Required<Pick<ReadStartWithListOption, 'limit' | 'offset' | 'sort'>> & { desc: 1 | -1 } & Pick<ReadStartWithListOption, 'excludeIds'> & {
        prefix?: string;
      },
  ): Promise<{ rawPages: PageDocument[]; total: number }>;
  findListByStartWith(path: string, viewer: PageViewer, option: ReadStartWithListOption): Promise<PageDocument[]>;
  findListByStartWith(path: string, userData: UserDocument, option: StartWithListOption): Promise<PageDocument[]>;
  findChildrenByPath(path: string, viewer: PageViewer, option?: ReadStartWithListOption): Promise<PageDocument[]>;
  /**
   * `GET /user/{username}/subpages` — path-rooted, fully recursive listing
   * under `prefix` (e.g. `/user/alice/`), self excluded. See the
   * implementation below (right after `findChildrenByPath`) for the
   * self-exclusion rationale and the count/items query-sharing contract.
   */
  findSubpagesByUserNamespace(
    prefix: string,
    viewer: PageViewer,
    options: { limit: number; offset: number },
  ): Promise<{ rawPages: PageDocument[]; total: number }>;
  findChildSegments(
    path: string,
    viewer: PageViewer,
    depth?: number,
    options?: ChildSegmentOptions,
  ): Promise<
    Array<{
      segment: string;
      path: string;
      isPage: boolean;
      hasPortal: boolean;
      contentType?: PageContentType;
      count: number;
      lastUpdatedAt: string | null;
      updater: PageUser | null;
      pageAccess: PageCallerAccess | null;
      portalAccess: PageCallerAccess | null;
    }>
  >;
  findUnfurlablePages(type, array, grants?: number[]): any;
  findUnfurlablePagesByIds(ids): any;
  findUnfurlablePagesByPaths(paths): any;
  updatePageProperty(page, updateData, options?: { advanceEpoch?: boolean }): any;
  /**
   * RFC-0021 Phase 2c-2a — exposed as statics so the path-moving commands can
   * run them. Both close over `crowi`, so lifting them to module scope would
   * mean threading it through by hand; the command services already hold the
   * Page model, so reaching them here costs nothing.
   */
  invalidateLiveCollabDoc(pageId: Types.ObjectId | string, reason?: InvalidateReason): void;
  /** Journal-only: never writes the Page. `'cleaned'`, or `'cleanup-failed'` (best-effort; the TTL sweeps the rest). */
  purgeCollabLineage(pageId: Types.ObjectId | string, cleanup: CollabJournalCleanup): Promise<'cleaned' | 'cleanup-failed'>;
  purgeCollabLineage(pageId: Types.ObjectId | string, owner: CollabLineageOwner): Promise<'written' | 'zero-match'>;
  pushRevision(context: PageContentWriteContext, newRevision: RevisionDocument, options?: PushRevisionOptions): Promise<CommittedContentPointerWrite>;
  /** The Page an accepted content write returns: its base row, the exact command set it sent and the Revision it saved. */
  snapshotCommittedWrite(committed: CommittedContentPointerWrite): Promise<PageDocument>;
  createPage(path: string, body: string, user: UserDocument | null, options: CreatePageOptions): Promise<PageDocument>;
  createDraftPage(path: string, initialBody: string, user: UserDocument): Promise<CreateDraftPageResult>;
  updatePage(context: PageContentWriteContext, body: string, user: UserDocument, options?: UpdatePageOptions): Promise<PageDocument>;
  completelyDeletePage(pageData: PageDocument, user: UserDocument | null | undefined, options: PageRemovalInvalidationOption): Promise<PageDocument>;
  removePage(pageData: PageDocument, options: PageRemovalInvalidationOption): any;
  removePageById(pageId, options: PageRemovalInvalidationOption): any;
  removePageByPath(pagePath, options: PageRemovalInvalidationOption): any;
  removeRedirectOriginPageByPath(pagePath, deletion: Pick<PageDeletionInput, 'actor' | 'mode'>): any;
  rename(pageData, newPagePath, user, options: RenameOptions): any;
  getPathMap(paths, search, replace): any;
  checkPagesRenamable(paths, user): any;
  allPageCount(): any;
}

/**
 * RFC-0017 Phase 1 §D7/§D9 — typed lifecycle invalidation contracts.
 *
 * `mode` controls ONLY the best-effort `crowi:force-reload` prompt
 * (`invalidateLiveCollabDoc`); the `collabLifecycleVersion` epoch advance is
 * unconditional on every call that durably changes `path` / `status` /
 * removes the row — `skip` exists so internal repair steps (soft-delete's
 * `/trash/` rename, `revertDeletedPage`'s internal restoration rename /
 * redirect-origin cleanup, user-page activation) don't spam a prompt for a
 * transition the acting user didn't request, while the epoch still moves so
 * a stale live editor is still write-guarded.
 */
export type PageLifecycleInvalidation =
  | { mode: 'emit'; reason: 'page-renamed' }
  | { mode: 'skip'; reason: 'internal-repair' | 'user-activation' | 'revert-deleted' };

export type PageRemovalInvalidation =
  | { mode: 'emit'; reason: 'page-deleted'; target: 'live-page' }
  | { mode: 'skip'; reason: 'revert-deleted' | 'internal-cleanup' };

/** `Page.rename` 4th-arg options, extended with the optional invalidation override. */
export interface RenameOptions {
  preserveUpdatedAt?: boolean;
  invalidation?: PageLifecycleInvalidation;
}

/**
 * `Page.completelyDeletePage` / `removePage*` deletion options. Invalidation
 * retains its wrapper-specific default, while deletion intent and actor are
 * mandatory so no caller can silently select a non-recording mode.
 */
export interface PageRemovalInvalidationOption {
  invalidation?: PageRemovalInvalidation;
  deletion: Pick<PageDeletionInput, 'actor' | 'mode'>;
}

/** Accumulator for `completelyDeletePage`'s outer sibling-step aggregation (see `PageCleanupIncompleteError`'s doc comment). */
type CleanupFailures = { steps: string[]; causes: unknown[] };

/** Runs one sibling cleanup step, recording `step` + the error into `failures` on failure instead of throwing — the caller keeps going to the next step either way. */
async function attemptCleanupStep(failures: CleanupFailures, step: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    failures.steps.push(step);
    failures.causes.push(err);
  }
}

/** Throws the aggregated `PageCleanupIncompleteError` if any step recorded into `failures`; no-op otherwise. */
function throwIfCleanupIncomplete(pageId: Types.ObjectId, failures: CleanupFailures): void {
  if (failures.steps.length > 0) {
    throw new PageCleanupIncompleteError(pageId, failures.steps, { cause: failures.causes.length === 1 ? failures.causes[0] : failures.causes });
  }
}

/** RFC-0017 Phase 1 §D8 — `renameTree` allSettled-style outcome. */
export interface RenameTreeResult {
  /** The pre-rename `PageDocument`s that renamed successfully. */
  successes: PageDocument[];
  /** Per-path failures — a subtree rename never rolls back a partial success. */
  failures: { oldPath: string; error: string }[];
}

/**
 * RFC-0021 §5.5a — durable per-Page history tracking state. New Pages are
 * created `untracked`; no writer promotes one until content is first saved
 * on it. `allocateContentSequence` (`service/page-history/content-
 * sequence.ts`), called from every content writer after its pointer write
 * commits, promotes a Page to `ready` (with an atomically-written
 * `trackingStartedAt`) the first time content is saved on it — new or
 * pre-existing alike. Only that allocator, or the (not-yet-implemented)
 * migration CAS, may move a Page through `migrating` to `ready`. Every
 * history-producing writer requires `state: 'ready'` — see
 * `service/page-history/tracking-gate.ts`.
 */
export type HistoryTrackingState = 'untracked' | 'migrating' | 'ready';

export interface HistoryTracking {
  state?: HistoryTrackingState | null;
  trackingStartedAt?: Date | null;
  migrationOwner?: string | null;
  migrationLeaseUntil?: Date | null;
}

/**
 * RFC-0021 Phase 2c-2 — which command currently owns this Page's path-moving
 * transition, or absent when none does.
 *
 * This field IS the mutual exclusion: the entering CAS pins it null and writes
 * its own `operationId`, the leaving CAS pins that same `operationId` and puts
 * it back to null. A second command therefore cannot enter a Page that is
 * already mid-transition, and a resumed execution can tell "my transition" from
 * "someone else's" without a second document to keep in sync.
 *
 * `kind` records which command it is, so recovery knows what to finish rather
 * than inferring it from the paths.
 */
export interface PageHistoryTransition {
  operationId: string;
  kind: string;
}

/**
 * RFC-0021 §5.5 (Phase 1) — the bounded, single-slot Page outbox. Absent or
 * exactly one entry; never an array (RFC: "It is not an embedded history
 * array" — this is what gives the Page document a hard size bound and a
 * per-Page serialization point). Every history-producing command must drain
 * an existing entry (`service/page-history/materialize.ts`) before
 * attempting another Page CAS.
 *
 * `entryId` (RFC §5.5, revised — "設計の主な判断": "outbox の drain は entryId 1
 * フィールドだけで一致を見る") is generated when an entry is placed into the slot
 * — BEFORE the Page CAS that writes it, mirroring the same "the id must exist
 * before the write it identifies" timing principle `PageHistoryOperation`'s
 * `Idempotency-Key` follows — and is the ONLY field `drainPendingHistoryEntry`
 * matches on to clear the slot. It is deliberately a SEPARATE field from
 * `page_event`'s own `event._id` (that one is the materialization idempotency
 * key for `PageHistoryEvent` — RFC §5.3 — a different concern): every variant
 * carries `entryId`, including the two Revision-pointer variants that have no
 * `event` at all. Content-based matching (comparing the entry's OTHER fields)
 * was deliberately rejected — a native driver can inject fields outside this
 * schema's declared vocabulary, so any content-based identity check can only
 * ever cover a fixed, incomplete set of "known" fields; an opaque id sidesteps
 * the question entirely.
 *
 * Phase 1 ships no writer that ever populates this field — it exists so
 * `service/page-history/materialize.ts` and `repair.ts` have a real shape
 * to drain/repair ahead of Phase 2's command cutover, and so their
 * failure-injection tests (RFC §16.1's "failure injection before enabling
 * writers") have something to fail-inject against.
 */
export type PendingHistoryEntry =
  | {
      entryId: Types.ObjectId;
      type: 'page_event';
      event: {
        _id: Types.ObjectId;
        page: Types.ObjectId;
        sequence: number;
        kind: PageHistoryEventKind;
        actor: Types.ObjectId | null;
        occurredAt: Date;
        operationId: string;
        source: PageHistoryEventSource;
        payload: StoredPageHistoryPayloadByKind[PageHistoryEventKind];
      };
    }
  | {
      entryId: Types.ObjectId;
      type: 'content_revision';
      revisionId: Types.ObjectId;
      sequence: number;
      occurredAt: Date;
      operationId: string;
    }
  | {
      entryId: Types.ObjectId;
      type: 'migration_revision';
      revisionId: Types.ObjectId;
      sequence: number;
      migrationOwner: string;
    };

/**
 * RFC-0021 §5.5a — nested `historyTracking` schema. No field has a default
 * and `state` is not required: a default hydrated onto a stale Page document
 * is written back by that document's next `save()`, which would demote a
 * Page another request already promoted. Absent `state` (or the whole
 * subdocument) reads as `untracked`; `allocateContentSequence` moves a Page
 * to `ready` via a conditional `findOneAndUpdate`.
 */
const historyTrackingSchema = new Schema<HistoryTracking>(
  {
    state: { type: String, enum: ['untracked', 'migrating', 'ready'] },
    trackingStartedAt: { type: Date },
    migrationOwner: { type: String },
    migrationLeaseUntil: { type: Date },
  },
  { _id: false },
);

/**
 * RFC-0021 §5.5 — the `page_event` outbox variant mirrors the full
 * `PageHistoryEvent` envelope ahead of materialization. Per RFC §5.3,
 * "`_id` is generated before the Page CAS and copied into the outbox" — this
 * subdocument's own `_id` IS that pre-generated id, explicitly assigned by the
 * caller, and `service/page-history/materialize.ts` reuses it verbatim as the
 * materialized `PageHistoryEvent._id` (the idempotency key). It is declared
 * without a default so that a stored value that is not an ObjectId hydrates
 * as absent instead of being silently replaced by a freshly generated id,
 * which would let the entry look well formed and materialize under an id
 * nobody chose.
 */
const pendingHistoryEventMirrorSchema = new Schema({
  _id: { type: Schema.Types.ObjectId, required: true },
  page: { type: Schema.Types.ObjectId, ref: 'Page', required: true },
  sequence: { type: Number, required: true },
  kind: { type: String, enum: PAGE_HISTORY_EVENT_KINDS, required: true },
  actor: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  occurredAt: { type: Date, required: true },
  operationId: { type: String, required: true },
  source: { type: String, enum: PAGE_HISTORY_EVENT_SOURCES, required: true },
  payload: { type: pageHistoryEventPayloadSchema, required: true },
});

/**
 * RFC-0021 §5.5 — the bounded, single-slot outbox. See `PendingHistoryEntry`
 * above for the 3-variant union this mirrors. No Page write ever stores more
 * than one of these (it is a single embedded subdocument path, not an
 * array) — `service/page-history/materialize.ts`'s `drainPendingHistoryEntry`
 * clears it with a CAS matched ONLY on `entryId` (see `PendingHistoryEntry`'s
 * doc comment above) after materialization.
 */
/** RFC-0021 Phase 2c-2 — see `PageHistoryTransition`'s doc comment above. */
const historyTransitionSchema = new Schema<PageHistoryTransition>(
  {
    operationId: { type: String, required: true },
    kind: { type: String, required: true },
  },
  { _id: false },
);

const pendingHistoryEntrySchema = new Schema(
  {
    entryId: { type: Schema.Types.ObjectId, required: true },
    type: { type: String, enum: ['page_event', 'content_revision', 'migration_revision'], required: true },
    event: { type: pendingHistoryEventMirrorSchema },
    revisionId: { type: Schema.Types.ObjectId, ref: 'Revision' },
    sequence: { type: Number },
    occurredAt: { type: Date },
    operationId: { type: String },
    migrationOwner: { type: String },
  },
  { _id: false },
);

/**
 * Per-variant shape validation (RFC §5.5 / codex review attempt 2 — "a
 * single subdocument without per-variant required/forbidden field
 * constraints [...] can pass schema validation, leading to materializer
 * crashes"). The rule itself lives in `service/page-history/pending-entry-shape.ts`,
 * shared with the content writer and the outbox drain.
 *
 * IMPORTANT scope note: this only fires on the `Page.prototype.save()` /
 * `.validate()` path. Every real outbox claim in this codebase writes
 * `pendingHistoryEntry` via a raw `updateOne`/`findOneAndUpdate`, which mongoose
 * does not run document middleware against — so this hook is defense-in-depth
 * for a `.save()`-based writer, NOT the enforcement the drain and
 * `Page.pushRevision` depend on.
 */
pendingHistoryEntrySchema.pre('validate', function () {
  if (!isWellFormedPendingEntry(this)) {
    this.invalidate('type', `pendingHistoryEntry is not well formed for type "${this.type}"`);
  }
});

// The shared predicate reads the creator's id instead of calling `isCreator`,
// which throws on a missing creator.
/**
 * The three indexes of the creation receipt (C-4c): the prepared-only request identity (unique, so a concurrent
 * duplicate of one request inserts once), the region scan of prepared creations by requested path, and the prepared
 * sweep cursor. Published and cancelled receipts leave the partial indexes. Declared once for the schema and the
 * boot-time verification.
 */
const CREATION_RECEIPT_INDEXES = [
  {
    key: { 'creationReceipt.actorKey': 1, 'creationReceipt.command': 1, 'creationReceipt.requestedPath': 1, 'creationReceipt.fingerprint': 1 },
    unique: true,
    partialFilterExpression: { 'creationReceipt.actorKey': { $type: 'string' }, 'creationReceipt.state': 'prepared' },
  },
  {
    key: { 'creationReceipt.state': 1, 'creationReceipt.requestedPath': 1, _id: 1 },
    unique: false,
    partialFilterExpression: { 'creationReceipt.state': 'prepared' },
  },
  {
    key: { 'creationReceipt.state': 1, _id: 1 },
    unique: false,
    partialFilterExpression: { 'creationReceipt.state': 'prepared' },
  },
] as const satisfies readonly { key: Record<string, 1>; unique: boolean; partialFilterExpression: Record<string, unknown> }[];

export default (crowi: Crowi) => {
  const debug = Debug('crowi:models:page');
  const pageEvent = crowi.event('Page');

  /**
   * feature-editor-preview-reliability G1, generalised by RFC-0017 Phase 1 —
   * drive the in-process collab external-edit invalidator after a lifecycle
   * write commits. Fire-and-forget: the invalidator is itself best-effort
   * and never throws, but we still guard the call so an absent attachment
   * (CLI / tests / boot not yet finished) or a synchronous throw can never
   * bubble into the write. `reason` defaults to `'page-body-replaced'` (the
   * original G1 external-body-edit caller); rename/delete pass
   * `'page-renamed'` / `'page-deleted'` so the client's force-reload dialog
   * can eventually show a reason-specific copy (Phase 3, out of scope here).
   *
   * Multi-instance / out-of-process is out of scope (RFC-0003 §5b): the
   * handle only reaches docs live in THIS api process. A live doc on another
   * replica needs future Redis pub/sub — documented in the realtime-collab
   * operations doc. This is prompt-transport ONLY: correctness against a
   * stale editor is the `collabLifecycleVersion` epoch (RFC-0017 §4),
   * enforced independently of whether this call ever reaches a live doc.
   */
  function invalidateLiveCollabDoc(pageId: Types.ObjectId | string, reason: InvalidateReason = 'page-body-replaced'): void {
    const attachment = crowi.collabAttachment;
    if (!attachment) return;
    void attachment.invalidatePages([String(pageId)], reason).catch((err: unknown) => {
      debug('collab invalidatePages failed for page %s: %s', String(pageId), (err as Error)?.message ?? err);
    });
  }

  /**
   * The collab lineage cleanup of a lifecycle transition, in one of two forms.
   *
   *  - The owner form (a joint trash / restore): the Y.Doc reset and the epoch's sealed base + 1 in one
   *    compare-and-set pinned to the owning marker and the content base; then only the captured epoch's rows go, so an
   *    append that already carries the new epoch survives.
   *  - The journal-only form: the caller's own write already reset the checkpoint and advanced the epoch, so this
   *    never writes the Page — it removes the journal rows of `previousEpoch` and older (and rows with no epoch). A row
   *    of a newer epoch, and any checkpoint, is left alone. Best-effort: the TTL sweeps what a failure leaves.
   */
  async function purgeCollabLineage(
    pageId: Types.ObjectId | string,
    scope: CollabLineageOwner | CollabJournalCleanup,
  ): Promise<'written' | 'zero-match' | 'cleaned' | 'cleanup-failed'> {
    const PageYjsUpdate = crowi.model('PageYjsUpdate');
    if ('previousEpoch' in scope) {
      try {
        await PageYjsUpdate.deleteMany({
          pageId,
          $or: [{ collabLifecycleVersion: { $lte: scope.previousEpoch } }, { collabLifecycleVersion: { $exists: false } }],
        }).exec();
        return 'cleaned';
      } catch (err) {
        debug('purgeCollabLineage cleanup failed for page %s: %s', String(pageId), (err as Error)?.message ?? err);
        return 'cleanup-failed';
      }
    }
    assertJointPageWriteContext(scope.context);
    const base = nullOrValue(scope.context.source.collabLifecycleVersion) ?? 0;
    const written = await Page.updateOne(jointPageBaseFilter(scope.context), {
      $set: { yjsState: null, yjsCheckpointAt: null, collabLifecycleVersion: base + 1 },
    }).exec();
    if (written.matchedCount === 1) {
      await PageYjsUpdate.deleteMany({
        pageId: scope.context.pageId,
        $or: [{ collabLifecycleVersion: { $lte: base } }, { collabLifecycleVersion: { $exists: false } }],
      }).exec();
    }
    return written.matchedCount === 1 ? 'written' : 'zero-match';
  }

  /**
   * RFC-0017 Phase 1 §D7/§D9 — the shared `mode === 'emit'` guard used by
   * `rename` / `completelyDeletePage` / `removePage`: fire the reload prompt
   * only when the caller's typed invalidation opted in, `skip` is a no-op.
   */
  function emitInvalidationIfRequested(pageId: Types.ObjectId | string, invalidation: PageLifecycleInvalidation | PageRemovalInvalidation): void {
    if (invalidation.mode === 'emit') {
      invalidateLiveCollabDoc(pageId, invalidation.reason);
    }
  }

  function isPortalPath(path) {
    return path.endsWith('/');
  }

  function addTrailingSlash(path) {
    return path.endsWith('/') ? path : `${path}/`;
  }

  function removeTrailingSlash(string) {
    return string.endsWith('/') ? string.substring(0, string.length - 1) : string;
  }

  const pageSchema = new Schema<PageDocument, PageModel>(
    {
      path: { type: String, required: true, index: true, unique: true },
      revision: { type: Schema.Types.ObjectId, ref: 'Revision' },
      redirectTo: { type: String, index: true },
      status: { type: String, default: STATUS_PUBLISHED, index: true },
      grant: { type: Number, default: GRANT_PUBLIC, index: true },
      grantedUsers: [{ type: Schema.Types.ObjectId, ref: 'User' }],
      creator: { type: Schema.Types.ObjectId, ref: 'User', index: true },
      // lastUpdateUser: this schema is from 1.5.x (by deletion feature), and null is default.
      // the last update user on the screen is by revesion.author for B.C.
      lastUpdateUser: { type: Schema.Types.ObjectId, ref: 'User', index: true },
      commentCount: { type: Number, default: 0 },
      extended: {
        type: String,
        default: {},
        get: function (data): Record<string, any> {
          try {
            const parsed = JSON.parse(data);

            // for fixing data wile bugging.
            // the data could be '"{}"' (parsed as '{}' so the data should be converted to empty object
            if (typeof parsed === 'string' && parsed === '{}') {
              return {};
            }
            return parsed;
          } catch (e) {
            return data;
          }
        },
        set: function (data: Record<string, any>) {
          return JSON.stringify(data);
        },
      },
      createdAt: { type: Date, default: Date.now },
      updatedAt: Date,
      // RFC-0003: pointer to the latest collaborative-save `Revision`.
      // Co-exists with `revision` during the v2.0 transition; the
      // legacy field stays the source of truth until Phase 5 lands
      // the dual-write inside the save transaction.
      currentRevision: { type: Schema.Types.ObjectId, ref: 'Revision', default: null },
      // RFC-0003: binary Y.Doc snapshot. Hocuspocus checkpoints into
      // this field (Phase 4); `onLoadDocument` (Phase 3) reads it.
      // `null` means "no live Yjs state — rebuild from `body`".
      yjsState: { type: Buffer, default: null, select: false },
      // RFC-0003: timestamp anchor for the most recent `yjsState`
      // checkpoint. Driven by the compaction loop (Phase 4).
      yjsCheckpointAt: { type: Date, default: null },
      // RFC-0017 Phase 1: monotonic collab lifecycle epoch. See the
      // `PageDocument` interface field doc above for the full contract.
      // No index — advanced on every lifecycle write but never queried by
      // value (only compared against a per-request expected value), so an
      // index would only add write overhead.
      collabLifecycleVersion: { type: Number, default: 0, required: false },
      // RFC-0021 §5.4 — page-local history ordering counter. No default and
      // no index: absent reads as 0, and a default would be written back by
      // a stale hydrated Page's later `save()`, undoing a promotion.
      historySequence: { type: Number, required: false },
      // RFC-0021 §5.5a. No default for the same reason; absent reads as
      // `untracked`. See `historyTrackingSchema`'s doc comment.
      historyTracking: { type: historyTrackingSchema },
      // RFC-0021 §5.5 (Phase 1) — no default: absent means "empty outbox",
      // and Mongo's `{ pendingHistoryEntry: null }` filter matches both
      // "absent" and "explicitly null" for the CAS-based claim/drain queries.
      pendingHistoryEntry: { type: pendingHistoryEntrySchema },
      // RFC-0021 Phase 2c-2 — no default, for the same reason as
      // `pendingHistoryEntry`: absent means "no transition", and the entering
      // CAS pins `{ historyTransition: null }`, which Mongo matches against
      // both absent and explicitly-null. A default would also make every
      // legacy Page write the field back on its next unrelated `save()`.
      historyTransition: { type: historyTransitionSchema },
      // RFC-0020 §1 — denormalized list-view hint. `required: false` /
      // no default so pre-existing rows and pointerless Pages keep
      // reading as `undefined` on disk; see the `PageDocument` interface
      // field doc above for the full authority contract.
      contentType: { type: String, enum: ['markdown', 'artifact'], required: false },
      // RFC-0026 authorization fields. `default: undefined` on all four keeps an
      // existing row's on-disk shape untouched and stops a hydrated document's
      // `save()` from writing defaults back.
      effectiveAccessPolicyId: { type: Schema.Types.ObjectId, ref: 'PageAccessPolicy', default: undefined },
      accessGeneration: { type: Number, default: undefined },
      authorizationPath: { type: String, default: undefined },
      accessPolicyTransition: { type: pageAccessTransitionSchema, default: undefined },
      // Plugin metadata: one slot per loaded plugin, keyed by the base64url of its package name and written only by
      // the plugin metadata commands. `default: undefined` keeps every row without metadata free of the field.
      metadata: { type: Map, of: Schema.Types.Mixed, default: undefined },
      // RFC-0026 C: written only by the hierarchy creation writers. `default: undefined` keeps every other Page free of it.
      creationReceipt: { type: creationReceiptSchema, default: undefined },
      // The v1 relation arrays the relation migration copies out and removes, and the user dedup rewrites while they
      // remain. Declared only so those two maintenance writers can name them (an undeclared path is dropped from an
      // update); untyped so a malformed legacy value is compared as stored, never loaded and never defaulted.
      liker: { type: Schema.Types.Mixed, default: undefined, select: false },
      seenUsers: { type: Schema.Types.Mixed, default: undefined, select: false },
    },
    {
      toJSON: { getters: true },
      toObject: { getters: true },
      // Neither the collection nor its indexes are built at model compile time:
      // `ensurePageIndexes`, run by the access-policy bootstrap boot step, is the
      // only place that creates them, so an option conflict stops boot in a
      // controlled way instead of surfacing as a swallowed index event.
      autoIndex: false,
      autoCreate: false,
    },
  );

  // RFC-0004: backs `GET /api/pages/drafts` — `find({ creator, status })`
  // sorted by `createdAt` desc. Without it the listing scans a single-field
  // index then sorts in memory.
  pageSchema.index({ creator: 1, status: 1, createdAt: -1 });
  // The page list's default order: without it a listing of the root sorts every page in memory.
  pageSchema.index({ updatedAt: -1 });
  // RFC-0026: resolve "which Pages sit under this policy" and "which Pages sit
  // under this authorization path" without a collection scan.
  pageSchema.index({ effectiveAccessPolicyId: 1, status: 1 });
  pageSchema.index({ authorizationPath: 1, status: 1 });
  // Operational marker scan. Partial and non-unique: only a Page that carries a
  // transition marker enters it, and nothing semantic depends on it being unique.
  pageSchema.index(
    { 'accessPolicyTransition.operationId': 1, _id: 1 },
    { partialFilterExpression: { 'accessPolicyTransition.operationId': { $exists: true } } },
  );
  for (const spec of CREATION_RECEIPT_INDEXES) pageSchema.index(spec.key, { unique: spec.unique, partialFilterExpression: spec.partialFilterExpression });

  // Every hydrated Page keeps the read evidence of the raw row it came from, before casting, defaults or
  // population reshape its fields; a read-level authorization of that document decides on this evidence.
  pageSchema.pre('init', function (raw: Record<string, unknown>) {
    captureReadPageEvidence(this, raw);
  });

  pageEvent.on('create', pageEvent.onCreate);
  pageEvent.on('update', pageEvent.onUpdate);
  pageEvent.on('delete', pageEvent.onDelete);

  pageSchema.methods.isWIP = function () {
    return this.status === STATUS_WIP;
  };

  pageSchema.methods.isPublished = function () {
    // null: this is for B.C.
    return this.status === null || this.status === STATUS_PUBLISHED;
  };

  pageSchema.methods.isDeleted = function () {
    return this.status === STATUS_DELETED;
  };

  pageSchema.methods.isDeprecated = function () {
    return this.status === STATUS_DEPRECATED;
  };

  pageSchema.methods.isDraft = function () {
    return this.status === STATUS_DRAFT;
  };

  pageSchema.methods.isPublic = function () {
    if (!this.grant || this.grant == GRANT_PUBLIC) {
      return true;
    }

    return false;
  };

  pageSchema.methods.isPortal = function () {
    return isPortalPath(this.path);
  };

  pageSchema.methods.isCreator = function (userData) {
    if (this.populated('creator') && (this.creator as any as UserDocument)._id.toString() === userData._id.toString()) {
      return true;
    } else if (this.creator.toString() === userData._id.toString()) {
      return true;
    }

    return false;
  };

  pageSchema.methods.isGrantedFor = function (userData) {
    if (this.isPublic() || this.isCreator(userData)) {
      return true;
    }

    // Value-compare via `.equals()` (same pattern as `isSeenUser` below)
    // instead of `indexOf`, which is a reference/primitive comparison and
    // can misjudge populated arrays or non-identical ObjectId instances.
    // Unlike `isSeenUser`, no cast is needed here: `grantedUsers` is typed
    // as `Types.ObjectId[]`, and `Types.ObjectId` already exposes
    // `.equals()` — it also works correctly if the array happens to hold
    // populated `UserDocument`s, since Mongoose's `Document.prototype.equals`
    // delegates to the same `_id.equals()` comparison.
    return this.grantedUsers.some((granted) => granted.equals(userData._id));
  };

  pageSchema.methods.isLatestRevision = function () {
    // populate されていなくて判断できない
    if (!this.latestRevision || !this.revision) {
      return true;
    }

    return this.latestRevision == ((this.revision as any as RevisionDocument)._id.toString() as any);
  };

  pageSchema.methods.isUpdatable = function (previousRevision) {
    const revision = this.latestRevision || this.revision;
    if (revision != previousRevision) {
      return false;
    }
    return true;
  };

  pageSchema.methods.isRedirectOriginPage = function () {
    return this.redirectTo !== null;
  };

  pageSchema.methods.isUnlinkable = function (userData) {
    return this.isRedirectOriginPage() && this.isGrantedFor(userData);
  };

  // Unlink: Remove redirect origin page
  pageSchema.methods.unlink = async function (userData) {
    if (this.isUnlinkable(userData)) {
      debug('Unlink page', this._id, this.path);
      try {
        const redirectPage = await Page.removePageById(this._id, { deletion: { mode: 'redirect_stub_cleanup', actor: null } });
        debug('Redirect Page deleted', redirectPage.path);
      } catch (err: any) {
        debug('Error occured while get setting', err, err.stack);
        throw new Error(`Failed to delete redirect page (${this.path}).`);
      }
    } else {
      throw new Error('Page is not unlinkable');
    }
  };

  pageSchema.methods.getSlackChannel = function () {
    const extended = this.get('extended');
    if (!extended) {
      return '';
    }

    return extended.slack || '';
  };

  /**
   * Populate a Page for a response: its users, and its `revision`. Without `revision` the Page's own canonical
   * pointer is populated — never a row naming another Page, and a staged one only when its stage names this Page. A reader
   * that serves a caller-named Revision resolves it itself, under the evidence it was authorized on, and passes the
   * resolved document here; this static never looks a caller-named id up.
   */
  pageSchema.statics.populatePageData = async function (pageData: PageDocument, revision?: RevisionDocument | null) {
    // `pageData.revision` can already be a live/populated Revision *Document* here — e.g. when `pageData` itself is
    // the result of a prior populatePageData() call — rather than a bare `ObjectId`. Capture only its `_id` into
    // `latestRevision`, so `latestRevision` and `revision` never share one reference.
    const currentRevision = pageData.revision as unknown as RevisionDocument | Types.ObjectId | undefined;
    pageData.latestRevision = currentRevision instanceof Types.ObjectId ? currentRevision : currentRevision?._id;

    const populateUsers = () =>
      pageData.populate([
        { path: 'lastUpdateUser', model: 'User' },
        { path: 'creator', model: 'User' },
      ]);
    if (revision) {
      await populateUsers();
      pageData.revision = revision as unknown as Types.ObjectId;
      return pageData;
    }
    // The Revision read runs against a separate carrier so only the user populate writes to `pageData` while both are
    // in flight; the result is assigned back once both have settled.
    const carrier = { _id: pageData._id, revision: pageData.revision as unknown };
    await Promise.all([populateUsers(), populateCanonicalRevisions(crowi, [carrier], { author: true })]);
    pageData.revision = carrier.revision as Types.ObjectId;
    return pageData;
  };

  pageSchema.statics.populatePageListToAnyObjects = async function (pageIdObjectArray) {
    const pageIdMappings = {};
    const pageIds = pageIdObjectArray.map(function (page, idx) {
      if (!page._id) {
        throw new Error('Pass the arg of populatePageListToAnyObjects() must have _id on each element.');
      }

      pageIdMappings[String(page._id)] = idx;
      return page._id;
    });

    const pages = await Page.findListByPageIds(pageIds, { limit: 100 }); // limit => if the pagIds is greater than 100, ignore

    for (const p of pages) {
      Object.assign(pageIdObjectArray[pageIdMappings[String(p._id)]], p._doc);
    }

    return pageIdObjectArray;
  };

  /** The comment-count command: exactly `$set { commentCount }`, with nothing about authorization or content. */
  pageSchema.statics.updateCommentCount = function (page, num) {
    // Executed here: a Query handed back through the boundary view would be refused as a write once awaited.
    return Page.updateOne({ _id: page }, { $set: { commentCount: num } }).exec();
  };

  pageSchema.statics.hasPortalPage = async function (path, user, revisionId) {
    try {
      const page = await Page.findPage(path, user, revisionId);
      return !!page;
    } catch (err) {
      return false;
    }
  };

  /**
   * The portal / content Page `GET /pages/list` shows beside the listing, located under the scope the list itself runs
   * under (any lifecycle): a Page the scope cannot list, and a redirect stub, come back as `null` exactly like an absent
   * one. The exact Page is fetched once. With no usable revision id the listing condition that fetched it is the
   * authorization for the current version, so a point decision is not asked again (it could differ from the list's
   * own snapshot); a requested revision is returned as a located Page the caller must authorize as version evidence
   * (`authorizeLocatedPageRead`) before `completeLocatedPageRead` reads it, so it must belong to the Page and be
   * reachable (DC-5). An unusable revision id shows the current version.
   */
  pageSchema.statics.locateListPortalForRead = async function (path: string, revisionId: string | null, scope: PageListReadScope) {
    if (scope.lifecycle !== 'any') throw new Error('the portal is located under an any-lifecycle list scope');
    const page = await Page.findOne({ $and: [{ path }, buildPageListReadFilter(scope)] });
    if (page === null) return null;
    const located: LocatedPageRead = { target: { kind: 'path', path, revisionId }, page };
    if (revisionId && Types.ObjectId.isValid(revisionId)) return { kind: 'historical' as const, located };
    return { kind: 'canonical' as const, authorized: { ...located, revision: { kind: 'canonical' as const } } };
  };

  /**
   * Find the "twin" of `path` — the same path with the trailing slash
   * toggled (`/x` ↔ `/x/`). Used by the create / draft / rename guards to
   * block the `/x` ↔ `/x/` double-state (feature-update-pages-list-ux §6):
   * if `/x` exists you can't create `/x/` and vice versa.
   *
   * Only a REAL page counts (`redirectTo: null`) — a redirect stub left by
   * a previous move is not a real twin and must not block. `excludeId` lets
   * a self-targeting move (portalizing `/x` → `/x/`, where the twin `/x` is
   * the page being moved) skip its own document. Returns `null` when no
   * twin exists, the root `/` (which has no meaningful twin), or the only
   * match is the excluded id.
   *
   * Note: this is a raw existence check independent of grant — the guard is
   * about path uniqueness, not visibility, so a twin the caller cannot see
   * still blocks. The 400 a guard returns may name the twin's path: it is the
   * caller's own requested path with the trailing slash flipped, so it tells
   * them only that something occupies it, never what.
   */
  pageSchema.statics.findExistingTwin = async function (path, options = {}) {
    // The root portal `/` strips to '' — there is no `/x` ↔ `/x/` pairing
    // to enforce there, so never treat it as having a twin.
    if (path === '/' || path === '') {
      return null;
    }
    const twinPath = isPortalPath(path) ? removeTrailingSlash(path) : addTrailingSlash(path);
    const query: Record<string, unknown> = { path: twinPath, redirectTo: null };
    const excludeId = options.excludeId;
    if (excludeId != null) {
      query._id = { $ne: excludeId };
    }
    return Page.findOne(query) as Promise<PageDocument | null>;
  };

  pageSchema.statics.getGrantLabels = function () {
    const grantLabels = {};
    grantLabels[GRANT_PUBLIC] = 'Public'; // 公開
    grantLabels[GRANT_RESTRICTED] = 'Anyone with the link'; // リンクを知っている人のみ
    // grantLabels[GRANT_SPECIFIED]  = 'Specified users only'; // 特定ユーザーのみ
    grantLabels[GRANT_OWNER] = 'Just me'; // 自分のみ

    return grantLabels;
  };

  pageSchema.statics.normalizePath = function (path) {
    if (!path.match(/^\//)) {
      path = '/' + path;
    }

    path = path.replace(/\/\s+?/g, '/').replace(/\s+\//g, '/');

    return path;
  };

  pageSchema.statics.getUserPagePath = function (user) {
    return '/user/' + user.username;
  };

  pageSchema.statics.getDeletedPageName = function (path) {
    if (path.match('/')) {
      path = path.substr(1);
    }
    return '/trash/' + path;
  };

  pageSchema.statics.getRevertDeletedPageName = function (path) {
    return revertDeletedPageName(path);
  };

  // The user home page is the only non-deletable / non-renamable name;
  // both guards share `USER_HOME_PAGE_PATH` so they can never drift.
  pageSchema.statics.isDeletableName = function (path) {
    return !USER_HOME_PAGE_PATH.test(path);
  };

  pageSchema.statics.isRenamableName = function (path) {
    return !USER_HOME_PAGE_PATH.test(path);
  };

  pageSchema.statics.isCreatableName = function (name) {
    const forbiddenPages = [
      /\^|\$|\*|\+|\?|#/,
      /^\/_.*/, // /_api/* and so on
      /^\/-\/.*/,
      /^\/_r\/.*/,
      /^\/user\/?$/, // `/user` and `/user/` are the member directory — no portal/page here
      new RegExp(`^/user/[^/]+/(${USER_TAB_NAMES.join('|')})`), // reserved
      /^\/?https?:\/\/.+$/, // avoid miss in renaming
      /\/{2,}/, // avoid miss in renaming
      /\s+\/\s+/, // avoid miss in renaming
      /.+\/edit$/,
      /.+\.md$/,
      new RegExp(`^/(${RESERVED_TOP_LEVEL_NAMES.join('|')})(/.*|$)`), // `api` is the reverse-proxied backend namespace
    ];

    let isCreatable = true;
    forbiddenPages.forEach(function (page) {
      const pageNameReg = new RegExp(page);
      if (name.match(pageNameReg)) {
        isCreatable = false;
      }
    });

    return isCreatable;
  };

  pageSchema.statics.fixToCreatableName = function (path) {
    return path.replace(/\/\//g, '/');
  };

  pageSchema.statics.exists = async function (query) {
    const count = await Page.countDocuments(query);
    return count > 0;
  };

  pageSchema.statics.findUpdatedList = function (offset, limit, cb) {
    Page.find({}).sort({ updatedAt: -1 }).skip(offset).limit(limit).exec();
  };

  pageSchema.statics.findPageById = async function (id) {
    const pageData = await Page.findOne({ _id: id });

    if (pageData === null) {
      throw new Error('Page not found');
    }

    return Page.populatePageData(pageData, null);
  };

  /**
   * The read adapter, loaded when a by-id or by-path static first runs rather than at module load: the
   * authorization service reads Page rows through this module, so a static import here would put the two into
   * one initialization cycle.
   */
  const loadReadAdapter = () => import('src/service/page-authorization-read');
  // The write service and the protected write gateway read Page rows through this module too; loaded on use for the same reason.
  const loadWriteService = () => import('src/service/page-authorization-write');
  const loadProtectedWrite = () => import('src/service/page-access/protected-page-write');
  const loadHierarchyCreation = () => import('src/service/page-access/hierarchy-creation');

  /** Decide a Page this module just fetched, as the snapshot it was fetched as, for an authenticated reader. */
  async function authorizeFetchedPage(
    page: PageDocument,
    userData: { _id: Types.ObjectId },
    opts: { reentry?: boolean } & DirectPageReadOptions = {},
  ): Promise<Decision> {
    const { authorizePageRead } = await loadReadAdapter();
    const { onAuthorized, ...decisionOpts } = opts;
    return authorizePageRead(crowi, page, userData._id, 'read', { lifecycle: 'any', ...decisionOpts }, onAuthorized);
  }

  /** The by-id / by-path statics' error mapping: forbidden stays the grant error, anything else not allowed is not found. */
  function throwUnlessAllowed(decision: Decision): void {
    if (decision === 'allow') return;
    if (decision === 'deny-forbidden') throw new Error('Page is not granted for the user'); // PAGE_GRANT_ERROR
    throw pageNotFoundError();
  }

  pageSchema.statics.locatePageForRead = async function (target: ModelPageReadTarget) {
    if (target.kind === 'id') {
      const found = await Page.findOne({ _id: target.pageId });
      if (found === null) return null;
      return { target, page: await Page.populatePageData(found, null) };
    }
    // RFC-0021 Phase 2c-2: skip a Page mid-move. `$nin` also matches documents
    // with no `status` field at all, so legacy pages keep resolving.
    const page = await Page.findOne({ path: target.path, status: { $nin: PAGE_TRANSITIONAL_STATUSES } });
    return page === null ? null : { target, page };
  };

  pageSchema.statics.authorizeLocatedPageRead = async function (
    located: LocatedPageRead,
    actor: { _id: Types.ObjectId },
    options: DirectPageReadOptions = {},
  ): Promise<AuthorizedLocatedPageRead> {
    const { target, page } = located;
    if (target.kind === 'id') {
      throwUnlessAllowed(await authorizeFetchedPage(page, actor, options));
      return { ...located, revision: { kind: 'populated' } };
    }
    // A hidden or pending Page is not found even under `ignoreNotFound`: a create pre-check must never try
    // to create at the path of a Page the caller cannot see.
    //
    // R-A: a requested revision is decided together with the Page: the Page is authorized as version evidence,
    // and the revision is read under exactly that evidence — it must belong to this Page (DC-5: by the immutable
    // `page` id, never the reusable path) and be reachable in that snapshot. Anything else is not found.
    if (target.revisionId && Types.ObjectId.isValid(target.revisionId)) {
      const { authorizeRevisionPage } = await loadReadAdapter();
      const { onAuthorized, ...decisionOpts } = options;
      const authorized = await authorizeRevisionPage(crowi, page._id, actor._id, 'read', { lifecycle: 'any', ...decisionOpts }, onAuthorized);
      if (authorized.decision !== 'allow') {
        throwUnlessAllowed(authorized.decision);
        throw pageNotFoundError();
      }
      return { ...located, revision: { kind: 'historical', revisionId: new Types.ObjectId(String(target.revisionId)), evidence: authorized.evidence } };
    }
    throwUnlessAllowed(await authorizeFetchedPage(page, actor, options));
    return { ...located, revision: { kind: 'canonical' } };
  };

  pageSchema.statics.completeLocatedPageRead = async function (authorized: AuthorizedLocatedPageRead) {
    const { page, revision } = authorized;
    if (revision.kind === 'populated') return page;
    if (revision.kind === 'canonical') return Page.populatePageData(page, null);
    const requested = await findReachableRevision(crowi, revision.revisionId, revision.evidence);
    return requested ? Page.populatePageData(page, requested) : null;
  };

  pageSchema.statics.findPageByIdAndGrantedUser = async function (id, userData, readOptions = {}) {
    // Without a viewer there is nothing to authorize against, so no Page is ever returned.
    if (!userData) throw pageNotFoundError();
    const located = await Page.locatePageForRead({ kind: 'id', pageId: id });
    if (located === null) throw new Error('Page not found');
    const page = await Page.completeLocatedPageRead(await Page.authorizeLocatedPageRead(located, userData, readOptions));
    if (page === null) throw pageNotFoundError();
    return page;
  };

  /**
   * RFC-0021 §16 — the by-id read a re-entering path-moving command
   * (rename / trash / restore / subtree rename) uses in place of
   * `findPageByIdAndGrantedUser` above.
   *
   * It goes through the same read authorization as the granted read — a
   * caller who has lost access must not get this page's content back just
   * because they are replaying a request they made while they still had it.
   * As a re-entry it alone sees through the transitional status and the
   * transition marker: a page between `enterTransition` and `exitTransition`
   * is exactly the page a re-entry needs to see, so hiding it would 404 the
   * retry before the caller's own operation ever gets a chance to resolve.
   *
   * Returns `null` — rather than throwing, as `findPageById` does — when no
   * such Page exists at all, so a caller can tell "gone" from "hidden" and
   * decide for itself whether a re-entry may still proceed against a member
   * record with no root left.
   */
  pageSchema.statics.findPageByIdForReentry = async function (id, userData) {
    if (!userData) throw pageNotFoundError();
    const pageData = await Page.findOne({ _id: id });
    if (pageData === null) {
      return null;
    }
    const populated = await Page.populatePageData(pageData, null);

    throwUnlessAllowed(await authorizeFetchedPage(populated, userData, { reentry: true }));
    return populated;
  };

  /**
   * The shared-link entry (`POST /pages/link-access`, which `IdRedirector` alone uses): resolve the Page behind a
   * share id and, when the caller presents the Page's access key for a Page they may claim, claim it. Every other by-id read keeps
   * using `findPageByIdAndGrantedUser`.
   *
   * The claim itself — its eligibility, the Page-only add while the marker arm is off, and the claim operation
   * (reservation, Page write, actor claim and relation) once it is on — belongs to the mutation operations. This
   * static maps their outcome to the errors its callers already distinguish: a hidden or unconfirmed claim is not
   * found, a visible but unclaimable Page is not granted, and a share URL that no longer works is its own error. `granted` is true only when this call added the caller to
   * the Page. Search indexing and events stay with the handler.
   */
  pageSchema.statics.findPageByIdForSharedLinkAccess = async function (id, userData, accessKey) {
    if (!userData) throw pageNotFoundError();
    if (!Types.ObjectId.isValid(id)) throw pageNotFoundError();
    const { runClaimChangeOperation } = await import('src/service/page-access/mutation-operations');
    const { linkClaimPorts } = await import('src/service/page-access/link-share');
    const outcome = await runClaimChangeOperation(
      crowi,
      { pageId: new Types.ObjectId(String(id)), actorId: userData._id, action: 'add', accessKey },
      { ports: linkClaimPorts() },
    );
    if (outcome.kind === 'not-granted') throw new Error('Page is not granted for the user'); // PAGE_GRANT_ERROR
    if (outcome.kind === 'link-unavailable')
      throw Object.assign(new Error('This shared link is no longer available'), { name: 'Crowi:Page:LinkShareUnavailable' });
    if (outcome.kind !== 'applied') throw pageNotFoundError();
    return { page: outcome.page, granted: outcome.granted };
  };

  // find page and check if granted user
  pageSchema.statics.findPage = async function (path, userData, revisionId, ignoreNotFound, readOptions = {}) {
    if (!userData) throw pageNotFoundError();

    const located = await Page.locatePageForRead({ kind: 'path', path, revisionId });
    if (located === null) {
      if (ignoreNotFound) {
        return null;
      }

      throw pageNotFoundError();
    }

    const page = await Page.completeLocatedPageRead(await Page.authorizeLocatedPageRead(located, userData, readOptions));
    if (page === null) throw pageNotFoundError();
    return page;
  };

  // find page by path
  pageSchema.statics.findPageByPath = async function (path) {
    const pageData = await Page.findOne({ path });
    if (pageData === null) {
      throw new Error('Page not found');
    }

    return pageData;
  };

  pageSchema.statics.isExistByPath = async function (path) {
    const pageData = await Page.findOne({ path });
    if (pageData === null) {
      return false;
    }

    return pageData._id;
  };

  pageSchema.statics.isExistById = async function (id) {
    const pageData = await Page.findOne({ _id: id });
    if (pageData === null) {
      return false;
    }

    return pageData._id;
  };

  pageSchema.statics.isNonExistentUserPage = async (path: string) => {
    if (!path.startsWith('/user')) {
      return false;
    }

    const username = path.match(/^\/user\/(?<username>[^/]+)/)?.groups?.username;
    if (username === undefined) {
      return false;
    }

    const User = crowi.model('User');
    const userData = await User.findUserByUsername(username);

    return userData === null;
  };

  pageSchema.statics.isNonExistentUserTrashPage = async (path: string) => {
    if (!path.startsWith('/trash/user')) {
      return false;
    }

    const username = path.match(/^\/trash\/user\/(?<username>[^/]+)/)?.groups?.username;
    if (username === undefined) {
      return false;
    }

    const User = crowi.model('User');
    const userData = await User.findUserByUsername(username);

    return userData === null;
  };

  pageSchema.statics.findListByPageIds = function (ids, options, viewer?: PageViewer) {
    options = options || {};
    const limit = options.limit || 50;
    const offset = options.skip || 0;

    // RFC-0021 Phase 2c-2: mid-move pages are skipped here too (`$nin` still
    // matches a missing `status`, so legacy pages are unaffected).
    const query: Record<string, unknown> = { _id: { $in: ids }, status: { $nin: PAGE_TRANSITIONAL_STATUSES } };
    // Defense-in-depth (SEC-SEARCH-DELEGATED): when a viewer is given,
    // re-apply its read filter here rather than trusting the caller's
    // `ids` to already be authorization-checked (e.g. a pluggable search
    // driver's hits).
    if (viewer !== undefined) {
      query.$and = [viewer.readFilter];
    }

    // R-C: each Page's revision comes from its own canonical pointer, populated only when reachable for it.
    const finder = Page.find(query);
    if (options.select) finder.select(options.select);
    return finder
      .skip(offset)
      .limit(limit)
      .populate([
        { path: 'creator', model: 'User' },
        { path: 'lastUpdateUser', model: 'User' },
      ])
      .exec()
      .then((pages) => populateCanonicalRevisions(crowi, pages, { author: true, select: PAGE_LIST_REVISION_SELECT }));
  };

  pageSchema.statics.findPagesByIds = function (ids, options: { select?: string } = {}) {
    const query: any = {
      _id: { $in: ids },
      redirectTo: null,
      // RFC-0021 Phase 2c-2 — skip mid-move pages (see `findPage`).
      status: { $nin: PAGE_TRANSITIONAL_STATUSES },
    };

    const finder = Page.find(query);
    if (options.select) finder.select(options.select);
    return finder
      .populate([{ path: 'creator', model: 'User' }])
      .exec()
      .then((pages) => populateCanonicalRevisions(crowi, pages, { author: true, select: PAGE_LIST_REVISION_SELECT }));
  };

  pageSchema.statics.findListByCreator = function (
    user: { _id: Types.ObjectId },
    option: { limit?: number; offset?: number; select?: string },
    viewer: PageViewer,
  ) {
    const limit = option.limit || 50;
    const offset = option.offset || 0;
    const conditions = creatorPageListMatch(user._id, viewer);

    const finder = Page.find(conditions);
    if (option.select) finder.select(option.select);
    return finder
      .sort({ createdAt: -1 })
      .skip(offset)
      .limit(limit)
      .exec()
      .then((pages) => populateCanonicalRevisions(crowi, pages, { author: true, select: PAGE_LIST_REVISION_SELECT }));
  };

  /**
   * Bulk get (for internal only)
   */
  pageSchema.statics.getStreamOfFindAll = function (options = {}) {
    const publicOnly = options.publicOnly !== false;
    // RFC-0021 Phase 2c-2 — a full search reindex must not pick up a page
    // mid-move; it would be indexed under a path it may not keep.
    const criteria: any = { redirectTo: null, status: { $nin: PAGE_TRANSITIONAL_STATUSES } };

    if (publicOnly) {
      criteria.grant = GRANT_PUBLIC;
    }

    // R-C: the Pages stream in batches, and each batch's revisions come from the Pages' own canonical pointers,
    // attached only when reachable for the Page — a consumer's `eachAsync` sees exactly what it saw before.
    const cursor = Page.find(criteria)
      .populate([{ path: 'creator', model: 'User' }])
      .lean()
      .cursor();
    async function* batches(): AsyncGenerator<Record<string, unknown>> {
      let batch: { _id: Types.ObjectId; revision?: unknown }[] = [];
      try {
        for await (const page of cursor) {
          batch.push(page as unknown as { _id: Types.ObjectId; revision?: unknown });
          if (batch.length >= STREAM_REVISION_BATCH) {
            for (const populated of await populateCanonicalRevisions(crowi, batch, { lean: true })) yield populated as unknown as Record<string, unknown>;
            batch = [];
          }
        }
        for (const populated of await populateCanonicalRevisions(crowi, batch, { lean: true })) yield populated as unknown as Record<string, unknown>;
      } finally {
        await cursor.close();
      }
    }
    return {
      [Symbol.asyncIterator]: () => batches(),
      async eachAsync(handler: (page: Record<string, unknown>) => unknown | Promise<unknown>): Promise<void> {
        for await (const page of batches()) await handler(page);
      },
      close: () => cursor.close(),
    };
  };

  /**
   * findListByStartWith
   *
   * If `path` has `/` at the end, returns '{path}/*' and '{path}' self.
   * If `path` doesn't have `/` at the end, returns '{path}*'
   *
   * Handed a viewer (a reading surface), the match is `readStartWithPageListMatch`: exactly what the caller's
   * `Page.countDocuments(readStartWithPageListMatch(...))` counts for `total`. Handed a user (a path-moving
   * command enumerating its members), it is the legacy `startWithPageListMatch`, unchanged.
   */
  pageSchema.statics.findListByStartWith = function (
    path: string,
    viewerOrUser: PageViewer | UserDocument,
    option: ReadStartWithListOption | StartWithListOption,
  ) {
    const opt = {
      sort: option.sort || 'updatedAt',
      desc: option.desc || -1,
      offset: option.offset || 0,
      limit: option.limit === 0 ? 0 : option.limit || 50,
    };
    const sortOpt = {};
    sortOpt[opt.sort] = opt.desc;

    const excludeIds = option.excludeIds;
    const query =
      'readFilter' in viewerOrUser
        ? readStartWithPageListMatch(path, viewerOrUser, { excludeIds })
        : startWithPageListMatch(path, viewerOrUser._id, { includeDeletedPage: (option as StartWithListOption).includeDeletedPage || false, excludeIds });
    debug('findListByStartWith query:', JSON.stringify({ path, opt }));

    const finder = Page.find(query);
    if (option.select) finder.select(option.select);
    return finder
      .sort(sortOpt)
      .skip(opt.offset)
      .limit(opt.limit)
      .exec()
      .then((results) => populateCanonicalRevisions(crowi, results, { author: true, select: PAGE_LIST_REVISION_SELECT }))
      .then((results) => {
        debug('findListByStartWith results count:', results.length);
        return results;
      });
  };

  /**
   * The root / whole-wiki listing of `GET /pages/list`: the viewer's read filter alone (its lifecycle already says
   * whether trash is listed), narrowed by a literal prefix (escaped, start-anchored, case-sensitive) when one is given
   * and by `excludeIds` when the caller shows those Pages separately. `find` and `count` share one match, so `total`
   * is the very set being paged. Each row's revision is its own canonical pointer, attached only when reachable for it.
   */
  pageSchema.statics.findReadableList = async function (
    viewer: PageViewer,
    options: Required<Pick<ReadStartWithListOption, 'limit' | 'offset' | 'sort'>> & { desc: 1 | -1 } & Pick<ReadStartWithListOption, 'excludeIds'> & {
        prefix?: string;
      },
  ): Promise<{ rawPages: PageDocument[]; total: number }> {
    const { limit, offset, sort, desc, excludeIds, prefix } = options;
    const base = { $and: [viewer.readFilter, ...(prefix !== undefined ? [{ path: new RegExp(`^${escapeRegExp(prefix)}`) }] : [])] };
    const conditions = excludeIds && excludeIds.length > 0 ? { ...base, _id: { $nin: excludeIds } } : base;
    const [rawPages, total] = await Promise.all([
      Page.find(conditions)
        .select(PAGE_LIST_PAGE_SELECT)
        .sort({ [sort]: desc })
        .skip(offset)
        .limit(limit)
        .populate('creator')
        .populate('lastUpdateUser')
        .exec()
        .then((found) => populateCanonicalRevisions(crowi, found, { author: true, select: PAGE_LIST_REVISION_SELECT })),
      Page.countDocuments(conditions),
    ]);
    return { rawPages, total };
  };

  pageSchema.statics.findChildrenByPath = async function (path: string, viewer: PageViewer, option: ReadStartWithListOption = {}) {
    return Page.findListByStartWith(addTrailingSlash(path), viewer, { limit: 0, ...option });
  };

  /**
   * `GET /user/{username}/subpages` only. Lists every page under `prefix`
   * (e.g. `/user/alice/`, caller-supplied and unescaped — escaping happens
   * here) recursively across all depths, visible to `viewerId`.
   *
   * Deliberately independent of `findListByStartWith`: that function is a
   * shared contract (portal listing + trash) with its own external
   * behaviour (trailing-slash-includes-parent, default `updatedAt desc`
   * sort, `includeDeletedPage` branch, unescaped regex) that this feature
   * must not perturb. The logic this endpoint needs is small enough (a path
   * prefix condition + an explicit self-exclusion) that duplicating it here
   * is cheaper than risking a shared-helper refactor of `findListByStartWith`.
   *
   * Self-exclusion: the regex `^${escapeRegExp(prefix)}` also matches
   * `prefix` itself (a string is always a prefix of itself). `prefix` (e.g.
   * `/user/alice/`, trailing slash) can exist as a real, separate document
   * from the home page (`/user/alice`, no trailing slash) whenever the home
   * page itself doesn't exist — `isCreatableName`'s reserved-word list
   * doesn't block it, and `findExistingTwin` only guards the draft-create
   * path. `$ne: prefix` drops that row explicitly, mirroring
   * `findChildSegments`'s `doc.path === prefix` skip.
   *
   * `find` and `countDocuments` share the same `match` object and run as two
   * independent queries (not a single aggregation) — same best-effort
   * count/items consistency trade-off `getUserPages`/`getUserBookmarks`
   * already accept (a concurrent write between the two calls can make
   * `total` momentarily drift from the returned rows; resolved by the next
   * `refetchOnMount: 'always'` refetch on the web side).
   *
   * `.select(...)` excludes `revision`/`currentRevision`/`yjsState`/
   * `extended` — none render in this list, and `yjsState` alone can approach
   * 16MB, so leaving it selected would be needless egress + memory.
   */
  pageSchema.statics.findSubpagesByUserNamespace = async function (
    prefix: string,
    viewer: PageViewer,
    { limit, offset }: { limit: number; offset: number },
  ): Promise<{ rawPages: PageDocument[]; total: number }> {
    const pathRegex = new RegExp(`^${escapeRegExp(prefix)}`);
    const match = {
      path: { $regex: pathRegex, $ne: prefix },
      $and: [viewer.readFilter],
    };

    const [rawPages, total] = await Promise.all([
      Page.find(match)
        .select('path redirectTo status grant grantedUsers creator lastUpdateUser commentCount createdAt updatedAt contentType')
        .sort({ path: 1, _id: 1 })
        .skip(offset)
        .limit(limit)
        .exec(),
      Page.countDocuments(match),
    ]);

    return { rawPages, total };
  };

  /**
   * Aggregate the immediate child "directories" (next path segment)
   * directly under a portal `path`, for the sidebar tree. Returns one
   * entry per distinct first segment beneath `path`, with whether a
   * real portal page is saved there (`hasPortal` → compass icon), a
   * descendant count, and the segment's representative update metadata
   *
   * Implemented as a lean `path`-only scan + in-process grouping rather
   * than a `$group` aggregation: extracting "the segment after the
   * prefix" is awkward in MongoDB's expression language, and a portal's
   * subtree is bounded. Visibility (grant + draft status) is enforced
   * with the same `$or` predicates as the listing endpoints so the
   * sidebar never leaks a page the viewer can't open — the
   * representative-page / updater derivation below only ever looks at
   * `docs`, i.e. pages already filtered through that same visibility
   * predicate, so a non-visible page can never win representative-page
   * selection (existence concealment).
   *
   * `lastUpdatedAt` / `updater` definitions (two representative-page
   * flavours, asymmetric on purpose):
   * - `isPage: true` segments (a real page at the segment path itself):
   *   that page's own `updatedAt` / `lastUpdateUser` — the *only* doc
   *   with `slashIdx === -1` for the segment — even if a descendant is
   *   newer.
   * - `isPage: false` segments: the most-recently-updated doc among the
   *   segment's portal doc (`rest === segment+'/'`) and every deeper
   *   descendant. A hasPortal-only segment with zero descendants
   *   collapses to the portal doc's own metadata (openQuestions #1).
   *
   * `lastUpdateUser` is resolved with one extra batched
   * `User.find({ _id: { $in: [...] } })` over only the *representative*
   * ids (one per returned segment, deduped), run once after representative
   * selection — so the N+1 budget stays flat regardless of scan size
   * (spec §実現可能性: bounded by segment count, not subtree size, and
   * skipped entirely when no representative has an updater to resolve).
   * `lastUpdateUser` can be legitimately null (pre-existing rows from
   * before the field existed, or a hard-deleted user id the lookup can't
   * resolve), which surfaces as `updater: null` rather than throwing.
   *
   * `depth` (default 1) widens the result to that many levels below
   * `path`, returned as ONE flat depth-first list — each row carries its
   * own full `path`, so a caller rebuilds the nesting from that. The scan
   * above already reads the whole subtree regardless of `depth`, so going
   * deeper costs no extra query; only the grouping changes. This is what
   * lets the sidebar open every day of a `YYYY/MM/` at once instead of
   * issuing a request per day. Every per-node field keeps its depth-1
   * meaning at every level: `count` is that node's own descendant count
   * (which may reach past `depth`), and `isPage`/`hasPortal` describe the
   * docs saved at that node. `contentType` (only alongside `isPage`) is that
   * node's own page's kind, for the sidebar's artifact marker.
   */
  pageSchema.statics.findChildSegments = async function (path: string, viewer: PageViewer, depth = 1, options?: ChildSegmentOptions) {
    const prefix = addTrailingSlash(path);
    const query = {
      path: new RegExp(`^${escapeRegExp(prefix)}`),
      $and: [viewer.readFilter],
    };
    // Raw `lastUpdateUser` id only — resolving it to a `PageUser` happens
    // once, below, over just the representative ids (see doc comment).
    const docs: Array<{
      _id: Types.ObjectId;
      path: string;
      status?: string | null;
      updatedAt?: Date;
      lastUpdateUser?: Types.ObjectId | null;
      contentType?: PageContentType | null;
    }> = await Page.find(query, { path: 1, status: 1, updatedAt: 1, lastUpdateUser: 1, contentType: 1 }).lean().exec();

    type SegmentMeta = { updatedAt?: Date; lastUpdateUser?: Types.ObjectId | null };
    type SegmentEntry = {
      segment: string;
      path: string;
      isPage: boolean;
      hasPortal: boolean;
      count: number;
      // The segment's own leaf page metadata (set at most once — there is
      // exactly one doc with no deeper remainder per segment).
      selfMeta: SegmentMeta | null;
      selfContentType: PageContentType;
      // Ids of the node's own leaf page and published portal, kept apart from
      // the representative metadata so the caller's access to each is evaluated
      // on that page and never on a descendant.
      leafId: Types.ObjectId | null;
      portalId: Types.ObjectId | null;
      // The most-recently-updated metadata among the portal doc and
      // descendants seen so far.
      maxOtherMeta: SegmentMeta | null;
      // Nodes one level below this one, present only within `depth`.
      children: SegmentEntry[];
    };

    // Keeps `entry.maxOtherMeta` as the doc with the greatest `updatedAt`
    // among the portal doc and every deeper descendant. Ties (or missing
    // timestamps) keep the latest-seen doc, which is an arbitrary but
    // deterministic tie-break — the acceptance criteria only fix the
    // *definition* (max updatedAt), not tie-break order.
    const considerOtherMeta = (entry: SegmentEntry, meta: SegmentMeta): void => {
      const currentTime = entry.maxOtherMeta?.updatedAt?.getTime() ?? -Infinity;
      const nextTime = meta.updatedAt?.getTime() ?? -Infinity;
      if (nextTime >= currentTime) {
        entry.maxOtherMeta = meta;
      }
    };

    const roots: SegmentEntry[] = [];
    // Keyed by the node's own portal path, so a node is created once no
    // matter how many docs mention it.
    const map = new Map<string, SegmentEntry>();
    const nodeAt = (segments: string[]): SegmentEntry => {
      const nodePath = `${prefix}${segments.join('/')}/`;
      let entry = map.get(nodePath);
      if (!entry) {
        entry = {
          segment: segments[segments.length - 1],
          path: nodePath,
          isPage: false,
          hasPortal: false,
          count: 0,
          selfMeta: null,
          selfContentType: 'markdown',
          leafId: null,
          portalId: null,
          maxOtherMeta: null,
          children: [],
        };
        map.set(nodePath, entry);
        if (segments.length === 1) roots.push(entry);
        else nodeAt(segments.slice(0, -1)).children.push(entry);
      }
      return entry;
    };

    for (const doc of docs) {
      // Skip the portal page for `path` itself (e.g. `/crowi/` when
      // querying `/crowi/`) — it is the parent, not a child.
      if (doc.path === prefix) continue;
      const rest = doc.path.slice(prefix.length);
      // An empty segment anywhere in the remainder means a malformed `//` in
      // the stored path (`isCreatableName` forbids creating one, so this is
      // legacy data only). `filter(Boolean)` would erase it and hand back a
      // node at a canonical path where nothing is saved — `/x/a//b` read as
      // a page at `/x/a/b` — so drop the doc instead of inventing a link to
      // it. The pre-`depth` code could not fabricate a path this way; it
      // merely counted such a doc as an anonymous descendant.
      if (rest.startsWith('/') || rest.includes('//')) continue;
      const restSegments = rest.split('/').filter(Boolean);
      // `rest` keeps its trailing slash (unlike `restSegments`), which is
      // the only thing separating a portal doc from the page at the same
      // node — `/x/a/` vs `/x/a`.
      const isPortalDoc = rest.endsWith('/');
      const meta: SegmentMeta = { updatedAt: doc.updatedAt, lastUpdateUser: doc.lastUpdateUser ?? null };
      // One doc contributes to every ancestor node within `depth`: to the
      // node it *is* (page or portal), and to each shallower one as a
      // descendant. At depth 1 this reduces to the original three-way split.
      for (let level = 1; level <= Math.min(depth, restSegments.length); level++) {
        const entry = nodeAt(restSegments.slice(0, level));
        if (level < restSegments.length) {
          // A deeper descendant of this node.
          entry.count += 1;
          considerOtherMeta(entry, meta);
        } else if (isPortalDoc) {
          // Only a *published* portal earns the sidebar portal marker; a
          // draft portal (creator-visible via the status filter above) is
          // not yet a real portal, so it must not flag the node.
          entry.hasPortal = doc.status !== STATUS_DRAFT;
          entry.portalId = entry.hasPortal ? doc._id : null;
          considerOtherMeta(entry, meta);
        } else {
          entry.isPage = true;
          entry.selfMeta = meta;
          entry.selfContentType = doc.contentType ?? 'markdown';
          entry.leafId = doc._id;
        }
      }
    }

    // Depth-first, siblings alphabetical — so a node is always immediately
    // followed by its own subtree and a `depth: 1` result keeps exactly the
    // order it had before `depth` existed. A dropped phantom can never
    // orphan children: having any would give it `count > 0` and keep it.
    const ordered: SegmentEntry[] = [];
    const collect = (entries: SegmentEntry[]): void => {
      const visible = entries
        // Drop phantom nodes that exist only because of a draft portal
        // (no real page, no published portal, no descendants) so a draft
        // portal never surfaces in the sidebar.
        .filter((e) => e.isPage || e.hasPortal || e.count > 0)
        .sort((a, b) => a.segment.localeCompare(b.segment));
      for (const entry of visible) {
        ordered.push(entry);
        collect(entry.children);
      }
    };
    collect(roots);

    const representatives = ordered.map((e) => ({ entry: e, meta: e.isPage ? e.selfMeta : e.maxOtherMeta }));

    // Resolve `updater` with the single batched lookup described in the
    // doc comment above, over the distinct representative ids only.
    const updaterIds = new Set<string>();
    for (const { meta } of representatives) {
      if (meta?.lastUpdateUser) updaterIds.add(toStringId(meta.lastUpdateUser));
    }
    const userMap = new Map<string, PopulatedUser>();
    if (updaterIds.size > 0) {
      const User = crowi.model('User');
      const users: PopulatedUser[] = await User.find({ _id: { $in: Array.from(updaterIds).map((id) => new Types.ObjectId(id)) } })
        .select('username name email image createdAt status')
        .lean()
        .exec();
      for (const u of users) {
        userMap.set(toStringId(u._id), u);
      }
    }

    // One callback for the output nodes' own leaf and portal ids, not for the whole scanned subtree.
    const accessIds = new Map<string, Types.ObjectId>();
    for (const { entry } of representatives) {
      if (entry.isPage && entry.leafId) accessIds.set(entry.leafId.toHexString(), entry.leafId);
      if (entry.hasPortal && entry.portalId) accessIds.set(entry.portalId.toHexString(), entry.portalId);
    }
    const accessById =
      options?.projectAccess && accessIds.size > 0 ? await options.projectAccess([...accessIds.values()]) : new Map<string, PageCallerAccess | null>();
    const accessOf = (id: Types.ObjectId | null): PageCallerAccess | null => (id ? (accessById.get(id.toHexString()) ?? null) : null);

    return representatives.map(({ entry: e, meta }) => {
      const updaterDoc = meta?.lastUpdateUser ? userMap.get(toStringId(meta.lastUpdateUser)) : undefined;
      return {
        segment: e.segment,
        path: e.path,
        isPage: e.isPage,
        hasPortal: e.hasPortal,
        ...(e.isPage ? { contentType: e.selfContentType } : {}),
        count: e.count,
        lastUpdatedAt: toISOStringOrNull(meta?.updatedAt),
        updater: updaterDoc ? toPageUser(updaterDoc) : null,
        pageAccess: e.isPage ? accessOf(e.leafId) : null,
        portalAccess: e.hasPortal ? accessOf(e.portalId) : null,
      };
    });
  };

  pageSchema.statics.findUnfurlablePages = async function (type, array, grants = [GRANT_PUBLIC, GRANT_RESTRICTED]) {
    const page = await Page.find({
      [type]: { $in: array },
      $or: grants.map((grant) => ({ grant })),
    });
    return page;
  };

  pageSchema.statics.findUnfurlablePagesByIds = async function (ids) {
    return Page.findUnfurlablePages('_id', ids);
  };

  pageSchema.statics.findUnfurlablePagesByPaths = async function (paths) {
    // `GRANT_RESTRICTED` pages can not be accessed using path
    return Page.findUnfurlablePages('path', paths, [GRANT_PUBLIC]);
  };

  // RFC-0021 Phase 2c-2a — the same closures the lifecycle writes above use,
  // reachable from the path-moving command services. The bodies stay where
  // they are so they keep their `crowi` capture.
  pageSchema.statics.invalidateLiveCollabDoc = (pageId: Types.ObjectId | string, reason?: InvalidateReason) => invalidateLiveCollabDoc(pageId, reason);
  pageSchema.statics.purgeCollabLineage = (pageId: Types.ObjectId | string, scope: CollabLineageOwner | CollabJournalCleanup) =>
    purgeCollabLineage(pageId, scope);

  pageSchema.statics.updatePageProperty = async function (page, updateData, options?: { advanceEpoch?: boolean }) {
    // RFC-0017 Phase 1 §D1/§D10 — a lifecycle caller (rename / soft delete /
    // revert) folds the epoch advance into THIS SAME `updateOne` so the field
    // write and the epoch land atomically. RFC-0026: the advance is the base it
    // read + 1 as a literal, pinned to that base, so a write that raced it
    // matches nothing instead of being counted twice; and no write lands on a
    // Page an authorization or history transition holds.
    const filter: Record<string, unknown> = { _id: page._id, redirectTo: null, accessPolicyTransition: null, historyTransition: null };
    const set: Record<string, unknown> = { ...updateData };
    if (options?.advanceEpoch) {
      const row = await Page.collection.findOne({ _id: page._id }, { projection: { collabLifecycleVersion: 1 }, readPreference: 'primary' });
      if (row === null) return { matchedCount: 0, modifiedCount: 0 };
      const hasEpoch = Object.hasOwn(row, 'collabLifecycleVersion') && row.collabLifecycleVersion !== null;
      const base = hasEpoch ? Number(row.collabLifecycleVersion) : 0;
      filter.collabLifecycleVersion = hasEpoch ? base : { $in: [null] };
      set.collabLifecycleVersion = base + 1;
    }
    const written = await Page.updateOne(filter, { $set: set });
    if (options?.advanceEpoch && written.matchedCount !== 1) throw new Error('Page is being moved by another operation.');
    return written;
  };

  /**
   * Hands a command's terminal write to the commit gateway as an anonymous callback. Wrapping the arrow in a
   * call keeps the write attributed to the static that owns it (`pushRevision`), which is the site the
   * registry names; a named callback would become a site of its own.
   */
  const terminalWrite = (write: TerminalPageWrite): TerminalPageWrite => write;
  /** The same attribution for a creation's insert and seed callbacks: their writes and reads belong to the static that hands them over. */
  const ownedByStatic = <F>(callback: F): F => callback;

  /**
   * The one content-pointer writer. Every writer of `revision` — a user's direct push or update, a
   * maintenance rewrite, the seed of a new Page — comes here with a context that says whose write it is and
   * which snapshot of the Page it was derived from; a call without an issued context is refused in every mode.
   * The write itself (staging, the base-pinned compare-and-set, the publish) belongs to the write service;
   * this static owns the terminal `updateOne` and the effects of an accepted write that belong to every
   * command: the outbox gate before the candidate exists, and the content sequence after the pointer moved.
   */
  pageSchema.statics.pushRevision = async function (context: PageContentWriteContext, newRevision: RevisionDocument, options: PushRevisionOptions = {}) {
    const [writeService, protectedWrite] = await Promise.all([loadWriteService(), loadProtectedWrite()]);
    if (!writeService.isIssuedPageContentWriteContext(context)) throw new PageWriteBoundaryError('profile-violation');
    const evidence = protectedWrite.getProtectedPageWriteBaseEvidence(context.base);

    // RFC-0020 §1 — a Page whose kind is settled never takes a Revision of the other kind; a Page with no
    // pointer yet takes the first kind it is given.
    if (
      (context.kind === 'user' || context.kind === 'maintenance') &&
      context.baseContentType !== null &&
      (newRevision.contentType ?? 'markdown') !== context.baseContentType
    ) {
      throw new PageContentTypeConflictError(evidence.pageId);
    }
    // RFC-0020 §1 — the last chokepoint before a Revision becomes durable: it must be a Revision of this Page, and
    // an artifact body is accepted only with the handler's matching pre-write proof, never with a Yjs update or
    // Markdown render output. Re-sending the same saved Revision stays the idempotent pointer write it already is.
    if (newRevision.page == null || !newRevision.page.equals(evidence.pageId)) {
      throw new ArtifactInternalError('pushRevision: the Revision is not a Revision of this Page');
    }
    if ((newRevision.contentType ?? 'markdown') === 'artifact') {
      if (options.artifactPreWrite?.ok !== true || options.artifactPreWrite.body !== newRevision.body) {
        throw new ArtifactInternalError('pushRevision: an artifact body requires a matching pre-write success value');
      }
      if (newRevision.yjsUpdate != null) {
        throw new ArtifactInternalError('pushRevision: an artifact Revision cannot carry a Yjs update');
      }
      newRevision.renderedAst = undefined;
      newRevision.rendererVersion = undefined;
      newRevision.meta = undefined;
    }
    await assertOutboxAllowsContentSave(crowi, evidence.pageId, protectedWrite.getProtectedPageWritePendingHistoryEntry(context.base));

    const committed = await writeService.commitContentPointerWrite(crowi, {
      context,
      revision: newRevision,
      command: options.command,
      preserveTimestamps: options.preserveTimestamps,
      write: terminalWrite((filter, update) => Page.updateOne(filter, update).exec()),
    });

    // RFC-0021 §D-1/§D-9 — sequence assignment runs strictly after the pointer write was accepted and is a
    // separate, resumable step: it never turns a successful content save into a failed one (it collapses every
    // internal failure to `{ allocated: false }`), and recovery is left to `service/page-history/repair.ts`.
    const outcome = await allocateContentSequence(crowi, evidence.pageId, newRevision._id);
    if (!outcome.allocated) {
      debug('pushRevision: allocateContentSequence did not allocate for page %s revision %s: %s', evidence.pageId, newRevision._id, outcome.reason);
    }
    return committed;
  };

  /**
   * The Page an accepted write returns and announces, built from the row the attempt began from, the exact
   * command set it sent and the Revision it saved — never from a read after the write. Fields the command did
   * not write keep their base values; the populated `revision` is a copy of the saved candidate. Only the users
   * the snapshot names are populated; nothing else is fetched.
   */
  async function buildCommittedPageSnapshot(
    base: ProtectedWriteBaseEvidence,
    commandSet: Readonly<Record<string, unknown>>,
    revision: RevisionDocument,
  ): Promise<PageDocument> {
    const Revision = crowi.model('Revision');
    const protectedWrite = await loadProtectedWrite();
    const projection = protectedWrite.getProtectedPageWriteResponseBase(base);
    const row: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(projection)) row[key] = Array.isArray(value) ? [...value] : value;
    for (const [key, value] of Object.entries(commandSet)) {
      // A dotted key (a creation's receipt state) is a write to a private field no response carries.
      if (key === 'revision' || key.includes('.')) continue;
      row[key] = Array.isArray(value) ? [...value] : value;
    }
    row.revision = revision._id;
    const snapshot = Page.hydrate(row) as PageDocument;
    const copy = Revision.hydrate(revision.toObject({ depopulate: true })) as RevisionDocument;
    copy.authorizationStage = undefined;
    snapshot.revision = copy as unknown as Types.ObjectId;
    snapshot.latestRevision = revision._id;
    await Page.populate(snapshot, [
      { path: 'creator', model: 'User' },
      { path: 'lastUpdateUser', model: 'User' },
    ]);
    await copy.populate({ path: 'author', model: 'User' });
    return snapshot;
  }

  pageSchema.statics.snapshotCommittedWrite = function (committed: CommittedContentPointerWrite) {
    return buildCommittedPageSnapshot(committed.base, committed.commandSet, committed.revision);
  };

  /** Bounded lineage cleanup: only the PageYjsUpdate rows of the epoch the accepted write superseded, never later ones. */
  function cleanupSupersededLineage(pageId: Types.ObjectId, previousEpoch: number): void {
    const PageYjsUpdate = crowi.model('PageYjsUpdate');
    crowi.trackSideEffect(
      loadProtectedWrite().then((protectedWrite) =>
        protectedWrite.runLineageCleanup({ kind: 'accepted' }, { kind: 'previous-epoch', pageId, epoch: previousEpoch }, async (scope) => {
          if (scope.kind !== 'previous-epoch') return;
          await PageYjsUpdate.deleteMany({
            pageId: scope.pageId,
            $or: [{ collabLifecycleVersion: { $lte: scope.epoch } }, { collabLifecycleVersion: { $exists: false } }],
          }).exec();
        }),
      ),
    );
  }

  /**
   * Create a Page: path checks, the insert with its initial visibility already fixed (a Page is never inserted
   * public and narrowed afterwards), and the seed Revision through the creation variant of `pushRevision`. A user
   * creation is authorized on its scope before the insert and again at the seed; a system creation (a user's home
   * Page, a redirect stub) names its trusted source. The create event, search and notifications run only after the
   * seed was accepted, on the visibility the seed wrote.
   */
  pageSchema.statics.createPage = async function (path: string, body, user, options: CreatePageOptions) {
    // The boot-time arms decide how the seed is written; an unloaded snapshot refuses before the Page is inserted.
    getActivationSnapshot(crowi);
    const writeService = await loadWriteService();
    const creation = options?.creation;
    if (!creation || (creation.kind !== 'user' && creation.kind !== 'system')) throw new PageWriteBoundaryError('profile-violation');
    if (creation.kind === 'user' && !creation.actorId.equals(user?._id)) throw new PageWriteBoundaryError('profile-violation');
    const format = options.format || 'markdown';
    let grant = options.grant || GRANT_PUBLIC;
    const redirectTo = options.redirectTo || null;
    const allowNonExistentUserPage = options.allowNonExistentUserPage || false;
    // F-1a: the initial ACL as the caller asked for it, before a portal path turns it public — a private intent is
    // never normalized away first. A redirect stub's ACL comes from the move that leaves it, not from any input.
    writeService.assertLegacyAuthorizationWritable(crowi, {
      kind: 'initial-acl',
      grant: redirectTo === null ? options.grant : undefined,
      grantedUsers: [],
      creatorId: user?._id ? String(user._id) : '',
    });

    if (!allowNonExistentUserPage) {
      const isNonExistentUserPage = await Page.isNonExistentUserPage(path);
      if (isNonExistentUserPage) {
        throw new Error('Cannot create non existent user page.');
      }
    }

    // force public
    if (isPortalPath(path)) {
      grant = GRANT_PUBLIC;
    }

    const pageData = await Page.findOne({ path });
    if (pageData) {
      throw new Error('Cannot create new page to existed path');
    }

    // The one terminal insert of this static, shared by both creation paths.
    const insertPage = ownedByStatic((doc: Record<string, unknown>) => Page.create(doc) as unknown as Promise<PageDocument>);

    // Under page-marker-producers a real Page is a hierarchy creation: staged, inserted at its internal path and
    // published under the scope it was accepted in. A redirect stub keeps the marker-null seed below.
    if (getActivationSnapshot(crowi).arms['page-marker-producers'] && redirectTo === null) {
      const hierarchy = await loadHierarchyCreation();
      let context: import('src/service/page-access/hierarchy-creation').HierarchyCreationContext;
      if (creation.kind === 'user') {
        context = { kind: 'user', actorId: creation.actorId, command: 'pages.create' };
      } else if (creation.activation && user?._id && creation.activation.userId.equals(user._id)) {
        context = { kind: 'system', command: 'user-home', activationId: creation.activation.activationId, userId: creation.activation.userId };
      } else {
        throw new PageWriteBoundaryError('profile-violation');
      }
      const creator: Types.ObjectId | null = user?._id ?? null;
      const prepared = await hierarchy.prepareHierarchyCreation(crowi, {
        context,
        requestedPath: path,
        bodyDigest: hierarchy.bodyDigestOf(body),
        initial: { grant, grantedUsers: creator ? [creator] : [], status: STATUS_PUBLISHED, creator, contentType: options.contentType ?? 'markdown', format },
        prepareSeed: (ids) =>
          prepareCreationSeed(ids, {
            path,
            body,
            user: user as UserDocument,
            format,
            editVia: options.editVia,
            contentType: options.contentType,
            artifactPreWrite: options.artifactPreWrite,
          }),
        insert: async (doc) => {
          await insertPage(doc);
        },
      });
      if (prepared.kind === 'denied') throw new Error('Page is not granted for the user'); // PAGE_GRANT_ERROR
      if (prepared.kind === 'stage-failed') throw new writeService.PageWriteIndeterminateError();
      const finished = await hierarchy.finishHierarchyCreation(crowi, { pageId: prepared.pageId, requester: { kind: 'internal' } });
      if (finished.kind === 'created') return finished.page;
      throw hierarchy.creationErrorOf(finished);
    }

    if (creation.kind === 'user' && (await writeService.authorizeCreateScope(crowi, path, creation.actorId)) !== 'allow') {
      throw new Error('Page is not granted for the user'); // PAGE_GRANT_ERROR
    }

    const now = Date.now();
    const grantedUsers: Types.ObjectId[] = user ? [user._id] : [];
    const stub = options.redirectStub;
    if (stub && (redirectTo === null || creation.kind !== 'system' || creation.source !== 'redirect-stub')) {
      throw new PageWriteBoundaryError('profile-violation');
    }
    const newPage = await insertPage({
      ...(stub ? { _id: stub.stubId, effectiveAccessPolicyId: stub.effectiveAccessPolicyId, authorizationPath: stub.authorizationPath } : {}),
      path,
      creator: user,
      lastUpdateUser: user,
      createdAt: now,
      updatedAt: now,
      redirectTo: redirectTo,
      grant: grant,
      status: STATUS_PUBLISHED,
      grantedUsers,
    });

    return seedNewPage(writeService, newPage, {
      authority: creation,
      user,
      body,
      prepare: { format, editVia: options.editVia, contentType: options.contentType, artifactPreWrite: options.artifactPreWrite },
      identity: { status: STATUS_PUBLISHED, grant, grantedUsers, redirectTo },
      event: 'create',
    }).catch((err) => {
      // Fixed text + ids only: the caught error may carry the author's input.
      debug('Push Revision Error on create page', { pageId: String(newPage._id) });
      throw err;
    });
  };

  /**
   * Seed a just-inserted Page with its first Revision and return the committed snapshot. The base is the
   * inserted row read back; the seed is pinned to that row's identity, so it can only give this insert its body.
   */
  async function seedNewPage(
    writeService: PageWriteService,
    newPage: PageDocument,
    input: {
      authority: PageCreationAuthority;
      user: UserDocument | null;
      body: string;
      prepare: { format?: string; editVia?: string; contentType?: PageContentType; artifactPreWrite?: ArtifactPreWriteAccepted };
      identity: { status: string; grant: number; grantedUsers: readonly Types.ObjectId[]; redirectTo: string | null };
      event: 'create' | null;
    },
  ): Promise<PageDocument> {
    const Revision = crowi.model('Revision');
    const protectedWrite = await loadProtectedWrite();
    const begun = await protectedWrite.beginCreationPageWrite(crowi, {
      pageId: newPage._id,
      path: newPage.path,
      creator: input.user?._id ?? null,
      status: input.identity.status,
      grant: input.identity.grant,
      grantedUsers: input.identity.grantedUsers,
      redirectTo: input.identity.redirectTo,
      collabLifecycleVersion: newPage.collabLifecycleVersion ?? 0,
    });
    if (begun.kind !== 'ok') throw new protectedWrite.ProtectedPageWriteConflictError({ code: 'page-write-conflict' });
    const newRevision = await Revision.prepareRevision(newPage, input.body, input.user as UserDocument, {
      format: input.prepare.format,
      editVia: input.prepare.editVia as PrepareRevisionOptions['editVia'],
      contentType: input.prepare.contentType,
      artifactPreWrite: input.prepare.artifactPreWrite,
    });
    const context = writeService.issueCreationPageContentWrite({
      authority: input.authority,
      actorId: input.user?._id ?? null,
      path: newPage.path,
      base: begun.base,
      contentType: newRevision.contentType ?? 'markdown',
    });
    const committed = await Page.pushRevision(context, newRevision, { artifactPreWrite: input.prepare.artifactPreWrite });
    const snapshot = await buildCommittedPageSnapshot(committed.base, committed.commandSet, committed.revision);
    if (input.event === 'create') pageEvent.emit('create', snapshot, input.user);
    return snapshot;
  }

  /**
   * The seed of a hierarchy creation, authored before its Page exists: a detached snapshot of the Page id and the
   * requested path (never the internal path, so relative links and history name the real place), under the fixed
   * Revision id the creation's receipt records.
   */
  async function prepareCreationSeed(
    ids: { pageId: Types.ObjectId; revisionId: Types.ObjectId },
    input: {
      path: string;
      body: string;
      user: UserDocument;
      format: string;
      editVia?: string;
      contentType?: PageContentType;
      artifactPreWrite?: ArtifactPreWriteAccepted;
    },
  ): Promise<RevisionDocument> {
    const Revision = crowi.model('Revision');
    const snapshot = { _id: ids.pageId, path: input.path, revision: undefined, contentType: undefined } as unknown as PrepareRevisionPage;
    const seed = await Revision.prepareRevision(snapshot, input.body, input.user, {
      format: input.format,
      editVia: input.editVia as PrepareRevisionOptions['editVia'],
      contentType: input.contentType,
      artifactPreWrite: input.artifactPreWrite,
    });
    seed._id = ids.revisionId;
    return seed;
  }

  /**
   * RFC-0004 — create the caller's draft at `path`: a typed insert (status draft, public grant, the creator as
   * the only listed user) and its seed. A seed that definitely did not land reports `not-applied`, and only then
   * may the caller remove the empty draft; an outcome that could not be judged reports `indeterminate` and the
   * Page is left alone.
   */
  pageSchema.statics.createDraftPage = async function (path: string, initialBody: string, user: UserDocument): Promise<CreateDraftPageResult> {
    // The boot-time arms decide how the seed is written; an unloaded snapshot refuses before the Page is inserted.
    const arms = getActivationSnapshot(crowi).arms;
    const writeService = await loadWriteService();
    // F-1a: a draft starts PUBLIC with only its creator listed, which the model authority reads as "inherit"; a frozen
    // cutover still refuses it, before anything is staged or inserted.
    writeService.assertLegacyAuthorizationWritable(crowi, {
      kind: 'initial-acl',
      grant: GRANT_PUBLIC,
      grantedUsers: [String(user._id)],
      creatorId: String(user._id),
    });
    const protectedWrite = await loadProtectedWrite();
    // The one terminal insert of this static, shared by both creation paths.
    const insertDraft = ownedByStatic((doc: Record<string, unknown>) => Page.create(doc) as unknown as Promise<PageDocument>);
    if (arms['page-marker-producers']) {
      const hierarchy = await loadHierarchyCreation();
      const prepared = await hierarchy.prepareHierarchyCreation(crowi, {
        context: { kind: 'user', actorId: user._id, command: 'drafts.create' },
        requestedPath: path,
        bodyDigest: hierarchy.bodyDigestOf(initialBody),
        initial: { grant: GRANT_PUBLIC, grantedUsers: [user._id], status: STATUS_DRAFT, creator: user._id, contentType: 'markdown', format: 'markdown' },
        prepareSeed: (ids) => prepareCreationSeed(ids, { path, body: initialBody, user, format: 'markdown', contentType: 'markdown' }),
        insert: async (doc) => {
          await insertDraft(doc);
        },
      });
      if (prepared.kind === 'denied') throw new Error('Page is not granted for the user'); // PAGE_GRANT_ERROR
      if (prepared.kind === 'stage-failed') throw new writeService.PageWriteIndeterminateError();
      const finished = await hierarchy.finishHierarchyCreation(crowi, { pageId: prepared.pageId, requester: { kind: 'author', actorId: user._id } });
      if (finished.kind === 'created') return { kind: 'created', page: finished.page };
      const error = hierarchy.creationErrorOf(finished);
      if (error instanceof hierarchy.CreationNotPublishedError) return { kind: 'not-published', pageId: error.pageId, reason: error.kind, code: error.code };
      throw error;
    }
    if ((await writeService.authorizeCreateScope(crowi, path, user._id)) !== 'allow') {
      throw new Error('Page is not granted for the user'); // PAGE_GRANT_ERROR
    }
    const now = Date.now();
    const grantedUsers = [user._id];
    const newPage = await insertDraft({
      path,
      creator: user._id,
      lastUpdateUser: user._id,
      createdAt: now,
      updatedAt: now,
      redirectTo: null,
      grant: GRANT_PUBLIC,
      status: STATUS_DRAFT,
      grantedUsers,
    });
    try {
      const page = await seedNewPage(writeService, newPage, {
        authority: writeService.userPageCreation(user._id),
        user,
        body: initialBody,
        prepare: { format: 'markdown', contentType: 'markdown' },
        identity: { status: STATUS_DRAFT, grant: GRANT_PUBLIC, grantedUsers, redirectTo: null },
        event: null,
      });
      return { kind: 'created', page };
    } catch (err) {
      if (err instanceof protectedWrite.ProtectedPageWriteInputError) throw err;
      const indeterminate = err instanceof writeService.PageWriteIndeterminateError || err instanceof AuthorizationModelOperationalError;
      const seeded = indeterminate ? true : await isSeeded(newPage._id).catch(() => true);
      return { kind: 'seed-failed', pageId: newPage._id, seed: seeded ? 'indeterminate' : 'not-applied', error: err };
    }
  };

  /** Whether the Page row carries a content pointer, read from the primary. */
  async function isSeeded(pageId: Types.ObjectId): Promise<boolean> {
    const row = await Page.collection.findOne({ _id: pageId }, { projection: { revision: 1 }, readPreference: 'primary' });
    return row !== null && row.revision instanceof Types.ObjectId;
  }

  /**
   * A body update of an existing Page, under the context its attempt began from (a user write opened by
   * `withPageWriteAuthorization`, or a maintenance rewrite). It owns the collab lifecycle: the new pointer also
   * becomes `currentRevision`, the persisted Y.Doc is dropped and the epoch advances to base + 1 in the same
   * write. Once the write is accepted: the superseded lineage's queued Yjs rows are cleaned up (bounded to that
   * epoch, and a failure never fails the edit), then the update event and the live-document invalidation fire
   * with the committed snapshot. Visibility never changes here — `PUT /pages/grant` is the only way.
   */
  pageSchema.statics.updatePage = async function (context: PageContentWriteContext, body: string, user: UserDocument, options: UpdatePageOptions = {}) {
    const Revision = crowi.model('Revision');
    const Bookmark = crowi.model('Bookmark');
    const writeService = await loadWriteService();
    if (!writeService.isIssuedPageContentWriteContext(context) || context.kind === 'creation' || context.kind === 'creation-publication')
      throw new PageWriteBoundaryError('profile-violation');
    if (!user?._id || (context.kind === 'user' && !context.actorId.equals(user._id))) throw new PageWriteBoundaryError('profile-violation');

    const page = context.page;
    const newRevision = await Revision.prepareRevision(
      { _id: page.pageId, path: page.path, revision: page.revision, contentType: context.contentType } as PrepareRevisionPage,
      body,
      user,
      {
        editVia: options.editVia as PrepareRevisionOptions['editVia'],
        contentType: context.contentType,
        artifactPreWrite: options.artifactPreWrite,
        // `savedBy` is how the writer is recognised on its next write.
        ...(options.liveWriteBase === undefined ? {} : { liveWriteBase: options.liveWriteBase, savedBy: user._id }),
      },
    );
    const committed = await Page.pushRevision(context, newRevision, {
      preserveTimestamps: options.preserveTimestamps,
      command: 'update-page',
      artifactPreWrite: options.artifactPreWrite,
    });

    cleanupSupersededLineage(page.pageId, committed.previousEpoch);
    const bookmarkCount = await Bookmark.countByPageId(page.pageId);
    const snapshot = await buildCommittedPageSnapshot(committed.base, committed.commandSet, committed.revision);
    // The 4th arg flags "a new revision was created" so events/page.ts fans out an UPDATE notification only for
    // body updates (not rename / metadata-only 'update' emits).
    pageEvent.emit('update', snapshot, user, bookmarkCount, true);
    // feature-editor-preview-reliability G1 — the persisted Y.Doc was just dropped and `currentRevision` moved, so a
    // live collab session on this Page in this process is stale. Best-effort and after the write committed.
    invalidateLiveCollabDoc(page.pageId);
    return snapshot;
  };

  /**
   * This is danger.
   */
  pageSchema.statics.completelyDeletePage = async function (pageData, user, options) {
    // Delete the Page first, then everything that belongs to it.
    const Bookmark = crowi.model('Bookmark');
    const Attachment = crowi.model('Attachment');
    const Comment = crowi.model('Comment');
    const Activity = crowi.model('Activity');
    const pageId = pageData._id;
    // §D9/AC-26 — default `emit`: this is the typed USER-FACING hard-delete
    // call. `revertDeletedPage`'s internal redirect-origin cleanup passes
    // `mode: 'skip'` explicitly (see above) so a revert never double-fires
    // the user-facing prompt.
    const invalidation: PageRemovalInvalidation = options?.invalidation ?? { mode: 'emit', reason: 'page-deleted', target: 'live-page' };

    debug('Completely delete', pageData.path);

    // RFC-0021 §5.1/§5.6, DC-5 — same aggregation discipline as
    // `removePage` (see `attemptCleanupStep`/`throwIfCleanupIncomplete`).
    // `removePageById` can throw a `PageCleanupIncompleteError` even though
    // the Page row IS gone (its own inner cleanup partially failed) — that
    // must not skip THIS method's steps or the `delete` event, so it is
    // folded in below rather than left to propagate. Any OTHER exception
    // means the Page row itself is not gone — that propagates immediately,
    // and none of the steps below run: a Page that is still there keeps
    // every bookmark, attachment and comment it had (RFC-0026 D-4).
    const failures: CleanupFailures = { steps: [], causes: [] };

    try {
      // Pass the outer invalidation through so `removePage` can emit at the
      // Page-deletion boundary, before cleanup that may hang or fail. Keeping
      // the emit at that single inner boundary also prevents a double-fire.
      await Page.removePageById(pageId, {
        invalidation,
        deletion: options.deletion,
      });
    } catch (err) {
      if (!(err instanceof PageCleanupIncompleteError)) {
        throw err;
      }
      failures.steps.push(...err.steps);
      failures.causes.push(err);
    }

    await attemptCleanupStep(failures, 'bookmarks', () => Bookmark.removeBookmarksByPageId(pageId));
    await attemptCleanupStep(failures, 'attachments', () => Attachment.removeAttachmentsByPageId(pageId));
    await attemptCleanupStep(failures, 'comments', () => Comment.removeCommentsByPageId(pageId));
    await attemptCleanupStep(failures, 'redirect-origin', () =>
      Page.removeRedirectOriginPageByPath(pageData.path, { mode: 'redirect_stub_cleanup', actor: user?._id ?? null }),
    );
    await attemptCleanupStep(failures, 'activity', () => Activity.removeByPage(pageId));

    pageEvent.emit('delete', pageData, user); // update as renamed page

    throwIfCleanupIncomplete(pageId, failures);

    return pageData;
  };

  pageSchema.statics.removePage = async function (pageData, options) {
    const { _id } = pageData;
    // §D9/AC-27 — default `skip`: most callers are internal cleanup
    // (`completelyDeletePage`'s own coalesced boundary,
    // `removeRedirectOriginPageByPath`'s recursion). The one user-facing
    // caller (draft cancel, `hono/handlers/draft.ts`) opts into `emit`
    // explicitly.
    const invalidation: PageRemovalInvalidation = options?.invalidation ?? { mode: 'skip', reason: 'internal-cleanup' };
    const deletion = options.deletion;

    debug('Remove phisically, the page', _id);
    await deletePageWithMode(
      crowi,
      {
        pageId: _id,
        path: pageData.path,
        actor: deletion.actor,
        mode: deletion.mode,
      },
      () => emitInvalidationIfRequested(_id, invalidation),
    );

    return pageData;
  };

  pageSchema.statics.removePageById = async function (pageId, options) {
    const pageData = await Page.findPageById(pageId);
    await Page.removePage(pageData, options);
    return pageData;
  };

  pageSchema.statics.removePageByPath = async function (pagePath, options) {
    const pageData = await Page.findPageByPath(pagePath);
    await Page.removePage(pageData, options);
    return pageData;
  };

  /**
   * remove the page that is redirecting to specified `pagePath` recursively
   *  ex: when
   *    '/page1' redirects to '/page2' and
   *    '/page2' redirects to '/page3'
   *    and given '/page3',
   *    '/page1' and '/page2' will be removed
   *
   * @param {string} pagePath
   */
  // RFC-0021 §5.1/§5.6 (DC-5) — only "nothing redirects to this path" is a
  // terminal, swallowable case of the recursion; a failure from removing an
  // origin page (including `PageCleanupIncompleteError`, e.g. when that
  // origin page's own history-event purge fails) must propagate to the
  // caller's cleanup aggregation, not be folded into the same catch as
  // "doesn't exist".
  pageSchema.statics.removeRedirectOriginPageByPath = async function (pagePath, deletion) {
    const redirectOriginPageData = await Page.findOne({ redirectTo: pagePath });
    if (redirectOriginPageData === null) {
      return;
    }

    await Page.removePageById(redirectOriginPageData.id, { deletion });
    await Page.removeRedirectOriginPageByPath(redirectOriginPageData.path, deletion);
  };

  pageSchema.statics.rename = async function (pageData, newPagePath, user, options: RenameOptions) {
    const Revision = crowi.model('Revision');
    const path = pageData.path;
    const preserveUpdatedAt = options.preserveUpdatedAt || false;
    // §D7 — default `emit`: the typed user-facing / per-descendant rename
    // contract. Internal repair callers (user-page activation) pass
    // `mode: 'skip'` explicitly at their call sites.
    const invalidation: PageLifecycleInvalidation = options.invalidation ?? { mode: 'emit', reason: 'page-renamed' };

    const updatedAt = preserveUpdatedAt ? {} : { updatedAt: Date.now() };
    const updateData = { path: newPagePath, lastUpdateUser: user, ...updatedAt };

    // pageData の path を変更 — §D1: the epoch `$inc` rides this SAME
    // `updateOne`, unconditionally (independent of `invalidation.mode`).
    await Page.updatePageProperty(pageData, updateData, { advanceEpoch: true });

    // §D7/§6.1/AC-30 — emit immediately after the durable path write (and
    // BEFORE the follow-ups below), NOT after the
    // revision-path rewrite. `Revision.updateRevisionListByPath` is a
    // best-effort follow-up relative to the path write that already made
    // the rename durable and advanced the epoch; if it throws, the reload
    // prompt must still have fired —
    // wiring the emit any later would silently swallow it on that throw.
    emitInvalidationIfRequested(pageData._id, invalidation);

    // reivisions の path を変更 — DC-5: this is now a best-effort, DISPLAY-ONLY
    // sync of the denormalized `revision.path` string, not a
    // correctness-critical relationship update. History retrieval
    // (`hono/handlers/revision.ts` list/get routes, `Revision.removeRevisionsByPageId`,
    // `Revision.findAuthorsByPage`) resolves the owning page via the
    // immutable `revision.page` id set once in `prepareRevision`, so if this
    // step throws (as tested in `page-lifecycle-epoch.test.ts`), the
    // revisions are merely left showing a stale `path` in the wire response
    // — they are never lost from history.
    const data = await Revision.updateRevisionListByPath(path, { path: newPagePath });
    pageData.path = newPagePath;

    pageEvent.emit('update', pageData, user); // update as renamed page
    return data;
  };

  pageSchema.statics.getPathMap = function (paths, search, replace) {
    search = removeTrailingSlash(search);
    replace = this.normalizePath(replace);
    const renamePath = (path) => path.replace(search, replace);
    // { [oldPath]: newPath }
    return paths.map(({ path }) => [path, renamePath(path)]).reduce((l, [k, v]) => Object.assign(l, { [k]: v }), {});
  };

  pageSchema.statics.checkPagesRenamable = async function (paths, user) {
    // A4-1 — this is the subtree-rename *preflight* validation, called with
    // every destination path of a `renameTree` (the whole subtree — no
    // upper bound, see `handlers/page.ts`'s `findListByStartWith(..., {
    // limit: 0 })`). Batch the per-path `Page.exists` + `findPageByPath`
    // lookups into `$in` queries, chunked so a very large subtree can't
    // build a single `$in` array large enough to hit MongoDB's 16MB BSON
    // command-size cap (which would throw here, before `renameTree` even
    // runs). `CHUNK_SIZE` is a conservative bound for typical page-path
    // lengths while keeping the round-trip count small.
    const CHUNK_SIZE = 500;
    const byPath = new Map<string, PageDocument>();
    for (let i = 0; i < paths.length; i += CHUNK_SIZE) {
      const chunk = paths.slice(i, i + CHUNK_SIZE);
      // No status/redirect/grant filter — mirrors `findPageByPath`
      // (`Page.findOne({ path })`), a plain path match. Visibility is
      // judged afterwards by the hydrated doc's `isUnlinkable(user)`
      // instance method, so `.lean()` is not used. Projection covers only
      // `isUnlinkable`'s dependencies (`isRedirectOriginPage` /
      // `isGrantedFor`) plus `path` (the Map key).
      const found = await Page.find({ path: { $in: chunk } }).select('path redirectTo grant creator grantedUsers');
      for (const p of found) {
        byPath.set(p.path, p);
      }
    }

    let error = false;
    let errors = {};
    for (const path of paths) {
      const e: string[] = [];
      if (!Page.isCreatableName(path)) {
        e.push('rename_tree.error.can_not_use_this_name');
      }
      const existing = byPath.get(path); // Page.exists({ path }) equivalent
      if (existing && !existing.isUnlinkable(user)) {
        // Page.findPageByPath(path) + isUnlinkable(user) equivalent
        e.push('rename_tree.error.already_exists');
      }
      if (!error && e.length > 0) {
        error = true;
      }
      errors = Object.assign(errors, { [path]: e });
    }
    return [error, errors];
  };

  pageSchema.statics.allPageCount = function () {
    const query: any = { redirectTo: null, grant: GRANT_PUBLIC };
    return Page.countDocuments(query); // TODO: option にする
  };

  pageSchema.methods.getNotificationTargetUsers = async function () {
    const Comment = crowi.model('Comment');
    const Revision = crowi.model('Revision');

    const [commentCreators, revisionAuthors] = await Promise.all([Comment.findCreatorsByPage(this), Revision.findAuthorsByPage(this)]);
    debug('commentCreators', commentCreators);
    debug('revisionAuthors', revisionAuthors);

    const targetUsers = [this.creator].concat(commentCreators, revisionAuthors);
    debug('targetUsers', targetUsers);

    const uniqueChecker = {};
    const uniqueUsers: Types.ObjectId[] = [];
    targetUsers.forEach(function (user) {
      const userId = user.toString();
      if (uniqueChecker[userId] !== 1) {
        uniqueUsers.push(user);
        uniqueChecker[userId] = 1;
      }
    });
    debug('uniqueUsers', uniqueUsers);

    return uniqueUsers;
  };

  // Backlink registration moved to events/page.ts (pageEvent.on('create'/'update'))
  // to avoid double-registration on every save and to fire only when content
  // actually changes via createPage / updatePage. See migrate-backlink task.

  const Page = model<PageDocument, PageModel>('Page', pageSchema);
  registerRawPageModel(crowi, Page);

  // 静的プロパティをスキーマではなくモデルに直接割り当て
  Page.GRANT_PUBLIC = GRANT_PUBLIC;
  Page.GRANT_RESTRICTED = GRANT_RESTRICTED;
  Page.GRANT_SPECIFIED = GRANT_SPECIFIED;
  Page.GRANT_OWNER = GRANT_OWNER;
  Page.PAGE_GRANT_ERROR = PAGE_GRANT_ERROR;
  Page.TYPE_PORTAL = TYPE_PORTAL;
  Page.TYPE_PUBLIC = TYPE_PUBLIC;
  Page.TYPE_USER = TYPE_USER;

  return Page;
};

declare const rawPageRowBrand: unique symbol;
/**
 * A Page row exactly as BSON stores it — never hydrated, so property presence
 * (absent vs `null` vs a schema default) survives. Only `readRawPageRowForAuthorization`
 * returns one, and only the authorization evaluator's evidence loader consumes it.
 */
export type RawPageRow = Readonly<Record<string, unknown>> & { readonly [rawPageRowBrand]: true };

/**
 * The sanctioned raw reader for authorization evidence: a native `findOne` pinned to the
 * primary, with no Mongoose hydration in between. Reading a Page through a document
 * and reconstructing presence afterwards would lose the very distinction this exists for.
 * A driver failure surfaces as the redacted operational error and is never retried on a secondary.
 */
export async function readRawPageRowForAuthorization(crowi: Crowi, pageId: Types.ObjectId, opt: { collabState?: boolean } = {}): Promise<RawPageRow | null> {
  // The collaborative-editing state can reach megabytes and only the realtime editor reads it, so every other caller
  // (each page view and each attachment served) leaves it on the server.
  const projection = opt.collabState ? undefined : { yjsState: 0 };
  const row = await guarded('page', () => crowi.model('Page').collection.findOne({ _id: pageId }, { readPreference: 'primary', projection }));
  return (row ?? null) as RawPageRow | null;
}

/**
 * Create the Page collection and every expected index, then verify them on the primary. Called only
 * from the access-policy bootstrap boot step. Verification is presence-based: an index outside this list
 * (an old `liker_1`, say) is tolerated and never dropped, while a missing or option-mismatched expected
 * index stops boot.
 */
export async function ensurePageIndexes(_crowi: Crowi): Promise<void> {
  // The Model Mongoose registered, not `crowi.model('Page')`: that is the boundary view, which refuses the
  // collection and index builds once a model-authority boot has closed it, and this step runs after that.
  await ensureCollectionAndIndexes('page', model<PageDocument, PageModel>('Page'), [
    { key: { path: 1 }, unique: true },
    { key: { redirectTo: 1 } },
    { key: { status: 1 } },
    { key: { grant: 1 } },
    { key: { creator: 1 } },
    { key: { lastUpdateUser: 1 } },
    { key: { creator: 1, status: 1, createdAt: -1 } },
    { key: { updatedAt: -1 } },
    { key: { effectiveAccessPolicyId: 1, status: 1 } },
    { key: { authorizationPath: 1, status: 1 } },
    { key: { 'accessPolicyTransition.operationId': 1, _id: 1 }, partialFilterExpression: { 'accessPolicyTransition.operationId': { $exists: true } } },
    ...CREATION_RECEIPT_INDEXES,
  ]);
}

/**
 * A Page as new code may hold it: data fields and pure predicates only. There is no `save`, no
 * `updateOne`, no `$set` — the four authorization fields in particular cannot be written through it.
 */
export type PageDocumentReadView = Readonly<
  Pick<
    PageDocument,
    | '_id'
    | 'path'
    | 'redirectTo'
    | 'status'
    | 'grant'
    | 'grantedUsers'
    | 'creator'
    | 'lastUpdateUser'
    | 'revision'
    | 'currentRevision'
    | 'commentCount'
    | 'createdAt'
    | 'updatedAt'
    | 'contentType'
    | 'collabLifecycleVersion'
    | 'historyTransition'
    | 'effectiveAccessPolicyId'
    | 'accessGeneration'
    | 'authorizationPath'
    | 'accessPolicyTransition'
    | 'isPublished'
    | 'isDeleted'
    | 'isDeprecated'
    | 'isDraft'
    | 'isPublic'
    | 'isPortal'
    | 'isWIP'
    | 'isRedirectOriginPage'
    | 'isGrantedFor'
  >
>;

/**
 * The read-only statics of the Page model for new code: lookups that return read views, with no generic
 * `find` / `updateOne` / `create`, no raw collection handle and no arbitrary-object `updatePageProperty`.
 * The existing `crowi.model('Page')` type is unchanged.
 */
export interface PageModelReadView {
  readonly GRANT_PUBLIC: number;
  readonly GRANT_RESTRICTED: number;
  readonly GRANT_SPECIFIED: number;
  readonly GRANT_OWNER: number;
  findPageById(id: Types.ObjectId | string): Promise<PageDocumentReadView>;
  findPageByIdAndGrantedUser(
    id: Types.ObjectId | string,
    userData: UserDocument | null | undefined,
    readOptions?: DirectPageReadOptions,
  ): Promise<PageDocumentReadView>;
  findPage(
    path: string,
    userData: UserDocument | null | undefined,
    revisionId?: Types.ObjectId | string,
    ignoreNotFound?: boolean,
    readOptions?: DirectPageReadOptions,
  ): Promise<PageDocumentReadView | null>;
  findPageByPath(path: string): Promise<PageDocumentReadView>;
  normalizePath(path: string): string;
  getUserPagePath(user: UserDocument): string;
}
